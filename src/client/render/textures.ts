import * as THREE from 'three';

/**
 * Every texture in the game is drawn here at runtime: no image files, no
 * downloads, nothing traced from another game's assets. Pixel art is drawn on
 * small canvases and sampled with NearestFilter.
 */
const cache = new Map<string, THREE.CanvasTexture>();

type Draw = (ctx: CanvasRenderingContext2D, size: number) => void;

function texture(key: string, size: number, draw: Draw, repeat = 1): THREE.CanvasTexture {
  const cached = cache.get(key);
  if (cached) return cached;

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is unavailable');

  draw(ctx, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  cache.set(key, tex);
  return tex;
}

function speckle(ctx: CanvasRenderingContext2D, size: number, colors: string[], count: number): void {
  for (let i = 0; i < count; i++) {
    ctx.fillStyle = colors[Math.floor(Math.random() * colors.length)] ?? colors[0] ?? '#000';
    ctx.fillRect(Math.floor(Math.random() * size), Math.floor(Math.random() * size), 1, 1);
  }
}

export function floorTexture(): THREE.CanvasTexture {
  return texture(
    'floor',
    32,
    (ctx, s) => {
      ctx.fillStyle = '#f5f1e6';
      ctx.fillRect(0, 0, s, s);
      speckle(ctx, s, ['#ede8da', '#fbf8f0', '#e7e1d0'], 260);
      ctx.fillStyle = '#dcd5c2';
      ctx.fillRect(0, 0, s, 1);
      ctx.fillRect(0, 0, 1, s);
    },
    24,
  );
}

export function crateTexture(): THREE.CanvasTexture {
  return texture('crate', 32, (ctx, s) => {
    ctx.fillStyle = '#f1ecdc';
    ctx.fillRect(0, 0, s, s);
    speckle(ctx, s, ['#eae4d2', '#f8f4e8', '#e3ddc9'], 140);
    ctx.fillStyle = '#d3cbb6';
    for (let x = 4; x < s; x += 8) ctx.fillRect(x, 2, 1, s - 4);
    ctx.strokeStyle = '#c8bfa8';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, s - 2, s - 2);
    ctx.fillStyle = '#b8ae98';
    ctx.fillRect(2, 2, 3, 2);
    ctx.fillRect(s - 5, s - 4, 3, 2);
  });
}

export function bodyTexture(base: string, dark: string, light: string): THREE.CanvasTexture {
  return texture(`body:${base}`, 16, (ctx, s) => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, s, s);
    speckle(ctx, s, [dark, light, base], 44);
    ctx.fillStyle = dark;
    ctx.fillRect(0, 0, s, 1);
    ctx.fillRect(0, s - 1, s, 1);
    ctx.fillStyle = light;
    ctx.fillRect(1, 2, 3, 1);
  });
}

export function gunmetalTexture(): THREE.CanvasTexture {
  return texture('gunmetal', 16, (ctx, s) => {
    ctx.fillStyle = '#3d444f';
    ctx.fillRect(0, 0, s, s);
    speckle(ctx, s, ['#4b5460', '#2c3138', '#59626f'], 90);
    ctx.fillStyle = '#606a78';
    ctx.fillRect(0, 1, s, 1);
  });
}

export function bladeTexture(): THREE.CanvasTexture {
  return texture('blade', 16, (ctx, s) => {
    ctx.fillStyle = '#3a1016';
    ctx.fillRect(0, 0, s, s);
    speckle(ctx, s, ['#5c1822', '#8f2230', '#2a0b10'], 70);
  });
}

export function medkitTexture(): THREE.CanvasTexture {
  return texture('medkit', 32, (ctx, s) => {
    ctx.fillStyle = '#f7f4ea';
    ctx.fillRect(0, 0, s, s);
    ctx.strokeStyle = '#cfc8b6';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, s - 2, s - 2);
    ctx.fillStyle = '#e01f37';
    ctx.fillRect(s / 2 - 3, 6, 6, s - 12);
    ctx.fillRect(6, s / 2 - 3, s - 12, 6);
  });
}

export function glowTexture(): THREE.CanvasTexture {
  const cached = cache.get('glow');
  if (cached) return cached;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is unavailable');
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.35, 'rgba(255,208,130,0.85)');
  gradient.addColorStop(1, 'rgba(255,120,40,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  cache.set('glow', tex);
  return tex;
}

/**
 * A crisp cross for the point a shot landed. White inside a dark outline, so
 * it reads over the pale sand and over a body; the sprite tints it per hit.
 */
export function hitMarkerTexture(): THREE.CanvasTexture {
  return texture('hitmark', 32, (ctx, s) => {
    const pad = 5;
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(12, 10, 16, 0.92)';
    ctx.lineWidth = 9;
    ctx.beginPath();
    ctx.moveTo(pad, pad);
    ctx.lineTo(s - pad, s - pad);
    ctx.moveTo(s - pad, pad);
    ctx.lineTo(pad, s - pad);
    ctx.stroke();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 5;
    ctx.stroke();
  });
}

export function impactTexture(): THREE.CanvasTexture {
  return texture('impact', 16, (ctx, s) => {
    ctx.fillStyle = 'rgba(0,0,0,0)';
    ctx.fillRect(0, 0, s, s);
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(s / 2, s / 2, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffd9a0';
    ctx.beginPath();
    ctx.arc(s / 2, s / 2, 3, 0, Math.PI * 2);
    ctx.fill();
  });
}

/** Soft sun disc for the sky; drawn here so the game ships no image files. */
export function sunTexture(): THREE.CanvasTexture {
  const cached = cache.get('sun');
  if (cached) return cached;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is unavailable');
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(255,255,246,1)');
  gradient.addColorStop(0.16, 'rgba(255,246,214,0.95)');
  gradient.addColorStop(0.34, 'rgba(255,223,160,0.32)');
  gradient.addColorStop(1, 'rgba(255,200,120,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  cache.set('sun', tex);
  return tex;
}
