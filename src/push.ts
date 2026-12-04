/**
 * Web Push (Track B step 4): VAPID (RFC 8292) + aes128gcm payload encryption (RFC 8291 / 8188),
 * done in-worker with WebCrypto. Subscriptions live in D1 (push_subs).
 *
 * Only owner-attention events notify, with generic lock-screen text (no names, no bodies).
 * Notifications collapse per room (Topic header + notification tag) and deep-link to the thread.
 */
import type { Env } from "./env";

const te = new TextEncoder();

export function b64uEncode(b: ArrayBuffer | Uint8Array): string {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = "";
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64uDecode(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

export interface PushSub {
  endpoint: string;
  p256dh: string; // base64url, 65-byte uncompressed P-256 point
  auth: string; // base64url, 16 bytes
}

/** RFC 8291 aes128gcm: one record, payload + 0x02 delimiter. */
export async function encryptPayload(sub: Pick<PushSub, "p256dh" | "auth">, plaintext: Uint8Array, salt = crypto.getRandomValues(new Uint8Array(16))): Promise<Uint8Array> {
  const uaPublic = b64uDecode(sub.p256dh);
  const authSecret = b64uDecode(sub.auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error("bad subscription keys");
  const as = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", as.publicKey)) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, as.privateKey, 256));

  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, concat(te.encode("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, te.encode("Content-Encoding: aes128gcm\0\x01"))).slice(0, 16);
  const nonce = (await hmac(prk, te.encode("Content-Encoding: nonce\0\x01"))).slice(0, 12);

  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 0x10, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}

let vapidKey: { pub: string; key: CryptoKey } | null = null;
async function vapidSigningKey(env: Env): Promise<{ pub: string; key: CryptoKey } | null> {
  const pub = env.VAPID_PUBLIC_KEY?.trim();
  const d = env.VAPID_PRIVATE_KEY?.trim();
  if (!pub || !d) return null;
  if (vapidKey?.pub === pub) return vapidKey;
  const raw = b64uDecode(pub);
  if (raw.length !== 65 || raw[0] !== 4) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", d, x: b64uEncode(raw.slice(1, 33)), y: b64uEncode(raw.slice(33, 65)), ext: false },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  vapidKey = { pub, key };
  return vapidKey;
}

export function pushConfigured(env: Env): boolean {
  return !!(env.VAPID_PUBLIC_KEY?.trim() && env.VAPID_PRIVATE_KEY?.trim());
}

async function vapidHeader(env: Env, endpoint: string, now = Date.now()): Promise<string | null> {
  const k = await vapidSigningKey(env);
  if (!k) return null;
  const aud = new URL(endpoint).origin;
  const sub = env.VAPID_SUBJECT?.trim() || `https://${env.DASHBOARD_HOST ?? "swarm.invalid"}`;
  const head = b64uEncode(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64uEncode(te.encode(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.key, te.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64uEncode(sig)}, k=${k.pub}`;
}

/** Topic must be <= 32 url-safe chars: a short hash of the room id. */
export async function topicFor(roomId: string): Promise<string> {
  return b64uEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(roomId)))).slice(0, 32);
}

export type AttentionKind = "addressed" | "conflict" | "approve" | "offline";

/** Generic lock-screen text only: never names, room titles or message bodies. */
export const ATTENTION_TEXT: Record<AttentionKind, string> = {
  addressed: "A message is waiting for you",
  conflict: "A task needs your attention",
  approve: "An assistant is waiting for approval",
  offline: "An agent missed its wake window",
};

export interface Attention {
  kind: AttentionKind;
  room_id: string;
  msg_id?: string | null;
}

export function deepLink(a: Attention): string {
  if (a.kind === "approve") return "/#/assistants";
  return `/#/room/${encodeURIComponent(a.room_id)}${a.msg_id ? `/thread/${encodeURIComponent(a.msg_id)}` : ""}`;
}

/** Send one attention notification to every subscribed device. Dead subscriptions are dropped. */
export async function notifyOwner(env: Env, a: Attention, fetchImpl: typeof fetch = fetch): Promise<{ sent: number; failed: number }> {
  if (!pushConfigured(env)) return { sent: 0, failed: 0 };
  const subs = await env.DB.prepare("SELECT endpoint, p256dh, auth FROM push_subs").all<PushSub>();
  const topic = await topicFor(a.room_id);
  const payload = te.encode(JSON.stringify({ title: "Swarm", body: ATTENTION_TEXT[a.kind], tag: topic, url: deepLink(a) }));
  let sent = 0;
  let failed = 0;
  for (const s of subs.results) {
    try {
      const auth = await vapidHeader(env, s.endpoint);
      if (!auth) return { sent, failed };
      const res = await fetchImpl(s.endpoint, {
        method: "POST",
        headers: {
          authorization: auth,
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: "86400",
          urgency: a.kind === "offline" ? "normal" : "high",
          topic,
        },
        body: await encryptPayload(s, payload),
      });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare("DELETE FROM push_subs WHERE endpoint=?").bind(s.endpoint).run();
        failed++;
      } else if (!res.ok) {
        await env.DB.prepare("UPDATE push_subs SET fail_count=fail_count+1 WHERE endpoint=?").bind(s.endpoint).run();
        failed++;
      } else {
        await env.DB.prepare("UPDATE push_subs SET last_ok_at=?, fail_count=0 WHERE endpoint=?").bind(Date.now(), s.endpoint).run();
        sent++;
      }
    } catch (e) {
      console.warn(`[push] send failed: ${(e as Error).message}`);
      failed++;
    }
  }
  return { sent, failed };
}

export async function saveSubscription(db: D1Database, body: unknown): Promise<boolean> {
  const b = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = typeof b?.endpoint === "string" ? b.endpoint : "";
  const p256dh = typeof b?.keys?.p256dh === "string" ? b.keys.p256dh : "";
  const auth = typeof b?.keys?.auth === "string" ? b.keys.auth : "";
  let ok = false;
  try {
    ok = new URL(endpoint).protocol === "https:" && b64uDecode(p256dh).length === 65 && b64uDecode(auth).length >= 16;
  } catch {
    ok = false;
  }
  if (!ok || endpoint.length > 2000) return false;
  await db
    .prepare("INSERT INTO push_subs (endpoint, p256dh, auth, created_at) VALUES (?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, fail_count=0")
    .bind(endpoint, p256dh, auth, Date.now())
    .run();
  return true;
}
