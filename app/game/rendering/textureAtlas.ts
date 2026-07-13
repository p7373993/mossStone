import {
  CanvasTexture,
  ClampToEdgeWrapping,
  NearestFilter,
  SRGBColorSpace,
} from "three";
import { mulberry32 } from "../world/terrain";

export const ATLAS_TILE_SIZE = 32;
export const ATLAS_TILE_COUNT = 9;

export type AtlasUvBounds = Readonly<{
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}>;

export function atlasUvBounds(tile: number): AtlasUvBounds {
  if (!Number.isInteger(tile) || tile < 0 || tile >= ATLAS_TILE_COUNT) {
    throw new RangeError(`Atlas tile must be an integer between 0 and ${ATLAS_TILE_COUNT - 1}.`);
  }

  const atlasPixels = ATLAS_TILE_SIZE * ATLAS_TILE_COUNT;
  return {
    u0: (tile * ATLAS_TILE_SIZE + 0.5) / atlasPixels,
    u1: ((tile + 1) * ATLAS_TILE_SIZE - 0.5) / atlasPixels,
    v0: 0.5 / ATLAS_TILE_SIZE,
    v1: (ATLAS_TILE_SIZE - 0.5) / ATLAS_TILE_SIZE,
  };
}

type TilePalette = {
  base: string;
  dots: readonly string[];
  strokes: readonly string[];
};

const PALETTE: readonly TilePalette[] = [
  { base: "#5f7447", dots: ["#78905a", "#465b38", "#8a9160"], strokes: ["#3e5032", "#92a66b"] },
  { base: "#6a513a", dots: ["#806249", "#4e3b2d", "#8e7055"], strokes: ["#493426", "#92745a"] },
  { base: "#68706b", dots: ["#858b81", "#4f5754", "#777c73"], strokes: ["#454d4b", "#92988d"] },
  { base: "#735039", dots: ["#8b6245", "#503727", "#9a7351"], strokes: ["#3f2b20", "#a17c57"] },
  { base: "#3f5d3c", dots: ["#56754b", "#2c452f", "#6f8050"], strokes: ["#283d2b", "#718a59"] },
  { base: "#5b5d54", dots: ["#d6953e", "#f1bb56", "#474b46"], strokes: ["#8c612c", "#e3a748"] },
  { base: "#b8a779", dots: ["#d1c18e", "#94865f", "#c8b684"], strokes: ["#8f8059", "#ded09c"] },
  { base: "#7b5a3b", dots: ["#9b7651", "#513b2c", "#c3904d"], strokes: ["#3f2e24", "#b18457"] },
  { base: "#d89a36", dots: ["#ffd76a", "#f2b84c", "#39342f"], strokes: ["#514238", "#ffe184"] },
];

function pixel(context: CanvasRenderingContext2D, color: string, x: number, y: number, size = 1): void {
  context.fillStyle = color;
  context.fillRect(Math.floor(x), Math.floor(y), size, size);
}

export function createTextureAtlas(seed = 0x4d4f5353): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = ATLAS_TILE_SIZE * ATLAS_TILE_COUNT;
  canvas.height = ATLAS_TILE_SIZE;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Unable to create the procedural block texture atlas.");

  context.imageSmoothingEnabled = false;
  const random = mulberry32(seed);
  for (let tile = 0; tile < PALETTE.length; tile += 1) {
    const palette = PALETTE[tile];
    const offsetX = tile * ATLAS_TILE_SIZE;
    context.fillStyle = palette.base;
    context.fillRect(offsetX, 0, ATLAS_TILE_SIZE, ATLAS_TILE_SIZE);

    for (let dot = 0; dot < 70; dot += 1) {
      pixel(
        context,
        palette.dots[Math.floor(random() * palette.dots.length)],
        offsetX + random() * ATLAS_TILE_SIZE,
        random() * ATLAS_TILE_SIZE,
        random() > 0.82 ? 2 : 1,
      );
    }

    context.lineCap = "square";
    context.lineWidth = 1;
    for (let stroke = 0; stroke < 13; stroke += 1) {
      const x = offsetX + 2 + random() * (ATLAS_TILE_SIZE - 4);
      const y = 2 + random() * (ATLAS_TILE_SIZE - 4);
      const horizontal = random() > 0.45;
      const length = 2 + Math.floor(random() * 5);
      context.strokeStyle = palette.strokes[Math.floor(random() * palette.strokes.length)];
      context.beginPath();
      context.moveTo(Math.floor(x) + 0.5, Math.floor(y) + 0.5);
      context.lineTo(
        Math.floor(x + (horizontal ? length : random() * 2 - 1)) + 0.5,
        Math.floor(y + (horizontal ? random() * 2 - 1 : length)) + 0.5,
      );
      context.stroke();
    }
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.magFilter = NearestFilter;
  texture.minFilter = NearestFilter;
  texture.generateMipmaps = false;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}
