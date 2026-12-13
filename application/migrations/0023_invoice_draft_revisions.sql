CREATE TABLE finance_invoice_draft_revisions(
  business_id TEXT NOT NULL, obligation_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 10000),
  command_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('draft','cancelled')),
  document TEXT NOT NULL CHECK(json_valid(document) AND length(document)<=5000),
  subtotal_minor INTEGER NOT NULL CHECK(subtotal_minor BETWEEN 0 AND 100000000),
  discount_minor INTEGER NOT NULL CHECK(discount_minor BETWEEN 0 AND subtotal_minor),
  tax_bps INTEGER NOT NULL CHECK(tax_bps BETWEEN 0 AND 10000),
  tax_minor INTEGER NOT NULL CHECK(tax_minor=((subtotal_minor-discount_minor)*tax_bps+5000)/10000),
  total_minor INTEGER NOT NULL CHECK(total_minor=subtotal_minor-discount_minor+tax_minor AND total_minor<=100000000),
  at INTEGER NOT NULL,
  PRIMARY KEY(business_id,obligation_id,version), UNIQUE(business_id,command_id),
  FOREIGN KEY(business_id,obligation_id) REFERENCES finance_obligations(business_id,id),
  FOREIGN KEY(business_id,command_id) REFERENCES finance_commands(business_id,id)
) STRICT;
INSERT INTO finance_invoice_draft_revisions
SELECT business_id,obligation_id,1,command_id,'draft',document,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,at
FROM finance_invoices WHERE stage='draft';

CREATE TRIGGER finance_revision_guard BEFORE INSERT ON finance_invoice_draft_revisions
WHEN NEW.version<>1+coalesce((SELECT max(version) FROM finance_invoice_draft_revisions
   WHERE business_id=NEW.business_id AND obligation_id=NEW.obligation_id),0)
  OR EXISTS(SELECT 1 FROM finance_invoices WHERE business_id=NEW.business_id AND obligation_id=NEW.obligation_id AND stage='issued')
  OR (NEW.state='cancelled' AND NOT EXISTS(SELECT 1 FROM finance_invoice_draft_revisions
    WHERE business_id=NEW.business_id AND obligation_id=NEW.obligation_id AND version=NEW.version-1 AND state='draft'))
BEGIN SELECT RAISE(ABORT,'finance_transition'); END;
CREATE TRIGGER finance_revision_no_update BEFORE UPDATE ON finance_invoice_draft_revisions
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_revision_no_delete BEFORE DELETE ON finance_invoice_draft_revisions
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;

-- Preserve existing draft rows and accommodate earlier direct SQL fixtures.
CREATE TRIGGER finance_legacy_draft_to_revision AFTER INSERT ON finance_invoices WHEN NEW.stage='draft'
BEGIN
  INSERT INTO finance_invoice_draft_revisions
  VALUES(NEW.business_id,NEW.obligation_id,1,NEW.command_id,'draft',NEW.document,NEW.subtotal_minor,NEW.discount_minor,
    NEW.tax_bps,NEW.tax_minor,NEW.total_minor,NEW.at);
END;

DROP TRIGGER finance_invoice_issue_scope;
CREATE TRIGGER finance_invoice_issue_scope BEFORE INSERT ON finance_invoices
WHEN NEW.stage='issued' AND NOT EXISTS(
  SELECT 1 FROM finance_invoice_draft_revisions d JOIN finance_obligations o ON o.business_id=d.business_id AND o.id=d.obligation_id
  WHERE d.business_id=NEW.business_id AND d.obligation_id=NEW.obligation_id AND d.state='draft'
    AND d.version=(SELECT max(r.version) FROM finance_invoice_draft_revisions r WHERE r.business_id=d.business_id AND r.obligation_id=d.obligation_id)
    AND d.document=NEW.document AND d.subtotal_minor=NEW.subtotal_minor AND d.discount_minor=NEW.discount_minor
    AND d.tax_bps=NEW.tax_bps AND d.tax_minor=NEW.tax_minor AND d.total_minor=NEW.total_minor AND o.due_minor=d.total_minor)
BEGIN SELECT RAISE(ABORT,'finance_invalid_target'); END;

UPDATE foundation_config SET value='23',version=23 WHERE key='schema_version';
