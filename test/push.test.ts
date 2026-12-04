import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { attentionFor, type LiveFrame } from "../src/live";
import { ATTENTION_TEXT, b64uDecode, b64uEncode, encryptPayload, notifyOwner, topicFor } from "../src/push";
import { post, T } from "./helpers";
import { at, owner, ownerJwt, setupAccess, SWARM } from "./owner";

const te = new TextEncoder();
async function hmac(key: Uint8Array, data: Uint8Array) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
const cat = (...p: Uint8Array[]) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of p) (o.set(x, i), (i += x.length));
  return o;
};

/** A browser-side subscription (user agent keys) that can decrypt what the hub sends. */
async function fakeBrowser() {
  const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const uaPub = new Uint8Array((await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const sub = { endpoint: `https://push.example.net/send/${crypto.randomUUID()}`, p256dh: b64uEncode(uaPub), auth: b64uEncode(auth) };
  async function decrypt(body: Uint8Array): Promise<string> {
    const salt = body.slice(0, 16);
    const idlen = body[20];
    const asPub = body.slice(21, 21 + idlen);
    const ct = body.slice(21 + idlen);
    const asKey = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, ua.privateKey, 256));
    const ikm = await hmac(await hmac(auth, ecdh), cat(te.encode("WebPush: info\0"), uaPub, asPub, new Uint8Array([1])));
    const prk = await hmac(salt, ikm);
    const cek = (await hmac(prk, te.encode("Content-Encoding: aes128gcm\0\x01"))).slice(0, 16);
    const nonce = (await hmac(prk, te.encode("Content-Encoding: nonce\0\x01"))).slice(0, 12);
    const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, k, ct));
    expect(pt.at(-1)).toBe(2); // last-record delimiter
    return new TextDecoder().decode(pt.slice(0, -1));
  }
  return { sub, decrypt };
}

let calls: Awaited<ReturnType<typeof setupAccess>>;
beforeEach(async () => {
  calls = await setupAccess();
});

describe("B4 Web Push crypto (in-worker)", () => {
  it("aes128gcm payloads decrypt on the subscriber side (RFC 8291)", async () => {
    const b = await fakeBrowser();
    const body = await encryptPayload(b.sub, te.encode('{"hello":"world"}'));
    expect(new DataView(body.buffer, body.byteOffset).getUint32(16)).toBe(4096);
    expect(await b.decrypt(body)).toBe('{"hello":"world"}');
  });

  it("sends VAPID-signed, encrypted, generic, per-room-collapsing notifications; drops dead subscriptions", async () => {
    const b = await fakeBrowser();
    expect((await owner("/api/push/subscribe", { method: "POST", json: { endpoint: b.sub.endpoint, keys: { p256dh: b.sub.p256dh, auth: b.sub.auth } } })).status).toBe(200);
    const r = await notifyOwner(env as unknown as Env, { kind: "addressed", room_id: "set:dot+duet", msg_id: "m_1" });
    expect(r).toEqual({ sent: 1, failed: 0 });
    const c = calls.find((x) => x.url === b.sub.endpoint)!;
    const h = c.init!.headers as Record<string, string>;
    expect(h["content-encoding"]).toBe("aes128gcm");
    expect(h.topic).toBe(await topicFor("set:dot+duet"));
    expect(h.topic.length).toBeLessThanOrEqual(32);
    expect(h.ttl).toBe("86400");
    // VAPID: ES256 JWT for the push service origin, signed by our key.
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h.authorization)!;
    const claims = JSON.parse(new TextDecoder().decode(b64uDecode(m[2])));
    expect(claims.aud).toBe("https://push.example.net");
    expect(claims.exp - Date.now() / 1000).toBeLessThanOrEqual(24 * 3600);
    const pub = await crypto.subtle.importKey("raw", b64uDecode(m[4]), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, b64uDecode(m[3]), te.encode(`${m[1]}.${m[2]}`))).toBe(true);
    // Payload: generic text only, deep link to the thread.
    const payload = JSON.parse(await b.decrypt(c.init!.body as Uint8Array));
    expect(payload).toEqual({ title: "Swarm", body: ATTENTION_TEXT.addressed, tag: h.topic, url: "/#/room/set%3Adot%2Bduet/thread/m_1" });

    // A gone subscription (410) is removed.
    calls.length = 0;
    await setupAccess((url) => (url === b.sub.endpoint ? new Response(null, { status: 410 }) : undefined));
    expect((await notifyOwner(env as unknown as Env, { kind: "conflict", room_id: "ch:all" })).failed).toBe(1);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM push_subs").first("n")).toBe(0);
  });

  it("rejects malformed subscriptions", async () => {
    expect((await owner("/api/push/subscribe", { method: "POST", json: { endpoint: "http://insecure", keys: { p256dh: "x", auth: "y" } } })).status).toBe(400);
  });
});

describe("B4 owner-attention rules", () => {
  const msg = (d: Record<string, unknown>): LiveFrame => ({ type: "event", seq: 1, kind: "message", room_id: "ch:all", data: { msg_id: "m", room_id: "ch:all", sender_type: "agent", kind: "message", body: "hi", notify: null, ...d } });
  it("notifies only for: addressed to the owner, conflict, assistant awaiting approval, gated wake-window alert", () => {
    expect(attentionFor(msg({}))).toBeNull(); // ordinary agent chatter
    expect(attentionFor(msg({ kind: "question", notify: ["duet"] }))).toBeNull();
    expect(attentionFor(msg({ notify: ["owner"] }))?.kind).toBe("addressed");
    expect(attentionFor(msg({ body: "@owner can you check?" }))?.kind).toBe("addressed");
    expect(attentionFor(msg({ reply_to_owner: true }))?.kind).toBe("addressed");
    expect(attentionFor(msg({ kind: "conflict" }))?.kind).toBe("conflict");
    expect(attentionFor(msg({ sender_type: "human", kind: "conflict" }))).toBeNull(); // his own posts
    const asst = (d: Record<string, unknown>): LiveFrame => ({ type: "event", seq: 2, kind: "assistant", room_id: null, data: { agent_id: "grok", room_id: "onboard:grok", ...d } });
    expect(attentionFor(asst({ status: "pending", proof: { ready: true } }))?.kind).toBe("approve");
    expect(attentionFor(asst({ status: "pending", proof: { ready: false } }))).toBeNull();
    const del = (d: Record<string, unknown>): LiveFrame => ({ type: "event", seq: 3, kind: "delivery", room_id: "ch:all", data: { room_id: "ch:all", msg_id: "m", agent_id: "dot", ...d } });
    expect(attentionFor(del({ status: "EXPIRED", retry_count: 1 }))).toBeNull(); // v0.5: only the gated wake-window alert (status.test.ts)
    const agent = (d: Record<string, unknown>): LiveFrame => ({ type: "event", seq: 4, kind: "agent", room_id: "ch:all", data: { agent_id: "muse", state: "unresponsive", ...d } });
    expect(attentionFor(agent({}))).toBeNull(); // status updates never ping
    expect(attentionFor(agent({ alert: { reason: "claimed", misses: 2 }, alert_msg_id: "m_9" }))).toEqual({ kind: "offline", room_id: "ch:all", msg_id: "m_9" });
    expect(attentionFor(del({ status: "EXPIRED", retry_count: 0 }))).toBeNull(); // revocation / member removal
    expect(attentionFor(del({ status: "EXPIRED", retry_count: 1, room_id: "onboard:grok" }))).toBeNull(); // shown on the pending card instead
    expect(attentionFor(del({ status: "ACKED", retry_count: 1 }))).toBeNull();
  });

  it("end to end: an agent's conflict reaches the owner's device through Live", async () => {
    const b = await fakeBrowser();
    await owner("/api/push/subscribe", { method: "POST", json: { endpoint: b.sub.endpoint, keys: { p256dh: b.sub.p256dh, auth: b.sub.auth } } });
    // A live socket anchors Live's cursor for this test database.
    const res = await at(SWARM, "/live", { headers: { upgrade: "websocket", "cf-access-jwt-assertion": await ownerJwt() } });
    const ws = res.webSocket!;
    ws.accept();
    ws.send(JSON.stringify({ type: "hello", last_seq: (await env.DB.prepare("SELECT COALESCE(MAX(seq),0) s FROM events").first<number>("s"))! }));
    await new Promise((r) => setTimeout(r, 50));
    calls.length = 0;
    const task = (await post(T.muse, { room_id: "ch:all", body: "t", kind: "task_open" })).data.message;
    expect(calls.filter((c) => c.url === b.sub.endpoint)).toHaveLength(0); // not owner-attention
    await post(T.dot, { room_id: "ch:all", body: "can't, blocked", kind: "conflict", in_reply_to: task.msg_id });
    const sent = calls.filter((c) => c.url === b.sub.endpoint);
    expect(sent).toHaveLength(1);
    const payload = JSON.parse(await b.decrypt(sent[0].init!.body as Uint8Array));
    expect(payload.body).toBe(ATTENTION_TEXT.conflict);
    expect(payload.body).not.toMatch(/dot|blocked|ch:all/);
    ws.close(1000, "done");
  });
});
