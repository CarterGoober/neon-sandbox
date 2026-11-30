import { parsePeerMessage, type Link, type PeerMessage } from './link';

/**
 * Direct browser-to-browser play without a game server.
 *
 * There is no signalling service to lean on, so the two SDP blobs travel by
 * hand: the host hands out an invite code, the guest pastes it and hands back a
 * reply code, and the host pastes that. From then on the data channel is
 * peer-to-peer and the host's browser is the authority.
 */
const ICE: RTCConfiguration = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  iceCandidatePoolSize: 2,
};

const PREFIX_GZIP = 'NS1g.';
const PREFIX_PLAIN = 'NS1p.';

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function pack(value: unknown): Promise<string> {
  const text = JSON.stringify(value);
  if (typeof CompressionStream === 'undefined') {
    return PREFIX_PLAIN + bytesToBase64(new TextEncoder().encode(text));
  }
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  return PREFIX_GZIP + bytesToBase64(bytes);
}

async function unpack(code: string): Promise<unknown> {
  const trimmed = code.trim().replace(/\s+/g, '');
  if (trimmed.startsWith(PREFIX_PLAIN)) {
    return JSON.parse(new TextDecoder().decode(base64ToBytes(trimmed.slice(PREFIX_PLAIN.length))));
  }
  if (trimmed.startsWith(PREFIX_GZIP)) {
    if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot read that code.');
    const bytes = base64ToBytes(trimmed.slice(PREFIX_GZIP.length));
    const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
  }
  throw new Error('That does not look like a Neon Sandbox code.');
}

/** Wait until ICE has finished gathering, or give up and send what we have. */
function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      window.clearTimeout(timer);
      resolve();
    };
    const onChange = (): void => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = window.setTimeout(finish, 2500);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

function linkFor(channel: RTCDataChannel, pc: RTCPeerConnection): Link {
  const link: Link = {
    onMessage: null,
    onClose: null,
    send(message: PeerMessage) {
      if (channel.readyState === 'open') channel.send(JSON.stringify(message));
    },
    close() {
      try {
        channel.close();
      } catch {
        // Already closed.
      }
      pc.close();
    },
  };
  channel.addEventListener('message', (event) => {
    const message = parsePeerMessage(event.data);
    if (message) link.onMessage?.(message);
  });
  channel.addEventListener('close', () => link.onClose?.());
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') link.onClose?.();
  });
  return link;
}

export interface HostLink {
  /** Invite code to send to the opponent. */
  code: Promise<string>;
  /** Feed back the reply code; the returned link resolves when the channel opens. */
  accept(replyCode: string): Promise<Link>;
  close(): void;
}

export function hostLink(): HostLink {
  const pc = new RTCPeerConnection(ICE);
  const channel = pc.createDataChannel('neon', { ordered: true });
  const offer = (async (): Promise<string> => {
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    return pack({ t: 'offer', sdp: pc.localDescription?.sdp ?? '' });
  })();

  const opened = new Promise<Link>((resolve, reject) => {
    const fail = (): void => reject(new Error('Connection failed.'));
    channel.addEventListener('open', () => resolve(linkFor(channel, pc)));
    channel.addEventListener('error', fail);
    window.setTimeout(fail, 45_000);
  });

  return {
    code: offer,
    async accept(replyCode: string): Promise<Link> {
      const value = (await unpack(replyCode)) as { t?: string; sdp?: string };
      if (value.t !== 'answer' || !value.sdp) throw new Error('That code is not a reply to this invite.');
      await pc.setRemoteDescription({ type: 'answer', sdp: value.sdp });
      return opened;
    },
    close() {
      channel.close();
      pc.close();
    },
  };
}

export interface GuestLink {
  /** Reply code to hand back to the host. */
  code: Promise<string>;
  /** Resolves with the connected link, usually as soon as the host accepts. */
  link: Promise<Link>;
  close(): void;
}

export function guestLink(inviteCode: string): GuestLink {
  const pc = new RTCPeerConnection(ICE);
  const opened = new Promise<Link>((resolve, reject) => {
    pc.addEventListener('datachannel', (event) => resolve(linkFor(event.channel, pc)));
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') reject(new Error('Connection failed.'));
    });
    window.setTimeout(() => reject(new Error('Connection timed out.')), 45_000);
  });

  const code = (async (): Promise<string> => {
    const value = (await unpack(inviteCode)) as { t?: string; sdp?: string };
    if (value.t !== 'offer' || !value.sdp) throw new Error('That code is not an invite.');
    await pc.setRemoteDescription({ type: 'offer', sdp: value.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    return pack({ t: 'answer', sdp: pc.localDescription?.sdp ?? '' });
  })();

  return {
    code,
    link: opened,
    close() {
      pc.close();
    },
  };
}
