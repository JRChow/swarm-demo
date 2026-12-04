-- One-off backfill: claims made before 0005 get claimed_at from the hub's own claim_won metric
-- (the claimant's earliest win on that task), so the claims feed never shows "claimed never".
UPDATE messages SET claimed_at = (
  SELECT MIN(x.created_at) FROM metrics x WHERE x.event_type = 'claim_won' AND x.msg_id = messages.msg_id AND x.agent_id = messages.claimed_by
) WHERE kind = 'task_open' AND claimed_by IS NOT NULL AND claimed_at IS NULL;
