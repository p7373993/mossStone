import type { ItemId } from "./types";

export const ITEM_LABELS: Readonly<Record<ItemId, string>> = Object.freeze({
  grass: "이끼 잔디",
  dirt: "흙",
  stone: "돌",
  log: "통나무",
  planks: "널빤지",
  stick: "막대기",
  leaves: "잎",
  amber: "호박석",
  sand: "모래",
  workbench: "작업대",
  wood_pick: "나무 곡괭이",
  stone_pick: "돌 곡괭이",
  stone_axe: "돌 도끼",
  amber_lamp: "호박빛 등불",
  redberry: "붉은 열매",
});

export function itemLabel(item: ItemId): string {
  return ITEM_LABELS[item];
}
