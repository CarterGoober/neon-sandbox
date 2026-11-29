import type { InputFrame } from '../shared/types';
import { clamp } from '../shared/math';

const SENSITIVITY = 0.0022;

export class InputController {
  yaw = 0;
  pitch = 0;

  private keys = new Set<string>();
  private jumpQueued = false;
  private slideQueued = false;
  private reloadQueued = false;
  private slotQueued: number | null = null;
  private fireHeld = false;
  private locked = false;
  private seq = 0;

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
      slide: this.slideQueued,
      fire: this.fireHeld,
      reload: this.reloadQueued,
      slot: this.slotQueued,
    };
    this.jumpQueued = false;
    this.slideQueued = false;
    this.reloadQueued = false;
    this.slotQueued = null;
    return frame;
  }

  private key(code: string): boolean {
    return this.keys.has(code);
  }

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.locked) return;
    if (event.repeat) {
      if (event.code === 'Space') event.preventDefault();
      return;
    }
    this.keys.add(event.code);
    if (event.code === 'Space') {
      event.preventDefault();
      this.jumpQueued = true;
    }
    if (event.code === 'ControlLeft' || event.code === 'KeyC') this.slideQueued = true;
    if (event.code === 'KeyR') this.reloadQueued = true;
    if (event.code.startsWith('Digit')) {
      const n = Number(event.code.slice(5));
      if (n >= 1 && n <= 4) this.slotQueued = n - 1;
    }
  };

  private handleKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  private handleBlur = (): void => {
    this.keys.clear();
    this.fireHeld = false;
  };

  private handleLockChange = (): void => {
    this.locked = document.pointerLockElement === this.canvas;
    if (!this.locked) {
      this.keys.clear();
      this.fireHeld = false;
    }
    this.onLockChange(this.locked);
  };

  private handleMouseDown = (event: MouseEvent): void => {
    if (!this.locked) {
      this.requestLock();
      return;
    }
    if (event.button === 0) this.fireHeld = true;
  };

  private handleMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) this.fireHeld = false;
  };

  private handleMouseMove = (event: MouseEvent): void => {
    if (!this.locked) return;
    this.yaw -= event.movementX * SENSITIVITY;
    this.pitch = clamp(this.pitch - event.movementY * SENSITIVITY, -1.3, 1.3);
  };
}
