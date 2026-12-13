CREATE TABLE finance_grants (
  business_id TEXT NOT NULL, user_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  capability TEXT NOT NULL, granted_for INTEGER NOT NULL,
  PRIMARY KEY(business_id,user_id,branch_id,capability),
  FOREIGN KEY(business_id,user_id) REFERENCES memberships(business_id,user_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TABLE finance_commands (
  business_id TEXT NOT NULL REFERENCES businesses(id), id TEXT NOT NULL,
  actor_id TEXT REFERENCES users(id), principal TEXT NOT NULL,
  request_key TEXT NOT NULL, fingerprint TEXT NOT NULL, action TEXT NOT NULL,
  target TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
  detail TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(detail)),
  PRIMARY KEY(business_id,id), UNIQUE(business_id,principal,request_key)
) STRICT;
CREATE TRIGGER finance_commands_no_update BEFORE UPDATE ON finance_commands
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_commands_no_delete BEFORE DELETE ON finance_commands
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;

CREATE TABLE finance_service_policy (
  business_id TEXT NOT NULL, service_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('pay-at-business','advance','full')),
  advance_minor INTEGER NOT NULL CHECK(advance_minor BETWEEN 0 AND 100000000),
  PRIMARY KEY(business_id,service_id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id)
) STRICT;

CREATE TABLE finance_destinations (
  business_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
  address TEXT NOT NULL CHECK(length(address)<=100 AND (address='' OR address GLOB 'demo-*@sandbox.invalid')),
  command_id TEXT NOT NULL,
  PRIMARY KEY(business_id,version),
  FOREIGN KEY(business_id,command_id) REFERENCES finance_commands(business_id,id)
) STRICT;

CREATE TABLE finance_obligations (
  business_id TEXT NOT NULL, id TEXT NOT NULL, branch_id TEXT NOT NULL, service_id TEXT NOT NULL,
  staff_id TEXT, appointment_id TEXT, queue_id TEXT,
  description TEXT NOT NULL, customer_name TEXT NOT NULL, currency TEXT NOT NULL CHECK(currency='INR'),
  mode TEXT NOT NULL CHECK(mode IN ('pay-at-business','advance','full')),
  original_minor INTEGER NOT NULL CHECK(original_minor BETWEEN 0 AND 100000000),
  required_minor INTEGER NOT NULL CHECK(required_minor BETWEEN 0 AND original_minor),
  opened_at INTEGER NOT NULL, due_minor INTEGER NOT NULL CHECK(due_minor BETWEEN 0 AND 100000000),
  settled_minor INTEGER NOT NULL DEFAULT 0 CHECK(settled_minor BETWEEN 0 AND due_minor),
  refunded_minor INTEGER NOT NULL DEFAULT 0 CHECK(refunded_minor BETWEEN 0 AND 100000000),
  PRIMARY KEY(business_id,id), UNIQUE(business_id,appointment_id), UNIQUE(business_id,queue_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,queue_id) REFERENCES queue_entries(business_id,id),
  CHECK((appointment_id IS NOT NULL)<>(queue_id IS NOT NULL))
) STRICT;
CREATE INDEX finance_obligation_window ON finance_obligations(business_id,opened_at,id);
CREATE TRIGGER finance_obligation_history BEFORE DELETE ON finance_obligations
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_obligation_snapshot BEFORE UPDATE OF id,business_id,branch_id,service_id,staff_id,appointment_id,
  queue_id,description,customer_name,currency,mode,original_minor,required_minor,opened_at ON finance_obligations
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;

CREATE TRIGGER finance_appointment_quote AFTER INSERT ON appointments
BEGIN
  INSERT INTO finance_obligations(business_id,id,branch_id,service_id,staff_id,appointment_id,description,customer_name,
    currency,mode,original_minor,required_minor,opened_at,due_minor)
  SELECT NEW.business_id,'a-'||NEW.id,NEW.branch_id,NEW.service_id,NEW.staff_id,NEW.id,s.name,NEW.customer_name,
    s.currency,p.mode,s.price_minor,
    CASE p.mode WHEN 'full' THEN s.price_minor WHEN 'advance' THEN min(s.price_minor,p.advance_minor) ELSE 0 END,
    NEW.created_at,s.price_minor
  FROM finance_service_policy p JOIN operation_services s ON s.business_id=p.business_id AND s.id=p.service_id
  WHERE p.business_id=NEW.business_id AND p.service_id=NEW.service_id AND s.currency='INR';
END;

CREATE TRIGGER finance_walkin_quote AFTER UPDATE OF status ON queue_entries
WHEN NEW.source='walk-in' AND NEW.status='completed' AND OLD.status<>'completed'
BEGIN
  INSERT INTO finance_obligations(business_id,id,branch_id,service_id,staff_id,queue_id,description,customer_name,
    currency,mode,original_minor,required_minor,opened_at,due_minor)
  SELECT NEW.business_id,'w-'||NEW.id,NEW.branch_id,NEW.service_id,NEW.staff_id,NEW.id,s.name,NEW.customer_name,
    s.currency,'pay-at-business',s.price_minor,0,NEW.completed_at,s.price_minor
  FROM finance_service_policy p JOIN operation_services s ON s.business_id=p.business_id AND s.id=p.service_id
  WHERE p.business_id=NEW.business_id AND p.service_id=NEW.service_id AND s.currency='INR';
END;

CREATE TABLE finance_attempts (
  business_id TEXT NOT NULL, id TEXT NOT NULL, obligation_id TEXT NOT NULL,
  method TEXT NOT NULL CHECK(method IN ('cash','upi','bank')),
  destination_version INTEGER, amount_minor INTEGER NOT NULL CHECK(amount_minor BETWEEN 1 AND 100000000),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,id) REFERENCES finance_commands(business_id,id),
  FOREIGN KEY(business_id,obligation_id) REFERENCES finance_obligations(business_id,id),
  FOREIGN KEY(business_id,destination_version) REFERENCES finance_destinations(business_id,version),
  CHECK((method='upi')=(destination_version IS NOT NULL))
) STRICT;
CREATE INDEX finance_attempts_by_obligation ON finance_attempts(business_id,obligation_id,id);
CREATE TABLE finance_evidence (
  business_id TEXT NOT NULL, id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  reference TEXT NOT NULL CHECK(length(reference) BETWEEN 4 AND 64),
  source TEXT NOT NULL CHECK(source IN ('customer-claim','merchant-claim')),
  PRIMARY KEY(business_id,id), UNIQUE(business_id,attempt_id),
  FOREIGN KEY(business_id,id) REFERENCES finance_commands(business_id,id),
  FOREIGN KEY(business_id,attempt_id) REFERENCES finance_attempts(business_id,id)
) STRICT;
CREATE TABLE finance_evidence_events (
  business_id TEXT NOT NULL, id TEXT NOT NULL, evidence_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
  state TEXT NOT NULL CHECK(state IN ('under-review','merchant-acknowledged','rejected','disputed')),
  PRIMARY KEY(business_id,id), UNIQUE(business_id,evidence_id,version),
  FOREIGN KEY(business_id,id) REFERENCES finance_commands(business_id,id),
  FOREIGN KEY(business_id,evidence_id) REFERENCES finance_evidence(business_id,id)
) STRICT;

CREATE TABLE finance_claimed_references (
  business_id TEXT NOT NULL, method TEXT NOT NULL, reference TEXT NOT NULL, evidence_id TEXT NOT NULL,
  PRIMARY KEY(business_id,method,reference), UNIQUE(business_id,evidence_id),
  FOREIGN KEY(business_id,evidence_id) REFERENCES finance_evidence(business_id,id)
) STRICT;

CREATE TABLE finance_ledger (
  business_id TEXT NOT NULL, id TEXT NOT NULL, obligation_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('receipt','adjustment','receipt-reversal','refund','refund-reversal')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor BETWEEN -100000000 AND 100000000 AND amount_minor<>0),
  evidence_id TEXT, refund_id TEXT, reverses_id TEXT, posted_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  UNIQUE(business_id,evidence_id), UNIQUE(business_id,reverses_id),
  FOREIGN KEY(business_id,id) REFERENCES finance_commands(business_id,id),
  FOREIGN KEY(business_id,obligation_id) REFERENCES finance_obligations(business_id,id),
  FOREIGN KEY(business_id,evidence_id) REFERENCES finance_evidence(business_id,id),
  FOREIGN KEY(business_id,reverses_id) REFERENCES finance_ledger(business_id,id),
  FOREIGN KEY(business_id,refund_id) REFERENCES finance_refunds(business_id,id),
  CHECK(kind='adjustment' OR amount_minor>0),
  CHECK((kind='receipt')=(evidence_id IS NOT NULL)),
  CHECK((kind IN ('receipt-reversal','refund-reversal'))=(reverses_id IS NOT NULL)),
  CHECK((kind IN ('refund','refund-reversal'))=(refund_id IS NOT NULL))
) STRICT;
CREATE INDEX finance_ledger_window ON finance_ledger(business_id,posted_at);
CREATE INDEX finance_ledger_obligation ON finance_ledger(business_id,obligation_id,posted_at);
CREATE UNIQUE INDEX finance_refund_posting ON finance_ledger(business_id,refund_id,kind) WHERE refund_id IS NOT NULL;

CREATE TABLE finance_refunds (
  business_id TEXT NOT NULL, id TEXT NOT NULL, obligation_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor BETWEEN 1 AND 100000000),
  state TEXT NOT NULL DEFAULT 'requested' CHECK(state IN
    ('requested','under-review','approved','rejected','external-pending','merchant-recorded','reversed')),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,id) REFERENCES finance_commands(business_id,id),
  FOREIGN KEY(business_id,obligation_id) REFERENCES finance_obligations(business_id,id)
) STRICT;
CREATE INDEX finance_refunds_obligation ON finance_refunds(business_id,obligation_id,state);
CREATE TABLE finance_refund_events (
  business_id TEXT NOT NULL, id TEXT NOT NULL, refund_id TEXT NOT NULL, prior_version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('under-review','approved','rejected','external-pending','merchant-recorded','reversed')),
  reference TEXT CHECK(length(reference) BETWEEN 4 AND 64),
  PRIMARY KEY(business_id,id), UNIQUE(business_id,refund_id,prior_version), UNIQUE(business_id,reference),
  FOREIGN KEY(business_id,id) REFERENCES finance_commands(business_id,id),
  FOREIGN KEY(business_id,refund_id) REFERENCES finance_refunds(business_id,id),
  CHECK((state='merchant-recorded')=(reference IS NOT NULL))
) STRICT;
CREATE TRIGGER finance_refund_reserve BEFORE INSERT ON finance_refunds
WHEN NEW.state<>'requested' OR NEW.version<>0 OR NEW.amount_minor > (
  SELECT o.settled_minor-coalesce((SELECT sum(amount_minor) FROM finance_refunds r
    WHERE r.business_id=o.business_id AND r.obligation_id=o.id
      AND r.state IN ('requested','under-review','approved','external-pending')),0)
  FROM finance_obligations o WHERE o.business_id=NEW.business_id AND o.id=NEW.obligation_id)
BEGIN SELECT RAISE(ABORT,'finance_refund_bound'); END;

CREATE TRIGGER finance_refund_transition BEFORE INSERT ON finance_refund_events
WHEN NOT EXISTS (SELECT 1 FROM finance_refunds r WHERE r.business_id=NEW.business_id AND r.id=NEW.refund_id
  AND r.version=NEW.prior_version AND (
    (r.state='requested' AND NEW.state IN ('under-review','rejected')) OR
    (r.state='under-review' AND NEW.state IN ('approved','rejected')) OR
    (r.state='approved' AND NEW.state IN ('external-pending','rejected')) OR
    (r.state='external-pending' AND NEW.state IN ('merchant-recorded','rejected')) OR
    (r.state='merchant-recorded' AND NEW.state='reversed')))
BEGIN SELECT RAISE(ABORT,'finance_transition'); END;

CREATE TRIGGER finance_refund_apply AFTER INSERT ON finance_refund_events
BEGIN
  UPDATE finance_refunds SET state=NEW.state,version=version+1 WHERE business_id=NEW.business_id AND id=NEW.refund_id;
  INSERT INTO finance_ledger(business_id,id,obligation_id,kind,amount_minor,refund_id,reverses_id,posted_at)
    SELECT r.business_id,NEW.id,r.obligation_id,
      CASE WHEN NEW.state='reversed' THEN 'refund-reversal' ELSE 'refund' END,r.amount_minor,r.id,
      CASE WHEN NEW.state='reversed' THEN
        (SELECT l.id FROM finance_ledger l WHERE l.business_id=r.business_id AND l.refund_id=r.id AND l.kind='refund') END,c.at
    FROM finance_refunds r JOIN finance_commands c ON c.business_id=r.business_id AND c.id=NEW.id
    WHERE r.business_id=NEW.business_id AND r.id=NEW.refund_id AND NEW.state IN ('merchant-recorded','reversed');
END;

CREATE TRIGGER finance_evidence_transition BEFORE INSERT ON finance_evidence_events
WHEN NEW.version <> (SELECT coalesce(max(version),0)+1 FROM finance_evidence_events
  WHERE business_id=NEW.business_id AND evidence_id=NEW.evidence_id)
  OR NOT (
    (NEW.version=1 AND NEW.state IN ('under-review','merchant-acknowledged','rejected')) OR
    (NEW.state IN ('merchant-acknowledged','rejected') AND 'under-review'=(SELECT state FROM finance_evidence_events
       WHERE business_id=NEW.business_id AND evidence_id=NEW.evidence_id AND version=NEW.version-1)) OR
    (NEW.state='disputed' AND 'merchant-acknowledged'=(SELECT state FROM finance_evidence_events
       WHERE business_id=NEW.business_id AND evidence_id=NEW.evidence_id AND version=NEW.version-1)))
BEGIN SELECT RAISE(ABORT,'finance_transition'); END;

CREATE TRIGGER finance_acknowledge AFTER INSERT ON finance_evidence_events WHEN NEW.state='merchant-acknowledged'
BEGIN
  INSERT INTO finance_claimed_references
    SELECT e.business_id,a.method,e.reference,e.id FROM finance_evidence e
    JOIN finance_attempts a ON a.business_id=e.business_id AND a.id=e.attempt_id
    WHERE e.business_id=NEW.business_id AND e.id=NEW.evidence_id;
  INSERT INTO finance_ledger(business_id,id,obligation_id,kind,amount_minor,evidence_id,posted_at)
    SELECT a.business_id,NEW.id,a.obligation_id,'receipt',a.amount_minor,e.id,c.at FROM finance_evidence e
    JOIN finance_attempts a ON a.business_id=e.business_id AND a.id=e.attempt_id
    JOIN finance_commands c ON c.business_id=e.business_id AND c.id=NEW.id
    WHERE e.business_id=NEW.business_id AND e.id=NEW.evidence_id;
END;

CREATE TRIGGER finance_reversal_validate BEFORE INSERT ON finance_ledger
WHEN NEW.reverses_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM finance_ledger l
  WHERE l.business_id=NEW.business_id AND l.id=NEW.reverses_id AND l.obligation_id=NEW.obligation_id
    AND l.amount_minor=NEW.amount_minor AND (NEW.kind='receipt-reversal' AND l.kind='receipt'
      OR NEW.kind='refund-reversal' AND l.kind='refund' AND l.refund_id=NEW.refund_id))
BEGIN SELECT RAISE(ABORT,'finance_invalid_reversal'); END;

CREATE TRIGGER finance_ledger_apply AFTER INSERT ON finance_ledger
BEGIN
  UPDATE finance_obligations SET
    due_minor=due_minor+CASE NEW.kind WHEN 'adjustment' THEN NEW.amount_minor WHEN 'refund' THEN -NEW.amount_minor
      WHEN 'refund-reversal' THEN NEW.amount_minor ELSE 0 END,
    settled_minor=settled_minor+CASE NEW.kind WHEN 'receipt' THEN NEW.amount_minor WHEN 'refund-reversal' THEN NEW.amount_minor
      WHEN 'adjustment' THEN 0 ELSE -NEW.amount_minor END,
    refunded_minor=refunded_minor+CASE NEW.kind WHEN 'refund' THEN NEW.amount_minor
      WHEN 'refund-reversal' THEN -NEW.amount_minor ELSE 0 END
  WHERE business_id=NEW.business_id AND id=NEW.obligation_id;
  SELECT RAISE(ABORT,'finance_refund_bound') WHERE NEW.kind='receipt-reversal' AND EXISTS (
    SELECT 1 FROM finance_obligations o WHERE o.business_id=NEW.business_id AND o.id=NEW.obligation_id
      AND o.settled_minor<(SELECT coalesce(sum(r.amount_minor),0) FROM finance_refunds r
        WHERE r.business_id=o.business_id AND r.obligation_id=o.id
          AND r.state IN ('requested','under-review','approved','external-pending')));
END;

UPDATE foundation_config SET value='20', version=20 WHERE key='schema_version';

CREATE TRIGGER finance_destinations_no_update BEFORE UPDATE ON finance_destinations
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_destinations_no_delete BEFORE DELETE ON finance_destinations
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_attempts_no_update BEFORE UPDATE ON finance_attempts
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_attempts_no_delete BEFORE DELETE ON finance_attempts
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_evidence_no_update BEFORE UPDATE ON finance_evidence
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_evidence_no_delete BEFORE DELETE ON finance_evidence
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_evidence_events_no_update BEFORE UPDATE ON finance_evidence_events
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_evidence_events_no_delete BEFORE DELETE ON finance_evidence_events
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_claimed_references_no_update BEFORE UPDATE ON finance_claimed_references
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_claimed_references_no_delete BEFORE DELETE ON finance_claimed_references
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_ledger_no_update BEFORE UPDATE ON finance_ledger
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_ledger_no_delete BEFORE DELETE ON finance_ledger
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_refund_events_no_update BEFORE UPDATE ON finance_refund_events
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_refund_events_no_delete BEFORE DELETE ON finance_refund_events
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;

CREATE TRIGGER finance_attempt_scope BEFORE INSERT ON finance_attempts
WHEN NEW.amount_minor > (SELECT due_minor-settled_minor FROM finance_obligations
    WHERE business_id=NEW.business_id AND id=NEW.obligation_id)
  OR (SELECT count(*) FROM finance_attempts WHERE business_id=NEW.business_id AND obligation_id=NEW.obligation_id)>=32
  OR (NEW.method='upi' AND NOT EXISTS(SELECT 1 FROM finance_destinations d WHERE d.business_id=NEW.business_id
    AND d.version=NEW.destination_version AND d.address<>'' AND d.version=(
      SELECT max(version) FROM finance_destinations WHERE business_id=NEW.business_id)))
BEGIN SELECT RAISE(ABORT,'finance_attempt_bound'); END;

CREATE TRIGGER finance_release_cancelled_balance AFTER UPDATE OF status ON appointments
WHEN OLD.status NOT IN ('cancelled','no-show') AND NEW.status IN ('cancelled','no-show')
BEGIN
  INSERT INTO finance_commands(business_id,id,principal,request_key,fingerprint,action,target,reason,at)
    SELECT o.business_id,'cancel-'||o.id,'system',o.id,'release-unpaid','release-unpaid',o.id,
      'Release unsettled amount under the no-penalty cancellation policy',CAST(unixepoch('subsec')*1000 AS INTEGER)
    FROM finance_obligations o WHERE o.business_id=NEW.business_id AND o.appointment_id=NEW.id AND o.due_minor>o.settled_minor;
  INSERT INTO finance_ledger(business_id,id,obligation_id,kind,amount_minor,posted_at)
    SELECT o.business_id,c.id,o.id,'adjustment',o.settled_minor-o.due_minor,c.at
    FROM finance_obligations o JOIN finance_commands c ON c.business_id=o.business_id AND c.id='cancel-'||o.id
    WHERE o.business_id=NEW.business_id AND o.appointment_id=NEW.id AND o.due_minor>o.settled_minor;
END;
CREATE TRIGGER finance_revoke_previous_membership_authority AFTER UPDATE OF role_id,status,authority_since ON memberships
WHEN OLD.role_id IS NOT NEW.role_id OR OLD.status<>NEW.status OR OLD.authority_since<>NEW.authority_since
BEGIN
  DELETE FROM finance_grants WHERE business_id=OLD.business_id AND user_id=OLD.user_id;
END;

CREATE TRIGGER finance_revoke_branch_cash AFTER DELETE ON branch_grants WHEN OLD.role_id='receptionist'
BEGIN
  DELETE FROM finance_grants WHERE business_id=OLD.business_id AND user_id=OLD.user_id AND branch_id=OLD.branch_id
    AND capability='payment.cash';
END;
