# MOSS & STONE 전투·캐릭터 업데이트 설계

## 구현 후 보안·동기화 보완

독립 검토에서 재현된 전투 우회를 반영해 최종 구현은 아래 불변식을 추가한다.

- D1의 `combat_pose_trusted`가 서버 전투 좌표의 신뢰 여부를 보관한다. 새 슬롯의 임의 첫 좌표는 화면 표시만 허용하고 PvP는 끄며, 월드 시드로 계산한 정확한 시작 지점만 신뢰 전환을 만든다.
- 좌표, 상태 순번, PvP 동의, 신뢰 전환은 사전 조회한 `(state_seq, combat_pose_trusted)`를 조건으로 한 원자적 갱신이다. 동시에 도착한 정상 시작 좌표와 임의 좌표가 서로의 결과를 합칠 수 없다.
- 수평 이동은 달리기 속도, 상승은 점프의 탄도 정점, 하강은 서버가 보관한 직전 수직 운동 상태를 기준으로 검증한다. 포즈가 없는 lease 갱신은 운동 시간을 늘리지 않는다.
- 공격자는 pitch를 포함한 3D 캡슐, 원점·끝점을 포함한 복셀 DDA 시야, 3D 사거리, 750ms 쿨다운을 통과해야 한다. 광선 위의 가장 가까운 유효 플레이어만 맞으며 같은 거리에서는 플레이어 ID로 결정한다.
- PvP에 동의한 원격 탐험가는 화면 렌더와 공격 선택 모두 최신 서버 포즈를 사용한다. 비전투 탐험가는 기존 보간을 유지한다.
- 클라이언트는 서버의 `combatReady`를 엄격히 읽는다. 기존 저장 위치 때문에 준비되지 않은 사용자는 체력·인벤토리를 유지한 채 시작 지점으로 이동한 뒤, 다음 요청에서 별도로 결투에 동의한다.
- 전투 이벤트 ACK는 그 대상에게 실제 전달된 최고 revision을 넘을 수 없다. 다만 체력·사망·부활은 현재 로컬 생존 시스템이 처리하므로 수정된 클라이언트 전체를 막는 경쟁용 안티치트는 범위 밖이다.

## 목표

기존 Sites 전용 10인 공용 방에 합의형 PvP를 추가하고, 밤 몬스터가 실제 지형을 따라 플레이어를 추적·공격하도록 고친다. 다른 플레이어와 몬스터는 MOSS & STONE 고유의 저폴리 모델과 읽기 쉬운 전투 애니메이션으로 표현한다. 기존 공개 URL, D1 공용 월드, 개인 인벤토리·체력·사망·부활 흐름은 유지한다.

사용자는 이 후속 작업에서 추가 질문 없이 가장 좋은 방향으로 계속 진행하라고 명시했다. 따라서 아래 선택은 별도의 승인 대기 없이 구현 승인된 설계로 취급한다.

## 현재 문제의 원인

- 몬스터는 14~24블록 밖에서 생성되어 첫 접촉까지 최소 약 7초가 걸린다.
- 이동은 현재 높이에서 X/Z 셀만 검사한다. 다음 지형이 한 칸 높으면 막히고, 낮아지면 공중에 남아 플레이어와의 3차원 접촉 거리를 충족하지 못한다.
- 공격은 0.9블록 접촉 즉시 피해만 주므로 예고·공격 동작·명확한 피격 피드백이 없다.
- 원격 플레이어는 머리와 몸통 두 상자뿐이며 보행, 공격, 피격, 결투 준비 상태를 표현하지 않는다.
- 현재 멀티플레이 프로토콜은 pose와 블록 이벤트만 공유하며 플레이어 간 전투 이벤트가 없다.

## 조사와 라이브러리 결정

검토한 대안은 다음과 같다.

1. `yuka`는 상태 기반 AI, steering, navmesh를 제공하는 MIT 라이브러리다. npm 0.7.8은 약 1MB unpacked이고 레지스트리 최종 수정 시점이 2022년이라, 최대 네 몬스터의 간단한 상태 머신을 위해 추가하기에는 범위와 유지보수 위험이 크다.
2. `three-pathfinding` 1.3.0은 MIT이며 navmesh 경로 탐색에 적합하지만, 공식 설명대로 Blender/Recast 등에서 미리 만든 정적 navmesh가 필요하다. 플레이 중 블록을 놓고 부수는 procedural voxel 월드에는 navmesh 재생성 비용과 복잡성이 맞지 않는다.
3. 이미 설치된 Three.js의 `Group`, `Object3D`, 공유 geometry/material은 계층형 캐릭터와 관절 애니메이션에 충분하다.

결론은 새 런타임 의존성을 추가하지 않는 것이다. 몬스터 수가 최대 네 마리이고 월드의 지표면 조회 API가 이미 있으므로, 작은 명시적 상태 머신과 1블록 step-up/step-down 해석기를 직접 구현한다. 모델은 기존 Three.js primitive와 공유 자원을 조합한다.

참고 자료:

- Three.js `Group`: https://threejs.org/docs/pages/Group.html
- Three.js `Object3D`: https://threejs.org/docs/pages/Object3D.html
- Yuka: https://github.com/Mugen87/yuka
- three-pathfinding: https://github.com/donmccurdy/three-pathfinding
- Cloudflare D1 prepared statements/batch: https://developers.cloudflare.com/d1/worker-api/d1-database/#batch

## 접근법 비교

### A. 전투를 전부 클라이언트에서 처리

구현은 가장 작고 반응도 빠르지만 공격 거리 조작, 같은 이벤트의 중복 적용, 재접속 시 재적용을 막기 어렵다. 공용 URL에서 쓰기에는 약하다.

### B. D1 검증 이벤트 + 로컬 생존 상태 (선택)

D1이 양쪽 결투 동의, 활성 lease, 거리, 시야 방향, 공격 쿨다운과 action id를 검증한다. 검증된 피해 이벤트만 대상에게 전달하고, 대상은 기존 `SurvivalSystem`에 정확히 한 번 적용한다. 현재 HTTP polling 구조를 보존하면서 우발 공격과 명백한 조작을 막고, 공격 직후에만 즉시 sync를 요청해 지연을 줄일 수 있다.

이 방식은 경쟁 게임 수준의 치트 방지는 아니다. 브라우저 소유자가 자신의 클라이언트를 변조하면 피해 적용을 무시할 수 있다. 하지만 친구 10명이 쓰는 Sites 단일 방에는 비용·지연·복잡성 균형이 가장 좋다.

### C. 체력·몬스터를 모두 서버 권위 상태로 이전

가장 강한 일관성을 제공하지만 1.25초 HTTP polling에서 이동·공격 반응이 둔해지고, 모든 몬스터 tick과 체력 변화를 D1에 쓰면 부하가 급증한다. 별도 실시간 서버 없이 Sites 안에서 끝내려는 요구와 맞지 않는다.

## PvP 경험

- 기본값은 `결투 OFF`다. 키보드 `P` 또는 HUD/터치 버튼으로 전환한다.
- 공격자와 대상이 모두 `결투 ON`이고 온라인 lease가 유효할 때만 공격 후보가 된다.
- 왼쪽 클릭/공격 버튼의 광선에 가장 가까운 결투 플레이어가 있고, 그 앞을 더 가까운 블록이 가리지 않을 때 PvP 공격을 보낸다. 그렇지 않으면 기존 채굴·몬스터 공격을 수행한다.
- 서버 검증은 최대 3.2블록, 전방 시야 원뿔, 750ms 쿨다운, 자기 자신이 아닌 활성 대상을 요구한다.
- 한 번의 타격은 체력 2를 깎는다. 장비를 신뢰해야 하는 가변 피해는 이번 범위에서 제외한다.
- 공격을 큐에 넣으면 현재 sync가 끝난 직후 즉시 한 번 더 sync한다. 일반 pose polling은 1.25초를 유지한다.
- 로컬의 결투 희망 상태와 대기 중 공격은 서버 응답보다 먼저 바뀔 수 있으므로 별도 상태로 보존한다. 진행 중 요청의 오래된 응답은 새 토글을 덮어쓰지 않으며, 후속 0ms sync 예약도 잃지 않는다.
- 공격자는 즉시 휘두름과 조준점 히트 마커를 보고, 서버 거절 시 짧은 빗나감 피드백을 받는다.
- 대상은 revision 순서의 피해 이벤트를 기존 체력에 한 번만 적용한다. 서버가 서로 다른 revision으로 승인한 피해는 같은 polling 응답에 모여도 모두 적용되도록 로컬 몬스터용 650ms 무적시간을 우회하는 권위 피해 경로를 쓴다. 체력이 0이면 이후 revision은 ack만 하고, 기존 사망/부활 화면의 원인을 `결투`로 표시한다.
- 다른 탐험가 모델 발밑에는 `결투 ON`일 때만 얇은 호박색 링을 표시한다.

## 멀티플레이 계약과 D1 모델

프로토콜은 호환되지 않는 필드가 추가되므로 `2`로 올린다.

`room_slots` 추가 필드:

- `pvp_enabled INTEGER NOT NULL DEFAULT 0`
- `combat_ack_revision INTEGER NOT NULL DEFAULT 0`
- `last_attack_at_ms INTEGER NOT NULL DEFAULT 0`
- `last_attack_action_id TEXT`
- `attack_seq INTEGER NOT NULL DEFAULT 0`
- `hurt_seq INTEGER NOT NULL DEFAULT 0`

`combat_events`:

- `revision INTEGER PRIMARY KEY AUTOINCREMENT`
- `action_id TEXT NOT NULL UNIQUE`
- `room_id TEXT NOT NULL`
- `attacker_player_id TEXT NOT NULL`
- `target_player_id TEXT NOT NULL`
- `damage INTEGER NOT NULL CHECK(damage = 2)`
- `created_at_ms INTEGER NOT NULL`
- 대상·revision 및 room·created_at 인덱스

sync 요청 추가 필드:

- `combatAckRevision`
- `pvpEnabled`
- 최대 한 개의 `combatActions: [{ actionId, targetPlayerId, attackSeq }]`. `attackSeq`는 인증된 공격자별로 1씩 증가하며 재시도 시 같은 값을 유지한다.

sync 응답 추가 필드:

- 각 `RemotePlayer`의 `pvpEnabled`, `attackSeq`, `hurtSeq`
- 자신을 대상으로 한 `combatEvents`
- `acceptedCombatActionIds`
- 사유가 `NOT_READY | OUT_OF_RANGE | NOT_AIMED | COOLDOWN | TARGET_GONE`인 `rejectedCombatActions`

클라이언트는 protocol 2 응답의 플레이어 전투 메타데이터, 이벤트, 승인·거절 배열과 중첩 key를 strict하게 검증한 뒤에만 상태를 바꾼다. `MultiplayerSnapshot.pvpEnabled`는 서버의 지연된 self row가 아니라 로컬 희망 상태를 반영해 UI 구독을 즉시 갱신한다. 전투 ack는 런타임 adapter가 이벤트 적용에 성공해 돌려준 revision까지만 전진한다.

처리 순서:

1. 인증, body 크기, strict key, UUID/플레이어 id/정수 범위를 검증한다.
2. pose와 결투 상태를 같은 `state_seq` 순서로 갱신하고, world revision ack와 combat revision ack를 단조 증가로 갱신한다. 오래된 sync는 최신 결투 동의를 되돌릴 수 없다.
3. 공격이 있으면 갱신된 공격자와 대상 row를 읽어 활성 상태·거리·방향을 계산한다.
4. `attackSeq === stored attack_seq + 1`인 새 공격만 조건부 쿨다운 claim과 이벤트 insert를 D1 batch로 실행한다. 같은 공격자의 같은 `attackSeq`와 action id 재시도만 멱등 성공하며, 과거·건너뛴 sequence와 다른 소유자의 action id 충돌은 거절한다.
5. `combat_events` insert의 D1 trigger가 같은 트랜잭션에서 대상 `hurt_seq`를 정확히 한 번 증가시킨다. 이벤트 insert가 충돌로 생략되면 trigger도 실행되지 않는다.
6. 대상에게 아직 ack되지 않은 이벤트만 revision 순으로 돌려준다.
7. 전투 이벤트는 5분 뒤 정리한다. 삭제 뒤에도 공격자별 `attack_seq` high-water mark가 남아 같은 공격을 다시 피해로 만들지 못한다.

## 몬스터 AI와 전투

Gloam은 최대 네 마리와 야간 전용이라는 기존 한계를 유지하되 다음 상태를 가진다.

- `roam`: 플레이어가 18블록 안에 없으면 짧게 배회한다.
- `chase`: 플레이어를 향해 초당 2.2블록으로 접근한다.
- `windup`: 1.65블록 안에서 0.45초 동안 몸을 웅크리고 눈빛을 밝힌다.
- `recover`: 타격 후 0.9초 동안 다시 공격하지 않는다.
- `stagger`: 플레이어에게 맞으면 0.18초 멈추고 뒤로 밀린다.

이동 후보마다 현재 지표면, 한 칸 위, 한 칸 아래 순으로 두 칸 높이의 빈 공간과 발밑 solid를 검사한다. 따라서 한 블록 단차는 오르내리되 두 블록 벽, 닫힌 공간, 월드 경계는 통과하지 않는다. 직접 경로가 막히면 X/Z 축 분리와 좌우 우회 후보를 순서대로 시도한다. 네 마리 제한에서는 전역 A* 없이도 매 tick 비용이 작고, 블록 수정에 즉시 반응한다.

공격은 windup이 끝날 때 대상이 1.85블록 이내면 피해 1을 준다. 범위를 벗어나면 빗나가고 다시 추적한다. snapshot은 `state`, `yaw`, `animationPhase`, `health`, `flash`를 제공해 로직과 렌더링을 분리한다.

## 캐릭터와 몬스터 모델

`ExplorerModel`은 머리, 몸통, 상·하 팔, 상·하 다리, 배낭, 작은 가슴 램프를 계층형 Group으로 만든다. 슬롯별 의상 색은 유지하되 피부·장갑·가방·램프 재질을 분리한다. 팔과 다리는 보행 속도에 따라 반대 위상으로 흔들리고, 머리는 pitch를 따르며, `attackSeq` 변화에는 오른팔 휘두름, `hurtSeq` 변화에는 짧은 뒤로 젖힘과 발광을 적용한다. geometry는 모델 전체에서 공유하고 슬롯별 재질만 캐시한다.

`GloamModel`은 faceted 몸체, 밝은 단일 눈, 두 발톱과 세 촉수로 구성한다. 추적 중에는 앞쪽으로 기울고, windup에는 수축, 공격 순간에는 팽창·발톱 전개, stagger에는 흔들림을 적용한다. PointLight는 몬스터마다 만들지 않고 emissive 재질로 빛을 표현해 최대 광원 수를 늘리지 않는다.

혼자 플레이해도 모델링 개선이 보이도록 카메라 아래에 작은 장갑 낀 손과 현재 선택 아이템의 단순 실루엣을 표시한다. 공격·채굴 때 손이 내려갔다 돌아오는 1인칭 애니메이션을 넣는다.
현재 선택 아이템이 실제로 바뀔 때만 1인칭 실루엣 mesh를 다시 만들고, 매 frame 재생성을 피한다.

## UI와 피드백

- HUD에 `결투 OFF/ON · P` 버튼과 양쪽 동의가 필요하다는 짧은 도움말을 추가한다.
- 조준점은 공격 가능한 Gloam/결투 플레이어 위에서 색이 바뀐다.
- 서버 승인 타격은 짧은 X형 히트 마커, 피격은 화면 가장자리 펄스와 기존 hurt 사운드를 사용한다.
- 몬스터 windup은 눈·몸 색과 자세로 최소 0.45초 미리 보인다.
- 네트워크 재연결 중에는 결투 공격을 보내지 않고 기존 로컬 생존 게임은 계속한다.
- 결투 토글은 버튼과 키 모두 제공하며 `aria-pressed`와 명확한 상태 텍스트를 쓴다.
- 런타임은 `CombatFeedback { target, hitPulse, missPulse, hurtPulse }`를 소유한다. `target`은 `none | gloam | pvp`이며 대상 종류가 바뀌거나 pulse counter가 증가할 때만 외부 snapshot을 갱신해 React를 매 WebGL frame 다시 그리지 않는다.
- PvP ray는 높이 1.8, 반지름 0.42인 세로 capsule을 사용한다. 더 가까운 블록·Gloam·장식 또는 같은 거리의 가림 물체가 있으면 원격 플레이어를 선택하지 않는다.

## 오류·보안·자원 경계

- 네트워크 예외는 WebGL 루프 밖에서 처리하고 재연결 상태로 흡수한다.
- 서버는 클라이언트가 보낸 피해량, 위치, 색상, 이름을 신뢰하지 않는다.
- body 크기 제한, strict JSON keys, bearer token hash, 활성 lease, action UUID와 공격자별 단조 `attackSeq` 멱등성 규칙을 유지한다.
- 결투 공격은 클릭 시에만 발생하고 서버 쿨다운이 있으므로 일반 pose sync보다 D1 쓰기를 폭증시키지 않는다.
- 전투 이벤트 TTL과 대상별 ack로 테이블 증가와 재전송을 제한하고, TTL 이후 replay 방지는 bounded slot high-water mark가 담당한다.
- 캐릭터 9명과 Gloam 4마리의 geometry/material을 공유하고 개별 PointLight를 만들지 않는다.
- MOSS & STONE 고유 이름, 비율, 색, 모델을 사용하며 Minecraft 스킨·텍스처·소리·코드를 사용하지 않는다.

## 테스트와 완료 조건

### RED 단위/통합 테스트

- 경사·하강·벽·막다른 길에서 Gloam의 surface-aware 이동
- 상태 전이, 공격 예고, 범위 이탈 빗나감, 쿨다운, stagger, 실제 피해
- PvP 계약 strict parsing, protocol 2, 잘못된 combat ack/action/attack sequence 거절
- D1 양쪽 opt-in, stale sync 동의 순서, 정확한 경계 거리, 시야, 쿨다운, 비활성·자기·없는 대상, action 재시도 소유권, TTL 뒤 replay, atomic hurt trigger, ack 단조성과 다중 이벤트 순서
- 클라이언트 즉시 sync 예약, 중복 이벤트 방지, 재연결 시 queue 보존
- 런타임 PvP 피해가 기존 체력·사망·부활·효과에 연결되는지 확인
- 캐릭터 공유 자원, 9명 상한, 보행/공격/피격 애니메이션, dispose
- Gloam model 상태 애니메이션과 dispose
- HUD 결투 버튼과 접근성 상태

### 전체 검증

- 전체 game test, rendered HTML test, ESLint, production build, `git diff --check`
- 브라우저에서 단일 플레이어 야간 몬스터 공격과 시각 피드백 확인
- 두 세션으로 결투 OFF 거절, 양쪽 ON 승인, 피해·사망 흐름, 2/10 표시 확인
- console error, unhandled rejection, WebGL 자원 누수 확인
- 독립 리뷰에서 Critical/Important 문제 없음
- 기존 Sites 프로젝트에 새 버전을 저장·공개 배포하고 같은 URL에서 최종 확인

## 이번 범위에서 제외

- 치트 방지 경쟁전·랭크·킬 통계
- 몬스터의 전역 서버 권위 동기화
- 외부 WebSocket/Socket.IO/Colyseus 서버
- 정적 navmesh 또는 glTF 캐릭터 asset 파이프라인
- 원거리 무기, 방어구, 가변 무기 피해
