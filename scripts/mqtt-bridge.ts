import mqtt from 'mqtt';
import WebSocket from 'ws';

/**
 * Relays each browser MQTT session to its own WebSocket on the authoritative
 * server that stays on this machine.
 *
 * The browser cannot open an inbound tunnel (the school filter blocks tunnel
 * hostnames and the machine is behind NAT), so it publishes to a public broker
 * instead. The school also drops the non-standard ports those brokers use, so
 * the page tries every relay at once - which means this bridge has to listen on
 * every relay too, and answer on whichever one a message arrived from.
 *
 * One local WebSocket per browser client, so matchmaking still sees separate
 * connections and player ids.
 */
const BROKERS = (process.env.MQTT_URL ?? process.argv[2] ?? 'wss://broker.hivemq.com:8884/mqtt')
  .split(',')
  .map((url) => url.trim())
  .filter(Boolean);
const ROOM = process.env.GAME_ROOM ?? process.argv[3] ?? 'neon-sandbox';
const SERVER = process.env.GAME_SERVER ?? 'ws://127.0.0.1:8080/ws';
const INBOUND = `neon-sandbox/${ROOM}/to-server`;
const outbound = (id: string): string => `neon-sandbox/${ROOM}/to-client/${id}`;

interface Envelope {
  id: string;
  data: string;
}

const clients = BROKERS.map((url) => {
  const client = mqtt.connect(url, {
    clientId: `neon_bridge_${Math.random().toString(16).slice(2, 10)}`,
    clean: true,
    keepalive: 30,
    connectTimeout: 10_000,
    reconnectPeriod: 2_000,
    protocolVersion: 4,
  });
  client.on('connect', () => {
    client.subscribe(INBOUND, { qos: 0 }, (error) => {
      if (error) {
        console.error(`[bridge] ${url} subscribe failed: ${error.message}`);
        return;
      }
      console.log(`[bridge] ${url} listening for room ${ROOM}`);
    });
  });
  client.on('error', (error) => console.error(`[bridge] ${url}: ${error.message}`));
  return client;
});

console.log(`[bridge] relaying to ${SERVER}`);

interface Session {
  socket: WebSocket;
  /** The broker this client publishes on, so replies go back the same way. */
  via: mqtt.MqttClient;
}

const sessions = new Map<string, Session>();

function drop(id: string): void {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  session.socket.removeAllListeners();
  try {
    session.socket.terminate();
  } catch {
    // Already gone.
  }
}

for (const bridge of clients) {
  bridge.on('message', (_topic, payload) => {
    let envelope: Envelope;
    try {
      envelope = JSON.parse(payload.toString()) as Envelope;
    } catch {
      return;
    }
    if (typeof envelope.id !== 'string' || typeof envelope.data !== 'string') return;

    const existing = sessions.get(envelope.id);
    if (existing && existing.socket.readyState === WebSocket.OPEN) {
      existing.via = bridge;
      existing.socket.send(envelope.data);
      return;
    }

    const socket = new WebSocket(SERVER, { maxPayload: 8 * 1024 });
    sessions.set(envelope.id, { socket, via: bridge });

    socket.on('open', () => {
      console.log(`[bridge] client ${envelope.id.slice(0, 8)} connected`);
      socket.send(envelope.data);
    });
    socket.on('message', (message) => {
      const session = sessions.get(envelope.id);
      session?.via.publish(outbound(envelope.id), String(message), { qos: 0 });
    });
    socket.on('close', () => {
      if (sessions.get(envelope.id)?.socket === socket) sessions.delete(envelope.id);
    });
    socket.on('error', () => drop(envelope.id));
  });
}

process.once('SIGINT', () => {
  for (const id of sessions.keys()) drop(id);
  for (const client of clients) client.end(true);
  process.exit(0);
});
