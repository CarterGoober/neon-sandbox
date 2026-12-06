[![ci](https://github.com/CarterGoober/neon-sandbox/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/CarterGoober/neon-sandbox/actions/workflows/ci.yml)

# Neon Sandbox

An original browser-based 3D arena shooter: blocky neon-red characters, a bright
white sandbox arena, hitscan weapons and a slide that actually gets you out of
trouble. Everything in the game — geometry, textures, models, sounds — is created
in this repository. Nothing is derived from another game's assets.

**Current state: milestone 2 in progress — 1v1 or 2v2 duels on the match server,
plus bot practice in both formats, which also runs entirely in your tab. Every
mode is best of three rounds, with one life per round and a camera that stays
with your body before spectating.**
Three more guns unlock as you win duels - 3, 8 and 15 wins, banked in your
browser - and the armoury in the hub lists the ladder and lets you put any owned
gun in either gun slot. Scrap pays out for kills and won duels and buys
poses and colour skins at the shop across the hall; a profile with no purchases
and under 40 scrap gets a one-time 50-scrap welcome kit on its first shop visit,
enough for the 40-scrap RECRUIT starter skin, so the first buy shows the loop
(the free READY pose and the 5/15/30-kill pose unlocks are unchanged). Accounts
and cross-device persistence are still ahead; see the roadmap at the end.

**Play it in the browser: <https://cartergoober.github.io/neon-sandbox/>** — the
published client build. Practice vs bots and the walk-around lobby run entirely
in your tab. Online duels are served by a match server on a home machine, which
the page reaches through a Supabase Realtime relay (or a direct
`<meta name="game-server">` override); with neither, the page is practice-only.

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
Node 22 or newer.

Online play is server play. With `npm run server` running, **SERVER DUEL** in two
tabs queues both clients: each tab picks a format, queues, then presses **READY
UP**, and the match starts once the room is full and everyone is ready - two
players for 1V1, four for 2V2, two a side. **WALK AROUND** drops you into that
shared world: stand on the 1V1 or 2V2 pad by either home spawn and press **E** to
queue and ready up in one press, and you keep walking while the search runs. The
walk-around lobby has two stations: the armoury on the west wall and the shop on
the east wall, both a short walk from spawn. Walking into range opens the board;
arrows (or W/S while paused) pick a row, `1`-`2` pick a gun slot - slots 3 and 4
stay the blade and medkit - and `E` or Enter buys, equips or assigns. Names you type in the lobby are sent to the server, so the online list
and the floating tags over every other player show the real callsign, and the
skins you own are painted on your body for everyone. **PRACTICE VS BOTS** starts
the offline match with the same simulation run in the tab. The **1V1 / 2V2**
switch above the button picks the format for both: 1v1 is you against KILN, 2v2
adds VEX on your side and NULL-7 against you. **EASY / MEDIUM / HARD** beneath it
picks the bot tier; MEDIUM is the default, HARD is the brain as tuned below.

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
| `npm run difficulty-bench` | Headless difficulty tiers: pressure, head-to-head, jump and swap cadence |
| `npm run smoke` | Headless combat/bot/cover and shop checks against the shared sim |
| `npm run net-smoke` | Headless two-client network checks against the real server |
| `npm run prod-smoke` | Production-host checks: built client served, health headers, proxy buckets, SIGTERM drain (build first) |

No environment variables are required for local play. The dev server proxies
`/ws` to `ws://127.0.0.1:8080`; set `GAME_SERVER` to point it somewhere else. The
server's own settings are in [Deploying](#deploying).

## Controls

| Input | Action |
| --- | --- |
| `WASD` | Move |
| `Shift` | Sprint |
| `C` / `Ctrl` / middle mouse | Slide from a sprint (burst of speed, low profile, cooldown) |
| `Shift` twice | Slide, for keyboards that cannot report Shift + W + C at once (two-key rollover, common on Chromebooks) |
| `Space` | Jump |
| Mouse | Aim (over-the-shoulder third person) |
| Right mouse (hold) | Scope: the camera drops into the character's eye for a first-person body cam, the lens zooms and the cone tightens |
| Left mouse | Fire / swing / use |
| `R` | Reload |
| `1`–`4` | Rifle, bazooka, blade, medkit (bots carry the shotgun instead) |
| `M` | Mute audio |

## How it is put together

```
index.html             page shell, HUD markup, lobby and result screens
src/style.css          neon HUD, lobby, start and result screens
src/shared/            AUTHORITATIVE SIMULATION (no DOM, no three.js)
  types.ts             input frames, player state, events, snapshots
  arena.ts             arena collision boxes, spawn points, neon trim
  destruction.ts       subtractive voxel field: what blasts have blown away
  movement.ts          fixed-tick movement: walk/sprint/slide/jump/collision
  combat.ts            camera/aim rig, hurtboxes, hitscan tracing, falloff
  weapons.ts           data-driven weapon table
  bots.ts              bot brains that emit the same InputFrames as a human
  match.ts             the match loop: weapons, damage, rounds, score
  protocol.ts          the wire contract shared by client and server
  shop.ts              scrap, pose prices, the skin catalogue and shop stock
server/                Node room server (the authority)
  index.ts             HTTP + static files, WebSocket upgrade, session/queue
  room.ts              30 Hz match loop, 20 Hz snapshots, result, reconnect
src/client/            three.js client
  net/local.ts         practice transport: runs Match in the tab
  net/socket.ts        hosted duel transport: input up, snapshots down, prediction
  net/transport.ts     the small surface every transport implements
  render/              scene, arena, character, weapon models, effects, textures
    damage.ts          destruction mask shader, debris pool, rocket models
    shop.ts            the shop station: board, sign and display plinths
  ui/hud.ts            inventory, vitals, crosshair, kill feed, round banner, spectate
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
  to the side still there; in 2v2 a side only forfeits once both of its players
  are gone, so one player can hold the line for a teammate.
- **Match end.** Best of three rounds; the first side to two round wins takes it
  and both clients get the final round score and a result screen. Leaving the
  queue is supported; the room cleans itself up.
- **Public-facing behaviour.** `GET /health` reports rooms, sessions and queued
  players; per-address caps bound sockets and queue slots (only trusting
  `X-Forwarded-For` when `TRUST_PROXY` is set); a peer that stops answering pings
  is dropped; and `SIGTERM` refuses new play, closes clients with a going-away
  frame and exits cleanly. `npm run net-smoke` checks every one of those.

### Rounds, death and spectating

Every mode - 1v1 or 2v2 practice in the tab and the server duel - plays the same
best-of-three, because the round rules live in the shared `Match` rather than in
any one transport.

- **A round is one life.** There is no respawn while the round is live: a downed
  player stays down until the round is decided. A round ends the moment a team has
  nobody standing, and the other side takes it. If both teams are wiped on the
  same tick the round is a replay, not a double win.
- **First to two round wins takes the match.** The top bar shows round wins in the
  two score slots and the round number beside the mode (or `NEXT ROUND n` during
  the intermission). Eliminations are still counted, but only as stats.
- **The reset is total.** When the intermission ends everyone returns at a spawn
  with full health, a full magazine and the default loadout; corpses from the last
  round are cleared with the same reset.
- **Intermission.** 6.8 s in every mode, so the result is readable and the burial
  fits. A banner calls the round start, the round result and the running round
  wins.
- **Your death is yours to watch.** The camera holds on your own body for the
  whole 6.15 s burial - the beat is timed on the burial's own clock, so it cannot
  cut away mid-dig - and only then cuts to a living teammate, whose
  third-person view you watch until the reset. If nobody is left standing, the
  camera keeps the grave in frame instead of staring at a wall. The HUD line reads
  `BURIED 3`, `ELIMINATED` or `SPECTATING <name>`, and the aim reticle and slide
  meter are hidden while it is up.

The death camera frames the middle of the fallen body (it topples forward from the
feet), picked from ten sides around the corpse so nobody stands between the lens
and the body, and it climbs to a steeper look-down when someone is on top of it.
The whole move is solved once when the death starts - a wider opening shot and a
short push-in, both already pulled clear of the geometry - and the hold only blends
between the two, so it cannot snap or clip if the killer circles the body.

The burial is one continuous physical beat, not a set of clips. The body becomes a
ragdoll the moment it dies - a single rigid torso on a capsule contact test, with
underdamped spring limbs - and topples under an inverted-pendulum torque, so it
accelerates into the ground the way a falling person does, bounces once and settles
flat. It cannot roll past flat, which is what keeps a ragdoll from standing back up.
A shovel then poofs into existence, digs the grave out of the real arena floor - a
world-space cut in the floor shader on the same 0.25 m grid as the dirt voxels, so
the rim is blocky and the hole is empty space, not a decal - and piles the removed
dirt beside it. The body stays live through all of it: the shovel leans on it and
shoves it into the hole, it drops to the grave floor, and the refill pours the spoil
back over it (the body keeps the grave floor as its support, so the rising dirt
buries it instead of lifting it). The shovel poofs out and the ground is restored.
Scoops, tips and impacts fire dig, dump, fill and poof cues through the audio mixer
with distance falloff; particles spray off the blade and off the landing. The grave
is placed on whichever side of the body is free - it turns a quarter at a time -
so the shovel never digs through a crate. Everything is a handful of floats per
corpse and four pit slots, so several simultaneous deaths stay cheap. The
spectator camera is a wider over-the-shoulder orbit around the teammate; its side is
latched per teammate, and its boom eases outward but snaps inward when cover cuts
it, so it stays out of walls without jumping. Both walk the boom out from the body
and stop before the first wall, crate or dais, and a squeezed shot climbs to a
steeper look-down rather than ending up inside geometry. They are pure camera
placement, so they work from every transport without touching the simulation.

### Destruction and the bazooka

The arena is a handful of collision boxes, which is cheap but has nothing to
chip. So it also carries a purely subtractive voxel field (`destruction.ts`): a
fixed 0.5 m grid over the map where a cell is either intact or blown away. Only
cells that actually sit inside a collision box can be destroyed, and nothing is
ever added back, so a whole match of demolition is still a few hundred numbers.

That one field is what makes destruction real rather than decorative. Every arena
material samples it through a 3D mask texture and draws carved cells as dark cut
earth, so a blast leaves a blocky crater in the floor, a scoop out of a crate or a
hole through a wall. `traceShot` lets a round pass through a blown-out cell, and
`stepMovement` lets a player walk through one: a wall you opened is a doorway.
Damage persists between rounds and is cleared only when a new match starts; a
player who joins or reconnects mid-match receives the dead cells with their first
snapshot, so an arrival never sees the map intact while everyone else stands in a
crater field.

Carving is a pure function of the blast centre, radius and a per-blast cell cap,
so every client arrives at exactly the same crater from the `explosion` event - no
voxel lists on the wire - and the pool of flying debris is a fixed 260 instances
that recycle, so nothing accumulates. Rounds chew out single blocks wherever they
land; the bazooka takes a 2.7 m sphere (capped at 340 cells) out of whatever it
hits. Damage to bodies stays cartoon: a hit leaves a fist-sized block embedded in
the armour plus a brief flare and a spray of coloured chips, and the ragdoll and
burial are untouched underneath.

The bazooka is arcade, not simulation: two rockets per match and no reload, a
direct hit always eliminates, and the blast falls off to a floor of 16 damage over
4.4 m (no self-damage, so it is a commitment you can survive). Rockets travel as
substepped projectiles rather than hitscan, so they can be dodged and seen in
flight, and the blast only reaches you through cover that is still standing.

### Bots

`src/shared/bots.ts` is a perception-limited opponent, not an aimbot. It fires
only with a clear `traceShot` line of sight, leads a target that is moving, scales
its aim error with the target's speed, sticks to one target
instead of flicking between two, patrols map points when it knows nothing, and
probes for walls before it walks. Each bot rolls its own reaction time, turn rate
and burst pattern, reloads an empty magazine, heals when hurt and out of the
fight, and slides to close a long gap.

It moves and swaps weapons the way the situation asks: it jumps when a shot lands
while it is already moving, vaults ledges too tall to walk up but low enough to
clear, draws the blade under 3.4 m, and brings the shotgun out inside 6.5 m and
keeps it out to 8 m instead of flicking back to the rifle for a tick. A dodge
jump also turns the strafe over, so it is a direction change rather than a hop on
the spot, and every weapon stays out for a beat before another can replace it -
including the patch kit, which is held while the bot is patching up and dropped
the moment an enemy can see it. Measured over two minutes of bot-versus-bot:
13-18 jumps and 17-23 weapon swaps per bot, 6.7-8.8 % of its time airborne, a
jump every 6.8-7.5 s, rifle out 15-22 % of the time.

### Difficulty

**EASY / MEDIUM / HARD** in the lobby set the tier for every bot in a practice
match. All three run the same perception, movement, weapons and line-of-sight
rules; a tier only changes reaction time, aim jitter, turn rate, burst discipline,
how long it must hold its aim before a burst, aggression and how readily it
commits to close-range weapons.

EASY is tuned to be forgiving rather than free: it still closes, shoots and reloads,
but it misses more than two shots in three at range. Its aim error is deliberately
wider and it has to settle its aim briefly before it may shoot, which is what a
beginner notices - an opponent that is slow to commit rather than one that never
lines up.

| Tier | First hit, still target (12 m) | Accuracy, still target (12 m) | Hits in 20 s | Matches won vs the tier below |
| --- | --- | --- | --- | --- |
| EASY | 2.2 s | 26 % | 12 | - |
| MEDIUM | 1.9 s | 68 % | 44 | 4.7/4.8 vs EASY |
| HARD | 0.36 s | 97 % | 93 | 3.3/4.2 and 3.9/4.2 vs MEDIUM |

Those numbers come from the bench with the shooter's position held at 12 m, so
"accuracy at 12 m" is not diluted by the bot walking in first; a strafing target
drops EASY to 15 %, because its aim error grows with the target's speed. In the
real arena the approach still matters, and head-to-head the same bench reports
MEDIUM beating EASY 4.7/4.8 matches and HARD beating EASY 5.5/5.5, while the
mirrors split 2.5/4.7 and 1.5/3.3 - the tier gap is larger than the side bias.

Head-to-head against the previous brain, five 120 s matches in the real arena,
both players driven by the respective brain:

```
new brain wins 5/5 seeds   kills 46-22   damage 5944 vs 4253
```

The old brain's two measured weaknesses: it advanced on the enemy's live position
without line of sight (effectively omniscient), and it held the rifle at every
range with roughly a 50 % fire duty cycle.

### Scrap, the shop and skins

Scrap is the one currency and it comes from playing, not from an account: like
wins and kills it lives in this browser's storage, so the balance follows the
machine rather than the callsign.

- **Earning.** +10 scrap for every kill - practice included - and +40 for winning a
  real duel. A walkover by disconnect pays no win bonus.
- **The two stations.** The armoury sits on the west wall at `(-20.9, 10)`, eight
  and a half metres up the wall from the `z = 18.5` spawn; the shop mirrors it on
  the east wall at `(20.9, 10)`. Both boards open by themselves when the body is
  within 2.6 m, clear of the queue pads and the step block.
- **Using a board.** Up/Down - or W/S when the pointer is free - move the
  highlighted row, `1`-`2` pick a gun slot, and `E` or Enter acts. The armoury
  swaps any owned gun into either gun slot (slots 3 and 4 stay the blade and
  medkit) and shows what each locked gun still costs in wins. The shop buys or
  equips the selected row. Rows are also clickable when the pointer is unlocked.
- **Poses.** READY is free; CROSSED, SALUTE and FLEX cost 120, 300 and 650 scrap.
  A kill count that already passed a pose's old threshold (5, 15 and 30 kills)
  still owns it, so nothing earned is taken away. Buying equips it, and the pose
  is replicated so other players see it while you stand still.
- **Skins.** STANDARD is free; RECRUIT is the 40-scrap starter and the first
  shop visit of a profile with no purchases and under 40 scrap pays a one-time
  50-scrap welcome kit, so it can buy RECRUIT with change left. MAGENTA, LIME,
  ICE and GOLD cost 150, 250, 300 and 400
  scrap. They are palette swaps of the same character, painted on your lobby
  and match body. The chosen id travels in the hello and in a `skin` message; the
  server checks it against the catalogue, so an invented id never reaches a
  snapshot or another player.
- **Name tags.** Every other player in the lobby and in a match carries a floating
  callsign above their head, tinted by their team or skin accent, faded with
  distance and hidden for the dead. Your own tag is never drawn. The hub draws
  the eight closest other bodies (its spawn ring); the roster still lists
  everyone in a larger lobby.

## Measured results

`npm run measure` — shared sim, 30 Hz, flat ground, identical 0.3 s run-up, same
0.6 s window:

```
sprint distance over 0.6s:            5.760 m
slide  distance over 0.6s:            7.430 m
slide / sprint ratio:                 1.290x
sprint speed: forward 9.600 m/s   strafe 8.448 m/s   backpedal 5.952 m/s
walk   speed: forward 6.200 m/s   strafe 5.456 m/s   backpedal 3.844 m/s
jump peak height: 1.170 m     airtime: 0.567 s
slide cooldown blocks immediate re-slide: yes
slide from a standstill is refused: yes
```

`npm run smoke` — 116/116 checks pass, including the round rules, camera placement,
burial schedule and excavation, destruction and rockets, cover, movement,
difficulty and bot regressions:

```
PASS  fire rate limited to weapon rpm           10 shots in the first 1.0s (rifle 640 rpm)
PASS  hitscan registers damage                  5 hits, 120 damage at 8 m
PASS  bullet impacts break voxels out of the surface  1 cells chipped by one round
PASS  a fired rocket travels and detonates      1 rocket in flight, blast 192 cells at -23.0 z
PASS  the blast carves a crater out of solid geometry  193 cells gone, 192 in this blast
PASS  blown-out geometry stops blocking shots   ray through the wall: 3.97 m before, 30.00 m after
PASS  a direct rocket hit eliminates the opponent outright  alive false, gunner kills 1, phase intermission
PASS  a kill awards score and ends the round      1 kills, score 1-0, phase intermission
PASS  magazine empties and auto-reloads         31 shots, reload started
PASS  shooter unharmed by own shots             shooter health 100
PASS  camera stays out of the wall at your back shot origin x=-22.86 (wall face -23.00)
PASS  open target still takes damage            hit open at 6.79 m
PASS  shot born inside a crate cannot cross it  target none, distance 0.00 m
PASS  shot origin never starts inside geometry  576 poses tested, 0 inside solids
PASS  a client that stops sending input stops moving and firing
                                                 walked 2.9 m, then 0.00 m and 0 shots
PASS  forward, strafe and backpedal have distinct top speeds
                                                 forward 9.60 > strafe 8.45 > back 5.95 m/s
PASS  a slide needs sprint momentum to start      0 slides started from a standstill in 0.1s
PASS  a slide keeps the direction you were running
                                                 direction retained 1.00, run 9.60 -> slide 16.07 m/s
PASS  a full sprint strafe can slide             strafe 8.45 m/s vs gate 8.16, sliding true
PASS  a sprint backpedal cannot slide            backpedal 5.95 m/s vs gate 8.16, sliding false
PASS  bot leads a sprinting, strafing target    21 hits in 10s against a target moving at 8.4 m/s
PASS  bot empties a magazine and reloads        46 shots, 1 reloads in 8s
PASS  bot draws the blade at point blank        6 blade swings inside 2.4 m
PASS  bot slides to close a long gap            1 slides while chasing from 27 m
PASS  bot patches up when hurt and out of the fight 1 heals at 40 HP
PASS  bot never fires through cover, and does fire when clear
                                                0 shots at a walled target, 4 once it was visible
PASS  two bots play a best-of-three to the end  0-2 after 2 rounds, 2 kills (moved 15.6 / 32.1 m)
PASS  bot jumps to break the aim line           1 jumps under fire in 4s
PASS  bot switches to its close-range weapon and keeps it out
                                                60 of 60 ticks holding the shotgun at 6 m
PASS  harder bots are measurably sharper         hits at 12 m: easy 12.0, medium 48.7, hard 100.7;
                                                first hit 2.21s -> 1.26s -> 0.38s
PASS  easy bots are forgiving at range          25% accuracy on a still target at 12 m
                                                (12.0 hits / 47 shots)
PASS  every difficulty still fights              easy landed 12.0 hits in 20 s
PASS  a team wipe takes the round               intermission, rounds 1-0
PASS  the next round resets everyone            round 2, you alive true at 100 HP, foe alive true
PASS  no respawn while the round is live         alive false, phase live after 4 s dead
PASS  the last player down loses the round      rounds 1-1, phase intermission
PASS  two round wins take the match             over, rounds 2-1 after 3
PASS  death and spectate cameras keep the full clearance from solids
                                                10680 camera placements, closest 0.307 m from any solid
                                                (the placement guarantees 0.3 m)
PASS  death and spectate shots keep a readable standoff
                                                2.47 m closest lens-to-subject over 10680 shots
```

`npm run net-smoke` — 59/59 checks pass against the real server. Twenty-three cover
the duel and the room it runs in: pairing, opposite teams, snapshots,
authoritative movement, forged damage ignored, nonsense input clamped, malformed
messages survived, a rocket blast arriving at both clients as an event, a
reconnecting client being handed the craters it missed, server-computed hits,
disconnect announced by name, reconnect resumed with the same player and score, room
still ticking, client sequences rebased above the server ack, one round not
ending the duel, two round wins ending it with the round score, an expired
grace forfeiting to the side that stayed, a 2v2 room naming both opponents and
the teammate, one player down not forfeiting their side, and a side with nobody
left forfeiting. Sixteen cover the public-facing surface:
`/health` JSON, its `no-store` header and live connection count; the SPA fallback
and asset content types; five path-traversal attempts that never escape `dist/`;
per-address connection and queue caps that reject a surplus socket with `1008`
while another address still gets in; a spoofed `X-Forwarded-For` that cannot lift
the cap when `TRUST_PROXY` is off; a peer that never answers a ping being dropped
while one that does stays connected; and a spawned server that answers `/health`,
sends a going-away close on `SIGTERM` and exits 0. The last one leaves the queue
from a waiting client and checks that the slot frees and the next player is not
paired with it. Five more cover the presence roster: a client sees itself online,
queueing shows it as searching to everyone else, leaving the queue returns it to
idle, a closed socket drops it from the roster, and a socket that reconnects with
its token still receives one even though the roster itself did not change. Four
cover ready-up: two
queued players are not paired until both opt in, one ready player keeps waiting
with the roster showing it, both ready players are paired, and leaving the queue
clears readiness. Three more cover what a re-queue must remember and what the
server may accept: readiness survives a reconnect while queued, the queued format
reaches the roster, and a 2v2 queue is accepted. Seven cover 2v2 matchmaking: a
group waits for its fourth player, all four queue from one address under the
default cap, a forming 2v2 group does not hold up a ready 1v1 pair behind it,
four ready players share one room two a side, each player is told both opponents
and their teammate, the snapshot carries all four, and both teammates on a side
start on different spawn pads.

`npm run prod-smoke` — 14/14 checks pass against the hosting path: one process
started as a host starts it (`NODE_ENV=production`, built `dist/`, `TRUST_PROXY`
on) serving the shell, its hashed js and css with their content types and
immutable cache, a deep link falling back to the shell uncached, five traversal
attempts staying inside `dist/`, `/health` including a `HEAD` probe, forwarded
addresses landing in separate per-address buckets, two ready clients paired into
one live duel over that same port with an authoritative body moving, and a
`SIGTERM` that closes clients with `1001` before the process exits 0.

`npm run typecheck` is clean under `strict` with `noUnusedLocals`, and
`npm run build` produces `dist/` (`1,228 kB` JS, `21.1 kB` CSS before gzip).

## Deploying

The static client and the match server are deployed separately. The client is
live at <https://cartergoober.github.io/neon-sandbox/> and is built by CI; the
server is the one process that has to be kept up.

### Publishing the client (GitHub Pages)

`.github/workflows/pages.yml` is the whole publish. Nothing is built by hand, and
no branch is written back:

1. Repository settings -> Pages -> Build and deployment -> Source must be
   **GitHub Actions**. It is already set and should stay set; the `gh-pages`
   branch it replaced has been deleted.
2. Push to `main`. The workflow runs `npm ci`, then `npm run build` (typecheck,
   then Vite into `dist/`), uploads `dist/` as the Pages artifact and deploys it
   with `actions/deploy-pages`. A type error fails the publish instead of
   shipping a page that cannot start.
3. Confirm it landed: the `<script>` hash in the served `index.html` changes.

```sh
curl -s https://cartergoober.github.io/neon-sandbox/ | grep -o 'index-.*\.js'
```

A push to any other branch runs `ci` only, never a publish. `ci` builds the same
way on every push and pull request, so a failure there means the page would not
have started either.

The published page is static, so on its own it can only run practice: there is no
server on that origin. It reaches a match server either through
`<meta name="game-server" content="wss://...">` in `index.html`, or - with that
left empty - through the Supabase Realtime relay the host machine joins with its
`.relay.env`, using the room id in `index.html`'s `game-room`. `HOSTING.txt`
covers the host half of that setup.

The relay room is locked with a key that is not in the bundle. The host sets
`RELAY_SECRET` and shares a `?k=...` class link; the page signs a single-use
nonce for each announcement and the bridge refuses anything that cannot prove
itself, so the public page alone cannot open sessions. The link is stored in the
browser after the first visit, so the plain URL works from then on.

The platform steps below have not been run against a live account.

### Fly.io — free plan, always on

Fly's free plan (a personal organisation, since November 2026) includes $5 of
usage a month and up to three Machines. One `shared-cpu-1x` Machine with 256 MB
runs continuously for $2.19/month, which fits inside that — and it never sleeps,
so a duel is never cut off mid-match.

1. Install `flyctl` and sign in: `fly auth signup` (choose the Free plan).
2. Change `app` in `fly.toml` (and `primary_region`, if you like) to your own
   name; the `Dockerfile`, `.dockerignore` and `fly.toml` below are already in
   the repository, so `fly launch` is not needed. Create the app once with
   `fly apps create <name>`.
3. `fly deploy`, then `fly open` — the game is at `https://<app>.fly.dev`.

The server runs TypeScript directly through `tsx`, which is a **dev** dependency,
so the runtime stage installs dev dependencies too. It has to ask for them
(`npm ci --include=dev`): `NODE_ENV=production` makes npm omit dev dependencies,
and the container would otherwise exit on startup with `Cannot find module 'tsx'`.
For the same reason, run `npm ci` on a machine you are hosting from without
`NODE_ENV=production` in the environment.

The container starts node itself rather than going through `npm run`: npm, as
PID 1, does not pass the stop signal on to its child, so `fly deploy` would
SIGKILL the server at the end of the grace period instead of letting it close
its clients. Fly sends `SIGINT` by default and the server handles both.

```dockerfile
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci
COPY --from=build /app/dist ./dist
COPY server ./server
COPY src ./src
COPY tsconfig.json ./
EXPOSE 8080
CMD ["node", "--import", "tsx", "server/index.ts"]
```

```gitignore
node_modules
dist
.git
```

```toml
app = "neon-sandbox-yourname"
primary_region = "iad"
kill_timeout = "10s"

[env]
  PORT = "8080"
  TRUST_PROXY = "1"

[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = "off"
  auto_start_machines = false
  min_machines_running = 1

  [[http_service.checks]]
    interval = "15s"
    timeout = "2s"
    grace_period = "5s"
    method = "GET"
    path = "/health"
```

`auto_stop_machines = "off"` is deliberate: rooms live in memory, so a stopped
Machine would end the duels it was hosting. `TRUST_PROXY = "1"` is what lets the
per-address caps see real players instead of Fly's proxy.

### Render — no Docker, but the free instance sleeps

Render runs Node natively, so there is no Dockerfile to write:

1. **New → Web Service**, pick this repository.
2. Runtime **Node**; Build Command `npm ci && npm run build`; Start Command
   `npm run server`.
3. Health Check Path `/health`; set `TRUST_PROXY=1` and `NODE_VERSION=22`.

The free instance has 512 MB and **spins down after 15 minutes without traffic**,
WebSocket traffic included, then takes about a minute to wake. That is fine for a
shared demo link and bad for a match you meant to finish; the Starter instance
($7/month) stays up. Railway ($5/month minimum) and DigitalOcean App Platform
($5/month) are the same shape if you prefer them.

### Anywhere else

On a VPS or any container host: `npm ci && npm run build && npm run server`, kept
alive by systemd or the platform's restart policy, with `TRUST_PROXY=1` if a proxy
terminates TLS in front of it. A 1 vCPU / 1 GB box is comfortably enough for one
duel - up to four players - with bot practice alongside it.

### A spare machine on your network

One process is the whole host, so a laptop on the same network is enough for a
few players:

1. Install Node 22 or newer and check it: `node -v`.
2. In the repository: `npm ci && npm run build`. Leave `NODE_ENV=production` out
   of the environment for this step - see the container note above; if it is
   already exported, use `npm ci --include=dev`.
3. Start it: `npm run server`. It serves `dist/` and `/ws` on `:8080` for every
   interface; `PORT=9000 npm run server` if that port is taken.
4. Check it before inviting anyone: `curl -s localhost:8080/health` prints
   `{"status":"ok",...,"protocol":11,...}`. Then open `http://<laptop-ip>:8080/`
   from another machine - the panel, **WALK AROUND**, the queue pads and
   **SERVER DUEL** all run against that process.
5. Keep it up across logins with a systemd unit (`Restart=always`) or, for an
   evening, `tmux`/`screen`. The laptop's firewall has to allow inbound 8080.

Leave **`TRUST_PROXY` off** when players reach the laptop directly: the
per-address caps then use the socket's real address. Set `TRUST_PROXY=1` only
when something rewrites the address in front of it (nginx, Caddy, a Cloudflare
tunnel) - otherwise any client can dodge the caps by sending its own
`X-Forwarded-For`.

Over the internet, `cloudflared tunnel --url http://localhost:8080` gives an
https URL and a `wss` socket without opening a port; run the server with
`TRUST_PROXY=1` in that case. The client picks `ws` or `wss` from the page's own
scheme, so https pages cannot fall back to an insecure socket.

Matchmaking lives in memory: restarting the process ends every live duel, empties
the queue and forgets the resume tokens.

### Server settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on, all interfaces |
| `TRUST_PROXY` | off | Take the client address from `X-Forwarded-For`; set it behind a proxy, leave it off on a bare host |
| `MAX_CONNECTIONS_PER_IP` | `8` | Live sockets allowed from one address |
| `MAX_QUEUED_PER_IP` | `4` | Sessions one address may have waiting in the queue; the default fits a full 2V2 group, raise it if several groups share one network |
| `MAX_QUEUE` | `100` | Queue length at which new players are turned away |
| `HEARTBEAT_MS` | `15000` | Ping interval; a peer that misses one is dropped |
| `SHUTDOWN_GRACE_MS` | `3000` | How long `SIGTERM` waits for close frames before forcing |

`GET /health` (and `/healthz`) answers with JSON, never cached:

```json
{"status":"ok","uptimeSec":42,"protocol":11,"connections":4,"sessions":4,"rooms":1,"queued":0}
```

During a shutdown it returns `503` with `"status":"shutting_down"`, so a load
balancer stops sending new players before the process goes away.

## Deliberately not here yet

- Postgres, Prisma and `docker-compose.yml` (next part of milestone 2: accounts,
  persisted inventory and match history)
- Online 5v5 (the hosted room seats four: 1v1 or 2v2)
- A hosted match server: the page is static and reaches the duel server on a
  spare machine through the relay, so nobody can play online while that machine
  is off
- Server-side anti-cheat beyond input validation (no movement history checks yet)

## Assets

Every texture is drawn at runtime on a canvas (`render/textures.ts`) and sampled
with `NearestFilter`; every model is built from `BoxGeometry` in code
(`render/character.ts`, `render/weaponModels.ts`); every sound is synthesised from
oscillators and white noise (`audio.ts`). The only image files in the repository are
the two screenshots under `artifacts/`, captured from the running game; nothing the
game renders or plays comes from a file, which makes "no asset is derived from
another game" checkable rather than a claim.
