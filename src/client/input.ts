import type { InputFrame } from '../shared/types';
import { clamp } from '../shared/math';

const SENSITIVITY = 0.0022;

const SLIDE_CODES = new Set(['KeyC', 'ControlLeft', 'ControlRight']);
const SPRINT_CODES = new Set(['ShiftLeft', 'ShiftRight']);

/**
 * A slide press stays live this long, so a press that lands a tick before the
 * player reaches sprint speed (or a tick before touching down) still slides
 * instead of being silently dropped.
 */
const SLIDE_BUFFER_MS = 130;

/** Releasing sprint and pressing it again inside this window asks for a slide. */
const DOUBLE_TAP_MS = 280;

export class InputController {
  yaw = 0;
  pitch = 0;
  /**
   * Mouse travel is divided by this while the sights are up: a zoomed lens
   * makes the same hand movement cover a smaller angle on screen.
   */
  zoom = 1;

  private keys = new Set<string>();
  private jumpQueued = false;
  private slideRequestedAt = -Infinity;
  private sprintReleasedAt = -Infinity;
  private reloadQueued = false;
  private slotQueued: number | null = null;
  private fireHeld = false;
  private aimHeld = false;
  private locked = false;
  private seq = 0;
  /** Mouse deltas before this are the pointer-capture warp, not the player. */
  private ignoreMovesUntil = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private onLockChange: (locked: boolean) => void,
  ) {
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleBlur);
    document.addEventListener('pointerlockchange', this.handleLockChange);
    canvas.addEventListener('mousedown', this.handleMouseDown);
    window.addEventListener('mouseup', this.handleMouseUp);
    window.addEventListener('mousemove', this.handleMouseMove);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  get isLocked(): boolean {
    return this.locked;
  }

  requestLock(): void {
    const result = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
    if (result && typeof result.catch === 'function') result.catch(() => undefined);
  }

  /** One InputFrame per simulation tick; edges are consumed here. */
  sample(): InputFrame {
    this.seq++;
    const forward = (this.key('KeyW') ? 1 : 0) - (this.key('KeyS') ? 1 : 0);
    const right = (this.key('KeyD') ? 1 : 0) - (this.key('KeyA') ? 1 : 0);
    const frame: InputFrame = {
      seq: this.seq,
      forward,
      right,
      yaw: this.yaw,
      pitch: this.pitch,
      sprint: this.key('ShiftLeft') || this.key('ShiftRight'),
      jump: this.jumpQueued,
      slide: performance.now() - this.slideRequestedAt <= SLIDE_BUFFER_MS,
      fire: this.fireHeld,
      aim: this.aimHeld,
      reload: this.reloadQueued,
      slot: this.slotQueued,
    };
    this.jumpQueued = false;
    this.reloadQueued = false;
    this.slotQueued = null;
    return frame;
  }

  private key(code: string): boolean {
    return this.keys.has(code);
  }

  /**
   * Slide is matched on the character as well as the physical key, because a
   * remapped or non-QWERTY keyboard (ChromeOS lets you remap Ctrl, Search and
   * Alt, and offers Dvorak/Colemak layouts) can deliver the key you pressed as
   * a different `code` than the one printed on it.
   */
  private slideKey(event: KeyboardEvent): boolean {
    const key = event.key.toLowerCase();
    return SLIDE_CODES.has(event.code) || key === 'c' || event.key === 'Control';
  }

  private requestSlide(): void {
    this.slideRequestedAt = performance.now();
  }

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.locked) return;
    if (event.repeat) {
      if (event.code === 'Space' || this.slideKey(event)) event.preventDefault();
      return;
    }
    this.keys.add(event.code);
    if (event.code === 'Space') {
      event.preventDefault();
      this.jumpQueued = true;
    }
    if (this.slideKey(event)) {
      // Ctrl+C would otherwise be taken by the browser as copy.
      event.preventDefault();
      this.requestSlide();
    }
    // Double-tapping sprint slides without needing a third key held down, which
    // is what laptop keyboards (Chromebooks included) fail to report: two-key
    // rollover blocks the third key of Shift + W + C.
    if (SPRINT_CODES.has(event.code) && performance.now() - this.sprintReleasedAt <= DOUBLE_TAP_MS) {
      this.requestSlide();
    }
    if (event.code === 'KeyR') this.reloadQueued = true;
    if (event.code.startsWith('Digit')) {
      const n = Number(event.code.slice(5));
      if (n >= 1 && n <= 4) this.slotQueued = n - 1;
    }
  };

  private handleKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
    if (SPRINT_CODES.has(event.code)) this.sprintReleasedAt = performance.now();
  };

  private handleBlur = (): void => {
    this.keys.clear();
    this.fireHeld = false;
    this.aimHeld = false;
  };

  private handleLockChange = (): void => {
    this.locked = document.pointerLockElement === this.canvas;
    if (!this.locked) {
      this.keys.clear();
      this.fireHeld = false;
      this.aimHeld = false;
    } else {
      // Capturing the pointer warps it to the middle of the screen and reports
      // that jump as mouse movement, which used to fling the view wherever the
      // cursor happened to be when you clicked. Ignore the first frames.
      this.ignoreMovesUntil = performance.now() + 120;
    }
    this.onLockChange(this.locked);
  };

  private handleMouseDown = (event: MouseEvent): void => {
    if (!this.locked) {
      this.requestLock();
      return;
    }
    if (event.button === 0) this.fireHeld = true;
    // Right mouse is the sights, held. The old slide trigger moves to the
    // middle button, which keeps the mouse as a slide input for keyboards that
    // cannot report Shift + W + C at once.
    if (event.button === 2) {
      event.preventDefault();
      this.aimHeld = true;
    }
    if (event.button === 1) {
      event.preventDefault();
      this.requestSlide();
    }
  };

  private handleMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) this.fireHeld = false;
    if (event.button === 2) this.aimHeld = false;
  };

  private handleMouseMove = (event: MouseEvent): void => {
    if (!this.locked || performance.now() < this.ignoreMovesUntil) return;
    // Capturing the pointer warps it to the middle of the screen and reports
    // that jump as one huge movement event - often on the click that follows,
    // not on the lock itself, which is why a time window alone misses it. A real
    // mouse cannot cover this far between two events (a fast flick is tens of
    // pixels a frame), so a warp-sized delta is dropped. Aiming is unaffected.
    if (Math.abs(event.movementX) > 200 || Math.abs(event.movementY) > 200) return;
    this.yaw -= event.movementX * SENSITIVITY * this.zoom;
    this.pitch = clamp(this.pitch - event.movementY * SENSITIVITY * this.zoom, -1.3, 1.3);
  };
}
