import * as THREE from 'three';
import type { Vec3 } from '../../shared/types';
import { glowTexture, impactTexture } from './textures';

interface Tracer {
  line: THREE.Line;
  material: THREE.LineBasicMaterial;
  ttl: number;
  max: number;
}

interface Puff {
  sprite: THREE.Sprite;
  material: THREE.SpriteMaterial;
  ttl: number;
  max: number;
  rise: number;
  grow: number;
}

interface Spark {
  sprite: THREE.Sprite;
  material: THREE.SpriteMaterial;
  vel: THREE.Vector3;
  ttl: number;
  max: number;
}

/**
 * All combat feedback is built from pooled, procedurally textured sprites and
 * short-lived dynamic lights. No image or audio files are involved.
 */
export class Effects {
  private tracers: Tracer[] = [];
  private puffs: Puff[] = [];
  private sparks: Spark[] = [];
  private glow = glowTexture();
  private impactMap = impactTexture();
  private flash: THREE.PointLight;

  constructor(private scene: THREE.Scene) {
    this.flash = new THREE.PointLight(0xffb066, 0, 9, 2);
    scene.add(this.flash);
  }

  tracer(from: Vec3, to: Vec3): void {
    const geometry = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(from.x, from.y, from.z),
      new THREE.Vector3(to.x, to.y, to.z),
    ]);
    const material = new THREE.LineBasicMaterial({
      color: 0xffe3ae,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const line = new THREE.Line(geometry, material);
    line.frustumCulled = false;
    this.scene.add(line);
    this.tracers.push({ line, material, ttl: 0.07, max: 0.07 });
  }

  muzzle(at: Vec3): void {
    this.addPuff(at, 0.62, 0.07, 0xffc46b, 0, 1.4);
    this.addPuff(at, 0.22, 0.05, 0xfff4d0, 0, 0);
    this.flash.position.set(at.x, at.y, at.z);
    this.flash.intensity = 26;
  }

  impact(at: Vec3): void {
    this.addPuff(at, 0.4, 0.22, 0xffffff, 0.9, 2.6);
    this.hitSpark(at, 0xfff0c8, 4);
  }

  /** Neon spray on a player hit, tinted by the victim's team colour. */
  hitSpark(at: Vec3, color = 0xff6b82, count = 7): void {
    for (let i = 0; i < count; i++) {
      const material = new THREE.SpriteMaterial({
        map: this.glow,
        color,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const sprite = new THREE.Sprite(material);
      sprite.position.set(at.x, at.y, at.z);
      sprite.scale.setScalar(0.11 + Math.random() * 0.1);
      this.scene.add(sprite);
      const speed = 2 + Math.random() * 5;
      const angle = Math.random() * Math.PI * 2;
      const lift = 0.4 + Math.random() * 0.9;
      const ttl = 0.18 + Math.random() * 0.18;
      this.sparks.push({
        sprite,
        material,
        vel: new THREE.Vector3(Math.cos(angle) * speed, lift * speed * 0.5, Math.sin(angle) * speed),
        ttl,
        max: ttl,
      });
    }
    while (this.sparks.length > 90) {
      const oldest = this.sparks.shift();
      if (!oldest) break;
      this.scene.remove(oldest.sprite);
      oldest.material.dispose();
    }
  }

  private addPuff(at: Vec3, size: number, ttl: number, color: number, rise: number, grow: number): void {
    const material = new THREE.SpriteMaterial({
      map: size > 0.3 ? this.glow : this.impactMap,
      color,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const sprite = new THREE.Sprite(material);
    sprite.position.set(at.x, at.y, at.z);
    sprite.scale.setScalar(size);
    this.scene.add(sprite);
    this.puffs.push({ sprite, material, ttl, max: ttl, rise, grow });
  }

  update(dt: number): void {
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      if (!t) continue;
      t.ttl -= dt;
      t.material.opacity = Math.max(0, t.ttl / t.max) * 0.9;
      if (t.ttl <= 0) {
        this.scene.remove(t.line);
        t.line.geometry.dispose();
        t.material.dispose();
        this.tracers.splice(i, 1);
      }
    }

    for (let i = this.puffs.length - 1; i >= 0; i--) {
      const p = this.puffs[i];
      if (!p) continue;
      p.ttl -= dt;
      const k = Math.max(0, p.ttl / p.max);
      p.material.opacity = k;
      p.sprite.scale.setScalar(p.sprite.scale.x * (1 + dt * p.grow));
      p.sprite.position.y += p.rise * dt;
      if (p.ttl <= 0) {
        this.scene.remove(p.sprite);
        p.material.dispose();
        this.puffs.splice(i, 1);
      }
    }

    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const s = this.sparks[i];
      if (!s) continue;
      s.ttl -= dt;
      s.vel.y -= 16 * dt;
      s.sprite.position.x += s.vel.x * dt;
      s.sprite.position.y += s.vel.y * dt;
      s.sprite.position.z += s.vel.z * dt;
      s.material.opacity = Math.max(0, s.ttl / s.max);
      if (s.ttl <= 0) {
        this.scene.remove(s.sprite);
        s.material.dispose();
        this.sparks.splice(i, 1);
      }
    }

    this.flash.intensity = Math.max(0, this.flash.intensity - dt * 320);
  }
}
