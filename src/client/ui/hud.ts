import type { PlayerState, RoundPhase } from '../../shared/types';
import { WEAPONS } from '../../shared/weapons';
import { MOVE } from '../../shared/movement';
import { clamp } from '../../shared/math';

function must<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`HUD element #${id} is missing`);
  return el as T;
}

interface SlotView {
  root: HTMLElement;
  name: HTMLElement;
  count: HTMLElement;
  sub: HTMLElement;
  bar: HTMLElement;
}

/**
 * Bottom-right inventory: four numbered slots, live counts, active slot
 * highlighted, reload/cooldown bar on the active tile.
 */
export class Hud {
  private slots: SlotView[] = [];
  private healthFill = must('health-fill');
  private healthValue = must('health-value');
  private regenHint = must('regen-hint');
  private scoreRed = must('score-red');
  private scoreCyan = must('score-cyan');
  private roundLabel = must('round-label');
  private respawn = must('respawn');
  private respawnStatus = must('respawn-status');
  private bannerEl = must('round-banner');
  private bannerTitle = must('round-banner-title');
  private bannerSub = must('round-banner-sub');
  private bannerTimer = 0;
  private countdownEl = must('countdown');
  private countdownNumber: HTMLElement | null = null;
  private countdownValue = 0;
  private loadoutEl = must('loadout');
  private loadoutKey = '';
  private hitmarkerEl = must('hitmarker');
  private crosshair = must('crosshair');
  private scopeZoom = must('scope-zoom');
  private scoped = false;
  private lensed = false;
  private slideFill = must('slide-fill');
  private slideMeter = must('slide-meter');
  private vignette = must('vignette');
  private killfeed = must('killfeed');
  private damageFlash = 0;
  private hitTimer = 0;
  private recoilTimer = 0;

  constructor() {
    const inventory = must('inventory');
    for (let i = 0; i < 4; i++) {
      const root = document.createElement('div');
      root.className = 'slot';

      const key = document.createElement('span');
      key.className = 'slot-key';
      key.textContent = String(i + 1);

      const name = document.createElement('span');
      name.className = 'slot-name';

      const count = document.createElement('span');
      count.className = 'slot-count';

      const sub = document.createElement('span');
      sub.className = 'slot-sub';

      const barWrap = document.createElement('div');
      barWrap.className = 'slot-bar';
      const bar = document.createElement('i');
      barWrap.appendChild(bar);

      root.append(key, name, count, sub, barWrap);
      inventory.appendChild(root);
      this.slots.push({ root, name, count, sub, bar: bar });
    }
  }

  update(p: PlayerState, now: number): void {
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (!slot) continue;
      const def = WEAPONS[p.loadout[i]];
      const active = i === p.activeSlot;

      slot.root.classList.toggle('active', active);
      slot.name.textContent = def ? def.name : 'EMPTY';

      const ammo = Math.max(0, Math.floor(p.ammo[i] ?? 0));
      if (!def) {
        slot.count.textContent = '—';
        slot.sub.textContent = '';
      } else if (def.slotKind === 'gun') {
        slot.count.textContent = String(ammo);
        slot.sub.textContent = `/ ${Math.floor(p.reserve[i] ?? 0)}`;
      } else if (def.slotKind === 'heal') {
        slot.count.textContent = String(ammo);
        slot.sub.textContent = 'CHARGES';
      } else {
        slot.count.textContent = '—';
        slot.sub.textContent = 'MELEE';
      }

      let progress = 0;
      if (def && active) {
        if (def.slotKind === 'gun' && p.reloadEndsAt > now) {
          progress = 1 - (p.reloadEndsAt - now) / (def.reloadMs / 1000);
        } else if (def.slotKind === 'heal' && (p.nextFireAt[i] ?? 0) > now && def.cooldownMs > 0) {
          progress = 1 - (p.nextFireAt[i] - now) / (def.cooldownMs / 1000);
        } else if (def.slotKind === 'gun') {
          progress = ammo / def.magSize;
        }
      }
      slot.bar.style.width = `${clamp(progress, 0, 1) * 100}%`;
      slot.bar.style.opacity = active ? '1' : '0.25';
    }

    const hp = clamp(p.health, 0, 100);
    this.healthFill.style.width = `${hp}%`;
    this.healthFill.classList.toggle('low', hp <= 30);
    this.healthValue.textContent = String(Math.ceil(hp));
    this.regenHint.classList.toggle('on', p.alive && hp < 100 && now - p.lastDamageAt >= MOVE.regenDelay);

    // One continuous charge from slide start to ready. The slide fills the bar
    // toward the cooldown and the cooldown keeps filling from the same point,
    // so the bar no longer snaps back when the slide hands over.
    const slideTotal = MOVE.slideDuration + MOVE.slideCooldown;
    const slideStartedAt = p.slideEndsAt - MOVE.slideDuration;
    const slideCharge = p.sliding
      ? clamp((now - slideStartedAt) / slideTotal, 0, 1)
      : clamp(1 - (p.slideReadyAt - now) / slideTotal, 0, 1);
    this.slideFill.style.width = `${slideCharge * 100}%`;
    this.slideMeter.classList.toggle('ready', !p.sliding && p.slideReadyAt <= now);

    this.vignette.style.opacity = String(Math.min(0.52, this.damageFlash * 0.62 + (p.alive && hp <= 30 ? 0.1 : 0)));
  }

  /** Round wins live in the score slots; the round number sits beside the mode. */
  setRound(round: number, wins: [number, number], phase: RoundPhase, endsIn: number): void {
    this.scoreRed.textContent = String(wins[0]);
    this.scoreCyan.textContent = String(wins[1]);
    this.roundLabel.textContent =
      phase === 'intermission'
        ? `NEXT ${Math.max(1, Math.ceil(endsIn))}S`
        : phase === 'over'
          ? 'FINAL'
          : `ROUND ${round}`;
  }

  /**
   * The pre-round count: a dimmed frame with one huge number. Every new number
   * is a fresh node, so the pop animation restarts on the beat.
   */
  setCountdown(seconds: number | null): void {
    if (seconds === null) {
      if (this.countdownValue === 0) return;
      this.countdownValue = 0;
      this.countdownEl.classList.add('hidden');
      this.countdownNumber?.remove();
      this.countdownNumber = null;
      return;
    }
    const value = Math.max(1, Math.ceil(seconds));
    if (value === this.countdownValue) return;
    this.countdownValue = value;
    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = String(value);
    if (this.countdownNumber) this.countdownNumber.replaceWith(num);
    else this.countdownEl.appendChild(num);
    this.countdownNumber = num;
    this.countdownEl.classList.remove('hidden');
  }

  /**
   * The between-rounds swap strip: each slot with its key, and a marker on the
   * slots that have another gun to swap to. `highlight` is the slot last changed.
   */
  setLoadout(weapons: string[] | null, highlight: number): void {
    if (!weapons) {
      if (this.loadoutKey === '') return;
      this.loadoutKey = '';
      this.loadoutEl.classList.add('hidden');
      this.loadoutEl.replaceChildren();
      return;
    }
    const key = `${weapons.join('|')}#${highlight}`;
    if (key === this.loadoutKey) return;
    this.loadoutKey = key;
    this.loadoutEl.classList.remove('hidden');
    this.loadoutEl.replaceChildren();

    const caption = document.createElement('span');
    caption.className = 'lo-cap';
    caption.textContent = 'LOADOUT';
    this.loadoutEl.appendChild(caption);

    weapons.forEach((id, index) => {
      const def = WEAPONS[id];
      const entry = document.createElement('span');
      entry.className = 'lo-slot';
      if (index === highlight) entry.classList.add('picked');

      const badge = document.createElement('b');
      badge.className = 'lo-key';
      badge.textContent = String(index + 1);
      const name = document.createElement('em');
      name.className = 'lo-name';
      name.textContent = def ? def.name : 'EMPTY';
      entry.append(badge, name);
      if (def && def.slotKind === 'gun') {
        const swap = document.createElement('i');
        swap.className = 'lo-swap';
        swap.textContent = '↻';
        entry.appendChild(swap);
      }
      this.loadoutEl.appendChild(entry);
    });
  }

  setRespawn(status: string | null): void {
    if (status === null) {
      this.respawn.classList.add('hidden');
      return;
    }
    this.respawn.classList.remove('hidden');
    this.respawnStatus.textContent = status;
  }

  /** Short centre-screen callout for round start and round result. */
  banner(title: string, sub: string, ms = 2200): void {
    this.bannerTitle.textContent = title;
    this.bannerSub.textContent = sub;
    this.bannerEl.classList.remove('hidden');
    window.clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => this.bannerEl.classList.add('hidden'), ms);
  }

  hitmarker(killed: boolean): void {
    this.hitmarkerEl.classList.add('show');
    this.hitmarkerEl.classList.toggle('kill', killed);
    window.clearTimeout(this.hitTimer);
    this.hitTimer = window.setTimeout(() => {
      this.hitmarkerEl.classList.remove('show', 'kill');
    }, 140);
  }

  /**
   * Sights state for the lens overlay. `zoom` is the hip-fire FOV over the live
   * one, so the readout names the lens that is actually on screen. `lens` is
   * false when the sights are up on something with no optics (blade, kit): the
   * first-person view still shows, without the zoomed reticle.
   */
  setScope(on: boolean, zoom: number, lens: boolean): void {
    if (on !== this.scoped) {
      this.scoped = on;
      document.body.classList.toggle('scoped', on);
    }
    const zoomed = on && lens;
    if (zoomed !== this.lensed) {
      this.lensed = zoomed;
      document.body.classList.toggle('lensed', zoomed);
    }
    if (zoomed) this.scopeZoom.textContent = `${zoom.toFixed(1)}×`;
  }

  onShoot(): void {
    this.crosshair.classList.add('fire');
    window.clearTimeout(this.recoilTimer);
    this.recoilTimer = window.setTimeout(() => this.crosshair.classList.remove('fire'), 70);
  }

  damage(amount: number): void {
    this.damageFlash = Math.min(0.85, this.damageFlash + amount * 0.006 + 0.06);
  }

  heal(amount: number): void {
    this.pushFeed(`+${Math.round(amount)} HP`, 'heal');
  }

  pushKill(killer: PlayerState, victim: PlayerState, weaponId: string): void {
    const line = document.createElement('div');
    line.className = 'feed-line';

    const k = document.createElement('span');
    k.className = `feed-name t${killer.team}`;
    k.textContent = killer.name;

    const w = document.createElement('span');
    w.className = 'feed-weapon';
    w.textContent = WEAPONS[weaponId]?.name ?? '?';

    const v = document.createElement('span');
    v.className = `feed-name t${victim.team}`;
    v.textContent = victim.name;

    line.append(k, w, v);
    this.pushFeedNode(line);
  }

  private pushFeed(text: string, cls: string): void {
    const line = document.createElement('div');
    line.className = `feed-line ${cls}`;
    line.textContent = text;
    this.pushFeedNode(line);
  }

  private pushFeedNode(line: HTMLElement): void {
    this.killfeed.prepend(line);
    while (this.killfeed.childElementCount > 4) this.killfeed.lastElementChild?.remove();
    window.setTimeout(() => line.remove(), 5200);
  }

  tick(dt: number): void {
    this.damageFlash = Math.max(0, this.damageFlash - dt * 1.7);
  }
}
