import assert from "node:assert/strict";
import test from "node:test";
import { SaveStore, SaveStoreError, type SaveDriver } from "../../app/game/persistence/SaveStore";
import { parseGameSave } from "../../app/game/persistence/saveSchema";
import { PHYSICS, PLAYER_SAFETY, WORLD } from "../../app/game/config";
import { PLAYER_WIDTH } from "../../app/game/math/collision";
import { BLOCK } from "../../app/game/types";

function validSave() {
  return {
    schemaVersion: 1,
    seed: 7,
    edits: [{ x: 1, y: 2, z: 3, block: BLOCK.STONE }],
    player: {
      position: { x: 1.5, y: 24, z: 3.5 },
      velocity: { x: 0, y: 0, z: 0 },
      health: 10,
      hunger: 10,
      selectedSlot: 0,
      inventory: [
        { item: "stone_pick", count: 1, durability: 80 },
        ...Array.from({ length: 23 }, () => null),
      ],
    },
    timeOfDay: 0.25,
    savedAt: 1,
  };
}

test("accepts schema v1 and returns a deep clone", () => {
  const input = { ...validSave(), harvestedDecorations: ["redberry:1:2:3"] };
  const parsed = parseGameSave(input);

  assert.deepEqual(parsed, input);
  assert.notEqual(parsed, input);
  assert.notEqual(parsed.edits, input.edits);
  assert.notEqual(parsed.player, input.player);
  assert.notEqual(parsed.player.position, input.player.position);
  assert.notEqual(parsed.player.inventory, input.player.inventory);
  assert.notEqual(parsed.player.inventory[0], input.player.inventory[0]);
  assert.notEqual(parsed.harvestedDecorations, input.harvestedDecorations);

  parsed.edits[0].x = 9;
  parsed.player.position.x = 9;
  const parsedTool = parsed.player.inventory[0];
  assert.ok(parsedTool);
  parsedTool.durability = 1;
  parsed.harvestedDecorations?.push("redberry:4:5:6");

  assert.equal(input.edits[0].x, 1);
  assert.equal(input.player.position.x, 1.5);
  assert.equal(input.player.inventory[0]?.durability, 80);
  assert.deepEqual(input.harvestedDecorations, ["redberry:1:2:3"]);
});

test("keeps older schema v1 saves shape-compatible when harvested keys are absent", () => {
  const parsed = parseGameSave(validSave());

  assert.equal(Object.hasOwn(parsed, "harvestedDecorations"), false);
  assert.equal(Object.hasOwn(parsed, "multiplayerLife"), false);
});

test("strictly parses and clones the optional multiplayer life marker", () => {
  const multiplayerLife = {
    playerId: "30000000-0000-4000-8000-000000000001",
    appliedLifeSeq: 7,
  };
  const parsed = parseGameSave({ ...validSave(), multiplayerLife });

  assert.deepEqual(parsed.multiplayerLife, multiplayerLife);
  assert.notEqual(parsed.multiplayerLife, multiplayerLife);
});

test("rejects malformed multiplayer life markers", () => {
  const base = validSave();
  const playerId = "30000000-0000-4000-8000-000000000001";
  const invalid = [
    null,
    { playerId, appliedLifeSeq: -1 },
    { playerId, appliedLifeSeq: 0.5 },
    { playerId: "not-a-player-id", appliedLifeSeq: 0 },
    { playerId, appliedLifeSeq: 0, unexpected: true },
    { appliedLifeSeq: 0 },
  ];

  for (const multiplayerLife of invalid) {
    assert.throws(() => parseGameSave({ ...base, multiplayerLife }));
  }
});

test("validates bounded dense harvested decoration string arrays", () => {
  const base = validSave();
  const sparse: unknown[] = [];
  sparse.length = 1;
  const oversized = Array.from({ length: 4_097 }, (_, index) => `redberry:${index}:1:1`);

  assert.throws(() => parseGameSave({ ...base, harvestedDecorations: "redberry:1:2:3" }));
  assert.throws(() => parseGameSave({ ...base, harvestedDecorations: ["redberry:1:2:3", 4] }));
  assert.throws(() => parseGameSave({ ...base, harvestedDecorations: sparse }));
  assert.throws(() => parseGameSave({ ...base, harvestedDecorations: oversized }));
});

test("rejects non-record saves, unsupported versions, and unknown fields", () => {
  assert.throws(() => parseGameSave(null));
  assert.throws(() => parseGameSave([]));
  assert.throws(() => parseGameSave({ ...validSave(), schemaVersion: 2 }));
  assert.throws(() => parseGameSave({ ...validSave(), unexpected: true }));
});

test("rejects invalid save and player numeric ranges", () => {
  const base = validSave();
  const invalid = [
    { ...base, seed: Number.POSITIVE_INFINITY },
    { ...base, seed: 1.5 },
    { ...base, savedAt: -1 },
    { ...base, timeOfDay: -0.01 },
    { ...base, timeOfDay: 1.01 },
    { ...base, player: { ...base.player, health: -0.01 } },
    { ...base, player: { ...base.player, hunger: 10.01 } },
    { ...base, player: { ...base.player, selectedSlot: 8 } },
    { ...base, player: { ...base.player, position: { ...base.player.position, x: Number.NaN } } },
    { ...base, player: { ...base.player, velocity: { ...base.player.velocity, z: Number.NEGATIVE_INFINITY } } },
  ];

  for (const candidate of invalid) assert.throws(() => parseGameSave(candidate));
});

test("accepts safe player endpoints and rejects operationally extreme vectors", () => {
  const base = validSave();
  const halfWidth = PLAYER_WIDTH / 2;
  const safeEndpoints = [
    {
      position: { x: halfWidth, y: PLAYER_SAFETY.voidY, z: halfWidth },
      velocity: {
        x: -PHYSICS.sprintSpeed,
        y: -PLAYER_SAFETY.maximumSavedVerticalSpeed,
        z: PHYSICS.sprintSpeed,
      },
    },
    {
      position: {
        x: WORLD.size - halfWidth,
        y: PLAYER_SAFETY.maximumSavedY,
        z: WORLD.size - halfWidth,
      },
      velocity: {
        x: PHYSICS.sprintSpeed,
        y: PLAYER_SAFETY.maximumSavedVerticalSpeed,
        z: -PHYSICS.sprintSpeed,
      },
    },
  ];

  for (const endpoint of safeEndpoints) {
    assert.deepEqual(
      parseGameSave({ ...base, player: { ...base.player, ...endpoint } }).player,
      { ...base.player, ...endpoint },
    );
  }

  const invalidVectors = [
    { position: { ...base.player.position, x: halfWidth - PLAYER_SAFETY.boundaryEpsilon * 2 } },
    { position: { ...base.player.position, x: WORLD.size - halfWidth + PLAYER_SAFETY.boundaryEpsilon * 2 } },
    { position: { ...base.player.position, y: PLAYER_SAFETY.voidY - PLAYER_SAFETY.boundaryEpsilon * 2 } },
    { position: { ...base.player.position, y: PLAYER_SAFETY.maximumSavedY + PLAYER_SAFETY.boundaryEpsilon * 2 } },
    { position: { ...base.player.position, x: 1e308 } },
    { velocity: { ...base.player.velocity, x: PHYSICS.sprintSpeed + PLAYER_SAFETY.boundaryEpsilon * 2 } },
    { velocity: { ...base.player.velocity, y: PLAYER_SAFETY.maximumSavedVerticalSpeed + PLAYER_SAFETY.boundaryEpsilon * 2 } },
    { velocity: { ...base.player.velocity, z: -1e308 } },
  ];
  for (const playerOverride of invalidVectors) {
    assert.throws(() => parseGameSave({
      ...base,
      player: { ...base.player, ...playerOverride },
    }));
  }
});

test("rejects fractional coordinates and unknown block IDs", () => {
  const base = validSave();
  assert.throws(() => parseGameSave({ ...base, edits: [{ x: 1.5, y: 2, z: 3, block: BLOCK.STONE }] }));
  assert.throws(() => parseGameSave({ ...base, edits: [{ x: 1, y: 2, z: 3, block: 99 }] }));
});

test("accepts edit coordinates only inside the fixed world bounds", () => {
  const base = validSave();
  assert.deepEqual(
    parseGameSave({ ...base, edits: [{ x: 0, y: 0, z: 0, block: BLOCK.AIR }] }).edits,
    [{ x: 0, y: 0, z: 0, block: BLOCK.AIR }],
  );
  assert.deepEqual(
    parseGameSave({ ...base, edits: [{ x: 95, y: 47, z: 95, block: BLOCK.STONE }] }).edits,
    [{ x: 95, y: 47, z: 95, block: BLOCK.STONE }],
  );
  assert.deepEqual(
    parseGameSave({ ...base, edits: [{ x: 2, y: 3, z: 4, block: BLOCK.AMBER_LAMP }] }).edits,
    [{ x: 2, y: 3, z: 4, block: BLOCK.AMBER_LAMP }],
  );

  const invalidEdits = [
    { x: -1, y: 0, z: 0, block: BLOCK.STONE },
    { x: 96, y: 0, z: 0, block: BLOCK.STONE },
    { x: 0, y: 0, z: 96, block: BLOCK.STONE },
    { x: 0, y: 48, z: 0, block: BLOCK.STONE },
  ];
  for (const edit of invalidEdits) assert.throws(() => parseGameSave({ ...base, edits: [edit] }));
});

test("requires exactly 24 valid inventory slots", () => {
  const base = validSave();
  const inventory = base.player.inventory;
  const invalidInventories = [
    "broken",
    inventory.slice(0, 23),
    [...inventory, null],
    [{ item: "unknown", count: 1 }, ...inventory.slice(1)],
    [{ item: "stone", count: 0 }, ...inventory.slice(1)],
    [{ item: "stone", count: 65 }, ...inventory.slice(1)],
    [{ item: "stone_pick", count: 2, durability: 80 }, ...inventory.slice(1)],
    [{ item: "stone_pick", count: 1, durability: 0 }, ...inventory.slice(1)],
  ];

  for (const candidate of invalidInventories) {
    assert.throws(() => parseGameSave({ ...base, player: { ...base.player, inventory: candidate } }));
  }
});

test("accepts planks and sticks as stackable save inventory items", () => {
  const base = validSave();
  const inventory = Array.from({ length: 24 }, () => null) as Array<null | { item: string; count: number }>;
  inventory[0] = { item: "planks", count: 64 };
  inventory[23] = { item: "stick", count: 4 };

  const parsed = parseGameSave({ ...base, player: { ...base.player, inventory } });

  assert.deepEqual(parsed.player.inventory[0], { item: "planks", count: 64 });
  assert.deepEqual(parsed.player.inventory[23], { item: "stick", count: 4 });
});

test("rejects sparse edit and inventory arrays", () => {
  const base = validSave();
  const sparseEdits: unknown[] = [];
  sparseEdits.length = 1;
  const sparseInventory: unknown[] = [];
  sparseInventory.length = 24;
  sparseInventory[0] = { item: "stone", count: 1 };

  assert.throws(() => parseGameSave({ ...base, edits: sparseEdits }));
  assert.throws(() => parseGameSave({ ...base, player: { ...base.player, inventory: sparseInventory } }));
});

class MemorySaveDriver implements SaveDriver {
  readonly values = new Map<string, unknown>();
  readonly writes: string[] = [];
  readonly deletes: string[] = [];
  readonly quarantines: Array<{ activeKey: string; corruptKey: string; raw: unknown }> = [];
  writeError: unknown;

  async read(key: string): Promise<{ found: false } | { found: true; value: unknown }> {
    return this.values.has(key)
      ? { found: true, value: this.values.get(key) }
      : { found: false };
  }

  async write(key: string, value: unknown): Promise<void> {
    if (this.writeError !== undefined) throw this.writeError;
    this.writes.push(key);
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    this.values.delete(key);
  }

  async quarantine(activeKey: string, corruptKey: string, raw: unknown): Promise<void> {
    this.quarantines.push({ activeKey, corruptKey, raw });
    this.values.set(corruptKey, raw);
    this.values.delete(activeKey);
  }
}

test("clears only the active save and preserves quarantined data", async () => {
  const driver = new MemorySaveDriver();
  driver.values.set("active", validSave());
  driver.values.set("corrupt-1700000000123", { broken: true });
  const store = new SaveStore(driver);

  await store.clearActive();

  assert.deepEqual(driver.deletes, ["active"]);
  assert.equal(driver.values.has("active"), false);
  assert.deepEqual(driver.values.get("corrupt-1700000000123"), { broken: true });
});

test("saves and loads the active V1 save", async () => {
  const driver = new MemorySaveDriver();
  const store = new SaveStore(driver);
  const save = parseGameSave(validSave());

  assert.deepEqual(await store.load(), { save: null, recoveredFromCorruption: false });
  await store.save(save);
  assert.deepEqual(driver.writes, ["active"]);

  const result = await store.load();
  assert.deepEqual(result, { save, recoveredFromCorruption: false });
  assert.notEqual(result.save, driver.values.get("active"));
});

test("quarantines a corrupt active save under a timestamped key", async () => {
  const driver = new MemorySaveDriver();
  const raw = { ...validSave(), player: { ...validSave().player, inventory: "broken" } };
  driver.values.set("active", raw);
  const store = new SaveStore(driver, () => 1_700_000_000_123);

  assert.deepEqual(await store.load(), { save: null, recoveredFromCorruption: true });
  assert.equal(driver.values.has("active"), false);
  assert.equal(driver.values.get("corrupt-1700000000123"), raw);
  assert.deepEqual(driver.quarantines, [{
    activeKey: "active",
    corruptKey: "corrupt-1700000000123",
    raw,
  }]);
});

test("quarantines an active save with extreme player coordinates", async () => {
  const driver = new MemorySaveDriver();
  const raw = validSave();
  raw.player.position.x = 1e308;
  driver.values.set("active", raw);
  const store = new SaveStore(driver, () => 1_700_000_000_789);

  assert.deepEqual(await store.load(), { save: null, recoveredFromCorruption: true });
  assert.equal(driver.values.has("active"), false);
  assert.equal(driver.values.get("corrupt-1700000000789"), raw);
});

test("quarantines a present active key whose value is undefined", async () => {
  const driver = new MemorySaveDriver();
  driver.values.set("active", undefined);
  const store = new SaveStore(driver, () => 1_700_000_000_456);

  assert.deepEqual(await store.load(), { save: null, recoveredFromCorruption: true });
  assert.equal(driver.values.has("active"), false);
  assert.equal(driver.values.has("corrupt-1700000000456"), true);
  assert.equal(driver.values.get("corrupt-1700000000456"), undefined);
});

test("maps quota failures to the storage-full save error", async () => {
  const driver = new MemorySaveDriver();
  const quotaError = new DOMException("quota reached", "QuotaExceededError");
  driver.writeError = quotaError;
  const store = new SaveStore(driver);

  await assert.rejects(
    () => store.save(parseGameSave(validSave())),
    (error: unknown) => {
      assert.ok(error instanceof SaveStoreError);
      assert.equal(error.code, "storage-full");
      assert.equal(error.cause, quotaError);
      return true;
    },
  );
});

test("preserves non-quota save failures", async () => {
  const driver = new MemorySaveDriver();
  const failure = new Error("database unavailable");
  driver.writeError = failure;
  const store = new SaveStore(driver);

  await assert.rejects(
    () => store.save(parseGameSave(validSave())),
    (error: unknown) => error === failure,
  );
});
