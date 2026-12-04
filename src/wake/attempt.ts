/**
 * Wake-delivery attempt recorder.
 *
 * Call this for every doorbell try, including a future webhook adapter. A webhook
 * HTTP 2xx is diagnostic only: do not set delivered_at and do not write a status
 * outside PENDING | NOTIFIED | READ | ACKED | EXPIRED. delivered_at is set only
 * when the recipient's own mesh_read or mesh_room list returns that delivery.
 *
 * The compare-and-swap on attempts lets the Live alarm and the cron backstop
 * overlap without double-counting a ring.
 */
import { evDeliveriesWhere } from "../events";

const OPEN = "id=? AND COALESCE(attempts,0)=? AND status IN ('PENDING','NOTIFIED')";

export function recordWakeAttempt(
  db: D1Database,
  deliveryId: number,
  expectedAttempts: number,
  now: number,
  clearRef = false,
): D1PreparedStatement[] {
  return [
    evDeliveriesWhere(db, OPEN, [deliveryId, expectedAttempts], now),
    db
      .prepare(
        `UPDATE deliveries
           SET attempts = COALESCE(attempts, 0) + 1,
               last_attempt_at = ?,
               retry_count = retry_count + CASE WHEN COALESCE(attempts, 0) >= 1 THEN 1 ELSE 0 END,
               external_ref = CASE WHEN ? = 1 THEN NULL ELSE external_ref END
         WHERE ${OPEN}`,
      )
      .bind(now, clearRef ? 1 : 0, deliveryId, expectedAttempts),
  ];
}
