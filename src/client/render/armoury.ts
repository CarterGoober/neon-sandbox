import * as THREE from 'three';
import { ARMOURY, armouryBoard } from '../../shared/armoury';
import { GUN_LADDER } from '../../shared/unlocks';
import { createWeaponModel } from './weaponModels';

const LOCKED = 0xff3355;
const OWNED = 0x4de6ff;

// Slate rather than black: the guns are dark gunmetal, and they have to read
// against their own display.
const frameMat = new THREE.MeshStandardMaterial({ color: 0x2c323c, roughness: 0.8 });
const shelfMat = new THREE.MeshStandardMaterial({ color: 0x3a404b, roughness: 0.6, metalness: 0.3 });

function box(w: number, h: number, d: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

interface RackView {
  readonly glow: THREE.MeshBasicMaterial;
  readonly label: THREE.Sprite;
  readonly id: string;
}

/**
 * The armoury wall: a backboard, a shelf per gun, the gun itself, a glow strip
 * that turns cyan once the wins are paid, and a price tag above it. Render only,
 * and hidden outside the lobby - the reading spot is decided by `armouryAt`.
 */
export class ArmouryView {
  private readonly group = new THREE.Group();
  private readonly racks: RackView[] = [];
  private shownWins = -1;

  constructor(scene: THREE.Scene) {
    this.group.name = 'armoury';
    const { rack } = ARMOURY;
    // Only the guns that have to be earned are racked: the starting three are
    // already on you, and six racks would run off both sides of the reading spot.
    const racked = GUN_LADDER.filter((gun) => (gun.unlockWins ?? 0) > 0);
    const span = (racked.length - 1) * rack.spacing;
    const centre = ARMOURY.pos.z;

    // Backboard sits against the wall face (x = -23) with the racks in front of
    // it, so a gun is never buried in its own display.
    this.group.add(box(0.14, 2.5, span + 2.6, frameMat, rack.x - 0.3, 1.55, centre));
    this.group.add(sign(centre));

    racked.forEach((gun, index) => {
      // Cheapest on the left, as read from the floor mark: the player faces -x,
      // where the screen's right is -z.
      const z = centre + span / 2 - index * rack.spacing;
      this.group.add(box(0.6, 0.1, 1.7, shelfMat, rack.x, rack.height - 0.12, z));

      const model = createWeaponModel(gun.id);
      // A little larger than life so the racks read from the floor mark.
      model.scale.setScalar(1.25);
      model.position.set(rack.x, rack.height + 0.04, z);
      this.group.add(model);

      const glow = new THREE.MeshBasicMaterial({ color: LOCKED });
      this.group.add(box(0.08, 0.035, 1.6, glow, rack.x + 0.26, rack.height - 0.2, z));

      // Filled in on the first sync, which runs every frame and only repaints
      // when the win count actually moves.
      const label = priceTag(gun.name, '', true);
      label.position.set(rack.x + 0.42, rack.height + 0.62, z);
      this.group.add(label);
      this.racks.push({ glow, label, id: gun.id });
    });

    // The floor mark: paint, like the queue pads, so it never collides.
    const ringMat = new THREE.MeshBasicMaterial({
      color: OWNED,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    // Kept small: a ring drawn at the full reading radius would push its west
    // arc into the wall the racks hang on.
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(ARMOURY.radius * 0.5, ARMOURY.radius * 0.58, 40),
      ringMat,
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(ARMOURY.pos.x, 0.05, ARMOURY.pos.z);
    this.group.add(ring);

    this.group.visible = false;
    scene.add(this.group);
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  /** Repaints the tags when the win count moves, which is the only thing they say. */
  sync(wins: number): void {
    if (wins === this.shownWins) return;
    this.shownWins = wins;
    const board = armouryBoard(wins);
    for (const rack of this.racks) {
      const row = board.rows.find((entry) => entry.id === rack.id);
      if (!row) continue;
      rack.glow.color.set(row.owned ? OWNED : LOCKED);
      const old = rack.label.material.map;
      rack.label.material.map = tagTexture(row.name, row.detail, !row.owned);
      rack.label.material.needsUpdate = true;
      old?.dispose();
    }
  }
}

/** "ARMOURY", written once into a canvas so no font has to load. */
function sign(centre: number): THREE.Sprite {
  const sprite = textSprite('ARMOURY', 'THE GUNS AND WHAT THEY COST', false, 3.4, 0.85);
  sprite.position.set(ARMOURY.rack.x + 0.2, 2.62, centre);
  return sprite;
}

/** A rack tag: the gun's name over its price or "OWNED". */
function priceTag(name: string, detail: string, locked: boolean): THREE.Sprite {
  return textSprite(name, detail, locked, 2.3, 0.58);
}

function textSprite(
  title: string,
  line: string,
  locked: boolean,
  width: number,
  height: number,
): THREE.Sprite {
  const material = new THREE.SpriteMaterial({
    map: tagTexture(title, line, locked),
    transparent: true,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(width, height, 1);
  return sprite;
}

function tagTexture(title: string, line: string, locked: boolean): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const ink = locked ? '#ff6b7d' : '#4de6ff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = ink;
    ctx.shadowBlur = 16;
    ctx.fillStyle = ink;
    ctx.font = 'bold 44px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText(title, canvas.width / 2, line ? 44 : 64);
    if (line) {
      ctx.shadowBlur = 10;
      ctx.fillStyle = locked ? '#f4d6da' : '#dffaff';
      ctx.font = 'bold 30px ui-monospace, Menlo, Consolas, monospace';
      ctx.fillText(line, canvas.width / 2, 92);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
