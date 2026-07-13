export const BLOCK = {
  AIR: 0,
  GRASS: 1,
  DIRT: 2,
  STONE: 3,
  LOG: 4,
  LEAVES: 5,
  AMBER_ORE: 6,
  SAND: 7,
  WORKBENCH: 8,
  AMBER_LAMP: 9,
} as const;
export type BlockId = (typeof BLOCK)[keyof typeof BLOCK];
export type Vec3 = { x: number; y: number; z: number };
export type ItemId = "grass" | "dirt" | "stone" | "log" | "planks" | "stick" | "leaves" | "amber" | "sand" | "workbench" | "wood_pick" | "stone_pick" | "stone_axe" | "amber_lamp" | "redberry";
export type InventorySlot = { item: ItemId; count: number; durability?: number } | null;
export type PlayerState = { position: Vec3; velocity: Vec3; health: number; hunger: number; selectedSlot: number; inventory: InventorySlot[] };
export type RuntimeSnapshot = { phase: "menu" | "playing" | "paused" | "dead" | "error"; health: number; hunger: number; selectedSlot: number; hotbar: InventorySlot[]; inventory: InventorySlot[]; workbenchNearby: boolean; timeOfDay: number; message: string | null; breakProgress: number; breakPulse: number };
export type WorldActionResolution =
  | { accepted: true; actionId: string }
  | { accepted: false; actionId: string; x: number; y: number; z: number; block: BlockId };
