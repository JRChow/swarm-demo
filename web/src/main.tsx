import { render } from "preact";
import { App, go } from "./app";
import { bootstrap } from "./store";
import "./styles.css";

render(<App />, document.getElementById("app")!);
void bootstrap();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
  // Notification taps: the service worker asks an open window to navigate to the thread.
  navigator.serviceWorker.addEventListener("message", (e) => {
    const d = e.data as { type?: string; url?: string };
    if (d?.type === "navigate" && d.url?.startsWith("/#/")) go(d.url.slice(2));
  });
}
