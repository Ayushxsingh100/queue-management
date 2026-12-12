-- Local operator command. Small independent chunks are resumable. Audit retention is separate.
DELETE FROM webauthn_challenges WHERE id IN (
  SELECT id FROM webauthn_challenges WHERE expires_at < unixepoch('subsec')*1000-86400000 LIMIT 200
);
DELETE FROM abuse_windows WHERE (subject,action,bucket) IN (
  SELECT subject,action,bucket FROM abuse_windows WHERE bucket < unixepoch('subsec')*1000-172800000 LIMIT 200
);
DELETE FROM sessions WHERE token_digest IN (
  SELECT token_digest FROM sessions WHERE public_id IS NOT NULL
    AND min(expires_at,coalesce(idle_until,expires_at),coalesce(revoked_at,expires_at)) < unixepoch('subsec')*1000-604800000
  LIMIT 200
);
DELETE FROM recovery_credentials WHERE secret_digest IN (
  SELECT secret_digest FROM recovery_credentials
  WHERE min(expires_at,coalesce(consumed_at,expires_at),coalesce(revoked_at,expires_at))
    < unixepoch('subsec')*1000-604800000 LIMIT 200
);
DELETE FROM invitations WHERE id IN (
  SELECT id FROM invitations WHERE min(expires_at,coalesce(consumed_at,expires_at),coalesce(revoked_at,expires_at))
    < unixepoch('subsec')*1000-604800000 LIMIT 200
);
DELETE FROM onboarding_receipts WHERE (user_id,request_key) IN (
  SELECT user_id,request_key FROM onboarding_receipts WHERE expires_at < unixepoch('subsec')*1000-86400000 LIMIT 200
);
DELETE FROM security_events WHERE id IN (
  SELECT id FROM security_events WHERE happened_at < unixepoch('subsec')*1000-31536000000 LIMIT 200
);
