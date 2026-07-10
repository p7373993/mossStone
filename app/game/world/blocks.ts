import { BLOCK, type BlockId } from "../types";

export type BlockDefinition = {
  id: BlockId;
  tile: number;
  solid: boolean;
};

export const BLOCKS: Readonly<Record<BlockId, BlockDefinition>> = {
  [BLOCK.AIR]: { id: BLOCK.AIR, tile: 0, solid: false },
  [BLOCK.GRASS]: { id: BLOCK.GRASS, tile: 0, solid: true },
  [BLOCK.DIRT]: { id: BLOCK.DIRT, tile: 1, solid: true },
  [BLOCK.STONE]: { id: BLOCK.STONE, tile: 2, solid: true },
  [BLOCK.LOG]: { id: BLOCK.LOG, tile: 3, solid: true },
  [BLOCK.LEAVES]: { id: BLOCK.LEAVES, tile: 4, solid: true },
  [BLOCK.AMBER_ORE]: { id: BLOCK.AMBER_ORE, tile: 5, solid: true },
  [BLOCK.SAND]: { id: BLOCK.SAND, tile: 6, solid: true },
  [BLOCK.WORKBENCH]: { id: BLOCK.WORKBENCH, tile: 7, solid: true },
};

export function blockDefinition(block: BlockId): BlockDefinition {
  return BLOCKS[block];
}
