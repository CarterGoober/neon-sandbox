import * as THREE from 'three';
import { QUEUE_STATIONS } from '../../shared/stations';
import type { MatchFormat } from '../../shared/protocol';

/** Same palette as the teams: red for the duel, cyan for the squad. */
const COLOR: Record<MatchFormat, number> = { '1v1': 0xff3355, '2v2': 0x4de6ff };
const BEAM_HEIGHT = 3.6;

interface PadView {
  readonly format: MatchFormat;
  /** The ring is the only mesh that moves; the materials carry the glow. */
  readonly ring: THREE.Mesh;
  readonly ringMat: THREE.MeshBasicMaterial;
  readonly discMat: THREE.MeshBasicMaterial;
  readonly beamMat: THREE.MeshBasicMaterial;
}

/**
 * The two queue pads: a painted ring, a soft light column, and a floating label.
 * Render only - whether a body is on a pad is decided by `stationAt`, so the
 * prompt and the render always agree.
 */
export class StationViews {
  private readonly group = new THREE.Group();
  private readonly pads: PadView[] = [];

  constructor(scene: THREE.Scene) {
    this.group.name = 'queue-stations';
    for (const station of QUEUE_STATIONS) {
      const color = COLOR[station.format];
      const ringMat = padMaterial(color, 0.55);
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(station.radius * 0.74, station.radius, 48),
        ringMat,
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(station.pos.x, station.pos.y + 0.05, station.pos.z);

      const discMat = padMaterial(color, 0.1);
      const disc = new THREE.Mesh(new THREE.CircleGeometry(station.radius * 0.74, 40), discMat);
      disc.rotation.x = -Math.PI / 2;
      disc.position.set(station.pos.x, station.pos.y + 0.045, station.pos.z);

      // A thin column of light marks the pad from across the hall. It is kept
      // narrow on purpose: a wide one fills the lens when you are standing on it.
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(
          station.radius * 0.28,
          station.radius * 0.34,
          BEAM_HEIGHT,
          20,
          1,
          true,
        ),
        padMaterial(color, 0.1),
      );
      beam.position.set(station.pos.x, station.pos.y + BEAM_HEIGHT / 2, station.pos.z);

      this.group.add(ring, disc, beam);
      this.group.add(label(station.format.toUpperCase(), color, station.pos));
      this.pads.push({ format: station.format, ring, ringMat, discMat, beamMat: beam.material });
    }
    this.group.visible = false;
    scene.add(this.group);
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  /**
   * `focused` is the pad under the local body: it brightens and breathes faster,
   * so the prompt has something to agree with.
   */
  sync(focused: MatchFormat | null, time: number): void {
    for (const pad of this.pads) {
      const on = pad.format === focused;
      const pulse = 0.5 + 0.5 * Math.sin(time * (on ? 5.5 : 2.2));
      pad.ringMat.opacity = on ? 0.95 : 0.55;
      pad.discMat.opacity = on ? 0.22 : 0.1;
      pad.beamMat.opacity = on ? 0.2 + pulse * 0.06 : 0.1;
      pad.ring.scale.setScalar(on ? 1 + pulse * 0.03 : 1);
    }
  }
}

/**
 * Flat, unlit, see-through, and always double sided: the pads are paint, not
 * geometry. Normal blending rather than additive - the hall is bright, and an
 * additive column over the sky washes out to nothing.
 */
function padMaterial(color: number, opacity: number): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
}

/** A camera-facing label, drawn once into a canvas so no font is loaded. */
function label(text: string, color: number, at: { x: number; y: number; z: number }): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const hex = `#${color.toString(16).padStart(6, '0')}`;
    ctx.font = 'bold 42px ui-monospace, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = hex;
    ctx.shadowBlur = 18;
    ctx.fillStyle = hex;
    ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 2);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false }),
  );
  sprite.scale.set(2.6, 0.65, 1);
  sprite.position.set(at.x, at.y + 2.6, at.z);
  return sprite;
}
