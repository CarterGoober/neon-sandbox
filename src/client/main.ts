import '../style.css';
import { createSandboxArena } from '../shared/arena';
import { createView } from './render/scene';
import { buildArena } from './render/arena';
import { CharacterView, paletteForTeam } from './render/character';
import { Effects } from './render/effects';
import { FirstPersonView } from './render/firstPerson';
import { Crater, Debris, GRAVEL, RocketView, syncDamage } from './render/damage';
import { BLAST_CELL_CAP } from '../shared/match';
import { stationAt } from '../shared/stations';
import { armouryAt, armouryBoard } from '../shared/armoury';
import { PLAYER_LOADOUT, getWeapon } from '../shared/weapons';
import { GUN_LADDER, nextGun, nextUnlock } from '../shared/unlocks';
import { DEFAULT_POSE, POSES, poseById, poseUnlocked } from '../shared/poses';
import { bankKills, bankWin, banksWin, readKills, readPose, readWins, writePose } from './profile';
import { CHIP_CELLS } from '../shared/destruction';
import { Hud } from './ui/hud';
import { InputController } from './input';
import { LocalTransport } from './net/local';
import { SocketTransport, type DuelEvents } from './net/socket';
import { HostTransport } from './net/host';
import type { BotDifficulty } from '../shared/bots';
import { GuestTransport } from './net/guest';
import { hostLink, guestLink, type GuestLink, type HostLink } from './net/webrtc';
import type { Link } from './net/link';
import type { MatchResult, Transport } from './net/transport';
import { GameAudio } from './audio';
import { aimsDownSights, cameraPose, eyePosition, muzzlePosition } from '../shared/combat';
import {
  burialPushIn,
  burialShot,
  clearBoom,
  mixShots,
  spectateAngle,
  spectateShot,
  type CameraShot,
} from '../shared/camera';
import { BURIAL_SECONDS } from '../shared/burial';
import {
  INTERMISSION_SECONDS,
  type LobbyPlayer,
  type MatchFormat,
  type MatchInfo,
} from '../shared/protocol';
import { BUILD_ID } from '../shared/build';
import { setBurialCue } from './render/burialSequence';
import { StationViews } from './render/stations';
import { ArmouryView } from './render/armoury';
import { clamp, forwardFromYawPitch, rightFromYaw } from '../shared/math';
import type { PlayerState, SimEvent, Vec3 } from '../shared/types';

const BASE_FOV = 78;
const SPRINT_FOV = 3;
const SLIDE_FOV = 9;
/** Sights FOV: 78 down to 40 is just under 2x, enough to read the far spawn. */
const SCOPE_FOV = 40;

/** Shortest signed angle, so a heading that wraps at ±π cannot fling the sway. */
function wrapAngle(delta: number): number {
  return Math.atan2(Math.sin(delta), Math.cos(delta));
}
const TOKEN_KEY = 'neon.token';
/** Practice uses the same break as online, so the burial can finish. */
const PRACTICE_INTERMISSION = INTERMISSION_SECONDS;
/** How much of the burial the camera pushes in over, on the burial's clock. */
const PUSH_IN_SECONDS = 3;
/**
 * Round-result card. Short on purpose: the grave opens at 0.45 s and the body
 * starts going under at 0.9 s, so the card is gone before the burial reads.
 */
const RESULT_BANNER_MS = 700;

const canvas = document.getElementById('game') as HTMLCanvasElement | null;
if (!canvas) throw new Error('Game canvas is missing');

const view = createView(canvas);
const arena = createSandboxArena();
buildArena(arena, view.scene);
const effects = new Effects(view.scene);
const debris = new Debris(view.scene);
const crater = new Crater(view.scene);
const rockets = new RocketView(view.scene);
const stations = new StationViews(view.scene);
const armoury = new ArmouryView(view.scene);
const hud = new Hud();
const audio = new GameAudio();
/** The held gun, which only exists while the sights are up. */
const firstPerson = new FirstPersonView(view.camera);

// Graves make noise in the world: quieter the further they are from the lens.
setBurialCue((cue, x, z) => {
  const dx = x - view.camera.position.x;
  const dz = z - view.camera.position.z;
  audio.burial(cue, 1.5 / (1 + Math.hypot(dx, dz) * 0.11));
});

const startScreen = document.getElementById('start-screen');
const resultScreen = document.getElementById('result');
const lobbyBox = document.getElementById('lobby');
const lobbyStatus = document.getElementById('lobby-status');
const panelTag = startScreen?.querySelector('.tag') as HTMLElement | null;
const playButton = document.getElementById('play-button') as HTMLButtonElement | null;
const quickMatchButton = document.getElementById('quick-match') as HTMLButtonElement | null;
const queueCancelButton = document.getElementById('queue-cancel') as HTMLButtonElement | null;
const queueReadyButton = document.getElementById('queue-ready') as HTMLButtonElement | null;
const practiceButton = document.getElementById('practice') as HTMLButtonElement | null;
const walkButton = document.getElementById('walk') as HTMLButtonElement | null;
const stationPrompt = document.getElementById('station-prompt');
const armouryPanel = document.getElementById('armoury');
const armouryHead = document.getElementById('armoury-head');
const armouryRows = document.getElementById('armoury-rows');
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
// The same id /health reports, so a page can say which release it is.
const buildTag = document.getElementById('build-tag');
if (buildTag) buildTag.textContent = `BUILD ${BUILD_ID}`;
const lobbyRoster = document.getElementById('lobby-roster');
const lobbyCount = document.getElementById('lobby-count');
const lobbyNames = document.getElementById('lobby-names');
const audioState = document.getElementById('audio-state');
const resultTitle = document.getElementById('result-title');
const resultScore = document.getElementById('result-score');
const resultUnlock = document.getElementById('result-unlock');
const resultButton = document.getElementById('result-exit') as HTMLButtonElement | null;

type LobbyState = 'lobby' | 'searching' | 'ready' | 'paused';

let transport: Transport | null = null;
let lobbyState: LobbyState = 'lobby';
/** Opted in to being paired. Reset by every fresh search and every match. */
let queueReady = false;
let showingResult = false;
let shake = 0;
let recoil = 0;
let fov = BASE_FOV;
/** Sights blend: 0 hip fire, 1 fully scoped. Eases the zoom and the gun raise. */
let scope = 0;
/**
 * Head-cam motion. The lens is strapped to the character, so it steps with the
 * feet, lags a moment behind a fast turn and breathes while standing still.
 */
const bodyCam = { bob: 0, breath: 0, swayX: 0, swayY: 0, lastYaw: 0, lastPitch: 0 };
let wasGrounded = true;
let botDifficulty: BotDifficulty = 'medium';
/**
 * Defaults to 1v1, matching the markup: the first SERVER DUEL press must queue
 * without needing a mode change first.
 */
let practiceFormat: MatchFormat = '1v1';
/** Corpse we are holding the camera on, and when the burial beat ends. */
/**
 * Everything the death camera latches, in one object so a reset cannot miss a
 * field. `from` and `to` are both cleared when the death starts: the hold just
 * blends between them and never re-solves geometry, so it cannot snap.
 */
const deathCam = {
  id: null as string | null,
  /** Burial-clock seconds spent on this corpse; the hold keys off this, not wall time. */
  held: 0,
  from: null as CameraShot | null,
  to: null as CameraShot | null,
  mateId: null as string | null,
  yaw: 0,
  dist: 0,
};

function resetDeathCam(): void {
  deathCam.id = null;
  deathCam.held = 0;
  deathCam.from = null;
  deathCam.to = null;
  deathCam.mateId = null;
  deathCam.yaw = 0;
  deathCam.dist = 0;
}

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

/**
 * Who is in the lobby right now, straight from the server's roster. Only names
 * and status cross the wire, so this is the whole picture.
 */
function renderLobby(players: LobbyPlayer[]): void {
  if (!lobbyRoster || !lobbyCount || !lobbyNames) return;
  const searching = players.filter((player) => player.status === 'searching').length;
  lobbyCount.textContent = `${players.length} ONLINE · ${searching} SEARCHING`;
  lobbyNames.replaceChildren(
    ...players.map((player) => {
      const item = document.createElement('li');
      item.className = player.ready ? 'ready' : player.status;
      const name = document.createElement('span');
      name.textContent = player.name;
      const state = document.createElement('span');
      state.className = 'state';
      state.textContent = player.ready
        ? 'READY'
        : player.status === 'searching'
          ? `SEARCHING ${player.format.toUpperCase()}`
          : 'IDLE';
      item.append(name, state);
      return item;
    }),
  );
  show(lobbyRoster, players.length > 0);
  // The warmup lands before the first roster, so this is also when the walk
  // button can appear.
  applyScreen();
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
  lobbyBox?.classList.toggle('searching', lobbyState === 'searching');
  show(lobbyBox, lobbyState === 'lobby' || lobbyState === 'searching');
  show(queueCancelButton, lobbyState === 'searching');
  show(playButton, lobbyState === 'ready' || lobbyState === 'paused');
  if (playButton) playButton.textContent = lobbyState === 'paused' ? 'RESUME' : 'DROP IN';
  // Walking needs a shared body to drive; without one the button would be a
  // no-op, so it is only offered while the lobby world exists.
  show(walkButton, transport?.inWarmup === true);

  if (!panelTag) return;
  if (input.isLocked) {
    panelTag.textContent = transport?.mode === 'duel' ? 'ONLINE DUEL' : 'PRACTICE MATCH';
  } else if (lobbyState === 'searching') {
    panelTag.textContent = 'SEARCHING FOR OPPONENT';
  } else if (lobbyState === 'ready') {
    panelTag.textContent = 'MATCH FOUND';
  } else if (lobbyState === 'paused') {
    panelTag.textContent = 'PAUSED · CLICK TO RESUME';
  } else if (transport instanceof LocalTransport && transport.inWarmup) {
    // A body in the hub with no server behind it: say so rather than claiming
    // the online lobby is up.
    panelTag.textContent = 'OFFLINE · LOBBY';
  } else {
    panelTag.textContent = 'ONLINE · PRACTICE';
  }
}

function setLobby(state: LobbyState): void {
  lobbyState = state;
  applyScreen();
}

function applyReady(): void {
  if (!queueReadyButton) return;
  queueReadyButton.textContent = queueReady ? 'READY · WAITING' : 'READY UP';
  queueReadyButton.classList.toggle('selected', queueReady);
  queueReadyButton.setAttribute('aria-pressed', String(queueReady));
}

/**
 * Readiness is a deliberate second step: queueing only says "keep me in line",
 * so two players are paired once they have both said they are ready.
 */
function toggleReady(): void {
  if (!(transport instanceof SocketTransport) || lobbyState !== 'searching') return;
  queueReady = !queueReady;
  transport.setReady(queueReady);
  applyReady();
  setStatus(queueReady ? 'READY · WAITING FOR AN OPPONENT' : 'SEARCHING FOR OPPONENT');
}

const input = new InputController(canvas, (locked) => {
  // A warmup body is not a duel: locking the pointer in the lobby must not put
  // the panel into its paused state.
  const inMatch =
    transport !== null &&
    !transport.inWarmup &&
    transport.getPlayer(transport.localId) !== undefined;
  if (locked && inMatch) lobbyState = 'paused';
  if (!locked && !inMatch && !showingResult) lobbyState = 'lobby';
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

// The interact key belongs to the pad you are standing on. It works while the
// pointer is locked, which is when the pads are used at all.
window.addEventListener('keydown', (event) => {
  if (event.code !== 'KeyE' || event.repeat || !input.isLocked) return;
  queueAtStation();
});

/* ------------------------------------------------------- break loadout */

const SLOT_KEYS: Record<string, number> = { Digit1: 0, Digit2: 1, Digit3: 2, Digit4: 3 };
/** Matches won, which is what the gun ladder is priced in. */
let wins = readWins();
/** The pick in progress, so quick presses chain instead of re-reading a stale snapshot. */
let loadoutDraft: string[] | null = null;
let loadoutSlot = -1;

// Slot keys swap the gun in that slot between rounds; a live round does not.
window.addEventListener('keydown', (event) => {
  const slot = SLOT_KEYS[event.code];
  if (slot === undefined || event.repeat) return;
  const active = transport;
  if (!active) return;
  const phase = active.latest().phase;
  if (phase !== 'countdown' && phase !== 'intermission') return;
  const me = active.getPlayer(active.localId);
  if (!me) return;
  const next = nextGun(loadoutDraft ?? me.loadout, slot, wins);
  if (!next) return;
  loadoutDraft = next;
  loadoutSlot = slot;
  active.setLoadout(next);
  audio.ui();
  event.preventDefault();
});

/* ------------------------------------------------------------ spawn-in hub */

/**
 * The lobby is a place: your character stands on a spawn pad under a fixed
 * lens, so the start screen sits over the arena instead of a card on a blur.
 * Nothing is simulated here - the same idle a match would show, held still.
 */
const hubPad = arena.hubSpawns[0];
/** Everything about a standing body except the bits each hub character varies. */
const IDLE_PLAYER: Omit<PlayerState, 'id' | 'name' | 'pos' | 'yaw'> = {
  team: 0,
  isBot: false,
  styleId: 'standard',
  pose: 'ready',
  vel: { x: 0, y: 0, z: 0 },
  pitch: 0,
  scoped: false,
  onGround: true,
  sliding: false,
  slideEndsAt: 0,
  slideReadyAt: 0,
  health: 100,
  alive: true,
  respawnAt: 0,
  lastDamageAt: -100,
  kills: 0,
  deaths: 0,
  loadout: [...PLAYER_LOADOUT],
  activeSlot: 0,
  ammo: [],
  reserve: [],
  reloadEndsAt: 0,
  nextFireAt: [],
};

function idlePlayer(id: string, name: string, pos: Vec3, yaw: number): PlayerState {
  return { ...IDLE_PLAYER, id, name, pos: { ...pos }, yaw };
}

const hubView = new CharacterView(view.scene, paletteForTeam(0), arena, false, true);
view.scene.add(hubView.root);

/**
 * Kills bank the pose ladder the way wins bank the guns, and the equipped pose
 * lives with them so the lobby body comes back posed the next visit.
 */
let kills = readKills();
let pose = poseById(readPose());
if (!poseUnlocked(pose, kills)) pose = poseById(DEFAULT_POSE);
hubView.setPose(pose.id);
/** Stand-in body while the shared warmup has not answered yet. */
const HUB_IDLE = idlePlayer('hub', 'YOU', hubPad.pos, hubPad.yaw);

/**
 * Everyone else in the lobby is in the same shared warmup world, so their
 * bodies come from its snapshots. Three are drawn, translucent and unarmed, so
 * the hub still reads as your own spawn.
 */
const GHOST_LIMIT = 3;
const hubBodies = new Map<string, CharacterView>();

function syncHubBodies(states: PlayerState[], selfId: string, dt: number): void {
  const kept = new Set<string>();
  for (const state of states) {
    if (state.id === selfId || kept.size >= GHOST_LIMIT) continue;
    kept.add(state.id);
    let body = hubBodies.get(state.id);
    if (!body) {
      body = new CharacterView(view.scene, paletteForTeam(1), arena, true, true);
      view.scene.add(body.root);
      hubBodies.set(state.id, body);
    }
    if (typeof state.pose === 'string') body.setPose(state.pose);
    body.update(state, dt);
  }
  for (const [id, body] of hubBodies) {
    if (kept.has(id)) continue;
    view.scene.remove(body.root);
    body.dispose();
    hubBodies.delete(id);
  }
}

/**
 * One fixed three-quarter view. The lens aims past the character's left
 * shoulder so it stands beside the card, not behind it; portrait docks the card
 * to the top and looks up to leave the bottom of the frame to the character.
 */
function placeHubCamera(pos: Vec3): void {
  if (window.innerWidth < 760) {
    view.camera.position.set(pos.x, 1.5, pos.z - 4.9);
    view.camera.lookAt(pos.x, 2.9, pos.z);
    return;
  }
  view.camera.position.set(pos.x - 1.4, 1.78, pos.z - 3.6);
  view.camera.lookAt(pos.x + 1.6, 1.02, pos.z - 0.2);
}

/**
 * Free roam is third person: the same body a match shows, seen over the right
 * shoulder. First person hid the character for as long as you were walking,
 * which is the one thing the lobby exists to show.
 */
function placeHubFollow(p: PlayerState): void {
  const forward = forwardFromYawPitch(p.yaw, 0);
  const right = rightFromYaw(p.yaw);
  const focus = { x: p.pos.x, y: p.pos.y + 1.36, z: p.pos.z };
  const wanted = {
    x: p.pos.x - forward.x * 3.0 + right.x * 0.55,
    y: p.pos.y + 1.95,
    z: p.pos.z - forward.z * 3.0 + right.z * 0.55,
  };
  const { pos } = clearBoom(arena, focus, wanted, 0.3);
  view.camera.position.set(pos.x, pos.y, pos.z);
  const lift = clamp(p.pitch * 1.8, -1.4, 1.4);
  view.camera.lookAt(focus.x + right.x * 0.2, focus.y + lift, focus.z + right.z * 0.2);
}

/**
 * Walking is pointer lock on the shared lobby body. The server steps it, so
 * there is nothing to start or throw away here - letting go of the mouse sends
 * one neutral frame and the body stops where it stands.
 */
function startHubWalk(): void {
  const body = transport?.inWarmup ? transport.getPlayer(transport.localId) : undefined;
  if (!body) return;
  input.yaw = body.yaw;
  input.pitch = body.pitch;
  audio.ensure();
  input.requestLock();
}

const characterViews = new Map<string, CharacterView>();

function syncViews(states: PlayerState[], dt: number, selfId: string): void {
  const present = new Set<string>();
  for (const state of states) {
    present.add(state.id);
    let cv = characterViews.get(state.id);
    if (!cv) {
      cv = new CharacterView(view.scene, paletteForTeam(state.team), arena);
      view.scene.add(cv.root);
      characterViews.set(state.id, cv);
    }
    // The local body's pose is the one this tab just equipped; a snapshot that
    // has not caught up yet must not flip it back.
    if (typeof state.pose === 'string' && state.id !== selfId) cv.setPose(state.pose);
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

  // When a wall squeezes the camera in, hide our own model: at anything under
  // an arm's length it fills the corner of the frame as a giant red limb.
  const eye = eyePosition(local);
  const camDistance = Math.hypot(
    pose.origin.x - eye.x,
    pose.origin.y - eye.y,
    pose.origin.z - eye.z,
  );
  const self = characterViews.get(local.id);
  if (self) self.root.visible = camDistance > 1.55;
}

function applyShot(shot: CameraShot): void {
  view.camera.position.set(shot.pos.x, shot.pos.y, shot.pos.z);
  view.camera.lookAt(shot.look.x, shot.look.y, shot.look.z);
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
  // Every body this transport will show starts in the pose this tab equipped.
  next.setPose(pose.id);
  clearViews();
  // A new match starts on an intact map: only the round-to-round damage stands.
  arena.destruction.clear();
  syncDamage(arena.destruction);
  shake = 0;
  recoil = 0;
  fov = BASE_FOV;
  scope = 0;
  input.zoom = 1;
  bodyCam.bob = 0;
  bodyCam.breath = 0;
  bodyCam.swayX = 0;
  bodyCam.swayY = 0;
  bodyCam.lastYaw = 0;
  bodyCam.lastPitch = 0;
  firstPerson.setVisible(false);
  hud.setScope(false, 1, false);
  resetDeathCam();
}

function hideResult(): void {
  showingResult = false;
  show(resultScreen, false);
}

/** "VS CYAN-A + CYAN-B · WITH RED-B": the line-up the player is dropping into. */
function matchLabel(info: MatchInfo): string {
  const facing = `VS ${info.opponents.map((p) => p.name).join(' + ')}`;
  if (info.teammates.length === 0) return facing;
  return `${facing} · WITH ${info.teammates.map((p) => p.name).join(' + ')}`;
}

/**
 * What the result card says about the gun ladder: the win that just opened a
 * weapon, or how many more wins the next one takes.
 */
function unlockLine(won: boolean, gainedOne: boolean, practice: boolean): string {
  const total = `${wins} ${wins === 1 ? 'WIN' : 'WINS'}`;
  if (won && gainedOne) {
    const earned = GUN_LADDER.find((gun) => gun.unlockWins === wins);
    if (earned) return `${total} · UNLOCKED ${earned.name}`;
  }
  const next = nextUnlock(wins);
  const aim = next
    ? `${next.name} AT ${next.unlockWins} ${(next.unlockWins ?? 0) - wins === 1 ? 'WIN' : 'WINS'}`
    : '';
  // Bots are a warm-up: beating them must not buy the ladder.
  if (practice && won) return next ? `PRACTICE · ONLY DUELS UNLOCK · ${aim}` : 'PRACTICE · EVERY WEAPON UNLOCKED';
  if (!next) return `${total} · EVERY WEAPON UNLOCKED`;
  return `${total} · ${aim}`;
}

function showResult(result: MatchResult): void {
  const active = transport;
  const me = active ? active.getPlayer(active.localId) : undefined;
  // No local body means this tab is not in the match: no team, so no win.
  const myTeam = me ? me.team : -1;
  // One bank per match: a repeated result call must not count the win twice.
  const first = !showingResult;
  const won = result.winner !== -1 && result.winner === myTeam;
  // Practice is a warm-up and a walkover is not a match: neither buys a gun.
  const practice = active?.mode === 'practice';
  const before = wins;
  if (first && banksWin(won, practice, result.reason)) wins = bankWin();
  // Kills are earned whatever the scoreline says, and practice is where most
  // players will earn them, so unlike wins they bank there too. Poses are
  // cosmetic; the gun ladder still only pays for a real win.
  const beforeKills = kills;
  if (first && me) {
    kills = bankKills(me.kills);
    if (kills !== beforeKills) renderPoses();
  }
  showingResult = true;
  document.exitPointerLock();
  if (resultTitle) {
    resultTitle.textContent = result.winner === -1 ? 'DRAW' : won ? 'VICTORY' : 'DEFEAT';
  }
  if (resultScore) resultScore.textContent = `${result.rounds[0]} — ${result.rounds[1]} ROUNDS`;
  const openedPose = POSES.find(
    (option) => !poseUnlocked(option, beforeKills) && poseUnlocked(option, kills),
  );
  const unlockText = unlockLine(won, wins > before, practice);
  if (resultUnlock) {
    resultUnlock.textContent = openedPose
      ? `${unlockText ? `${unlockText} · ` : ''}${openedPose.name} POSE`
      : unlockText;
  }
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
  queueReady = false;
  applyReady();
  setStatus('READY');
  if (modeLabel) modeLabel.textContent = 'ONLINE';
  setNet('OFFLINE');
  renderLobby([]);
  applyScreen();
  // Back in the lobby means presence matters again: dial so the roster refills.
  openLobby();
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

/**
 * Back out of matchmaking. The socket stays open so the resume token survives,
 * the server just stops looking for an opponent for this session.
 */
function cancelSearch(): void {
  if (!(transport instanceof SocketTransport)) {
    leaveToLobby();
    return;
  }
  // The transport decides what to do with the socket: keep a live one, drop a
  // pending retry, and report OFFLINE itself if it ends up with nothing.
  transport.cancelQueue();
  queueReady = false;
  applyReady();
  setLobby('lobby');
  setStatus('READY');
  if (modeLabel) modeLabel.textContent = 'ONLINE';
}

function callsign(): string {
  return (callsignInput?.value ?? '').trim().slice(0, 12) || 'PLAYER';
}

function duelEvents(): DuelEvents {
  return {
    onStatus: (text) => {
      setNet(text);
      const offline = text === 'OFFLINE' || text.includes('CONNECTION LOST');
      if (!offline) return;
      // Offline means we know nothing about the roster, so do not show a stale one.
      renderLobby([]);
      // A server that never answered still owes the player a lobby: stand them in
      // the hub, so the site is a place to walk around without one. This covers
      // both the quiet first dial failing and a stored session retrying for ever;
      // a live duel has a body, so it is never swapped out from under the player.
      if (transport?.getPlayer(transport.localId) === undefined) startOfflineLobby();
    },
    onWelcome: (token) => writeToken(token),
    onQueue: (waitedMs) => {
      // A tick already in flight when the search ends must not repaint the lobby
      // with "SEARCHING" (or overwrite an error) after CANCEL was pressed.
      if (lobbyState !== 'searching') return;
      const seconds = Math.floor(waitedMs / 1000);
      setStatus(queueReady ? `READY · WAITING · ${seconds}S` : `SEARCHING FOR MATCH · ${seconds}S`);
    },
    onLobby: (players) => renderLobby(players),
    onMatch: (info) => {
      // The match owns the queue now; a stale READY button must not come back.
      queueReady = false;
      applyReady();
      if (modeLabel) modeLabel.textContent = 'DUEL';
      if (info.resumed) {
        // Refresh rejoin: the duel is already running, so go straight into it and
        // ask for the mouse instead of a second DROP IN decision.
        const line = `RECONNECTED · ${matchLabel(info)}`;
        setStatus(line);
        setNet(line);
        hideResult();
        seedAim();
        setLobby('paused');
        return;
      }
      setStatus(`MATCH FOUND · ${matchLabel(info)}`);
      setLobby('ready');
    },
    onOver: (result) => showResult(result),
    onOpponent: (state, name) => {
      setNet(state === 'left' ? `${name} LOST · 20S GRACE` : `${name} RECONNECTED`);
    },
    onError: (message) => setStatus(`ERROR · ${message}`),
  };
}

/**
 * Asks for a match in `practiceFormat`. `readyNow` is for the pad press: walking
 * up to a format and pressing the key is the deliberate choice the READY button
 * asks for, so it sends the same queue and ready messages in one go.
 */
function startDuel(readyNow = false): void {
  hideResult();
  queueReady = false;
  applyReady();
  setLobby('searching');
  setStatus('CONNECTING TO SERVER…');

  const ask = (socket: SocketTransport): void => {
    socket.queue(callsign(), practiceFormat);
    if (!readyNow) return;
    queueReady = true;
    socket.setReady(true);
    applyReady();
  };

  // The socket opened at load may still be here waiting for a duel to resume.
  if (transport instanceof SocketTransport) {
    ask(transport);
    return;
  }

  const next = new SocketTransport({ arena, name: callsign(), token: readToken(), events: duelEvents() });
  activate(next);
  ask(next);
}

/**
 * The armoury board: one row per gun with its price, or the fact that it is
 * already yours. Built from the shared ladder, so it cannot drift from the
 * picker in the break.
 */
function renderArmoury(open: boolean): void {
  show(armouryPanel, open);
  if (!open) return;
  const board = armouryBoard(wins);
  if (armouryHead) armouryHead.textContent = board.headline;
  if (!armouryRows) return;
  armouryRows.replaceChildren(
    ...board.rows.map((row) => {
      const item = document.createElement('li');
      item.className = row.owned ? 'owned' : 'locked';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = row.name;
      const price = document.createElement('span');
      price.className = 'price';
      price.textContent = row.detail;
      item.append(name, price);
      return item;
    }),
  );
}

/**
 * Queue for whatever pad the body is on. The format comes from the pad, not the
 * format row, so the two never disagree about what was asked for.
 */
function queueAtStation(): void {
  if (!(transport instanceof SocketTransport) || !transport.inWarmup) return;
  // Already in line: the pad press must not restart the search under the player.
  if (lobbyState === 'searching') return;
  const local = transport.getPlayer(transport.localId);
  const station = local ? stationAt(local.pos) : null;
  if (!station) return;
  setFormat(station.format);
  audio.ensure();
  startDuel(true);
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
 * No server answered on `/ws`, so the lobby has nothing to put a body in it.
 * The lobby is a place, not a menu, so this stands the player in a local warmup
 * world instead: the hub, the pads, the armoury, all walkable, with no duel in
 * it and no roster to fabricate. Anything that needs the server says OFFLINE
 * rather than offering a key that would do nothing.
 */
function startOfflineLobby(): void {
  // Already standing in it: a late status from the torn-down socket must not
  // build a second world. The socket's close event is async and `dispose` has
  // already dropped it, so this single check is the whole re-entry story.
  if (transport instanceof LocalTransport && transport.inWarmup) return;
  const next = new LocalTransport(arena, {
    id: 'local',
    name: 'YOU',
    team: 0,
    bots: [],
    warmup: true,
  });
  activate(next);
  lobbyState = 'lobby';
  queueReady = false;
  applyReady();
  setStatus('OFFLINE · NO SERVER');
  if (modeLabel) modeLabel.textContent = 'OFFLINE';
  applyScreen();
}

/**
 * The lobby is where presence matters, so the page dials as soon as it loads.
 * With a stored token the dial also finds a live duel to rejoin and keeps
 * retrying until it hears back; without one it is a single quiet attempt that
 * only exists to read the roster, so a static build (no `/ws`) just says
 * OFFLINE instead of redialling a server that is not there.
 */
function openLobby(): void {
  const token = readToken();
  const next = new SocketTransport({
    arena,
    name: callsign(),
    token,
    resume: token !== null,
    events: duelEvents(),
  });
  activate(next);
  setNet(token ? 'RESTORING SESSION…' : 'CONNECTING…');
}

walkButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  startHubWalk();
});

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

queueCancelButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  cancelSearch();
});

queueReadyButton?.addEventListener('click', (event) => {
  event.stopPropagation();
  toggleReady();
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

const posesRow = document.getElementById('poses');

/** Pose row: owned poses pick themselves, locked ones show their kill price. */
function renderPoses(): void {
  if (!posesRow) return;
  for (const old of posesRow.querySelectorAll('button')) old.remove();
  for (const option of POSES) {
    const unlocked = poseUnlocked(option, kills);
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.pose = option.id;
    button.classList.toggle('selected', option.id === pose.id);
    button.setAttribute('aria-pressed', String(option.id === pose.id));
    button.disabled = !unlocked;
    const name = document.createElement('b');
    name.textContent = option.name;
    const cost = document.createElement('span');
    cost.textContent = unlocked ? 'OWNED' : `${option.unlockKills} KILLS`;
    button.append(name, cost);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      equipPose(option.id);
    });
    posesRow.append(button);
  }
}

function equipPose(id: string): void {
  const next = poseById(id);
  if (!poseUnlocked(next, kills)) return;
  pose = next;
  writePose(next.id);
  hubView.setPose(next.id);
  transport?.setPose(next.id);
  audio.ui();
  renderPoses();
}

renderPoses();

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
      // Strip a notch off the body and throw its chips: cosmetic, non-graphic.
      characterViews.get(event.targetId)?.hitVoxel(event.point);
      debris.burst(event.point, event.damage > 20 ? 6 : 3, victim?.team === 0 ? 0xd63a52 : 0x2fbfd6, 3.4);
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
    } else if (event.type === 'rocket') {
      effects.muzzle(event.at);
      audio.rocket();
      if (event.playerId === active.localId) {
        shake = Math.min(1, shake + 0.12);
        recoil = Math.min(0.16, recoil + 0.06);
      }
    } else if (event.type === 'explosion') {
      // Every client carves the same cells from the same numbers, so the hole is
      // identical everywhere without shipping voxel lists over the wire.
      const blasted = arena.destruction.carve(event.at, event.carve, BLAST_CELL_CAP);
      effects.explosion(event.at, event.radius);
      // The wall's own surface cells come loose as blocks; the rest is dust.
      debris.release(arena.destruction.surface(blasted), event.at);
      debris.burst(event.at, 16, GRAVEL.dust, 7);
      // Whatever lost its footing above the blast comes down too, from the exact
      // list the server used, so every client shows the same collapse.
      if (event.collapse && event.collapse.length > 0) {
        arena.destruction.load(event.collapse);
        debris.release(arena.destruction.surface(event.collapse), event.at, 120);
        debris.burst(event.at, 10, GRAVEL.dust, 5);
      }
      const dx = event.at.x - view.camera.position.x;
      const dy = event.at.y - view.camera.position.y;
      const dz = event.at.z - view.camera.position.z;
      const near = 1 / (1 + Math.hypot(dx, dy, dz) * 0.16);
      audio.explosion(near);
      shake = Math.min(1.3, shake + near * 1.1);
    } else if (event.type === 'chip') {
      const chipped = arena.destruction.carve(event.at, event.carve, CHIP_CELLS);
      effects.chip(event.at);
      debris.release(arena.destruction.surface(chipped), event.at, 6);
      debris.burst(event.at, 3, GRAVEL.dust, 3);
      if (event.collapse && event.collapse.length > 0) {
        arena.destruction.load(event.collapse);
        debris.release(arena.destruction.surface(event.collapse), event.at, 120);
        debris.burst(event.at, 10, GRAVEL.dust, 5);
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
      hud.banner(title, `${event.roundWins[0]} — ${event.roundWins[1]}`, RESULT_BANNER_MS);
    } else if (event.type === 'roundStart') {
      // The reset is authoritative: drop any hold so the next death starts its
      // own burial timer and shot instead of inheriting the last round's. The
      // count-in draws the round itself, so no banner competes with it.
      resetDeathCam();
    }
  }
}

let lastFrame = performance.now();
let lastInHub: boolean | null = null;
/** Last pad prompt drawn, so the DOM is only touched when it changes. */
let lastPrompt: string | null = null;
/** Whether the armoury board is already up. */
let lastArmoury = false;
/** Countdown number already announced, so each beat is sounded once. */
let countdownBeat = 0;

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
  // The lobby's warmup gives us a body too, so "in the hub" is about the match,
  // not about having a player: the panel is up while no duel owns us.
  const inMatch = local !== null && !(active?.inWarmup ?? false);
  const inHub = !inMatch;
  const body = local ?? HUB_IDLE;

  // The pads only exist in the lobby world, and only a body the server is
  // stepping can stand on one.
  const station = local && (active?.inWarmup ?? false) ? stationAt(local.pos) : null;
  stations.setVisible(inHub);
  stations.sync(station?.format ?? null, nowMs / 1000);
  // While a search is running the key does nothing, so the pill stops offering
  // it and reports the wait instead.
  // Only a socket can put anyone in the queue, so the pad must not offer a key
  // that would do nothing when the page is running without a server.
  const prompt =
    station && input.isLocked
      ? active instanceof SocketTransport
        ? `${lobbyState === 'searching' ? 'SEARCHING' : 'E · QUEUE'} · ${station.format.toUpperCase()}`
        : `OFFLINE · ${station.format.toUpperCase()}`
      : null;
  if (prompt !== lastPrompt) {
    lastPrompt = prompt;
    show(stationPrompt, prompt !== null);
    if (stationPrompt && prompt) stationPrompt.textContent = prompt;
  }

  // The armoury board is a place, not a menu: it is up while the body stands at
  // the racks, and the wall itself repaints only when a win moves the ladder.
  armoury.setVisible(inHub);
  armoury.sync(wins);
  const atArmoury =
    local !== null && (active?.inWarmup ?? false) && armouryAt(local.pos);
  if (atArmoury !== lastArmoury) {
    lastArmoury = atArmoury;
    renderArmoury(atArmoury);
  }

  if (inMatch) syncViews(states, dt, active?.localId ?? '');
  else syncHubBodies(states, active?.localId ?? '', dt);

  const walking = inHub && local !== null && input.isLocked;
  if (inHub) {
    hubView.update(body, dt);
    // Walking follows the body over the shoulder; the start screen holds one
    // fixed three-quarter shot beside the card.
    if (walking) placeHubFollow(body);
    else placeHubCamera(body.pos);
  }
  hubView.root.visible = inHub;
  for (const ghost of hubBodies.values()) ghost.root.visible = inHub;
  if (inHub !== lastInHub) {
    lastInHub = inHub;
    document.body.classList.toggle('in-hub', inHub);
    // Leaving a match can park the lens at a sprint FOV; the hub is one shot.
    if (inHub) {
      fov = BASE_FOV;
      view.camera.fov = fov;
      view.camera.updateProjectionMatrix();
      input.zoom = 1;
      hud.setScope(false, 1, false);
      firstPerson.setVisible(false);
      // The duel's bodies are not the lobby's: drop them or they stand in the
      // hub for ever, since the hub syncs its own set.
      clearViews();
    }
  }

  if (active && inMatch) {
    const latest = active.latest();
    hud.setRound(latest.round, latest.roundWins, latest.phase, latest.phaseEndsAt - latest.time);

    // Count-in: the sim holds everyone on their pads while the numbers run.
    const counting = latest.phase === 'countdown';
    const left = latest.phaseEndsAt - latest.time;
    hud.setCountdown(counting ? left : null);
    if (counting) {
      const value = Math.max(1, Math.ceil(left));
      if (value !== countdownBeat) {
        countdownBeat = value;
        audio.countdown();
      }
    } else if (countdownBeat !== 0) {
      countdownBeat = 0;
      if (latest.phase === 'live') audio.countdownGo();
    }

    // Between rounds the loadout is open: the strip names every slot and the
    // slot key swaps that gun.
    const swapping = latest.phase === 'intermission' || latest.phase === 'countdown';
    if (!swapping) {
      loadoutDraft = null;
      loadoutSlot = -1;
    }
    hud.setLoadout(swapping ? (loadoutDraft ?? local?.loadout ?? null) : null, loadoutSlot);
  } else {
    hud.setCountdown(null);
    hud.setLoadout(null, -1);
    countdownBeat = 0;
  }

  if (active && local && inMatch) {
    let status: string | null = null;
    let cinematic = false;

    if (local.alive) {
      if (deathCam.id !== null) resetDeathCam();
      placeCamera(local);
    } else {
      if (deathCam.id !== local.id) {
        deathCam.id = local.id;
        deathCam.held = 0;
        // Both halves of the burial move are solved now, against the geometry as
        // it is at death: the hold only blends between them.
        const opening = burialShot(arena, local, states);
        deathCam.from = opening;
        deathCam.to = burialPushIn(arena, opening);
      }
      // Same dt the burial animation uses, so the camera can never cut away
      // before the grave is closed, even on a slow machine.
      deathCam.held += dt;
      const mate = states.find((p) => p.alive && p.team === local.team && p.id !== local.id);
      const { from, to } = deathCam;
      if (deathCam.held < BURIAL_SECONDS || !mate || !from || !to) {
        if (from && to) {
          const k = Math.min(1, Math.max(0, deathCam.held / PUSH_IN_SECONDS));
          applyShot(mixShots(from, to, k * k * (3 - 2 * k)));
        }
        status =
          deathCam.held < BURIAL_SECONDS
            ? `BURIED · ${Math.max(1, Math.ceil(BURIAL_SECONDS - deathCam.held))}`
            : 'ELIMINATED';
        cinematic = true;
      } else {
        // Side latched per teammate so the orbit does not flip as they turn. The
        // boom is allowed to ease outwards but snaps inwards, which keeps it out
        // of walls while removing the jump when they walk away from cover.
        if (deathCam.mateId !== mate.id) {
          deathCam.mateId = mate.id;
          deathCam.yaw = spectateAngle(mate);
          deathCam.dist = 0;
        }
        const shot = spectateShot(arena, mate, deathCam.yaw);
        const reach = Math.hypot(
          shot.pos.x - shot.look.x,
          shot.pos.y - shot.look.y,
          shot.pos.z - shot.look.z,
        );
        deathCam.dist = deathCam.dist === 0 ? reach : Math.min(reach, deathCam.dist + dt * 9);
        const k = reach > 1e-4 ? deathCam.dist / reach : 0;
        applyShot({
          pos: {
            x: shot.look.x + (shot.pos.x - shot.look.x) * k,
            y: shot.look.y + (shot.pos.y - shot.look.y) * k,
            z: shot.look.z + (shot.pos.z - shot.look.z) * k,
          },
          look: shot.look,
        });
        status = `SPECTATING · ${mate.name}`;
        cinematic = true;
      }
    }



    if (!cinematic) {
      // The lens is already at the eye while scoped (the shared aim rig), so
      // only the zoom and the gun have to come up: a cut into the sights and
      // an eased zoom, never a second camera that could disagree with the shot.
      const aimed = local.scoped && local.alive;
      scope += ((aimed ? 1 : 0) - scope) * Math.min(1, dt * (aimed ? 20 : 14));
      if (scope < 0.002) scope = 0;
      // The raise is first person for every slot, but only a gun has a lens:
      // right mouse with the cleaver or the patch kit in hand comes up to the
      // eye without a zoom, so the body camera stays at its own FOV.
      const lens = scope * (aimsDownSights(getWeapon(local.loadout[local.activeSlot] ?? '')) ? 1 : 0);

      // Speed / slide FOV, a little lateral roll and landing dip: all visual.
      const speed = Math.hypot(local.vel.x, local.vel.z);
      const sprintBlend = clamp((speed - 6.2) / 3.4, 0, 1);
      const hipFov = BASE_FOV + (local.sliding ? SLIDE_FOV : sprintBlend * SPRINT_FOV);
      fov += (hipFov + (SCOPE_FOV - hipFov) * lens - fov) * Math.min(1, dt * 9);
      if (Math.abs(fov - view.camera.fov) > 0.01) {
        view.camera.fov = fov;
        view.camera.updateProjectionMatrix();
      }
      // The same hand travel has to cover less angle through a zoomed lens, or
      // the sights would be too twitchy to use at range.
      input.zoom = clamp(fov / BASE_FOV, 0.35, 1);

      // Body camera: the lens steps with the feet, trails a fast turn by a
      // blink, and breathes when still. All of it settles down when aiming,
      // without freezing: braced, not bolted to a tripod.
      const yawRate = wrapAngle(local.yaw - bodyCam.lastYaw) / Math.max(dt, 1e-3);
      const pitchRate = (local.pitch - bodyCam.lastPitch) / Math.max(dt, 1e-3);
      bodyCam.lastYaw = local.yaw;
      bodyCam.lastPitch = local.pitch;
      const swayTargetX = clamp(-yawRate * 0.0022, -0.03, 0.03);
      const swayTargetY = clamp(-pitchRate * 0.0018, -0.022, 0.022);
      bodyCam.swayX += (swayTargetX - bodyCam.swayX) * Math.min(1, dt * 9);
      bodyCam.swayY += (swayTargetY - bodyCam.swayY) * Math.min(1, dt * 9);

      bodyCam.bob += dt * (6 + speed * 0.8);
      bodyCam.breath += dt;
      const step = local.onGround ? clamp(speed / 6.5, 0, 1) : 0;
      const bobUp = -Math.abs(Math.cos(bodyCam.bob)) * 0.02 * step;
      const bobSide = Math.sin(bodyCam.bob) * 0.014 * step;
      const breath = Math.sin(bodyCam.breath * 1.9) * 0.0035;
      const steady = 1 - scope * 0.55;

      if (local.onGround && !wasGrounded) shake = Math.min(1, shake + 0.14);
      wasGrounded = local.onGround;

      const right = rightFromYaw(local.yaw);
      const lateral = local.vel.x * right.x + local.vel.z * right.z;
      const roll = clamp(-lateral * 0.006, -0.035, 0.035) * (1 - scope * 0.6);
      const t = nowMs / 1000;
      view.camera.rotation.z = roll + Math.sin(t * 31) * shake * 0.018;
      view.camera.rotation.x +=
        recoil +
        Math.sin(t * 53) * shake * 0.012 +
        bodyCam.swayY * steady * 0.5 +
        bobUp * 0.25;
      view.camera.rotation.y += Math.sin(t * 47 + 1.3) * shake * 0.012 + bodyCam.swayX * steady * 0.5;
      view.camera.position.x += (bobSide + bodyCam.swayX) * steady + Math.sin(t * 61) * shake * 0.035;
      view.camera.position.y += (bobUp + breath + bodyCam.swayY) * steady + Math.sin(t * 44 + 0.8) * shake * 0.03;

      // The gun comes up only once the sights are mostly there, so it never
      // flashes in and out on a quick tap of the right button.
      firstPerson.setWeapon(local.loadout[local.activeSlot] ?? '');
      const showGun = scope > 0.2;
      firstPerson.setVisible(showGun);
      if (showGun) {
        firstPerson.update({
          raise: scope,
          bob: bobUp * 0.7,
          side: bobSide * 0.6,
          swayX: bodyCam.swayX,
          swayY: bodyCam.swayY,
          kick: recoil,
        });
      }

      hud.setScope(scope > 0.5, BASE_FOV / Math.max(1, fov), lens > 0.5);
    } else {
      scope = 0;
      input.zoom = 1;
      firstPerson.setVisible(false);
      hud.setScope(false, 1, false);
      if (Math.abs(view.camera.fov - BASE_FOV) > 0.01) {
        fov = BASE_FOV;
        view.camera.fov = BASE_FOV;
        view.camera.updateProjectionMatrix();
      }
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
  debris.update(dt, arena);
  rockets.sync(active ? active.latest().projectiles : []);
  syncDamage(arena.destruction);
  crater.sync(arena.destruction);
  view.renderer.render(view.scene, view.camera);
}

window.addEventListener('resize', () => {
  view.camera.aspect = window.innerWidth / window.innerHeight;
  view.camera.updateProjectionMatrix();
  view.renderer.setSize(window.innerWidth, window.innerHeight, false);
});

openLobby();
applyScreen();
requestAnimationFrame(frame);
