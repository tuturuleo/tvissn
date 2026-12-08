import type { NetConfig } from "./net";
// Automatic pairing through public signaling servers (Trystero). Only encrypted connection offers (SDP) pass
// through them; commands and state then go directly between the browsers over WebRTC. Trystero keeps announcing
// itself on every server, so a failed ICE attempt or a dead server is retried without user action.
export type SignalEvents = {
  join(peerId: string): void;
  leave(peerId: string): void;
  message(text: string, peerId: string): void;
  error(code: string, message: string): void;
};
export type SignalRoom = {
  send(text: string, peerId: string): void;
  relays(): { open: number; total: number };
  leave(): void;
};
const APP_ID = "tvissn-v2";
const loaders = {
  nostr: () => import("@trystero-p2p/nostr"),
  mqtt: () => import("@trystero-p2p/mqtt"),
  torrent: () => import("@trystero-p2p/torrent"),
};
// Rejoining the same room right after leaving it must wait until Trystero has finished leaving.
const leaving = new Map<string, Promise<void>>();
export async function joinSignalRoom(secret: string, net: NetConfig, on: SignalEvents): Promise<SignalRoom> {
  const mod = await loaders[net.sig]();
  await leaving.get(secret)?.catch(() => {});
  const room = mod.joinRoom({
    appId: APP_ID,
    password: secret,
    identity: "none",
    relayConfig: { urls: net.relays, redundancy: net.relays.length },
    rtcConfig: { iceServers: net.ice },
  }, secret);
  const action = room.makeAction<string>("tv");
  action.onMessage((data, ctx) => { if (typeof data === "string") on.message(data, ctx.peerId); });
  room.onPeerJoin(({ peerId }) => on.join(peerId));
  room.onPeerLeave(({ peerId }) => on.leave(peerId));
  room.onError(e => on.error(e.code, e.message));
  return {
    send: (text, peerId) => void action.send(text, { target: peerId }).catch(() => {}),
    relays: () => {
      const sockets = Object.entries(mod.getRelaySockets()).filter(([url]) => net.relays.some(r => url.startsWith(r) || r.startsWith(url)));
      return { open: sockets.filter(([, s]) => s.readyState === WebSocket.OPEN).length, total: net.relays.length };
    },
    leave: () => { leaving.set(secret, room.leave()); },
  };
}
