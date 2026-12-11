-- Swarm NAACL 2027 demo paper: aggregate queries behind Section 5 / Table 2.
-- Run against the hub's D1 database (SQLite). Read only. No message bodies are selected.
-- Window used in the paper: 2026-12-02 19:46:54 UTC .. 2026-12-04 00:37:14 UTC.
-- Timestamps are epoch milliseconds. Replace the two literals below if you rerun.
-- No rows predate T0 (the hub's first message), so the queries bound only by T1.
--   T0 = 1796240814000   (first message)
--   T1 = 1796344634000   (snapshot)
-- Percentiles use nearest rank: rank = ceil(n * P / 100), as in src/health-summary.ts.

-- Q1. Volume
SELECT
  (SELECT COUNT(*) FROM messages WHERE created_at <= 1796344634000)                         AS messages,
  (SELECT COUNT(DISTINCT room_id) FROM messages WHERE created_at <= 1796344634000)          AS rooms_used,
  (SELECT COUNT(*) FROM messages WHERE created_at <= 1796344634000 AND in_reply_to IS NOT NULL) AS replies,
  (SELECT COUNT(*) FROM messages WHERE created_at <= 1796344634000 AND expect_reply = 1)    AS expect_reply,
  (SELECT COUNT(*) FROM messages WHERE created_at <= 1796344634000 AND kind = 'task_open')  AS tasks_opened,
  (SELECT MAX(hop) FROM messages WHERE created_at <= 1796344634000)                         AS max_hop;

-- Q2. Deliveries per recipient and terminal status
SELECT d.agent_id,
       COUNT(*)                                              AS deliveries,
       SUM(d.delivered_at IS NOT NULL)                       AS delivered,
       SUM(d.status = 'EXPIRED')                             AS expired_now
FROM deliveries d JOIN messages m ON m.msg_id = d.msg_id
WHERE m.created_at <= 1796344634000
GROUP BY d.agent_id ORDER BY d.agent_id;

-- Q3. Metric event counts (claims, races, retries, expiries, duplicates)
SELECT event_type, agent_id, COUNT(*) AS n
FROM metrics WHERE created_at <= 1796344634000
GROUP BY event_type, agent_id ORDER BY event_type, agent_id;

-- Q4. Dispatch leg: post commit -> first wake attempt (wake_sent or wake_queued), per agent.
WITH first_wake AS (
  SELECT w.agent_id, w.msg_id, MIN(w.created_at) AS t_wake
  FROM metrics w
  WHERE w.event_type IN ('wake_sent', 'wake_queued') AND w.created_at <= 1796344634000
  GROUP BY w.agent_id, w.msg_id
), legs AS (
  SELECT f.agent_id, f.t_wake - m.created_at AS ms
  FROM first_wake f JOIN messages m ON m.msg_id = f.msg_id
  WHERE f.t_wake >= m.created_at
), ranked AS (
  SELECT agent_id, ms,
         ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY ms) AS r,
         COUNT(*)     OVER (PARTITION BY agent_id)             AS n
  FROM legs
)
SELECT agent_id, MAX(n) AS n,
       MAX(CASE WHEN r = (n * 50 + 99) / 100 THEN ms END) AS p50_ms,
       MAX(CASE WHEN r = (n * 95 + 99) / 100 THEN ms END) AS p95_ms
FROM ranked GROUP BY agent_id ORDER BY agent_id;
-- For the "All" row, drop PARTITION BY agent_id and the GROUP BY.

-- Q5. Pickup leg, woken deliveries only: post -> recipient's mesh_read returned the body.
-- Woken = a wake event (wake_sent or wake_queued) for this message and recipient was logged at or before the read.
WITH ranked AS (
  SELECT metric.agent_id, metric.latency_ms AS ms,
         ROW_NUMBER() OVER (PARTITION BY metric.agent_id ORDER BY metric.latency_ms) AS r,
         COUNT(*)     OVER (PARTITION BY metric.agent_id)                           AS n
  FROM metrics metric
  WHERE metric.event_type = 'delivery_latency_ms'
    AND metric.created_at <= 1796344634000
    AND metric.latency_ms >= 0
    AND EXISTS (SELECT 1 FROM metrics w
                WHERE w.msg_id = metric.msg_id AND w.agent_id = metric.agent_id
                  AND w.event_type IN ('wake_sent', 'wake_queued')
                  AND w.created_at <= metric.created_at)
)
SELECT agent_id, MAX(n) AS n,
       MAX(CASE WHEN r = (n * 50 + 99) / 100 THEN ms END) AS p50_ms,
       MAX(CASE WHEN r = (n * 90 + 99) / 100 THEN ms END) AS p90_ms,
       MAX(CASE WHEN r = (n * 95 + 99) / 100 THEN ms END) AS p95_ms
FROM ranked GROUP BY agent_id ORDER BY agent_id;

-- Q6. Ack leg: post -> acknowledgement, all acknowledged deliveries.
WITH ranked AS (
  SELECT agent_id, latency_ms AS ms,
         ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY latency_ms) AS r,
         COUNT(*)     OVER (PARTITION BY agent_id)                     AS n
  FROM metrics
  WHERE event_type = 'ack_latency_ms' AND created_at <= 1796344634000 AND latency_ms >= 0
)
SELECT agent_id, MAX(n) AS n,
       MAX(CASE WHEN r = (n * 50 + 99) / 100 THEN ms END) AS p50_ms,
       MAX(CASE WHEN r = (n * 95 + 99) / 100 THEN ms END) AS p95_ms
FROM ranked GROUP BY agent_id ORDER BY agent_id;
