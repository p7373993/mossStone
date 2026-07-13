# MOSS & STONE 공용 10인 월드 설계

## 목표

기존 오리지널 복셀 생존 게임을 Sites 안에서만 동작하는 가벼운 협동 게임으로 확장한다. 링크를 연 사용자는 초대 코드나 방 선택 없이 항상 하나의 공용 월드 `main`에 자동 참가하며, 동시에 활성화되는 플레이어는 최대 10명이다.

## 범위와 플랫폼 판단

- Sites가 제공하는 D1을 공용 상태 저장소로 사용한다. 별도 Socket 서버, 외부 계정, 외부 배포는 추가하지 않는다.
- Sites의 현재 프로젝트 계약은 D1/R2 바인딩을 노출하지만 Durable Objects 바인딩은 노출하지 않는다. 따라서 WebSocket 기반 10~20Hz 서버 틱 대신 1.25초 주기의 적응형 HTTP 동기화와 클라이언트 보간을 사용한다.
- 새 네트워킹 패키지는 추가하지 않는다. 이미 설치된 Drizzle은 스키마와 마이그레이션 생성에 재사용하고, 원자성이 필요한 쿼리는 Cloudflare D1 prepared statement와 `batch()`를 사용한다.
- 공유 범위는 월드 시드, 낮/밤 기준 시각, 플레이어 위치/방향, 블록 파괴/설치다. 인벤토리, 체력, 허기, 글룸 AI와 전투는 이번 버전에서 개인 상태로 유지한다.
- 게임 이름, 텍스처, 코드, UI는 MOSS & STONE의 오리지널 자산을 유지한다.

## 사용자 흐름

1. 페이지가 열리면 브라우저가 `/api/multiplayer/join`을 호출해 `main` 방에 자동 참가한다.
2. 서버는 활성 lease가 남은 슬롯을 우선 복구하고, 아니면 1~10번 중 비어 있거나 만료된 슬롯을 원자적으로 할당한다.
3. 10개 슬롯이 모두 활성 상태면 시작 화면에 `방이 가득 찼습니다 (10/10)`를 표시하고 5초마다 자동 재시도한다.
4. 참가가 완료되면 시작 화면과 HUD에 `온라인 n/10`을 표시한다. 초대 코드 입력이나 방 목록은 없다.
5. `새 월드`는 개인 인벤토리/생존 저장만 초기화하고 공용 지형은 초기화하지 않는다. `이어하기`는 개인 저장을 불러오되 로컬 월드 편집과 로컬 시드는 버리고 공용 시드와 D1 편집을 사용한다.
6. 네트워크가 끊기면 게임 전체를 종료하지 않고 `재연결 중` 상태를 표시한다. 공유 블록 변경은 연결 복구 전까지 막고, 이동과 개인 생존은 계속 허용한다.

## 공용 방 계약

고정값:

- 방 ID: `main`
- 최대 활성 플레이어: `10`
- lease: `20_000ms`
- 동기화 간격: `1_250ms`
- 방이 찼을 때 재시도: `5_000ms`
- 프로토콜 버전: `1`
- 월드 시드: D1 `rooms.seed`의 단일 값
- 시간: `rooms.epoch_ms`와 서버 시각으로 계산하며 월드 하루는 기존 `WORLD.daySeconds`를 사용한다.

세션:

- 서버가 256비트 난수 토큰을 발급한다.
- 브라우저는 토큰을 localStorage에 저장하고, D1에는 SHA-256 해시만 저장한다.
- 토큰은 `Authorization: Bearer` 헤더로만 전송한다.
- 슬롯 표시명은 `탐험가 01`부터 `탐험가 10`까지이며 이메일이나 개인 식별자는 다른 사용자에게 노출하지 않는다.

## D1 데이터 모델

`rooms`

- `id TEXT PRIMARY KEY`
- `seed INTEGER NOT NULL`
- `epoch_ms INTEGER NOT NULL`
- `max_players INTEGER NOT NULL CHECK(max_players = 10)`

`room_slots`

- `(room_id, slot) PRIMARY KEY`, 슬롯은 1~10
- `player_id`, `token_hash`, `color`
- `x`, `y`, `z`, `yaw`, `pitch`, `state_seq`, `ack_revision`
- `lease_until_ms`, `updated_at_ms`
- `token_hash`는 유일 인덱스

`world_events`

- `revision INTEGER PRIMARY KEY AUTOINCREMENT`
- `action_id TEXT UNIQUE`
- `room_id`, `player_id`, nullable upgrade-compatible `token_hash`, `x`, `y`, `z`
- `previous_block`, `block`, `created_at_ms`
- `(room_id, created_at_ms)` TTL 정리 인덱스

`world_blocks`

- `(room_id, x, y, z) PRIMARY KEY`
- `block`, `revision`, `updated_by`, `updated_at_ms`
- `(room_id, revision)` 인덱스

월드 변경은 `action_id`와 SHA-256 `token_hash`로 5분 동안 멱등 처리하고 만료된 `world_events`는 TTL 정리한다. 따라서 lease 만료 뒤 같은 토큰이 새 슬롯과 새 `player_id`를 받아도 손실된 성공 응답을 안전하게 재시도할 수 있으며, `player_id`는 원래 변경 주체 표시용으로 유지한다. 기존 이벤트의 hash는 migration 시 현재 슬롯의 `(room_id, player_id)`로 가능한 범위에서 backfill한다. `break`는 `block=AIR` 및 `expectedBlock!=AIR`, `place`는 `expectedBlock=AIR` 및 실제 배치 가능 블록만 허용한다. `world_blocks`에 좌표가 없으면 클라이언트 값을 믿지 않고 `rooms.seed`로 만든 canonical procedural terrain의 블록을 기준값으로 사용한다. 이벤트가 승인된 경우에만 같은 D1 batch transaction의 `world_blocks`가 갱신된다. 방당 서로 다른 편집 좌표는 4,096개로 제한하되 기존 좌표 변경은 계속 허용한다. 현재 revision은 이벤트 GC 뒤에도 단조 증가하도록 `MAX(world_blocks.revision)`에서 계산한다. `room_slots.ack_revision`은 현재 revision을 넘지 않게 clamp하고 같은 슬롯에서 감소시키지 않는다. 같은 블록을 동시에 캔 경우 먼저 승인된 한 명만 보상을 유지하고, 거절된 클라이언트는 canonical 블록과 인벤토리 스냅샷을 되돌린다.

## API

`POST /api/multiplayer/join`

- 입력: `{ "protocol": 1, "sessionToken"?: string }`
- 성공: 방, self, 현재 플레이어 목록, 전체 `world_blocks`, 현재 revision, 동기화 상수
- 만원: HTTP 409 `{ code: "ROOM_FULL", active: 10, maxPlayers: 10 }`
- 잘못된 입력: HTTP 400

`POST /api/multiplayer/sync`

- 인증: Bearer 세션 토큰
- 입력: `{ protocol, seq, ackRevision, pose?, actions? }`
- `pose`는 유한한 월드 내부 좌표와 제한된 yaw/pitch만 허용한다.
- `actions`는 요청당 최대 1개이고 좌표, 동작 형상, 배치 가능 BlockId, actionId를 검증한다.
- 성공: 서버 시각, lease, 플레이어 목록, 세션별 monotonic ack high-water 이후의 최신 좌표별 편집, 승인/거절 action 목록
- 유효하지 않거나 만료된 세션: HTTP 401

## 클라이언트 구조

- `MultiplayerClient`는 참가, 토큰 저장, polling, 재시도, 입력 검증, 상태 구독을 담당한다. 모든 네트워크 예외를 내부에서 잡아 WebGL RAF 오류 경계로 전파하지 않는다.
- `GameShell`은 참가 상태를 시작 화면/HUD에 전달하고 공용 시드로 런타임을 만든다.
- `GameRuntime`은 로컬 pose를 제공하고, 원격 플레이어 및 원격 월드 편집을 적용한다.
- 원격 플레이어는 공유 geometry/material을 사용하는 단순한 오리지널 복셀 실루엣으로 렌더링한다. 최대 9명이며 개별 PointLight는 만들지 않는다.
- 원격 pose는 직전/다음 snapshot 사이를 RAF에서 보간한다. React에는 연결 상태와 인원 수만 저빈도로 전달한다.
- 원격 블록 편집은 한 batch로 적용한 뒤 dirty chunk를 중복 제거해서 queue한다.

## 제작과 자원 진행 수정

새 아이템:

- `planks`(널빤지)
- `stick`(손잡이)

손 제작:

- 통나무 1 → 널빤지 4
- 널빤지 2 → 손잡이 4
- 널빤지 4 → 작업대 1

작업대 근처 제작:

- 널빤지 3 + 손잡이 2 → 나무 곡괭이
- 돌 3 + 손잡이 2 → 돌 곡괭이
- 돌 3 + 손잡이 2 → 돌 도끼
- 호박석 1 + 널빤지 2 → 호박빛 등불

작업대 판정은 플레이어 발 위치를 중심으로 각 축 3블록 범위 안의 설치된 작업대를 검사한다. UI는 제작법마다 `손 제작` 또는 `작업대 필요`를 표시한다.

채굴 규칙:

- 돌은 나무/돌 곡괭이로 캘 때만 아이템을 드롭한다.
- 호박석 광석은 돌 곡괭이로 캘 때만 호박석을 드롭한다.
- 잘못된 도구로도 블록은 느리게 파괴되지만 자원은 지급하지 않는다.
- 호박빛 등불을 실제 설치/회수 가능한 9번 블록으로 추가한다.

인벤토리와 저장:

- 24칸 중 아무 슬롯이나 누르면 현재 선택된 1~8번 단축 슬롯과 교환한다. 수량과 내구도를 그대로 보존한다.
- 붉은열매 채집 key를 기존 v1 저장에 선택 필드로 추가해 재접속 시 되살아나지 않게 한다.
- 멀티 플레이 중 로컬 자동 저장에는 개인 상태만 남기고 공용 `edits`는 빈 배열로 저장한다.

## 렌더링과 입력 안정성

- atlas 크기/타일 수를 공통 상수로 사용하고 UV를 각 타일의 반 픽셀 안쪽으로 넣어 타일 번짐을 막는다.
- 9번째 호박빛 등불 타일을 procedural atlas에 추가한다.
- 초기 청크 queue는 플레이어 시작 청크에서 가까운 순서로 정렬한다. 원격 변경은 같은 청크를 한 번만 queue한다.
- `World.getBlock()`의 procedural 기본 블록 조회를 typed-array lazy cache로 저장해 반복 리메시 비용을 줄인다.
- `requestPointerLock()`가 반환하는 Promise를 명시적으로 catch해 포인터 잠금 거부가 unhandled rejection으로 번지지 않게 한다.
- 널빤지, 손잡이, 두 곡괭이, 도끼, 등불의 CSS swatch를 서로 구별한다.

## 오류와 검증

- API는 JSON content-type, body 크기, protocol, token, 좌표, block ID, action 개수를 검증한다.
- 연결 실패/만원/재연결은 한국어 비차단 UI로 표시한다.
- 기존 싱글플레이 테스트와 WebGL teardown 경계를 보존한다.
- 각 기능은 실패하는 단위 테스트를 먼저 작성해 RED를 확인한 뒤 구현한다.
- 최종 검증은 단위 테스트, ESLint, production build, rendered HTML 테스트, 로컬 브라우저 상호작용, 배포 URL 브라우저 검사를 포함한다.

## 제외 범위

- 공유 글룸 AI, PvP, 채팅, 음성, 빠른 실시간 전투
- 방 목록, 초대 코드, 방 생성/삭제 UI
- 외부 WebSocket/Socket.IO/PartyKit/Colyseus 서버
- 계정별 영구 인벤토리 서버 저장
