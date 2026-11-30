[![ci](https://github.com/CarterGoober/neon-sandbox/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/CarterGoober/neon-sandbox/actions/workflows/ci.yml)

# Neon Sandbox

An original browser-based 3D arena shooter: blocky neon-red characters, a bright
white sandbox arena, hitscan weapons and a slide that actually gets you out of
trouble. Everything in the game — geometry, textures, models, sounds — is created
in this repository. Nothing is derived from another game's assets.

**Current state: milestone 2 in progress — authoritative online 1v1 over
WebSockets, plus the milestone-1 bot practice.** Accounts, unlocks and persistence
are still ahead; see the roadmap at the end.

![A red fighter sliding across the white sandbox arena while an opponent trades shots from cover](artifacts/arena.webp)

![The NEON SANDBOX title card with the control list over a blurred arena](artifacts/start.webp)

*Screenshots of the running game: a practice skirmish in the arena, and the title
card.*

## Run it

```bash
npm ci             # exact versions from package-lock.json
npm run server     # authoritative match server on ws://localhost:8080
npm run dev        # client + Vite dev server on http://localhost:3000
```

`npm ci` installs the locked dependency versions; plain `npm install` also works.
Node 18 or newer.

Open two browser tabs, enter a callsign and press **QUICK MATCH** in both. The
server pairs them into a duel, assigns red and cyan, and runs the only simulation;
each tab predicts its own movement and renders everyone else from snapshots.
**PRACTICE VS BOTS** starts the offline 2v2 skirmish (VEX on your side, NULL-7 and
KILN against you) with the same simulation run in the tab.

To serve the built client and the socket from one process:

```bash
npm run build
npm run server     # http://localhost:8080, PORT=<port> to override
```

| Command | Purpose |
| --- | --- |
| `npm run build` | Typecheck, then production build into `dist/` |
| `npm run typecheck` | `tsc --noEmit` only |
| `npm run server` | Authoritative room server (WebSocket at `/ws`, serves `dist/` if built) |
| `npm run measure` | Headless measurement of slide vs sprint, jump arc, cooldowns |
| `npm run smoke` | Headless combat/bot/cover checks against the shared sim |
| `npm run net-smoke` | Headless two-client network checks against the real server |

No environment variables are required for local play. The dev server proxies
`/ws` to `ws://127.0.0.1:8080`; set `GAME_SERVER` to point it somewhere else. The
server's own settings are in [Deploying](#deploying).

## Controls

| Input | Action |
| --- | --- |
| `WASD` | Move |
| `Shift` | Sprint |
| `Ctrl` / `C` | Slide (burst of speed, low profile, cooldown) |
| `Space` | Jump |
| Mouse | Aim (over-the-shoulder third person) |
| Left mouse | Fire / swing / use |
| `R` | Reload |
| `1`–`4` | Rifle, shotgun, blade, medkit |
| `M` | Mute audio |

## How it is put together

```
index.html             page shell, HUD markup, lobby and result screens
src/style.css          neon HUD, lobby, start and result screens
src/shared/            AUTHORITATIVE SIMULATION (no DOM, no three.js)
  types.ts             input frames, player state, events, snapshots
  arena.ts             arena collision boxes, spawn points, neon trim
  movement.ts          fixed-tick movement: walk/sprint/slide/jump/collision
  combat.ts            camera/aim rig, hurtboxes, hitscan tracing, falloff
  weapons.ts           data-driven weapon table
  bots.ts              bot brains that emit the same InputFrames as a human
  match.ts             the match loop: weapons, damage, respawn, score
  protocol.ts          the wire contract shared by client and server
server/                Node room server (the authority)
  index.ts             HTTP + static files, WebSocket upgrade, session/queue
  room.ts              30 Hz match loop, 20 Hz snapshots, result, reconnect
src/client/            three.js client
  net/local.ts         practice transport: runs Match in the tab
  net/socket.ts        online transport: input up, snapshots down, prediction
  net/transport.ts     the small surface both transports implement
  render/              scene, arena, character, weapon models, effects, textures
  ui/hud.ts            inventory, vitals, crosshair, kill feed, respawn
  audio.ts             procedural WebAudio weapons, hits, movement, UI
  input.ts             pointer-lock mouse aim + keyboard edges
  main.ts              boot, lobby, transport switch, camera, event routing
scripts/               headless measurement, simulation and network checks
```

### Authoritative multiplayer

- **One simulation, on the server.** `server/room.ts` owns the only `Match` for a
  duel and steps it at a fixed 30 Hz. Clients send `InputFrame`s — never
  positions, never hits. Damage, kills, respawns and the score exist only in the
  server's copy and are replicated at 20 Hz.
- **The server validates intent.** `sanitizeInput` clamps movement to ±1, wraps
  yaw, clamps pitch, drops non-integer slots, rejects stale or non-numeric
  sequence numbers, and ignores any extra fields (a frame carrying `damage` or
  `pos` is treated as a plain input). Sockets have a message budget, a payload
  cap, and unknown message types are discarded.
- **The client predicts only movement.** `src/client/net/socket.ts` runs the same
  `stepMovement` locally for instant camera response, then re-bases on each
  authoritative snapshot using the server's `ack` sequence and replays the
  unacknowledged frames. The leftover error is smoothed by a decaying offset
  instead of a visible snap. Ammo, health and score are never predicted.
- **Aim is still a pure function of player state.** `cameraPose(player, arena)`
  shortens the third-person boom against walls, and it is the *same* function in
  the renderer and in the server's hit trace. The view and the bullet ray cannot
  disagree, and the shot ray never starts inside geometry.
- **Pausing neutralises input.** Losing pointer lock sends one neutral frame, so
  a paused player stops moving and firing instead of the server replaying their
  last held input. Esc releases the mouse; the duel keeps running around them.
- **Silence neutralises input too.** If no frame arrives for 350 ms - a background
  tab, a stalled script, a socket that died without closing - the simulation
  treats that player as standing still. A held key is not a lasting instruction.
- **A refresh rejoins your duel.** The page dials the server on load with the
  token from `sessionStorage`, so reloading inside the grace window drops you
  into the live match with only a click needed to recapture the mouse. With no
  live duel it stays in the lobby and only queues when you press QUICK MATCH.
- **Reconnect.** A dropped player keeps their slot for 20 seconds with neutral
  input; the opponent is told they left. Reconnecting with the session token (kept
  in `sessionStorage`) rebinds the socket to the same player, score and room, and
  tells the opponent they are back. A reconnecting client rebases its input
  sequence above the server's last applied frame, otherwise every fresh input
  would look stale and be dropped. If the grace expires, the match is forfeited
  to the player who stayed.
- **Match end.** First to 15 eliminations wins; both clients get the final score
  and a result screen. Leaving the queue is supported; the room cleans itself up.

## Measured results

`npm run measure` — shared sim, 30 Hz, flat ground, identical 0.3 s run-up, same
0.6 s window:

```
sprint distance over 0.6s:            5.760 m
slide  distance over 0.6s:            7.350 m
slide / sprint ratio:                 1.276x
sprint top speed: 9.600 m/s   walk top speed: 6.200 m/s
jump peak height: 1.170 m     airtime: 0.567 s
slide cooldown blocks immediate re-slide: yes
```

`npm run smoke` — 13/13 checks pass, including the cover regressions:

```
PASS  fire rate limited to weapon rpm           10 shots in the first 1.0s (rifle 640 rpm)
PASS  hitscan registers damage                  5 hits, 120 damage at 8 m
PASS  kill awards score                         1 kill, score 1-0
PASS  magazine empties and auto-reloads         31 shots, reload started
PASS  shooter unharmed by own shots             shooter health 100
PASS  camera stays out of the wall at your back shot origin x=-22.86 (wall face -23.00)
PASS  open target still takes damage            hit open at 6.79 m
PASS  shot born inside a crate cannot cross it  target none, distance 0.00 m
PASS  shot origin never starts inside geometry  576 poses tested, 0 inside solids
PASS  a client that stops sending input stops moving and firing
                                                 walked 2.9 m, then 0.00 m and 0 shots
```

`npm run net-smoke` — 17/17 checks pass against the real server with two
WebSocket clients: pairing, opposite teams, snapshots, authoritative movement,
forged damage ignored, nonsense input clamped, malformed messages survived,
server-computed hits, disconnect announced, reconnect resumed with the same
player and score, room still ticking, client sequences rebased above the server
ack, score limit ending the duel with a winner, and an expired grace forfeiting
to the player who stayed.

`npm run typecheck` is clean under `strict` with `noUnusedLocals`, and
`npm run build` produces `dist/` (`524 kB` JS, `10.5 kB` CSS before gzip).

## Deliberately not here yet

- Postgres, Prisma and `docker-compose.yml` (next part of milestone 2: accounts,
  persisted inventory and match history)
- Unlocks, currency and the loadout screen (milestone 4)
- Online 2v2 / 5v5 (the room is written for a fixed two-player duel)
- Deployment and site integration (milestone 5)
- Server-side anti-cheat beyond input validation (no movement history checks yet)

## Assets

Every texture is drawn at runtime on a canvas (`render/textures.ts`) and sampled
with `NearestFilter`; every model is built from `BoxGeometry` in code
(`render/character.ts`, `render/weaponModels.ts`); every sound is synthesised from
oscillators and white noise (`audio.ts`). The only image files in the repository are
the two screenshots under `artifacts/`, captured from the running game; nothing the
game renders or plays comes from a file, which makes "no asset is derived from
another game" checkable rather than a claim.
