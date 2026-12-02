import * as THREE from 'three';
import { POSES } from '../../shared/poses';
import { SHOP, SKINS, type ShopRow } from '../../shared/shop';

const LOCKED = 0xff3355;
const OWNED = 0x4de6ff;
const POSE = 0xffb347;
const SKIN = 0xb388ff;

const frameMat = new THREE.MeshStandardMaterial({ color: 0x2c323c, roughness: 0.8 });
const shelfMat = new THREE.MeshStandardMaterial({ color: 0x3a404b, roughness: 0.6, metalness: 0.3 });

function box(w: number, h: number, d: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

interface Plinth {
  readonly glow: THREE.MeshBasicMaterial;
  readonly label: THREE.Sprite;
  readonly kind: ShopRow['kind'];
  readonly id: string;
}

/**
 * The shop wall: a board on the east side of the hall, mirrored to the armoury.
 * Each plinth carries a floating token, a price tag and a glow that turns cyan
 * once the item is owned. Render only; `shopAt` decides when the panel is up.
 */
export class ShopView {
  private readonly group = new THREE.Group();
  private readonly plinths: Plinth[] = [];
  private shown = '';

  constructor(scene: THREE.Scene) {
    this.group.name = 'shop';
    const { rack } = SHOP;
    // Rows come from the shared catalogue, so the wall cannot list something the
    // panel does not sell, and a new pose or skin shows up on its own.
    const items: Array<{ id: string; kind: ShopRow['kind']; name: string }> = [
      ...POSES.map((pose) => ({ id: pose.id, kind: 'pose' as const, name: pose.name })),
      ...SKINS.map((skin) => ({ id: skin.id, kind: 'skin' as const, name: skin.name })),
    ];
    const span = (items.length - 1) * rack.spacing;
    const centre = SHOP.pos.z;

    // Backboard against the east wall (its inner face is x = 23), racks in front.
    this.group.add(box(0.14, 2.5, span + 2.6, frameMat, rack.x + 0.3, 1.55, centre));
    this.group.add(sign(centre));

    items.forEach((item, index) => {
      // Cheapest at the far end, read from the floor mark: the player faces +x.
      const z = centre + span / 2 - index * rack.spacing;
      this.group.add(box(0.6, 0.1, 1.5, shelfMat, rack.x, rack.height - 0.12, z));

      const token = new THREE.Mesh(
        item.kind === 'pose'
          ? new THREE.OctahedronGeometry(0.26)
          : new THREE.BoxGeometry(0.38, 0.38, 0.38),
        new THREE.MeshStandardMaterial({
          color: item.kind === 'pose' ? POSE : SKIN,
          emissive: item.kind === 'pose' ? POSE : SKIN,
          emissiveIntensity: 0.75,
          roughness: 0.35,
        }),
      );
      token.position.set(rack.x, rack.height + 0.28, z);
      token.castShadow = true;
      this.group.add(token);

      const glow = new THREE.MeshBasicMaterial({ color: LOCKED });
      this.group.add(box(0.08, 0.035, 1.4, glow, rack.x - 0.26, rack.height - 0.2, z));

      const label = tag(item.name, '');
      label.position.set(rack.x - 0.42, rack.height + 0.72, z);
      this.group.add(label);
      this.plinths.push({ glow, label, kind: item.kind, id: item.id });
    });

    // Floor mark, paint like the queue pads so it never collides.
    const ringMat = new THREE.MeshBasicMaterial({
      color: OWNED,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(SHOP.radius * 0.5, SHOP.radius * 0.58, 40),
      ringMat,
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(SHOP.pos.x, 0.05, SHOP.pos.z);
    this.group.add(ring);

    this.group.visible = false;
    scene.add(this.group);
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  /** Repaints tags only when a row's state actually changed. */
  sync(rows: readonly ShopRow[]): void {
    const signature = rows.map((row) => `${row.id}:${row.detail}`).join('|');
    if (signature === this.shown) return;
    this.shown = signature;
    for (const plinth of this.plinths) {
      const row = rows.find((entry) => entry.kind === plinth.kind && entry.id === plinth.id);
      if (!row) continue;
      plinth.glow.color.set(row.owned ? OWNED : LOCKED);
      const old = plinth.label.material.map;
      plinth.label.material.map = tagTexture(row.name, row.detail, !row.owned);
      plinth.label.material.needsUpdate = true;
      old?.dispose();
    }
  }
}

function sign(centre: number): THREE.Sprite {
  const sprite = textSprite('SHOP', 'POSES AND SKINS, PAID IN SCRAP', false, 3.4, 0.85);
  sprite.position.set(SHOP.rack.x - 0.2, 2.62, centre);
  return sprite;
}

function tag(title: string, line: string): THREE.Sprite {
  return textSprite(title, line, true, 2.1, 0.56);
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
    ctx.font = 'bold 40px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText(title, canvas.width / 2, line ? 44 : 64);
    if (line) {
      ctx.shadowBlur = 10;
      ctx.fillStyle = locked ? '#f4d6da' : '#dffaff';
      ctx.font = 'bold 28px ui-monospace, Menlo, Consolas, monospace';
      ctx.fillText(line, canvas.width / 2, 92);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
