import type { WakeAdapter, WakeResult } from "./types";

/**
 * Zero-token pull doorbell: the agent's hook polls GET /v1/signal, which flips
 * PENDING -> NOTIFIED. Ringing this "bell" is a no-op on the server.
 */
export class SignalAdapter implements WakeAdapter {
  readonly name = "signal";
  async wake(): Promise<WakeResult> {
    return { ok: true, passive: true };
  }
}
