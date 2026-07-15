import { PHYSICS, PLAYER_SAFETY, SURVIVAL, WORLD } from "../config";
import { PLAYER_WIDTH } from "../math/collision";
import { BLOCK, type BlockId, type InventorySlot, type ItemId, type PlayerState, type Vec3 } from "../types";
import type { WorldEdit } from "../world/World";

const INVENTORY_SIZE = 24;
const HOTBAR_SIZE = 8;
const MAX_STACK_SIZE = 64;
const MAX_TOOL_DURABILITY = 100;
const MAX_HARVESTED_DECORATIONS = 4_096;
const MAX_DECORATION_KEY_LENGTH = 128;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const BLOCK_IDS: ReadonlySet<number> = new Set(Object.values(BLOCK));
const ITEM_IDS: ReadonlySet<ItemId> = new Set([
  "grass",
  "dirt",
  "stone",
  "log",
  "planks",
  "stick",
  "leaves",
  "amber",
  "sand",
  "workbench",
  "wood_pick",
  "stone_pick",
  "stone_axe",
  "amber_lamp",
  "redberry",
]);
const TOOL_IDS: ReadonlySet<ItemId> = new Set(["wood_pick", "stone_pick", "stone_axe"]);

type UnknownRecord = Record<string, unknown>;

export type MultiplayerLifeSave = {
  playerId: string;
  appliedLifeSeq: number;
};

export type GameSaveV1 = {
  schemaVersion: 1;
  seed: number;
  edits: WorldEdit[];
  player: PlayerState;
  timeOfDay: number;
  savedAt: number;
  harvestedDecorations?: string[];
  multiplayerLife?: MultiplayerLifeSave;
};

function invalid(path: string, expectation: string): never {
  throw new TypeError(`Invalid game save at ${path}: expected ${expectation}`);
}

function record(
  value: unknown,
  path: string,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): UnknownRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(path, "an object");

  const candidate = value as UnknownRecord;
  const keys = Object.keys(candidate);
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  if (keys.some((key) => !allowed.has(key))) invalid(path, `only fields ${[...allowed].join(", ")}`);
  if (requiredKeys.some((key) => !Object.hasOwn(candidate, key))) {
    invalid(path, `fields ${requiredKeys.join(", ")}`);
  }
  return candidate;
}

function finiteNumber(value: unknown, path: string, minimum = -Infinity, maximum = Infinity): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    invalid(path, `a finite number from ${minimum} to ${maximum}`);
  }
  return value;
}

function safeInteger(value: unknown, path: string, minimum = Number.MIN_SAFE_INTEGER, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    invalid(path, `an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function parsePosition(value: unknown, path: string): Vec3 {
  const candidate = record(value, path, ["x", "y", "z"]);
  const halfWidth = PLAYER_WIDTH / 2;
  return {
    x: finiteNumber(candidate.x, `${path}.x`, halfWidth, WORLD.size - halfWidth),
    y: finiteNumber(candidate.y, `${path}.y`, PLAYER_SAFETY.voidY, PLAYER_SAFETY.maximumSavedY),
    z: finiteNumber(candidate.z, `${path}.z`, halfWidth, WORLD.size - halfWidth),
  };
}

function parseVelocity(value: unknown, path: string): Vec3 {
  const candidate = record(value, path, ["x", "y", "z"]);
  return {
    x: finiteNumber(candidate.x, `${path}.x`, -PHYSICS.sprintSpeed, PHYSICS.sprintSpeed),
    y: finiteNumber(
      candidate.y,
      `${path}.y`,
      -PLAYER_SAFETY.maximumSavedVerticalSpeed,
      PLAYER_SAFETY.maximumSavedVerticalSpeed,
    ),
    z: finiteNumber(candidate.z, `${path}.z`, -PHYSICS.sprintSpeed, PHYSICS.sprintSpeed),
  };
}

function parseBlockId(value: unknown, path: string): BlockId {
  if (typeof value !== "number" || !Number.isInteger(value) || !BLOCK_IDS.has(value)) {
    invalid(path, "a known block ID");
  }
  return value as BlockId;
}

function parseWorldEdit(value: unknown, index: number): WorldEdit {
  const path = `save.edits[${index}]`;
  const candidate = record(value, path, ["x", "y", "z", "block"]);
  return {
    x: safeInteger(candidate.x, `${path}.x`, 0, WORLD.size - 1),
    y: safeInteger(candidate.y, `${path}.y`, 0, WORLD.height - 1),
    z: safeInteger(candidate.z, `${path}.z`, 0, WORLD.size - 1),
    block: parseBlockId(candidate.block, `${path}.block`),
  };
}

function parseItemId(value: unknown, path: string): ItemId {
  if (typeof value !== "string" || !ITEM_IDS.has(value as ItemId)) invalid(path, "a known item ID");
  return value as ItemId;
}

function parseInventorySlot(value: unknown, index: number): InventorySlot {
  if (value === null) return null;

  const path = `save.player.inventory[${index}]`;
  const candidate = record(value, path, ["item", "count"], ["durability"]);
  const item = parseItemId(candidate.item, `${path}.item`);
  const count = safeInteger(candidate.count, `${path}.count`, 1, MAX_STACK_SIZE);
  const isTool = TOOL_IDS.has(item);
  if (isTool && count !== 1) invalid(`${path}.count`, "1 for a tool");

  if (!Object.hasOwn(candidate, "durability")) return { item, count };
  if (!isTool) invalid(`${path}.durability`, "a field used only by tools");
  const durability = finiteNumber(candidate.durability, `${path}.durability`, Number.MIN_VALUE, MAX_TOOL_DURABILITY);
  return { item, count, durability };
}

function parsePlayer(value: unknown): PlayerState {
  const path = "save.player";
  const candidate = record(value, path, [
    "position",
    "velocity",
    "health",
    "hunger",
    "selectedSlot",
    "inventory",
  ]);
  if (!Array.isArray(candidate.inventory) || candidate.inventory.length !== INVENTORY_SIZE) {
    invalid(`${path}.inventory`, `an array of exactly ${INVENTORY_SIZE} slots`);
  }
  const inventory: InventorySlot[] = [];
  for (let index = 0; index < INVENTORY_SIZE; index += 1) {
    if (!Object.hasOwn(candidate.inventory, index)) invalid(`${path}.inventory[${index}]`, "a defined slot");
    inventory.push(parseInventorySlot(candidate.inventory[index], index));
  }

  return {
    position: parsePosition(candidate.position, `${path}.position`),
    velocity: parseVelocity(candidate.velocity, `${path}.velocity`),
    health: finiteNumber(candidate.health, `${path}.health`, 0, SURVIVAL.maxHealth),
    hunger: finiteNumber(candidate.hunger, `${path}.hunger`, 0, SURVIVAL.maxHunger),
    selectedSlot: safeInteger(candidate.selectedSlot, `${path}.selectedSlot`, 0, HOTBAR_SIZE - 1),
    inventory,
  };
}

function parseHarvestedDecorations(value: unknown): string[] {
  const path = "save.harvestedDecorations";
  if (!Array.isArray(value) || value.length > MAX_HARVESTED_DECORATIONS) {
    invalid(path, `an array of at most ${MAX_HARVESTED_DECORATIONS} strings`);
  }

  const keys: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) invalid(`${path}[${index}]`, "a defined string");
    const key = value[index];
    if (typeof key !== "string" || key.length === 0 || key.length > MAX_DECORATION_KEY_LENGTH) {
      invalid(`${path}[${index}]`, `a string from 1 to ${MAX_DECORATION_KEY_LENGTH} characters`);
    }
    keys.push(key);
  }
  return keys;
}

function parseMultiplayerLife(value: unknown): MultiplayerLifeSave {
  const path = "save.multiplayerLife";
  const candidate = record(value, path, ["playerId", "appliedLifeSeq"]);
  if (typeof candidate.playerId !== "string" || !UUID_PATTERN.test(candidate.playerId)) {
    invalid(`${path}.playerId`, "a UUID player ID");
  }
  return {
    playerId: candidate.playerId,
    appliedLifeSeq: safeInteger(candidate.appliedLifeSeq, `${path}.appliedLifeSeq`, 0),
  };
}

export function parseGameSave(input: unknown): GameSaveV1 {
  const candidate = record(input, "save", [
    "schemaVersion",
    "seed",
    "edits",
    "player",
    "timeOfDay",
    "savedAt",
  ], ["harvestedDecorations", "multiplayerLife"]);
  if (candidate.schemaVersion !== 1) invalid("save.schemaVersion", "1");
  if (!Array.isArray(candidate.edits)) invalid("save.edits", "an array");
  const edits: WorldEdit[] = [];
  for (let index = 0; index < candidate.edits.length; index += 1) {
    if (!Object.hasOwn(candidate.edits, index)) invalid(`save.edits[${index}]`, "a defined edit");
    edits.push(parseWorldEdit(candidate.edits[index], index));
  }

  const harvestedDecorations = Object.hasOwn(candidate, "harvestedDecorations")
    ? parseHarvestedDecorations(candidate.harvestedDecorations)
    : undefined;
  const multiplayerLife = Object.hasOwn(candidate, "multiplayerLife")
    ? parseMultiplayerLife(candidate.multiplayerLife)
    : undefined;

  return {
    schemaVersion: 1,
    seed: safeInteger(candidate.seed, "save.seed"),
    edits,
    player: parsePlayer(candidate.player),
    timeOfDay: finiteNumber(candidate.timeOfDay, "save.timeOfDay", 0, 1),
    savedAt: safeInteger(candidate.savedAt, "save.savedAt", 0),
    ...(harvestedDecorations === undefined ? {} : { harvestedDecorations }),
    ...(multiplayerLife === undefined ? {} : { multiplayerLife }),
  };
}
