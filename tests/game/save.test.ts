import assert from "node:assert/strict";
import test from "node:test";
import { SaveStore, SaveStoreError, type SaveDriver } from "../../app/game/persistence/SaveStore";
import { parseGameSave } from "../../app/game/persistence/saveSchema";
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
  const input = validSave();
  const parsed = parseGameSave(input);

  assert.deepEqual(parsed, input);
  assert.notEqual(parsed, input);
  assert.notEqual(parsed.edits, input.edits);
  assert.notEqual(parsed.player, input.player);
  assert.notEqual(parsed.player.position, input.player.position);
  assert.notEqual(parsed.player.inventory, input.player.inventory);
  assert.notEqual(parsed.player.inventory[0], input.player.inventory[0]);

  parsed.edits[0].x = 9;
  parsed.player.position.x = 9;
  const parsedTool = parsed.player.inventory[0];
  assert.ok(parsedTool);
  parsedTool.durability = 1;

  assert.equal(input.edits[0].x, 1);
  assert.equal(input.player.position.x, 1.5);
  assert.equal(input.player.inventory[0]?.durability, 80);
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

test("rejects fractional coordinates and unknown block IDs", () => {
  const base = validSave();
  assert.throws(() => parseGameSave({ ...base, edits: [{ x: 1.5, y: 2, z: 3, block: BLOCK.STONE }] }));
  assert.throws(() => parseGameSave({ ...base, edits: [{ x: 1, y: 2, z: 3, block: 99 }] }));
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

class MemorySaveDriver implements SaveDriver {
  readonly values = new Map<string, unknown>();
  readonly writes: string[] = [];
  readonly quarantines: Array<{ activeKey: string; corruptKey: string; raw: unknown }> = [];
  writeError: unknown;

  async read(key: string): Promise<unknown | undefined> {
    return this.values.get(key);
  }

  async write(key: string, value: unknown): Promise<void> {
    if (this.writeError !== undefined) throw this.writeError;
    this.writes.push(key);
    this.values.set(key, value);
  }

  async quarantine(activeKey: string, corruptKey: string, raw: unknown): Promise<void> {
    this.quarantines.push({ activeKey, corruptKey, raw });
    this.values.set(corruptKey, raw);
    this.values.delete(activeKey);
  }
}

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
