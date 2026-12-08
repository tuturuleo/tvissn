import { z } from "zod";
// Connection settings: which public servers introduce the two browsers (signaling) and which help them
// punch through NAT (STUN/TURN). Room codes carry the creator's settings, so the friend uses the same servers.
export type SignalKind = "nostr" | "mqtt" | "torrent";
export type ConnMode = SignalKind | "manual";
export const iceServerSchema = z.object({
  urls: z.string().regex(/^(stun|stuns|turn|turns):\S+$/, "Адрес STUN/TURN должен начинаться с stun: или turn:").max(300),
  username: z.string().max(200).optional(),
  credential: z.string().max(200).optional(),
}).strict();
export type IceServer = z.infer<typeof iceServerSchema>;
const relayUrl = z.string().max(300).refine(s => { try { return new URL(s).protocol === "wss:"; } catch { return false; } }, "Сервер сигналинга должен быть адресом wss://");
export const netConfigSchema = z.object({
  sig: z.enum(["nostr", "mqtt", "torrent"]),
  relays: z.array(relayUrl).min(1, "Укажите хотя бы один сервер сигналинга.").max(12),
  ice: z.array(iceServerSchema).max(8),
}).strict();
export type NetConfig = z.infer<typeof netConfigSchema>;
export const SIGNAL_LABELS: Record<ConnMode, { title: string; hint: string }> = {
  nostr: { title: "Nostr", hint: "Публичные Nostr-релеи. Их много, обычно самый надёжный вариант." },
  mqtt: { title: "MQTT", hint: "Публичные MQTT-брокеры (EMQX, HiveMQ, Mosquitto)." },
  torrent: { title: "BitTorrent", hint: "WebTorrent-трекеры." },
  manual: { title: "Вручную", hint: "Без серверов: обмен двумя кодами через мессенджер." },
};
export const RELAY_PRESETS: Record<SignalKind, string[]> = {
  nostr: ["wss://nos.lol", "wss://relay.primal.net", "wss://relay.nostr.net", "wss://relay.damus.io", "wss://yabu.me", "wss://relay.ditto.pub", "wss://relay.snort.social"],
  mqtt: ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt", "wss://test.mosquitto.org:8081/mqtt"],
  torrent: ["wss://tracker.webtorrent.dev", "wss://tracker.openwebtorrent.com", "wss://tracker.files.fm:7073/announce"],
};
export const ICE_PRESETS: { value: IceServer; label: string }[] = [
  // Google STUN often does not answer from Russian networks (gathering just hangs), so it is not first.
  { value: { urls: "stun:stun.cloudflare.com:3478" }, label: "Cloudflare STUN" },
  { value: { urls: "stun:stun.sipnet.ru:3478" }, label: "Sipnet STUN (РФ)" },
  { value: { urls: "stun:stun.l.google.com:19302" }, label: "Google STUN" },
  { value: { urls: "stun:stun.nextcloud.com:443" }, label: "Nextcloud STUN" },
];
export const DEFAULT_ICE: IceServer[] = ICE_PRESETS.slice(0, 3).map(p => p.value);
export const defaultRelays = (sig: SignalKind) => RELAY_PRESETS[sig].slice(0, 5);
export const defaultNet = (sig: SignalKind = "nostr"): NetConfig => ({ sig, relays: defaultRelays(sig), ice: DEFAULT_ICE });
// One server per line. ICE lines are "url" or "url username credential" (TURN).
export function parseRelays(text: string) { return [...new Set(text.split(/\s+/).map(s => s.trim()).filter(Boolean))]; }
export function parseIce(text: string): IceServer[] {
  return text.split("\n").map(l => l.trim()).filter(Boolean).map(line => {
    const [urls, username, credential] = line.split(/\s+/);
    return iceServerSchema.parse(username ? { urls, username, credential: credential ?? "" } : { urls });
  });
}
export const formatIce = (ice: IceServer[]) => ice.map(s => [s.urls, s.username, s.credential].filter(v => v !== undefined).join(" ")).join("\n");
// ---------- room codes ----------
// tvissn-room:ABCD-EFGH-JKMN-PQRS@<base64url(JSON NetConfig)>. The secret is the Trystero room password:
// signaling servers only see a hashed room id and encrypted SDP, never the secret itself.
const ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const PREFIX = "tvissn-room:";
export type RoomCode = { secret: string; net: NetConfig };
export function newSecret() {
  // Rejection sampling: bytes at or above the largest multiple of the alphabet size would skew the distribution.
  const limit = 256 - 256 % ALPHABET.length;
  let chars = "";
  while (chars.length < 16) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) if (b < limit && chars.length < 16) chars += ALPHABET[b % ALPHABET.length];
  }
  return chars.match(/.{4}/g)!.join("-");
}
const b64urlEncode = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const b64urlDecode = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0)));
export function encodeRoom(room: RoomCode) { return PREFIX + room.secret + "@" + b64urlEncode(JSON.stringify(netConfigSchema.parse(room.net))); }
export function isRoomCode(code: string) { return code.trim().toLowerCase().startsWith(PREFIX); }
export function decodeRoom(code: string): RoomCode {
  const m = code.trim().match(/^tvissn-room:((?:[a-z0-9]{4}-){3}[a-z0-9]{4})@([A-Za-z0-9_-]{1,4000})$/i);
  const secret = m?.[1].toUpperCase();
  if (!m || ![...secret!.replaceAll("-", "")].every(c => ALPHABET.includes(c))) throw new Error("Код комнаты повреждён или от старой версии расширения. Попросите друга обновить tvissn и создать новый.");
  let net: NetConfig;
  try { net = netConfigSchema.parse(JSON.parse(b64urlDecode(m[2]))); } catch { throw new Error("Код комнаты повреждён."); }
  return { secret: secret!, net };
}
