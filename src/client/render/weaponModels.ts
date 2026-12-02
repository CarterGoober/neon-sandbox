import * as THREE from 'three';
import { bladeTexture, gunmetalTexture, medkitTexture } from './textures';

const gunMat = new THREE.MeshStandardMaterial({
  map: gunmetalTexture(),
  roughness: 0.55,
  metalness: 0.25,
});
const darkMat = new THREE.MeshStandardMaterial({ color: 0x171a20, roughness: 0.7 });
const neonMat = new THREE.MeshStandardMaterial({
  color: 0xff2f4d,
  emissive: 0xff1d3c,
  emissiveIntensity: 1.8,
  roughness: 0.4,
});
const bladeMat = new THREE.MeshStandardMaterial({
  map: bladeTexture(),
  color: 0xffffff,
  emissive: 0xff1d3c,
  emissiveIntensity: 0.9,
  roughness: 0.4,
  metalness: 0.3,
});
const medMat = new THREE.MeshStandardMaterial({ map: medkitTexture(), roughness: 0.8 });
const handleMat = new THREE.MeshStandardMaterial({ color: 0x22262c, roughness: 0.8 });

function box(w: number, h: number, d: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function rifle(): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.11, 0.13, 0.5, gunMat, 0, 0, -0.05));
  g.add(box(0.05, 0.05, 0.36, gunMat, 0, 0.015, -0.42));
  g.add(box(0.08, 0.1, 0.22, gunMat, 0, -0.01, 0.3));
  g.add(box(0.07, 0.19, 0.12, darkMat, 0, -0.15, -0.05));
  g.add(box(0.06, 0.13, 0.09, darkMat, 0, -0.11, 0.12));
  g.add(box(0.035, 0.05, 0.12, darkMat, 0, 0.09, -0.12));
  g.add(box(0.025, 0.02, 0.3, neonMat, 0.058, 0.02, -0.12));
  g.add(box(0.04, 0.04, 0.06, neonMat, 0, 0.02, -0.6));
  return g;
}

function shotgun(): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.13, 0.16, 0.46, gunMat, 0, 0, -0.04));
  g.add(box(0.055, 0.055, 0.4, gunMat, -0.035, 0.03, -0.42));
  g.add(box(0.055, 0.055, 0.4, gunMat, 0.035, 0.03, -0.42));
  g.add(box(0.11, 0.08, 0.18, darkMat, 0, -0.06, -0.26));
  g.add(box(0.09, 0.12, 0.24, gunMat, 0, -0.02, 0.3));
  g.add(box(0.06, 0.14, 0.1, darkMat, 0, -0.13, 0.1));
  g.add(box(0.03, 0.02, 0.26, neonMat, 0.068, 0.03, -0.1));
  return g;
}

function bazooka(): THREE.Group {
  const g = new THREE.Group();
  // Fat tube with a flared mouth and a chunky warhead poking out.
  g.add(box(0.24, 0.24, 0.86, gunMat, 0, 0, -0.06));
  g.add(box(0.3, 0.3, 0.12, darkMat, 0, 0, -0.52));
  g.add(box(0.13, 0.13, 0.18, neonMat, 0, 0, -0.62));
  g.add(box(0.2, 0.1, 0.26, darkMat, 0, -0.14, 0.22));
  g.add(box(0.07, 0.16, 0.12, darkMat, 0, -0.2, 0.02));
  g.add(box(0.06, 0.05, 0.3, neonMat, 0.13, 0.09, 0.02));
  return g;
}

function smg(): THREE.Group {
  const g = new THREE.Group();
  // Stubby body, long magazine, stubby barrel.
  g.add(box(0.1, 0.12, 0.34, gunMat, 0, 0, -0.02));
  g.add(box(0.045, 0.045, 0.2, gunMat, 0, 0.015, -0.26));
  g.add(box(0.06, 0.17, 0.09, darkMat, 0, -0.13, 0.03));
  g.add(box(0.05, 0.05, 0.18, gunMat, 0, -0.01, 0.26));
  g.add(box(0.03, 0.04, 0.12, darkMat, 0, 0.08, -0.1));
  g.add(box(0.022, 0.018, 0.2, neonMat, 0.052, 0.02, -0.1));
  return g;
}

function dmr(): THREE.Group {
  const g = new THREE.Group();
  // Long barrel and a scope: the gun that reaches across the arena.
  g.add(box(0.1, 0.12, 0.44, gunMat, 0, 0, -0.04));
  g.add(box(0.04, 0.04, 0.62, gunMat, 0, 0.02, -0.5));
  g.add(box(0.055, 0.055, 0.26, darkMat, 0, 0.1, -0.06));
  g.add(box(0.03, 0.03, 0.2, neonMat, 0.032, 0.13, -0.06));
  g.add(box(0.07, 0.16, 0.1, darkMat, 0, -0.12, 0));
  g.add(box(0.08, 0.11, 0.24, gunMat, 0, -0.01, 0.28));
  return g;
}

function minigun(): THREE.Group {
  const g = new THREE.Group();
  // A drum and a cluster of barrels.
  g.add(box(0.2, 0.2, 0.5, gunMat, 0, 0, 0.02));
  for (const [x, z] of [
    [-0.06, -0.06],
    [0.06, -0.06],
    [-0.06, 0.06],
    [0.06, 0.06],
  ] as const) {
    g.add(box(0.045, 0.045, 0.56, darkMat, x, z, -0.44));
  }
  g.add(box(0.24, 0.1, 0.16, darkMat, 0, -0.14, 0.1));
  g.add(box(0.06, 0.04, 0.2, neonMat, 0.11, 0.06, 0.16));
  return g;
}

function blade(): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.055, 0.26, 0.07, handleMat, 0, 0, 0.16));
  g.add(box(0.2, 0.05, 0.09, darkMat, 0, 0, 0.02));
  g.add(box(0.04, 0.1, 0.5, bladeMat, 0, 0.02, -0.28));
  g.add(box(0.02, 0.04, 0.5, neonMat, 0.03, 0.02, -0.28));
  return g;
}

function medkit(): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.26, 0.2, 0.24, medMat, 0, 0, 0));
  g.add(box(0.06, 0.05, 0.1, handleMat, 0, 0.12, 0));
  g.add(box(0.28, 0.03, 0.26, neonMat, 0, -0.11, 0));
  return g;
}

/** Every model is procedural geometry; the ids line up with WEAPONS entries. */
export function createWeaponModel(id: string): THREE.Group {
  switch (id) {
    case 'bazooka':
      return bazooka();
    case 'shotgun':
      return shotgun();
    case 'smg':
      return smg();
    case 'dmr':
      return dmr();
    case 'minigun':
      return minigun();
    case 'blade':
      return blade();
    case 'medkit':
      return medkit();
    case 'rifle':
    default:
      return rifle();
  }
}
