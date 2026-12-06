import mqtt, { type MqttClient } from 'mqtt';

type GameEvent = { data?: string };
type Listener = (event: GameEvent) => void;

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/** How long the whole relay fan-out may take before the page redials. */
const RELAY_TIMEOUT = 12_000;

/**
 * A WebSocket-shaped socket carried over MQTT-over-WSS.
 *
 * The static page is on GitHub Pages, which cannot host a socket, and school
 * filters drop the non-standard ports the public brokers publish on. So the
 * page dials *every* configured relay at once and keeps whichever answers
 * first: a network that allows any one of them still gets a game. A bridge
 * process on the game-server machine listens on the same set, so it does not
 * matter which one the browser picked.
 */
class MqttGameSocket {
  readyState: number = CONNECTING;

  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly id: string;
  private readonly inboundTopic: string;
  private readonly outboundTopic: string;
  private live: MqttClient | null = null;
  private attempts: MqttClient[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(brokerUrls: string[], room: string) {
    const random = new Uint8Array(8);
    crypto.getRandomValues(random);
    this.id = Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('');
    this.inboundTopic = `neon-sandbox/${room}/to-client/${this.id}`;
    this.outboundTopic = `neon-sandbox/${room}/to-server`;

    for (const url of brokerUrls) this.dial(url);

    // Nothing answered: give up rather than hanging the status chip on
    // "CONNECTING" for ever - the page's own reconnect loop tries again.
    this.timer = setTimeout(() => {
      if (this.readyState !== CONNECTING) return;
      this.fail();
    }, RELAY_TIMEOUT);
  }

  private dial(url: string): void {
    if (this.closed) return;
    // One connection per attempt: if a broker drops, the page's own reconnect
    // loop creates a fresh socket instead of two clients fighting over a session.
    const client = mqtt.connect(url, {
      clientId: `neon_client_${this.id}_${Math.random().toString(16).slice(2, 6)}`,
      clean: true,
      keepalive: 30,
      connectTimeout: 8_000,
      reconnectPeriod: 0,
      protocolVersion: 4,
    });
    this.attempts.push(client);

    const abandon = (): void => {
      if (!this.attempts.includes(client)) return;
      this.attempts = this.attempts.filter((c) => c !== client);
      try {
        client.end(true);
      } catch {
        // Already gone.
      }
    };

    client.on('connect', () => {
      if (this.closed || this.live !== null) {
        abandon();
        return;
      }
      client.subscribe(this.inboundTopic, { qos: 0 }, (error) => {
        if (this.closed) return;
        if (error || this.live !== null) {
          abandon();
          if (error && this.live === null && this.attempts.length === 1) this.fail();
          return;
        }
        // First relay to answer owns the session; the rest are dropped so the
        // same message is never published twice.
        this.live = client;
        for (const other of this.attempts) {
          if (other === client) continue;
          try {
            other.end(true);
          } catch {
            // Already gone.
          }
        }
        this.attempts = [client];
        if (this.timer) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        this.readyState = OPEN;
        this.emit('open', {});
      });
    });

    client.on('message', (_topic, payload) => {
      if (this.readyState !== OPEN || this.live !== client) return;
      this.emit('message', { data: payload.toString() });
    });

    client.on('error', () => abandon());
    client.on('close', () => {
      if (this.live === client) {
        this.fail();
        return;
      }
      abandon();
      if (this.readyState === CONNECTING && this.attempts.length === 0) this.fail();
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
    if (this.readyState !== OPEN || this.live === null) return;
    this.live.publish(
      this.outboundTopic,
      JSON.stringify({ id: this.id, data: String(data) }),
      { qos: 0 },
    );
  }

  close(): void {
    this.closed = true;
    this.readyState = CLOSING;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const client of this.attempts) {
      try {
        client.end(true);
      } catch {
        // Already gone.
      }
    }
    this.attempts = [];
    this.live = null;
    this.fail();
  }

  private fail(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.emit('close', {});
  }

  private emit(type: string, event: GameEvent): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) listener(event);
  }
}

export function createMqttGameSocket(brokerUrls: string[], room: string): WebSocket {
  // The transport only uses readyState, addEventListener, removeEventListener,
  // send and close, all of which the MQTT socket implements.
  return new MqttGameSocket(brokerUrls, room) as unknown as WebSocket;
}
