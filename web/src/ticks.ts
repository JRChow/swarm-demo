import { aggregateReceipt, receiptOf, type Receipt } from "../../src/receipts";
import type { Delivery } from "./store";

export interface Tick {
  mark: string;
  label: string;
  tone: Receipt;
}

const TICKS: Record<Receipt, Tick> = {
  sent: { mark: "✓", label: "sent", tone: "sent" },
  delivered: { mark: "✓✓", label: "delivered", tone: "delivered" },
  read: { mark: "✓✓", label: "read", tone: "read" },
  replied: { mark: "↩", label: "replied", tone: "replied" },
  expired: { mark: "!", label: "expired", tone: "expired" },
};

/** Receipt for a delivery row. Uses the server `receipt` when present. */
export function tickFor(d: Pick<Delivery, "status" | "receipt" | "delivered_at" | "read_at" | "replied_at">): Tick {
  if (d.receipt && TICKS[d.receipt]) return TICKS[d.receipt];
  return TICKS[receiptOf(d)];
}

/** One tick for the whole message: the least-complete recipient. Tap reveals the rest. */
export function aggregateTick(receipts: Receipt[]): Tick {
  return TICKS[aggregateReceipt(receipts)];
}
