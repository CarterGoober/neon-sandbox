import '../style.css';
import { createSandboxArena } from '../shared/arena';
import { createView } from './render/scene';
import { buildArena } from './render/arena';
import { CharacterView, paletteForTeam } from './render/character';
import { Effects } from './render/effects';
import { Hud } from './ui/hud';
import { InputController } from './input';
import { LocalTransport } from './net/local';
import { SocketTransport, type DuelEvents } from './net/socket';
import { HostTransport } from './net/host';
import type { BotDifficulty } from '../shared/bots';
import { GuestTransport } from './net/guest';
import { hostLink, guestLink, type GuestLink, type HostLink } from './net/webrtc';
import type { Link } from './net/link';
import type { Transport } from './net/transport';
import { GameAudio } from './audio';
import { cameraPose, eyePosition, muzzlePosition } from '../shared/combat';
import { clamp, forwardFromYawPitch, rightFromYaw } from '../shared/math';
import type { PlayerState, SimEvent, Vec3 } from '../shared/types';

const BASE_FOV = 78;
const SPRINT_FOV = 3;
const SLIDE_FOV = 9;
const TOKEN_KEY = 'neon.token';
/** Practice restarts a lost round in about the time the burial takes. */
const PRACTICE_INTERMISSION = 3.4;
/** How long the camera stays on your own body before spectating takes over. */
const BURIAL_HOLD_MS = 3000;
/** Lens radius kept out of solids when the death or spectate camera is placed. */
const CAMERA_CLEARANCE = 0.3;

const canvas = document.getElementById('game') as HTMLCanvasElement | null;
if (!canvas) throw new Error('Game canvas is missing');

const view = createView(canvas);
const arena = createSandboxArena();
buildArena(arena, view.scene);
const effects = new Effects(view.scene);
const hud = new Hud();
const audio = new GameAudio();

const startScreen = document.getElementById('start-screen');
const resultScreen = document.getElementById('result');
const lobbyBox = document.getElementById('lobby');
const lobbyStatus = document.getElementById('lobby-status');
const panelTag = startScreen?.querySelector('.tag') as HTMLElement | null;
const playButton = document.getElementById('play-button') as HTMLButtonElement | null;
const quickMatchButton = document.getElementById('quick-match') as HTMLButtonElement | null;
const practiceButton = document.getElementById('practice') as HTMLButtonElement | null;
const difficultyButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('#difficulty button[data-difficulty]'),
);
const formatButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('#format button[data-format]'),
);
const callsignInput = document.getElementById('callsign') as HTMLInputElement | null;
const hostOnlineButton = document.getElementById('host-online') as HTMLButtonElement | null;
const joinOnlineButton = document.getElementById('join-online') as HTMLButtonElement | null;
const peerBox = document.getElementById('peer-box');
const peerCode = document.getElementById('peer-code') as HTMLTextAreaElement | null;
const peerHint = document.getElementById('peer-hint');
const peerNextButton = document.getElementById('peer-next') as HTMLButtonElement | null;
const modeLabel = document.getElementById('mode-label');
const netStatus = document.getElementById('net-status');
const audioState = document.getElementById('audio-state');
const resultTitle = document.getElementById('result-title');
const resultScore = document.getElementById('result-score');
const resultButton = document.getElementById('result-exit') as HTMLButtonElement | null;

type LobbyState = 'lobby' | 'searching' | 'ready' | 'paused';

let transport: Transport | null = null;
let lobbyState: LobbyState = 'lobby';
let showingResult = false;
let shake = 0;
let recoil = 0;
let fov = BASE_FOV;
let wasGrounded = true;
let botDifficulty: BotDifficulty = 'medium';
let practiceFormat: '1v1' | '2v2' = '2v2';
/** Corpse we are holding the camera on, and when the burial beat ends. */
let bodyCamId: string | null = null;
let bodyCamUntil = 0;

/** Difficulty is chosen in the lobby and applied to every bot of the next match. */
function setDifficulty(next: BotDifficulty): void {
  botDifficulty = next;
  for (const button of difficultyButtons) {
    const on = button.dataset.difficulty === next;
    button.classList.toggle('selected', on);
    button.setAttribute('aria-pressed', String(on));
  }
}

function setFormat(next: '1v1' | '2v2'): void {
  practiceFormat = next;
  for (const button of formatButtons) {
    const on = button.dataset.format === next;
    button.classList.toggle('selected', on);
    button.setAttribute('aria-pressed', String(on));
  }
}

function show(element: HTMLElement | null, visible: boolean): void {
  element?.classList.toggle('hidden', !visible);
}

function setStatus(text: string): void {
  if (lobbyStatus) lobbyStatus.textContent = text;
}

function setNet(text: string): void {
  if (netStatus) netStatus.textContent = text;
}

function readToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function writeToken(token: string): void {
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Private browsing can refuse storage; the session still works without it.
  }
}

function applyScreen(): void {
  if (!startScreen) return;
  startScreen.classList.toggle('hidden', input.isLocked || showingResult);
  show(lobbyBox, lobbyState === 'lobby' || lobbyState === 'searching');
  show(playButton, lobbyState === 'ready' || lobbyState === 'paused');
  if (playButton) playButton.textContent = lobbyState === 'paused' ? 'RESUME' : 'DROP IN';

  if (!panelTag) return;
  if (input.isLocked) {
    panelTag.textContent = transport?.mode === 'duel' ? 'ONLINE DUEL' : 'PRACTICE MATCH';
  } else if (lobbyState === 'searching') {
    panelTag.textContent = 'SEARCHING FOR OPPONENT';
  } else if (lobbyState === 'ready') {
    panelTag.textContent = 'MATCH FOUND';
  } else if (lobbyState === 'paused') {
    panelTag.textContent = 'PAUSED · CLICK TO RESUME';
  } else {
    panelTag.textContent = 'ONLINE 1V1 · PRACTICE';
  }
}

function setLobby(state: LobbyState): void {
  lobbyState = state;
  applyScreen();
}

const input = new InputController(canvas, (locked) => {
  if (locked && transport) lobbyState = 'paused';
  if (!locked && !transport && !showingResult) lobbyState = 'lobby';
  // Pausing must stop the character, not just the local loop: the server would
  // otherwise keep applying the last frame (walking and firing while paused).
  if (!locked) transport?.releaseInput();
  applyScreen();
  if (locked) {
    audio.ensure();
    audio.ui();
  }
});

// Mute is available even while paused, so it is handled outside pointer lock.
window.addEventListener('keydown', (event) => {
  if (event.code !== 'KeyM') return;
  const muted = audio.toggleMute();
  audioState?.classList.toggle('on', muted);
});

const characterViews = new Map<string, CharacterView>();

function syncViews(states: PlayerState[], dt: number): void {
  const present = new Set<string>();
  for (const state of states) {
    present.add(state.id);
    let cv = characterViews.get(state.id);
    if (!cv) {
      cv = new CharacterView(paletteForTeam(state.team));
      view.scene.add(cv.root);
      characterViews.set(state.id, cv);
    }
    cv.update(state, dt);
  }
  for (const [id, cv] of characterViews) {
    if (present.has(id)) continue;
    view.scene.remove(cv.root);
    cv.dispose();
    characterViews.delete(id);
  }
}

/**
 * The render camera is the shared aim rig: the same origin and direction the
 * bullets use, already pulled in off walls by cameraPose. There is no second
 * camera collision here, so the crosshair can never disagree with the shot.
 */
function placeCamera(local: PlayerState): void {
  const pose = cameraPose(local, arena);
  view.camera.position.set(pose.origin.x, pose.origin.y, pose.origin.z);
  view.camera.rotation.set(local.pitch, local.yaw, 0);

  // When a wall squeezes the camera onto the shoulder, hide our own model so
  // the view does not end up inside the character.
  const eye = eyePosition(local);
  const camDistance = Math.hypot(
    pose.origin.x - eye.x,
    pose.origin.y - eye.y,
    pose.origin.z - eye.z,
  );
  const self = characterViews.get(local.id);
  if (self) self.root.visible = camDistance > 1.15;
}

function cameraBlocked(p: Vec3): boolean {
  for (const solid of arena.solids) {
    if (
      p.x > solid.min.x - CAMERA_CLEARANCE &&
      p.x < solid.max.x + CAMERA_CLEARANCE &&
      p.y > solid.min.y - CAMERA_CLEARANCE &&
      p.y < solid.max.y + CAMERA_CLEARANCE &&
      p.z > solid.min.z - CAMERA_CLEARANCE &&
      p.z < solid.max.z + CAMERA_CLEARANCE
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Walk the boom from the body out to the wanted spot and stop before the first
 * wall or crate. Without this, dying next to cover puts the burial camera
 * inside geometry and the screen fills with one flat unlit surface.
 */
function clearBoom(focus: Vec3, wanted: Vec3): { pos: Vec3; reach: number } {
  let reach = 0.18;
  for (let i = 1; i <= 20; i++) {
    const t = i / 20;
    const p: Vec3 = {
      x: focus.x + (wanted.x - focus.x) * t,
      y: focus.y + (wanted.y - focus.y) * t,
      z: focus.z + (wanted.z - focus.z) * t,
    };
    if (cameraBlocked(p)) break;
    reach = t;
  }
  return {
    pos: {
      x: focus.x + (wanted.x - focus.x) * reach,
      y: focus.y + (wanted.y - focus.y) * reach,
      z: focus.z + (wanted.z - focus.z) * reach,
    },
    reach,
  };
}

/**
 * Third-person shot around a point that can never end up inside geometry. When
 * the low boom is squeezed it tries a shorter, higher one and keeps whichever
 * stays furthest from the body, so a death in a corner still reads as a body.
 */
function orbitCamera(focus: Vec3, angle: number, radius: number, lift: number): void {
  const spot = (r: number, h: number): Vec3 => ({
    x: focus.x + Math.sin(angle) * r,
    y: focus.y + h,
    z: focus.z + Math.cos(angle) * r,
  });

  // Candidates are compared by how far the lens actually ends up from the body,
  // not by how much of its boom survived: a fully clear steep shot beats a low
  // one squeezed to arm's length against a wall.
  const boom = (r: number, h: number) => {
    const cleared = clearBoom(focus, spot(r, h));
    return { ...cleared, dist: cleared.reach * Math.hypot(r, h) };
  };

  // Keep the low three-quarter shot whenever it fits; only climb when a wall
  // or crate actually squeezes it, so the common death still reads as a body
  // on the floor rather than a map view.
  let best = boom(radius, lift);
  if (best.reach < 0.9) {
    for (const [r, h] of [
      [radius * 0.55, lift + 1.2],
      [0.3, 3.3],
    ] as const) {
      const alt = boom(r, h);
      if (alt.dist > best.dist) best = alt;
    }
  }

  view.camera.position.set(best.pos.x, best.pos.y, best.pos.z);
  view.camera.lookAt(focus.x, focus.y, focus.z);
}

/** Distance from a body to the closest other player, for framing decisions. */
function nearest(body: PlayerState, states: PlayerState[]): number {
  let nearest = Infinity;
  for (const p of states) {
    if (p.id === body.id) continue;
    nearest = Math.min(nearest, Math.hypot(p.pos.x - body.pos.x, p.pos.z - body.pos.z));
  }
  return nearest;
}

/**
 * Death cam. It holds on the body for the whole burial beat - that is the shot
 * the grave animation plays in - and only then does the frame hand over to a
 * teammate. With nobody left it keeps the grave in frame until the reset.
 */
function burialCamera(body: PlayerState, states: PlayerState[], nowMs: number): void {
  const t = nowMs / 1000;
  // The corpse topples forward from its feet, so frame the middle of the body
  // rather than the spot it died standing on; otherwise the shot looks past it.
  const forward = forwardFromYawPitch(body.yaw, 0);
  const focus: Vec3 = {
    x: body.pos.x + forward.x * 0.85,
    y: body.pos.y + 0.35,
    z: body.pos.z + forward.z * 0.85,
  };

  // The killer usually ends up standing over the body, which can fill any
  // eye-level shot. Try sides around the corpse and take the one where nobody
  // sits between the lens and the body, since a body in front of the killer is
  // the shot we want (and the reverse is a close-up of a stranger's knees).
  const base = body.yaw + 0.4 + Math.sin(t * 0.3) * 0.1;
  const radius = nearest(body, states) < 2.5 ? 1.6 : 2.5;
  let angle = base;
  let bestScore = -Infinity;
  for (let i = 0; i < 10; i++) {
    const probe = base + (i / 10) * Math.PI * 2;
    const cx = focus.x + Math.sin(probe) * radius;
    const cz = focus.z + Math.cos(probe) * radius;
    const vx = cx - focus.x;
    const vz = cz - focus.z;
    let score = 0;
    for (const p of states) {
      if (p.id === body.id) continue;
      const tSeg = ((p.pos.x - focus.x) * vx + (p.pos.z - focus.z) * vz) / (vx * vx + vz * vz);
      if (tSeg <= 0.05) continue; // behind the body, part of the shot
      const hold = clamp(tSeg, 0, 1);
      const dx = p.pos.x - (focus.x + vx * hold);
      const dz = p.pos.z - (focus.z + vz * hold);
      score += Math.min(Math.hypot(dx, dz), 2.5);
    }
    const cleared = clearBoom(focus, { x: cx, y: focus.y + 1.55, z: cz });
    if (cleared.reach < 0.85) score -= 5;
    if (score > bestScore) {
      bestScore = score;
      angle = probe;
    }
  }

  if (radius < 2) orbitCamera(focus, angle, radius, 2.9);
  else orbitCamera(focus, angle, radius, 1.55);
  const own = characterViews.get(body.id);
  if (own) own.root.visible = true;
}

/**
 * Spectator camera: third person over the teammate's shoulder, so you see what
 * they are aiming at instead of a close-up of their back.
 */
function spectateCamera(target: PlayerState): void {
  const forward = forwardFromYawPitch(target.yaw, 0);
  let focus: Vec3 = {
    x: target.pos.x + forward.x,
    y: target.pos.y + 1.25,
    z: target.pos.z + forward.z,
  };
  if (cameraBlocked(focus)) {
    focus = { x: target.pos.x, y: target.pos.y + 1.2, z: target.pos.z };
  }
  const angle = target.yaw + 0.3 + Math.sin(performance.now() / 1600) * 0.08;
  orbitCamera(focus, angle, 3.6, 1.5);
}

function seedAim(): void {
  if (!transport) return;
  const me = transport.getPlayer(transport.localId);
  if (!me) return;
  input.yaw = me.yaw;
  input.pitch = 0;
}

function clearViews(): void {
  for (const [, cv] of characterViews) {
    view.scene.remove(cv.root);
    cv.dispose();
  }
  characterViews.clear();
}

function activate(next: Transport): void {
  transport?.dispose();
  transport = next;
  clearViews();
  shake = 0;
  recoil = 0;
  fov = BASE_FOV;
  bodyCamId = null;
  bodyCamUntil = 0;
  document.body.classList.remove('dead-cam');
}

function hideResult(): void {
  showingResult = false;
  show(resultScreen, false);
}

function showResult(result: { winner: number; rounds: [number, number] }): void {
  const active = transport;
  const me = active ? active.getPlayer(active.localId) : undefined;
  const myTeam = me?.team ?? 0;
  showingResult = true;
  document.exitPointerLock();
  if (resultTitle) {
    resultTitle.textContent = result.winner === -1 ? 'DRAW' : result.winner === myTeam ? 'VICTORY' : 'DEFEAT';
  }
  if (resultScore) resultScore.textContent = `${result.rounds[0]} — ${result.rounds[1]} ROUNDS`;
  show(resultScreen, true);
  applyScreen();
}

function leaveToLobby(): void {
  transport?.dispose();
  transport = null;
  closePeer();
  clearViews();
  hideResult();
  lobbyState = 'lobby';
  setStatus('READY');
  if (modeLabel) modeLabel.textContent = 'ONLINE 1V1';
  setNet('OFFLINE');
  applyScreen();
}

function startPractice(): void {
  hideResult();
  const next = new LocalTransport(arena, {
    id: 'local',
    name: 'YOU',
    team: 0,
    // 1v1 is the learning format: one opponent, no teammate to wait on, and a
    // lost round is back in about three seconds instead of the full intermission.
    bots:
      practiceFormat === '1v1'
        ? [{ id: 'bot-kiln', name: 'KILN', team: 1 }]
        : [
            { id: 'bot-vex', name: 'VEX', team: 0 },
            { id: 'bot-null7', name: 'NULL-7', team: 1 },
            { id: 'bot-kiln', name: 'KILN', team: 1 },
          ],
    difficulty: botDifficulty,
    intermissionSeconds: PRACTICE_INTERMISSION,
    onOver: (result) => showResult(result),
  });
  activate(next);
  if (modeLabel) {
    modeLabel.textContent = `${practiceFormat.toUpperCase()} PRACTICE · ${botDifficulty.toUpperCase()}`;
  }
  setNet('LOCAL SIM');
  seedAim();
  audio.ensure();
  input.requestLock();
}

function callsign(): string {
  return (callsignInput?.value ?? '').trim().slice(0, 12) || 'PLAYER';
}

function duelEvents(): DuelEvents {
  return {
    onStatus: (text) => setNet(text),
    onWelcome: (token) => writeToken(token),
    onQueue: (waitedMs) => setStatus(`SEARCHING FOR OPPONENT · ${Math.floor(waitedMs / 1000)}S`),
    onMatch: (info) => {
      if (modeLabel) modeLabel.textContent = 'DUEL';
      if (info.resumed) {
        // Refresh rejoin: the duel is already running, so go straight into it and
        // ask for the mouse instead of a second DROP IN decision.
        const line = `RECONNECTED · VS ${info.opponent.name}`;
        setStatus(line);
        setNet(line);
        hideResult();
        seedAim();
        setLobby('paused');
        return;
      }
      setStatus(`MATCH FOUND · VS ${info.opponent.name}`);
      setLobby('ready');
    },
    onOver: (result) => showResult(result),
    onOpponent: (state) => {
      setNet(state === 'left' ? 'OPPONENT LOST · 20S GRACE' : 'OPPONENT RECONNECTED');
    },
    onError: (message) => setStatus(`ERROR · ${message}`),
  };
}

function startDuel(): void {
  hideResult();
  setLobby('searching');
  setStatus('CONNECTING TO SERVER…');

  // The socket opened at load may still be here waiting for a duel to resume.
  if (transport instanceof SocketTransport) {
    transport.queue(callsign());
    return;
  }

  const next = new SocketTransport({ arena, name: callsign(), token: readToken(), events: duelEvents() });
  activate(next);
  next.queue(callsign());
}

// --- peer-to-peer duel ---------------------------------------------------
// Two browsers connect directly over WebRTC. The deployed build has no
// signalling service, so the invite and reply codes travel by hand; once the
// channel is open, the host's tab is the authority.

type PeerStage = 'idle' | 'host-code' | 'host-wait' | 'join-code' | 'join-ready';

let peerStage: PeerStage = 'idle';
let hostSession: HostLink | null = null;
let guestSession: GuestLink | null = null;
let guestOpen: Promise<Link> | null = null;

/** Hide the exchange box without touching a connection that is already live. */
function resetPeerUi(): void {
  peerStage = 'idle';
  show(peerBox, false);
  if (peerCode) peerCode.value = '';
}

/** Drop any half-finished invite, e.g. when backing out to the lobby. */
function closePeer(): void {
  hostSession?.close();
  guestSession?.close();
  hostSession = null;
  guestSession = null;
  guestOpen = null;
  resetPeerUi();
}

function showPeer(hint: string, code: string, action: string): void {
  show(peerBox, true);
  if (peerHint) peerHint.textContent = hint;
  if (peerCode) peerCode.value = code;
  if (peerNextButton) peerNextButton.textContent = action;
}

function startHosting(): void {
  closePeer();
  hideResult();
  peerStage = 'host-code';
  setStatus('CREATING INVITE…');
  setNet('PEER TO PEER');
  hostSession = hostLink();
  hostSession.code
    .then((code) => {
      showPeer('Send this invite to your opponent, then paste their reply here.', code, 'CONNECT');
      setStatus('INVITE READY');
    })
    .catch((error: Error) => setStatus(`ERROR · ${error.message}`));
}

function startJoining(): void {
  closePeer();
  hideResult();
  peerStage = 'join-code';
  setStatus('PASTE YOUR INVITE');
  setNet('PEER TO PEER');
  showPeer('Paste the invite your opponent sent you.', '', 'READ INVITE');
}

function startHostMatch(link: Link): void {
  const next = new HostTransport({
    arena,
    name: callsign(),
    opponent: 'OPPONENT',
    link,
    onStatus: (text) => setNet(text),
    onOver: (result) => showResult(result),
  });
  resetPeerUi();
  hostSession = null;
  guestSession = null;
  guestOpen = null;
  activate(next);
  if (modeLabel) modeLabel.textContent = 'ONLINE DUEL';
  setStatus('MATCH STARTED');
  setNet('PEER · YOU ARE HOST');
  seedAim();
  audio.ensure();
  input.requestLock();
}

function startGuestMatch(link: Link): void {
  const next = new GuestTransport({
    arena,
    name: callsign(),
    link,
    onStatus: (text) => setNet(text),
    onOver: (result) => showResult(result),
  });
  resetPeerUi();
  hostSession = null;
  guestSession = null;
  guestOpen = null;
  activate(next);
  if (modeLabel) modeLabel.textContent = 'ONLINE DUEL';
  setStatus('MATCH STARTED');
  setNet('PEER · GUEST');
  seedAim();
  audio.ensure();
  input.requestLock();
}

async function peerNext(): Promise<void> {
  const code = (peerCode?.value ?? '').trim();

  if (peerStage === 'host-code' && hostSession) {
    if (!code) {
      setStatus('PASTE YOUR OPPONENT’S REPLY FIRST');
      return;
    }
    peerStage = 'host-wait';
    setStatus('CONNECTING…');
    try {
      const link = await hostSession.accept(code);
      startHostMatch(link);
    } catch (error) {
      peerStage = 'host-code';
      setStatus(`ERROR · ${(error as Error).message}`);
    }
    return;
  }

  if (peerStage === 'join-code') {
    if (!code) {
      setStatus('PASTE AN INVITE FIRST');
      return;
    }
    setStatus('READING INVITE…');
    const session = guestLink(code);
    guestSession = session;
    try {
      const reply = await session.code;
      guestOpen = session.link;
      peerStage = 'join-ready';
      showPeer('Send this reply back to the host, then drop in.', reply, 'DROP IN');
      setStatus('REPLY READY');
    } catch (error) {
      setStatus(`ERROR · ${(error as Error).message}`);
    }
    return;
  }

  if (peerStage === 'join-ready' && guestOpen) {
    setStatus('WAITING FOR HOST…');
    try {
      startGuestMatch(await guestOpen);
    } catch (error) {
      setStatus(`ERROR · ${(error as Error).message}`);
    }
  }
}

hostOnlineButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  startHosting();
});

joinOnlineButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  startJoining();
});

peerNextButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  void peerNext();
});

/**
 * A refresh inside the reconnect grace should land back in the live duel, so the
 * page dials the server as soon as it loads and lets the stored token decide
 * whether there is anything to rejoin.
 */
function resumeOnLoad(): void {
  const token = readToken();
  if (!token) return;
  const next = new SocketTransport({ arena, name: callsign(), token, events: duelEvents() });
  activate(next);
  setNet('RESTORING SESSION…');
}

document.getElementById('play-button')?.addEventListener('click', (event) => {
  event.stopPropagation();
  seedAim();
  audio.ensure();
  input.requestLock();
});

quickMatchButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  startDuel();
});

practiceButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  startPractice();
});

for (const button of difficultyButtons) {
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    const value = button.dataset.difficulty;
    if (value === 'easy' || value === 'medium' || value === 'hard') setDifficulty(value);
  });
}

for (const button of formatButtons) {
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    const value = button.dataset.format;
    if (value === '1v1' || value === '2v2') setFormat(value);
  });
}

resultButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  leaveToLobby();
});

function handleEvents(events: SimEvent[]): void {
  const active = transport;
  if (!active) return;

  for (const event of events) {
    if (event.type === 'shot') {
      const shooter = active.getPlayer(event.playerId);
      if (shooter) {
        effects.muzzle(muzzlePosition(shooter));
        characterViews.get(shooter.id)?.kick(event.weaponId === 'shotgun' ? 1.1 : 0.65);
      }
      for (const ray of event.rays) {
        effects.tracer(ray.origin, ray.end);
        if (ray.targetId) effects.impact(ray.end);
      }
      if (event.playerId === active.localId) {
        hud.onShoot();
        audio.shot(event.weaponId);
        const kick = event.weaponId === 'shotgun' ? 0.05 : event.weaponId === 'blade' ? 0.025 : 0.014;
        recoil = Math.min(0.13, recoil + kick);
        shake = Math.min(1, shake + 0.05);
      }
    } else if (event.type === 'hit') {
      const victim = active.getPlayer(event.targetId);
      effects.hitSpark(event.point, victim?.team === 0 ? 0xff4d6a : 0x4de6ff, event.damage > 20 ? 7 : 4);
      if (event.playerId === active.localId) {
        hud.hitmarker(event.killed);
        audio.hit(event.killed);
        shake = Math.min(1, shake + 0.06);
      }
      if (event.targetId === active.localId) {
        hud.damage(event.damage);
        audio.damage();
        shake = Math.min(1, shake + 0.16 + event.damage * 0.006);
      }
    } else if (event.type === 'kill') {
      const killer = active.getPlayer(event.killerId);
      const victim = active.getPlayer(event.victimId);
      if (killer && victim) hud.pushKill(killer, victim, event.weaponId);
    } else if (event.type === 'heal' && event.playerId === active.localId) {
      hud.heal(event.amount);
      audio.heal();
    } else if (event.type === 'jump' && event.playerId === active.localId) {
      audio.jump();
    } else if (event.type === 'slide' && event.playerId === active.localId) {
      audio.slide();
    } else if (event.type === 'reload' && event.playerId === active.localId) {
      audio.reload();
    } else if (event.type === 'switch' && event.playerId === active.localId) {
      audio.switchSlot();
    } else if (event.type === 'respawn' && event.playerId === active.localId) {
      audio.respawn();
      shake = Math.min(1, shake + 0.18);
    } else if (event.type === 'roundEnd') {
      const team = active.getPlayer(active.localId)?.team ?? 0;
      const title =
        event.winner === -1 ? 'ROUND REPLAY' : event.winner === team ? 'ROUND WON' : 'ROUND LOST';
      hud.banner(title, `${event.roundWins[0]} — ${event.roundWins[1]}`, 2600);
    } else if (event.type === 'roundStart') {
      // The reset is authoritative: drop any hold so the next death starts its
      // own burial timer instead of inheriting the last round's.
      bodyCamId = null;
      bodyCamUntil = 0;
      hud.banner(`ROUND ${event.round}`, '', 1500);
    }
  }
}

let lastFrame = performance.now();

function frame(nowMs: number): void {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, Math.max(0, (nowMs - lastFrame) / 1000));
  lastFrame = nowMs;

  const active = transport;
  if (active && input.isLocked) {
    active.advance(dt, () => input.sample());
    handleEvents(active.eventLog());
  }

  const states = active ? active.renderStates(0.07) : [];
  const local = active ? (states.find((p) => p.id === active.localId) ?? null) : null;

  syncViews(states, dt);

  if (active) {
    const latest = active.latest();
    hud.setRound(latest.round, latest.roundWins, latest.phase, latest.phaseEndsAt - latest.time);
  }

  if (active && local) {
    let status: string | null = null;
    let cinematic = false;

    if (local.alive) {
      bodyCamId = null;
      bodyCamUntil = 0;
      placeCamera(local);
    } else {
      if (bodyCamId !== local.id) {
        bodyCamId = local.id;
        bodyCamUntil = nowMs + BURIAL_HOLD_MS;
      }
      const mate = states.find((p) => p.alive && p.team === local.team && p.id !== local.id);
      if (nowMs < bodyCamUntil || !mate) {
        burialCamera(local, states, nowMs);
        status =
          nowMs < bodyCamUntil
            ? `BURIED · ${Math.max(1, Math.ceil((bodyCamUntil - nowMs) / 1000))}`
            : 'ELIMINATED';
        cinematic = true;
      } else {
        spectateCamera(mate);
        status = `SPECTATING · ${mate.name}`;
        cinematic = true;
      }
    }

    if (!cinematic) {
      // Speed / slide FOV, a little lateral roll and landing dip: all visual.
      const speed = Math.hypot(local.vel.x, local.vel.z);
      const sprintBlend = clamp((speed - 6.2) / 3.4, 0, 1);
      const targetFov = BASE_FOV + (local.sliding ? SLIDE_FOV : sprintBlend * SPRINT_FOV);
      fov += (targetFov - fov) * Math.min(1, dt * 5);
      if (Math.abs(fov - view.camera.fov) > 0.01) {
        view.camera.fov = fov;
        view.camera.updateProjectionMatrix();
      }

      if (local.onGround && !wasGrounded) shake = Math.min(1, shake + 0.14);
      wasGrounded = local.onGround;

      const right = rightFromYaw(local.yaw);
      const lateral = local.vel.x * right.x + local.vel.z * right.z;
      const roll = clamp(-lateral * 0.006, -0.035, 0.035);
      const t = nowMs / 1000;
      view.camera.rotation.z = roll + Math.sin(t * 31) * shake * 0.018;
      view.camera.rotation.x += recoil + Math.sin(t * 53) * shake * 0.012;
      view.camera.rotation.y += Math.sin(t * 47 + 1.3) * shake * 0.012;
      view.camera.position.x += Math.sin(t * 61) * shake * 0.035;
      view.camera.position.y += Math.sin(t * 44 + 0.8) * shake * 0.03;
    } else if (Math.abs(view.camera.fov - BASE_FOV) > 0.01) {
      fov = BASE_FOV;
      view.camera.fov = BASE_FOV;
      view.camera.updateProjectionMatrix();
    }

    // The aim reticle and slide meter belong to a living player; over a
    // spectator view they read as if you were aiming at your own teammate.
    document.body.classList.toggle('dead-cam', !local.alive);

    hud.update(local, active.simTime);
    const over = active.latest().phase === 'over';
    hud.setRespawn(local.alive || over ? null : status);
  }

  shake = Math.max(0, shake - dt * 2.4);
  recoil *= Math.exp(-dt * 9);

  hud.tick(dt);
  effects.update(dt);
  view.renderer.render(view.scene, view.camera);
}

window.addEventListener('resize', () => {
  view.camera.aspect = window.innerWidth / window.innerHeight;
  view.camera.updateProjectionMatrix();
  view.renderer.setSize(window.innerWidth, window.innerHeight, false);
});

resumeOnLoad();
applyScreen();
requestAnimationFrame(frame);
