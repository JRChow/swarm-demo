-- v0.5.0 (claims feed): when the current claimant first claimed, and which lease end has been announced as expired.
ALTER TABLE messages ADD COLUMN claimed_at INTEGER;
ALTER TABLE messages ADD COLUMN lease_seen INTEGER;
