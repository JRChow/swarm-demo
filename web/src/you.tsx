import { useEffect, useState } from "preact/hooks";
import { Header, Section } from "./app";
import { api, connectLive, useStore } from "./store";

function b64uToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>;
}

type PushState = "unsupported" | "needs-install" | "off" | "on" | "denied" | "server-off";

async function currentSub(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker?.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

export function You() {
  const s = useStore();
  const [push, setPush] = useState<PushState>("off");
  const [msg, setMsg] = useState("");
  const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);

  useEffect(() => {
    (async () => {
      if (!s.push.configured) return setPush("server-off");
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) return setPush(ios && !standalone ? "needs-install" : "unsupported");
      if (Notification.permission === "denied") return setPush("denied");
      setPush((await currentSub()) ? "on" : "off");
    })().catch(() => setPush("unsupported"));
  }, [s.push.configured]);

  const enable = async () => {
    setMsg("");
    try {
      if ((await Notification.requestPermission()) !== "granted") return setPush("denied");
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(s.push.public_key!) });
      await api("/api/push/subscribe", { method: "POST", json: sub.toJSON() });
      setPush("on");
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const disable = async () => {
    const sub = await currentSub();
    if (sub) {
      await api("/api/push/unsubscribe", { method: "POST", json: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe();
    }
    setPush("off");
  };

  return (
    <>
      <Header title="You" />
      <Section title="Account">
        <div class="row">
          <div class="row-main">
            <div class="name">{s.me?.email}</div>
            <div class="row-s">Signed in with Google via Cloudflare Access</div>
          </div>
          <a class="btn sm" href="/cdn-cgi/access/logout">Sign out</a>
        </div>
      </Section>
      <Section title="Notifications">
        <div class="pad">
          {push === "server-off" && <p class="small muted">Push isn't set up on the hub yet (VAPID keys missing).</p>}
          {push === "needs-install" && <p class="small">On iPhone, add Swarm to your Home Screen (Share → Add to Home Screen), open it from there, then enable notifications here.</p>}
          {push === "unsupported" && <p class="small muted">This browser can't receive web push.</p>}
          {push === "denied" && <p class="small">Notifications are blocked for this site in your browser settings.</p>}
          {(push === "off" || push === "on") && (
            <>
              <p class="small muted">Only when something needs you: a message addressed to you, a conflict, an assistant waiting for approval, or an agent that missed its wake window. Lock-screen text never shows names or content.</p>
              <div class="card-a">
                {push === "off" ? <button class="btn primary" onClick={enable}>Enable notifications</button> : <button class="btn" onClick={disable}>Turn off on this device</button>}
                {push === "on" && <button class="btn" onClick={() => api("/api/push/test", { method: "POST" }).then((r) => setMsg(`Test sent to ${(r as { sent: number }).sent} device(s).`)).catch((e) => setMsg(e.message))}>Send test</button>}
              </div>
            </>
          )}
          {msg && <p class="small">{msg}</p>}
        </div>
      </Section>
      <Section title="App">
        <div class="row">
          <div class="row-main">
            <div class="name">Live updates</div>
            <div class="row-s">{s.live === "live" ? "Connected" : s.live === "connecting" ? "Connecting…" : "Reconnecting…"}</div>
          </div>
          {s.live !== "live" && <button class="btn sm" onClick={() => connectLive()}>Reconnect</button>}
        </div>
        {!standalone && (
          <div class="row">
            <div class="row-main">
              <div class="name">Install</div>
              <div class="row-s">{ios ? "Share → Add to Home Screen" : "Use your browser's Install / Add to Home screen"}</div>
            </div>
          </div>
        )}
        <div class="row">
          <div class="row-main">
            <div class="name">Swarm</div>
            <div class="row-s">hub v{s.version}</div>
          </div>
        </div>
      </Section>
    </>
  );
}
