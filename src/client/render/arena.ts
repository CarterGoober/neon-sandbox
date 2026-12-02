import * as THREE from 'three';
import type { Arena, ArenaSpawn, ArenaTrim } from '../../shared/arena';
import { crateTexture, floorTexture } from './textures';
import { installPitShader } from './burialSequence';
import { installDamageShader } from './damage';

const FLOOR_SIZE = 46;
const CRATE_SIZE = 1.7;

/**
 * Turns the shared collision arena into a scene. Nothing here feeds back into
 * the simulation: dressing, skyline and floor paint are render-only.
 */
export function buildArena(arena: Arena, scene: THREE.Scene): THREE.Group {
  const group = new THREE.Group();
  group.name = 'arena';

  const floorMat = new THREE.MeshStandardMaterial({
    map: floorTexture(),
    color: 0xffffff,
    roughness: 0.96,
    metalness: 0.0,
  });
  const blockMat = new THREE.MeshStandardMaterial({ color: 0xfdfaf1, roughness: 0.92 });
  const blockAltMat = new THREE.MeshStandardMaterial({ color: 0xf4eee0, roughness: 0.94 });
  const crateMat = new THREE.MeshStandardMaterial({ map: crateTexture(), roughness: 0.88 });
  const trimMat = new THREE.MeshStandardMaterial({
    color: 0xff2f4d,
    emissive: 0xff1d3c,
    emissiveIntensity: 1.5,
    roughness: 0.35,
    metalness: 0.1,
  });
  for (const material of [floorMat, blockMat, blockAltMat, crateMat]) {
    // A grave is dug into whatever the body died on, so every standing surface
    // - floor, dais, outpost, block, crate top - has to be able to open. The cut
    // is height-limited per grave, so it never reaches through a platform.
    installPitShader(material);
    // Every solid surface can also be carved: carved cells are cut away, and
    // this earth inside each solid is what shows through the hole.
    installDamageShader(material);
  }

  arena.solids.forEach((solid, index) => {
    const w = solid.max.x - solid.min.x;
    const h = solid.max.y - solid.min.y;
    const d = solid.max.z - solid.min.z;
    const isFloor = Math.abs(w - FLOOR_SIZE) < 0.01 && Math.abs(d - FLOOR_SIZE) < 0.01;
    const isCrate = Math.abs(w - CRATE_SIZE) < 0.01 && Math.abs(h - CRATE_SIZE) < 0.01;

    const material = isFloor ? floorMat : isCrate ? crateMat : index % 3 === 0 ? blockAltMat : blockMat;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set((solid.min.x + solid.max.x) / 2, (solid.min.y + solid.max.y) / 2, (solid.min.z + solid.max.z) / 2);
    mesh.castShadow = !isFloor;
    mesh.receiveShadow = true;
    group.add(mesh);
  });

  for (const trim of arena.trims) {
    group.add(trimMesh(trim, trimMat));
  }

  addWallDressing(group, trimMat);
  addFloorPaint(group, trimMat);
  addSpawnPads(group, arena.spawns);
  addCenterMark(group, arena);
  addSkyline(group, trimMat);

  scene.add(group);
  return group;
}

/* ------------------------------------------------------------------ walls */

/** Pilasters and a top lip give the enclosing walls scale and shadow relief. */
function addWallDressing(group: THREE.Group, neon: THREE.Material): void {
  const postMat = new THREE.MeshStandardMaterial({ color: 0xe9e2d1, roughness: 0.93 });
  const capMat = new THREE.MeshStandardMaterial({ color: 0xf7f2e5, roughness: 0.9 });
  installDamageShader(postMat);
  installDamageShader(capMat);
  const positions = [-20, -12, -4, 4, 12, 20];
  const postHeight = 5.7;

  for (const t of positions) {
    // North and south walls run along x.
    addPost(group, postMat, neon, t, -22.85, 0.62, 0.3, postHeight, 'z');
    addPost(group, postMat, neon, t, 22.85, 0.62, 0.3, postHeight, 'z');
    // East and west walls run along z.
    addPost(group, postMat, neon, -22.85, t, 0.3, 0.62, postHeight, 'x');
    addPost(group, postMat, neon, 22.85, t, 0.3, 0.62, postHeight, 'x');
  }

  // Cap trim on all four walls.
  const caps: Array<[number, number, number, number, number, number]> = [
    [0, 5.93, -22.88, 46.6, 0.16, 0.22],
    [0, 5.93, 22.88, 46.6, 0.16, 0.22],
    [-22.88, 5.93, 0, 0.22, 0.16, 46.6],
    [22.88, 5.93, 0, 0.22, 0.16, 46.6],
  ];
  for (const [x, y, z, w, h, d] of caps) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), capMat);
    mesh.position.set(x, y, z);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
}

function addPost(
  group: THREE.Group,
  postMat: THREE.Material,
  neon: THREE.Material,
  x: number,
  z: number,
  w: number,
  d: number,
  height: number,
  axis: 'x' | 'z',
): void {
  const post = new THREE.Mesh(new THREE.BoxGeometry(w, height, d), postMat);
  post.position.set(x, height / 2, z);
  post.castShadow = true;
  post.receiveShadow = true;
  group.add(post);

  const strip = new THREE.Mesh(
    axis === 'z' ? new THREE.BoxGeometry(0.18, height * 0.72, 0.06) : new THREE.BoxGeometry(0.06, height * 0.72, 0.18),
    neon,
  );
  const inset = 0.17;
  if (axis === 'z') {
    strip.position.set(x, height * 0.44, z + (z < 0 ? inset : -inset));
  } else {
    strip.position.set(x + (x < 0 ? inset : -inset), height * 0.44, z);
  }
  strip.castShadow = false;
  strip.receiveShadow = false;
  group.add(strip);
}

/* ----------------------------------------------------------- floor paint */

/** Neon chevrons painted down the two open lanes, pointing at the dais. */
function addFloorPaint(group: THREE.Group, material: THREE.Material): void {
  const barGeo = new THREE.BoxGeometry(0.34, 0.06, 1.59);
  const bar = (x1: number, z1: number, x2: number, z2: number): void => {
    const dx = x2 - x1;
    const dz = z2 - z1;
    const mesh = new THREE.Mesh(barGeo, material);
    mesh.position.set((x1 + x2) / 2, 0.05, (z1 + z2) / 2);
    mesh.rotation.y = Math.atan2(dx, dz);
    mesh.receiveShadow = true;
    group.add(mesh);
  };

  for (const z of [13.2, -13.2]) {
    const toward = z > 0 ? -1 : 1;
    for (let i = 0; i < 4; i++) {
      const x = -3.6 + i * 2.4;
      const tipZ = z + toward * 0.9;
      const tailZ = z - toward * 0.5;
      bar(x - 0.75, tailZ, x, tipZ);
      bar(x + 0.75, tailZ, x, tipZ);
    }
  }
}

/* ------------------------------------------------------------ centre mark */

/** Target rings on the centre dais give the arena a focal point. */
function addCenterMark(group: THREE.Group, arena: Arena): void {
  const dais = arena.solids.find(
    (solid) => Math.abs(solid.max.x - solid.min.x - 12) < 0.01 && Math.abs(solid.max.z - solid.min.z - 12) < 0.01,
  );
  if (!dais) return;

  const cx = (dais.min.x + dais.max.x) / 2;
  const cz = (dais.min.z + dais.max.z) / 2;
  const y = dais.max.y + 0.012;
    const material = new THREE.MeshBasicMaterial({
    color: 0xff3355,
    transparent: true,
    opacity: 0.4,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  // A grave dug in the dais must take the paint with it, or the mark hangs in
  // the air across the hole.
  installPitShader(material);

  for (const [inner, outer] of [[2.3, 2.52], [1.0, 1.12]] as const) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(inner, outer, 48), material);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(cx, y, cz);
    group.add(ring);
  }

  for (const axis of ['x', 'z'] as const) {
    const bar = new THREE.Mesh(
      new THREE.BoxGeometry(axis === 'x' ? 4.8 : 0.14, 0.03, axis === 'x' ? 0.14 : 4.8),
      material,
    );
    bar.position.set(cx, y, cz);
    group.add(bar);
  }
}

/* ------------------------------------------------------------ spawn pads */

/** A quiet red ring on the floor at every spawn point. */
function addSpawnPads(group: THREE.Group, spawns: ArenaSpawn[]): void {
  const ringGeo = new THREE.RingGeometry(0.58, 0.74, 28);
  const dotGeo = new THREE.CircleGeometry(0.11, 12);
  const material = new THREE.MeshBasicMaterial({
    color: 0xff3355,
    transparent: true,
    opacity: 0.42,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  // Same as the centre mark: a pad ring is floor paint, so a grave takes it too.
  installPitShader(material);

  for (const spawn of spawns) {
    const ring = new THREE.Mesh(ringGeo, material);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(spawn.pos.x, spawn.pos.y + 0.045, spawn.pos.z);
    group.add(ring);

    const dot = new THREE.Mesh(dotGeo, material);
    dot.rotation.x = -Math.PI / 2;
    dot.position.set(spawn.pos.x, spawn.pos.y + 0.046, spawn.pos.z);
    group.add(dot);
  }
}

/* --------------------------------------------------------------- skyline */

/**
 * Blocky towers just outside the arena. They never collide; they exist to give
 * the sandbox a horizon instead of a blank sky.
 */
function addSkyline(group: THREE.Group, neon: THREE.Material): void {
  const materials = [
    new THREE.MeshStandardMaterial({ color: 0xdcd4c2, roughness: 0.95 }),
    new THREE.MeshStandardMaterial({ color: 0xd0c8b4, roughness: 0.95 }),
    new THREE.MeshStandardMaterial({ color: 0xe7e1d1, roughness: 0.95 }),
  ];

  const towers: Array<[number, number, number, number, number, number]> = [
    [-52, -44, 14, 12, 18, 0],
    [-32, -58, 10, 10, 27, 1],
    [-12, -64, 16, 9, 12, 2],
    [10, -60, 9, 9, 22, 0],
    [30, -52, 13, 11, 16, 2],
    [48, -36, 10, 12, 24, 1],
    [57, -10, 12, 10, 13, 0],
    [50, 18, 9, 9, 21, 2],
    [36, 45, 15, 12, 17, 1],
    [14, 54, 11, 11, 26, 0],
    [-10, 60, 14, 9, 14, 2],
    [-34, 50, 10, 10, 23, 1],
    [-53, 26, 12, 12, 18, 0],
    [-59, 2, 9, 9, 28, 2],
  ];

  for (const [x, z, w, d, h, matIndex] of towers) {
    const material = materials[matIndex] ?? materials[0];
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set(x, h / 2 - 0.5, z);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    group.add(mesh);

    if (matIndex !== 1) continue;
    // A neon seam on towers that face the arena keeps the palette connected.
    const towardZ = z < 0 ? d / 2 + 0.06 : -d / 2 - 0.06;
    const strip = new THREE.Mesh(new THREE.BoxGeometry(0.34, h * 0.62, 0.08), neon);
    strip.position.set(x, h * 0.42, z + towardZ);
    strip.castShadow = false;
    strip.receiveShadow = false;
    group.add(strip);
  }
}

function trimMesh(trim: ArenaTrim, material: THREE.Material): THREE.Mesh {
  const w = trim.max.x - trim.min.x;
  const h = trim.max.y - trim.min.y;
  const d = trim.max.z - trim.min.z;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set((trim.min.x + trim.max.x) / 2, (trim.min.y + trim.max.y) / 2, (trim.min.z + trim.max.z) / 2);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}
