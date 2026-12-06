import { createClient, type RealtimeChannel } from '@supabase/supabase-js';
import {
  RELAY_BYE,
  RELAY_HELLO,
  RELAY_IN,
  RELAY_OUT,
  RELAY_READY,
  clientTopic,
  helloTopic,
} from '../../shared/relay';

type GameEvent = { data?: string };
type Listener = (event: GameEvent) => void;

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/** How often the page re-announces itself while it waits or stays connected. */
const ANNOUNCE_MS = 4_000;
/** Heartbeats between announcements once the bridge has answered. */
const BEATS_WHEN_OPEN = 3;
/** How long an open page waits for the bridge to answer a heartbeat. */
const HEARTBEAT_GRACE_MS = 6_000;
/** The bridge never answered the announcement: give up on this topic. */
const READY_DEADLINE_MS = 10_000;

/**
 * A WebSocket-shaped socket carried over Supabase Realtime.
 *
 * The school filter lets sockets out only on port 443, which rules out every
 * public MQTT broker; Supabase's realtime endpoint is an ordinary 443 WebSocket
 * on a host the filter passes, and its broadcast channels are plain pub/sub, so
 * nothing has to be deployed anywhere.
 *
 * Every page gets its own topic, `c-<room>-<id>`, which only it and the bridge
 * join. That matters for cost: a free project allows 100 messages a second and a
 * broadcast bills one message per subscriber, so a shared topic would have every
 * browser paying for every other browser's traffic. A private topic costs one
 * send plus one receive, whoever else is playing.
 *
 * Joining is a handshake, not an event. The bridge learns of the topic through
 * the room's `hello` broadcast and then has to join it, which takes a moment;
 * anything sent before that is dropped, and the game's first message is its
 * `hello`. So the page reports itself open only once the bridge broadcasts
 * `ready` back on the topic, and repeats the announcement until it does.
 */
class SupabaseGameSocket {
  readyState: number = CONNECTING;

  /**
   * A free Supabase project allows 100 messages/second, so the page sends input
   * below the tick rate. Local prediction still runs at the full tick rate.
   *
   * 15 Hz rather than 10: the server aims each shot from the newest frame it
   * has, so a lower rate is felt as sluggish aiming (up to 100 ms of stale
   * crosshair at 10 Hz). Two players at 15 Hz plus 25 Hz snapshots is about
   * 70 messages a second, comfortably inside the 100 the free tier allows.
   */
  readonly inputHz = 15;

  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly client;
  private readonly channel: RealtimeChannel;
  private readonly helloChannel: RealtimeChannel;
  private readonly id: string;
  private readonly room: string;
  private helloReady = false;
  private beats = 0;
  private bridgeSid = '';
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private beatTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * A hidden tab's timers are throttled to about once a minute, so a bridge
   * that dies while the page is in the background can go unnoticed and the page
   * keeps claiming ONLINE. Whoever comes back to the tab gets a fresh check.
   */
  private readonly onVisible = (): void => {
    if (typeof document === 'undefined' || document.hidden || this.closed) return;
    this.beats = 0;
    this.announce(true);
  };
  private closed = false;

  constructor(url: string, key: string, room: string) {
    const random = new Uint8Array(8);
    crypto.getRandomValues(random);
    this.id = Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('');
    this.room = room;

    this.client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    this.channel = this.client.channel(clientTopic(room, this.id), {
      config: { broadcast: { self: false, ack: false } },
    });
    this.channel.on('broadcast', { event: RELAY_OUT }, ({ payload }) => {
      const envelope = payload as { data?: string } | undefined;
      if (this.readyState !== OPEN || !envelope || typeof envelope.data !== 'string') return;
      this.emit('message', { data: envelope.data });
    });
    this.channel.on('broadcast', { event: RELAY_READY }, ({ payload }) => {
      const envelope = payload as { sid?: string } | undefined;
      this.onReady(typeof envelope?.sid === 'string' ? envelope.sid : '');
    });
    // The bridge lost the server session behind this page: start over so the
    // game protocol says hello again rather than sending into a dead socket.
    this.channel.on('broadcast', { event: RELAY_BYE }, () => this.fail());

    this.helloChannel = this.client.channel(helloTopic(room), {
      config: { broadcast: { self: false, ack: false } },
    });

    // The deadline has to be armed here, not when a channel reports itself
    // joined: if this network never completes either join, nothing else in the
    // class ever runs, and the page would sit on a live connection forever.
    this.readyTimer = setTimeout(() => {
      if (this.readyState !== OPEN) this.fail();
    }, READY_DEADLINE_MS);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisible);

    this.channel.subscribe((status) => {
      if (this.closed) return;
      if (status === 'SUBSCRIBED') {
        this.announce();
        return;
      }
      // Realtime reconnects and rejoins on its own; only a closed channel is
      // final. Treating a blip as a failure would throw away a healthy session.
      if (status === 'CLOSED') this.fail();
    });

    this.helloChannel.subscribe((status) => {
      if (this.closed) return;
      if (status === 'SUBSCRIBED') {
        this.helloReady = true;
        this.announce();
        return;
      }
      if (status === 'CLOSED') this.fail();
    });
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    if (this.readyState !== OPEN) return;
    void this.channel
      .send({ type: 'broadcast', event: RELAY_IN, payload: { data: String(data) } })
      .catch(() => {
        // A failed send means the channel went away; the close handler owns it.
      });
  }

  close(): void {
    this.stop();
  }

  /** Tells the bridge which topic this page is on; repeats until it answers. */
  private announce(force = false): void {
    if (this.closed || !this.helloReady) return;
    const beat = this.readyState === OPEN ? ++this.beats % BEATS_WHEN_OPEN : 0;
    if (!force && this.readyState === OPEN && beat !== 0) return;

    void this.helloChannel
      .send({ type: 'broadcast', event: RELAY_HELLO, payload: { id: this.id, room: this.room } })
      .catch(() => {
        // The next beat tries again.
      });

    if (this.announceTimer === null) {
      this.announceTimer = setInterval(() => this.announce(), ANNOUNCE_MS);
    }
    if (this.readyState === OPEN) {
      // The bridge answers every announcement, so silence means it is gone and
      // this page is talking to nobody: start over on a fresh socket. Every
      // send re-arms it, so a wake-up check gets its own full grace period.
      if (this.beatTimer !== null) clearTimeout(this.beatTimer);
      this.beatTimer = setTimeout(() => {
        this.beatTimer = null;
        if (this.readyState === OPEN) this.fail();
      }, HEARTBEAT_GRACE_MS);
    }
    if (this.readyState !== OPEN && this.readyTimer === null) {
      this.readyTimer = setTimeout(() => {
        // Nothing joined the topic, or the bridge is down: start over with a
        // fresh socket rather than sitting on a topic nobody listens to.
        if (this.readyState !== OPEN) this.fail();
      }, READY_DEADLINE_MS);
    }
  }

  /** The bridge joined this page's topic. */
  private onReady(sid: string): void {
    if (this.closed) return;
    if (this.beatTimer !== null) {
      clearTimeout(this.beatTimer);
      this.beatTimer = null;
    }
    if (this.readyState !== OPEN) {
      this.readyState = OPEN;
      this.bridgeSid = sid;
      this.beats = 0;
      if (this.readyTimer !== null) clearTimeout(this.readyTimer);
      this.readyTimer = null;
      this.emit('open', {});
      return;
    }
    // A different session id means the bridge restarted and this page's history
    // on the server went with it: reconnect so the game says hello again.
    if (sid !== '' && sid !== this.bridgeSid) this.fail();
  }

  private stopTimers(): void {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible);
    if (this.announceTimer !== null) clearInterval(this.announceTimer);
    if (this.readyTimer !== null) clearTimeout(this.readyTimer);
    if (this.beatTimer !== null) clearTimeout(this.beatTimer);
    this.announceTimer = null;
    this.readyTimer = null;
    this.beatTimer = null;
  }

  /**
   * Tears the transport down for good. Leaving the realtime client connected
   * would keep both channels joined: every retry would add a connection and a
   * pair of joins, and each orphan would keep receiving this page's traffic and
   * billing it. A closed socket must not be able to come back either, which is
   * why `closed` gates the ready handler too.
   */
  private stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = CLOSED;
    this.stopTimers();
    this.client.removeAllChannels();
    this.client.realtime.disconnect();
    this.emit('close', {});
  }

  private fail(): void {
    this.stop();
  }

  private emit(type: string, event: GameEvent): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) listener(event);
  }
}

export function createSupabaseGameSocket(url: string, key: string, room: string): WebSocket {
  return new SupabaseGameSocket(url, key, room) as unknown as WebSocket;
}
