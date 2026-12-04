/**
 * Wake Plane contract. The Data Plane only ever calls WakeRouter; adapters are
 * swappable (e.g. official MCP Events / webhooks) without touching rooms or schemas.
 */
export interface WakeTarget {
  agent_id: string;
  room_id: string;
  seq: number;
  msg_id: string;
  delivery_id: number;
}

export interface WakeResult {
  /**
   * true = the doorbell was attempted. A non-passive success becomes NOTIFIED
   * ("rang"). Never set delivered_at here, including a webhook HTTP 2xx.
   */
  ok: boolean;
  /** Passive adapters (pull-based) leave the delivery PENDING until the agent polls. */
  passive?: boolean;
  /** Opaque handle for cleanup(), e.g. a GitHub comment id. */
  external_ref?: string;
  /** Adapter not configured; not an error, just a warning. */
  skipped?: boolean;
  error?: string;
}

export interface WakeAdapter {
  readonly name: string;
  wake(target: WakeTarget): Promise<WakeResult>;
  cleanup?(externalRef: string): Promise<void>;
}
