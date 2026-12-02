import * as THREE from 'three';
import { createWeaponModel } from './weaponModels';

/**
 * The gun in your hands while the sights are up.
 *
 * It hangs off the render camera, so it inherits every movement the body camera
 * makes - the step bob, the turn lag, the breathing, the recoil kick. That is
 * what makes the view read as a camera strapped to a person rather than a
 * floating viewpoint.
 */

interface Hold {
  x: number;
  y: number;
  z: number;
  rx?: number;
  ry?: number;
  rz?: number;
  scale?: number;
}

/** Where each weapon sits under the lens. Ids line up with WEAPONS. */
const HOLDS: Record<string, Hold> = {
  rifle: { x: 0.16, y: -0.16, z: -0.62, ry: -0.08, scale: 0.8 },
  shotgun: { x: 0.16, y: -0.17, z: -0.62, ry: -0.08, scale: 0.8 },
  bazooka: { x: 0.18, y: -0.18, z: -0.66, ry: -0.06, scale: 0.72 },
  smg: { x: 0.15, y: -0.15, z: -0.56, ry: -0.09, scale: 0.9 },
  dmr: { x: 0.15, y: -0.16, z: -0.64, ry: -0.07, scale: 0.78 },
  minigun: { x: 0.18, y: -0.18, z: -0.64, ry: -0.06, scale: 0.7 },
  blade: { x: 0.18, y: -0.22, z: -0.5, rx: 0.1, ry: -0.18, rz: -0.35, scale: 0.9 },
  medkit: { x: 0.2, y: -0.2, z: -0.52, rx: -0.08, ry: -0.24, scale: 0.95 },
};

const DEFAULT_HOLD: Hold = { x: 0.16, y: -0.16, z: -0.62, scale: 0.8 };

export interface HeldMotion {
  /** 0 with the sights down, 1 fully up. The gun rises into frame with it. */
  raise: number;
  /** Step bob, metres (negative is down). */
  bob: number;
  /** Step swing, metres. */
  side: number;
  /** Turn lag of the camera, metres and radians. */
  swayX: number;
  swayY: number;
  /** Recoil kick, radians of camera pitch. */
  kick: number;
}

export class FirstPersonView {
  private readonly rig = new THREE.Group();
  private weapon: THREE.Group | null = null;
  private weaponId = '';

  constructor(camera: THREE.PerspectiveCamera) {
    this.rig.visible = false;
    camera.add(this.rig);
  }

  setVisible(visible: boolean): void {
    this.rig.visible = visible;
  }

  setWeapon(id: string): void {
    if (id === this.weaponId) return;
    this.weaponId = id;
    if (this.weapon) {
      this.rig.remove(this.weapon);
      disposeGeometry(this.weapon);
      this.weapon = null;
    }
    if (!id) return;
    const model = createWeaponModel(id);
    const hold = HOLDS[id] ?? DEFAULT_HOLD;
    model.position.set(hold.x, hold.y, hold.z);
    model.rotation.set(hold.rx ?? 0, hold.ry ?? 0, hold.rz ?? 0);
    model.scale.setScalar(hold.scale ?? 0.8);
    // A held prop must not throw shadows across the arena from the lens.
    model.traverse((child) => {
      child.castShadow = false;
      child.receiveShadow = false;
    });
    this.rig.add(model);
    this.weapon = model;
  }

  update(motion: HeldMotion): void {
    // The rig carries the body motion; the weapon keeps its hold on the rig.
    const drop = (1 - motion.raise) * 0.12;
    this.rig.position.set(
      motion.side + motion.swayX * 0.7,
      motion.bob + motion.swayY * 0.5 - drop,
      motion.kick * 0.05 + drop * 0.3,
    );
    this.rig.rotation.set(-motion.kick * 0.8 + motion.swayY * 1.4, motion.swayX * 1.8, 0);
  }
}

/**
 * Geometry only: the weapon models share their materials with every other body
 * in the arena, so disposing them here would blank the third-person guns too.
 */
function disposeGeometry(root: THREE.Object3D): void {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.isMesh) mesh.geometry.dispose();
  });
}
