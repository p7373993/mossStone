import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshLambertMaterial,
  Points,
  PointsMaterial,
} from "three";
import { WORLD } from "../config";
import type { MeshData } from "../world/meshChunk";
import { meshChunk } from "../world/meshChunk";
import { mulberry32 } from "../world/terrain";
import type { World } from "../world/World";
import { createTextureAtlas } from "./textureAtlas";
import type { Scene } from "three";

export type DirtyChunk = { x: number; z: number };

export function prioritizeChunks(
  chunks: readonly DirtyChunk[],
  origin: Readonly<DirtyChunk>,
): DirtyChunk[] {
  return [...chunks].sort((left, right) => {
    const leftX = left.x - origin.x;
    const leftZ = left.z - origin.z;
    const rightX = right.x - origin.x;
    const rightZ = right.z - origin.z;
    const distance = leftX * leftX + leftZ * leftZ - (rightX * rightX + rightZ * rightZ);
    return distance || left.z - right.z || left.x - right.x;
  });
}

function chunkKey(x: number, z: number): string {
  return `${x},${z}`;
}

function geometryFromMeshData(data: MeshData): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(data.positions, 3));
  geometry.setAttribute("normal", new BufferAttribute(data.normals, 3));
  geometry.setAttribute("uv", new BufferAttribute(data.uvs, 2));

  const colors = new Float32Array(data.shades.length * 3);
  for (let index = 0; index < data.shades.length; index += 1) {
    colors[index * 3] = data.shades[index];
    colors[index * 3 + 1] = data.shades[index];
    colors[index * 3 + 2] = data.shades[index];
  }
  geometry.setAttribute("color", new BufferAttribute(colors, 3));
  geometry.setIndex(new BufferAttribute(data.indices, 1));
  geometry.computeBoundingSphere();
  return geometry;
}

function shrubGeometry(): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array([
    -0.48, 0, 0, -0.33, 0.46, 0, 0, 0.8, 0, 0.33, 0.46, 0, 0.48, 0, 0,
    0, 0, -0.48, 0, 0.46, -0.33, 0, 0.8, 0, 0, 0.46, 0.33, 0, 0, 0.48,
  ]), 3));
  geometry.setIndex([
    0, 1, 2, 0, 2, 4, 2, 3, 4,
    5, 6, 7, 5, 7, 9, 7, 8, 9,
  ]);
  geometry.computeVertexNormals();
  return geometry;
}

function hashDecoration(seed: number, key: string): number {
  let hash = seed ^ 0x72656462;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x45d9f3b);
    hash ^= hash >>> 16;
  }
  return hash >>> 0;
}

function berryGeometry(seed: number, key: string): BufferGeometry {
  const random = mulberry32(hashDecoration(seed, key));
  const positions = new Float32Array(15);
  for (let berry = 0; berry < 5; berry += 1) {
    const angle = random() * Math.PI * 2;
    const radius = 0.14 + random() * 0.24;
    positions[berry * 3] = Math.cos(angle) * radius;
    positions[berry * 3 + 1] = 0.22 + random() * 0.45;
    positions[berry * 3 + 2] = Math.sin(angle) * radius;
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  return geometry;
}

export class ChunkRenderer {
  private readonly root = new Group();
  private readonly chunks = new Map<string, Mesh>();
  private readonly dirty = new Map<string, DirtyChunk>();
  private readonly decorations = new Map<string, Group>();
  private readonly atlas = createTextureAtlas();
  private readonly material = new MeshLambertMaterial({
    map: this.atlas,
    vertexColors: true,
    flatShading: true,
  });
  private readonly shrubGeometry = shrubGeometry();
  private readonly shrubMaterial = new MeshLambertMaterial({
    color: 0x3f673f,
    flatShading: true,
    side: DoubleSide,
  });
  private readonly berryMaterial = new PointsMaterial({
    color: 0xc84f42,
    size: 0.17,
    sizeAttenuation: true,
  });
  private disposed = false;

  constructor(
    private readonly scene: Scene,
    private readonly world: World,
    origin: Readonly<DirtyChunk>,
  ) {
    try {
      this.root.name = "voxel-world";
      this.scene.add(this.root);

      const chunksX = Math.ceil(this.world.width / WORLD.chunkSize);
      const chunksZ = Math.ceil(this.world.depth / WORLD.chunkSize);
      const initialChunks: DirtyChunk[] = [];
      for (let z = 0; z < chunksZ; z += 1) {
        for (let x = 0; x < chunksX; x += 1) initialChunks.push({ x, z });
      }
      for (const chunk of prioritizeChunks(initialChunks, origin)) this.queueChunk(chunk.x, chunk.z);
      this.createDecorations();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  queueChunk(x: number, z: number): void {
    if (this.disposed || !Number.isInteger(x) || !Number.isInteger(z) || x < 0 || z < 0) return;
    const chunksX = Math.ceil(this.world.width / WORLD.chunkSize);
    const chunksZ = Math.ceil(this.world.depth / WORLD.chunkSize);
    if (x >= chunksX || z >= chunksZ) return;
    this.dirty.set(chunkKey(x, z), { x, z });
  }

  queueDirty(chunks: readonly DirtyChunk[]): void {
    for (const chunk of chunks) this.queueChunk(chunk.x, chunk.z);
  }

  rebuildNext(): boolean {
    if (this.disposed) return false;
    const next = this.dirty.entries().next();
    if (next.done) return false;

    const [key, chunk] = next.value;
    this.dirty.delete(key);
    const previous = this.chunks.get(key);
    if (previous) {
      this.root.remove(previous);
      previous.geometry.dispose();
    }

    const geometry = geometryFromMeshData(meshChunk(this.world, chunk.x, chunk.z));
    const mesh = new Mesh(geometry, this.material);
    mesh.name = `chunk-${key}`;
    this.chunks.set(key, mesh);
    this.root.add(mesh);
    return true;
  }

  syncDecorations(isHarvested: (key: string) => boolean): void {
    for (const [key, decoration] of this.decorations) decoration.visible = !isHarvested(key);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scene.remove(this.root);
    for (const mesh of this.chunks.values()) mesh.geometry.dispose();
    for (const decoration of this.decorations.values()) {
      const berries = decoration.children[1];
      if (berries instanceof Points) berries.geometry.dispose();
    }
    this.chunks.clear();
    this.decorations.clear();
    this.dirty.clear();
    this.root.clear();
    this.shrubGeometry.dispose();
    this.shrubMaterial.dispose();
    this.berryMaterial.dispose();
    this.material.dispose();
    this.atlas.dispose();
  }

  private createDecorations(): void {
    for (const decoration of this.world.decorations()) {
      if (decoration.kind !== "redberry") continue;
      const random = mulberry32(hashDecoration(this.world.seed, decoration.key));
      const group = new Group();
      group.name = decoration.key;
      group.position.set(decoration.position.x, decoration.position.y, decoration.position.z);
      group.rotation.y = random() * Math.PI;
      group.scale.setScalar(0.86 + random() * 0.24);
      group.add(
        new Mesh(this.shrubGeometry, this.shrubMaterial),
        new Points(berryGeometry(this.world.seed, decoration.key), this.berryMaterial),
      );
      this.decorations.set(decoration.key, group);
      this.root.add(group);
    }
  }
}
