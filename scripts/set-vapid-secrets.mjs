#!/usr/bin/env node
// Generates a VAPID (P-256) keypair and pipes it straight into `wrangler secret put`.
// Nothing is printed or written to disk. Run from the agent-mesh-hub directory:
//   node scripts/set-vapid-secrets.mjs
// Rotating keys invalidates existing push subscriptions; re-enable push in the app afterwards.
import { spawnSync } from "node:child_process";
import { webcrypto as crypto } from "node:crypto";

const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("base64url");
const priv = (await crypto.subtle.exportKey("jwk", kp.privateKey)).d;

for (const [name, value] of [["VAPID_PUBLIC_KEY", pub], ["VAPID_PRIVATE_KEY", priv]]) {
  const r = spawnSync("npx", ["wrangler", "secret", "put", name], { input: value, stdio: ["pipe", "inherit", "inherit"] });
  if (r.status !== 0) {
    console.error(`wrangler secret put ${name} failed (exit ${r.status})`);
    process.exit(1);
  }
}
console.log("VAPID secrets set. Open Swarm → You → Enable notifications, then Send test.");
