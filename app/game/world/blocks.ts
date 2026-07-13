import { BLOCK, type BlockId } from "../types";

export type BlockDefinition = {
  readonly id: BlockId;
  readonly tile: number;
  readonly solid: boolean;
};

function defineBlock(id: BlockId, tile: number, solid: boolean): BlockDefinition {
  return Object.freeze({ id, tile, solid });
}

export const BLOCKS: Readonly<Record<BlockId, BlockDefinition>> = Object.freeze({
  [BLOCK.AIR]: defineBlock(BLOCK.AIR, 0, false),
  [BLOCK.GRASS]: defineBlock(BLOCK.GRASS, 0, true),
  [BLOCK.DIRT]: defineBlock(BLOCK.DIRT, 1, true),
  [BLOCK.STONE]: defineBlock(BLOCK.STONE, 2, true),
  [BLOCK.LOG]: defineBlock(BLOCK.LOG, 3, true),
  [BLOCK.LEAVES]: defineBlock(BLOCK.LEAVES, 4, true),
  [BLOCK.AMBER_ORE]: defineBlock(BLOCK.AMBER_ORE, 5, true),
  [BLOCK.SAND]: defineBlock(BLOCK.SAND, 6, true),
  [BLOCK.WORKBENCH]: defineBlock(BLOCK.WORKBENCH, 7, true),
  [BLOCK.AMBER_LAMP]: defineBlock(BLOCK.AMBER_LAMP, 8, true),
});

export function blockDefinition(block: BlockId): BlockDefinition {
  return BLOCKS[block];
}
