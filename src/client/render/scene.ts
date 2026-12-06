import * as THREE from 'three';
import { sunTexture } from './textures';

export interface View {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  sun: THREE.DirectionalLight;
}

const HORIZON = '#f2ecde';

/** Vertical sky gradient, painted at runtime and used as an equirect background. */
function skyTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is unavailable');

  const gradient = ctx.createLinearGradient(0, 0, 0, 256);
  gradient.addColorStop(0, '#9fc6df');
  gradient.addColorStop(0.28, '#c6dbe3');
  gradient.addColorStop(0.5, '#e6e3d8');
  gradient.addColorStop(0.68, HORIZON);
  gradient.addColorStop(1, '#f7f2e6');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 4, 256);

  const tex = new THREE.CanvasTexture(canvas);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

export function createView(canvas: HTMLCanvasElement): View {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.28;

  const scene = new THREE.Scene();
  scene.background = skyTexture();
  scene.fog = new THREE.Fog(HORIZON, 78, 195);

  const camera = new THREE.PerspectiveCamera(78, window.innerWidth / window.innerHeight, 0.05, 320);
  camera.rotation.order = 'YXZ';
  // The camera is part of the graph so first-person props (the held gun) can
  // hang off it and inherit every movement the body camera makes.
  scene.add(camera);

  // Warm key light from the spawn side: the far wall and floor read lit, and
  // shadows fall away from the camera instead of hiding behind every block.
  const sun = new THREE.DirectionalLight(0xffe8c2, 4.15);
  sun.position.set(24, 30, 26);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -27;
  sun.shadow.camera.right = 27;
  sun.shadow.camera.top = 27;
  sun.shadow.camera.bottom = -27;
  sun.shadow.camera.near = 2;
  sun.shadow.camera.far = 110;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.028;
  sun.target.position.set(0, 0, 0);
  scene.add(sun);
  scene.add(sun.target);

  // Warm sky fill keeps shaded cream walls cream instead of concrete grey.
  const hemi = new THREE.HemisphereLight(0xfff1dc, 0xcfc2ab, 0.52);
  scene.add(hemi);

  // Cool bounce from the opposite side separates the shadow side from the sky.
  const bounce = new THREE.DirectionalLight(0xcfe2ff, 0.4);
  bounce.position.set(-24, 12, 18);
  scene.add(bounce);

  // A soft disc where the sun sits, so the sky has a light source you can find.
  const sunDisc = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: sunTexture(),
      color: 0xfff6dc,
      transparent: true,
      depthWrite: false,
      fog: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  const sunDir = new THREE.Vector3(24, 30, 26).normalize();
  sunDisc.position.copy(sunDir.multiplyScalar(150));
  sunDisc.scale.set(30, 30, 1);
  scene.add(sunDisc);

  return { renderer, scene, camera, sun };
}

/**
 * Drops the two costs that dominate a weak integrated GPU: the extra pixels of
 * a high pixel ratio (a 2x screen is four times the fill) and the shadow pass,
 * which redraws the arena at map size every frame.
 *
 * Frame time is input latency in this game - input is sampled per simulation
 * tick inside the render frame - so a machine under about 22 fps is fighting
 * its own GPU as well as the network. Only the slow-machine fallback calls
 * this, once.
 */
export function lightenGpuLoad(view: View): void {
  if (view.renderer.getPixelRatio() > 1) view.renderer.setPixelRatio(1);
  const shadow = view.sun.shadow;
  if (shadow.mapSize.x <= 1024) return;
  // Half the map is a quarter of the shadow fill. Three builds a fresh render
  // target at the next frame, so this cannot leave the old map on screen.
  shadow.map?.dispose();
  shadow.map = null;
  shadow.mapSize.set(1024, 1024);
}
