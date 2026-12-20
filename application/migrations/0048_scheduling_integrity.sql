-- Preserve original migration history. Existing terminal overrides are represented
-- in scheduling_resource_change_events and have no live reservation to maintain.
DELETE FROM scheduling_resource_replacements AS x WHERE EXISTS (
  SELECT 1 FROM appointments a WHERE a.business_id=x.business_id AND a.id=x.appointment_id
    AND a.status IN ('cancelled','completed','no-show')
);

-- Repair v47 records whose live replacement claim was lost. An overlap or
-- unavailable replacement aborts the migration for authorized reconciliation.
INSERT INTO scheduling_claims (business_id,appointment_id,resource_id,occupied_from,occupied_to)
SELECT x.business_id,x.appointment_id,x.replacement_id,a.occupied_from,a.occupied_to
FROM scheduling_resource_replacements x JOIN appointments a ON a.business_id=x.business_id AND a.id=x.appointment_id
WHERE NOT EXISTS (
  SELECT 1 FROM scheduling_claims c WHERE c.business_id=x.business_id AND c.appointment_id=x.appointment_id
    AND c.resource_id=x.replacement_id
);

CREATE INDEX scheduling_replacements_by_original
  ON scheduling_resource_replacements(business_id,original_id,appointment_id);

DROP TRIGGER scheduling_requirement_insert;
CREATE TRIGGER scheduling_requirement_insert AFTER INSERT ON scheduling_requirements
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_configuration') WHERE NOT EXISTS (
    SELECT 1 FROM scheduling_branch_settings WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id
  ) OR NOT EXISTS (
    SELECT 1 FROM operation_service_branches WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND service_id=NEW.service_id
  ) OR NOT EXISTS (
    SELECT 1 FROM scheduling_resources WHERE business_id=NEW.business_id AND id=NEW.resource_id AND active=1
  ) OR (
    SELECT count(*) FROM scheduling_requirements WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND service_id=NEW.service_id
  )>4;

  SELECT RAISE(ABORT,'appointment_resource_reconciliation_limit') WHERE (
    SELECT count(*) FROM (
      SELECT 1 FROM appointments a WHERE a.business_id=NEW.business_id AND a.branch_id=NEW.branch_id AND a.service_id=NEW.service_id
        AND a.status IN ('pending','confirmed','checked-in','waiting','serving') AND a.occupied_to>unixepoch('subsec')*1000 LIMIT 65
    )
  )>64;

  INSERT INTO scheduling_claims
    SELECT business_id,id,NEW.resource_id,occupied_from,occupied_to FROM appointments
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND service_id=NEW.service_id
      AND status IN ('pending','confirmed','checked-in','waiting','serving') AND occupied_to>unixepoch('subsec')*1000
    AND NOT EXISTS (
      SELECT 1 FROM scheduling_resource_replacements x WHERE x.business_id=appointments.business_id
        AND x.appointment_id=appointments.id AND x.original_id=NEW.resource_id
    );
END;

DROP TRIGGER scheduling_requirement_remove;
CREATE TRIGGER scheduling_requirement_remove BEFORE DELETE ON scheduling_requirements
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_in_use') WHERE EXISTS (
    SELECT 1 FROM scheduling_claims c JOIN appointments a ON a.business_id=c.business_id AND a.id=c.appointment_id
    WHERE c.business_id=OLD.business_id AND c.resource_id=OLD.resource_id AND a.branch_id=OLD.branch_id
      AND a.service_id=OLD.service_id AND c.occupied_to>unixepoch('subsec')*1000
  ) OR EXISTS (
    SELECT 1 FROM scheduling_resource_replacements x
    JOIN appointments a ON a.business_id=x.business_id AND a.id=x.appointment_id
    WHERE x.business_id=OLD.business_id AND x.original_id=OLD.resource_id AND a.branch_id=OLD.branch_id
      AND a.service_id=OLD.service_id
  );
END;

DROP TRIGGER scheduling_resource_retirement;
CREATE TRIGGER scheduling_resource_retirement BEFORE UPDATE OF active ON scheduling_resources WHEN NEW.active=0
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_in_use') WHERE EXISTS (
    SELECT 1 FROM scheduling_requirements r WHERE r.business_id=OLD.business_id AND r.resource_id=OLD.id
  ) OR EXISTS (
    SELECT 1 FROM scheduling_claims c WHERE c.business_id=OLD.business_id AND c.resource_id=OLD.id
  );
END;

CREATE TRIGGER scheduling_resource_branch_remove BEFORE DELETE ON scheduling_resource_branches
WHEN EXISTS (
  SELECT 1 FROM scheduling_claims c JOIN appointments a ON a.business_id=c.business_id AND a.id=c.appointment_id
    WHERE c.business_id=OLD.business_id AND c.resource_id=OLD.resource_id AND a.branch_id=OLD.branch_id
)
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_in_use');
END;

DROP TRIGGER scheduling_appointment_move;
CREATE TRIGGER scheduling_appointment_move AFTER UPDATE OF branch_id,service_id,occupied_from,occupied_to ON appointments
WHEN NEW.branch_id<>OLD.branch_id OR NEW.service_id<>OLD.service_id
  OR NEW.occupied_from<>OLD.occupied_from OR NEW.occupied_to<>OLD.occupied_to
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_reconciliation_required')
    WHERE (NEW.branch_id<>OLD.branch_id OR NEW.service_id<>OLD.service_id)
      AND EXISTS (SELECT 1 FROM scheduling_resource_replacements
        WHERE business_id=OLD.business_id AND appointment_id=OLD.id);
  DELETE FROM scheduling_claims WHERE business_id=OLD.business_id AND appointment_id=OLD.id;
  INSERT INTO scheduling_claims
    SELECT NEW.business_id,NEW.id,r.resource_id,NEW.occupied_from,NEW.occupied_to
    FROM scheduling_requirements r
    WHERE r.business_id=NEW.business_id AND r.branch_id=NEW.branch_id AND r.service_id=NEW.service_id
      AND NOT EXISTS (SELECT 1 FROM scheduling_resource_replacements x WHERE x.business_id=r.business_id
        AND x.appointment_id=NEW.id AND x.original_id=r.resource_id)
    UNION ALL
    SELECT NEW.business_id,NEW.id,x.replacement_id,NEW.occupied_from,NEW.occupied_to
    FROM scheduling_resource_replacements x WHERE x.business_id=NEW.business_id AND x.appointment_id=NEW.id;
END;

DROP TRIGGER scheduling_appointment_release;
CREATE TRIGGER scheduling_appointment_release AFTER UPDATE OF status ON appointments
WHEN NEW.status IN ('cancelled','completed','no-show') AND OLD.status<>NEW.status
BEGIN
  DELETE FROM scheduling_claims WHERE business_id=OLD.business_id AND appointment_id=OLD.id;
  DELETE FROM scheduling_resource_replacements WHERE business_id=OLD.business_id AND appointment_id=OLD.id;
END;

-- Legacy rows may carry an unverified display name. Keep them as historical
-- evidence and verify a beneficiary only for bookings made under this schema.
ALTER TABLE scheduling_dependent_bookings ADD COLUMN beneficiary_id TEXT;

DROP TRIGGER scheduling_dependent_appointment;
CREATE TRIGGER scheduling_dependent_appointment BEFORE INSERT ON scheduling_dependent_bookings
BEGIN
  SELECT RAISE(ABORT,'appointment_delegation_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM scheduling_dependent_grants g
    JOIN appointments a ON a.business_id=g.business_id AND a.branch_id=g.branch_id
    JOIN crm_customers c ON c.business_id=g.business_id AND c.id=g.beneficiary_id
    JOIN memberships m ON m.business_id=g.business_id AND m.user_id=g.actor_id
    WHERE g.business_id=NEW.business_id AND g.id=NEW.grant_id AND a.id=NEW.appointment_id
      AND g.actor_id=NEW.actor_id AND g.action='book' AND g.revoked_at IS NULL
      AND g.expires_at>unixepoch('subsec')*1000 AND c.archived=0 AND m.status='active'
      AND NEW.beneficiary_id=c.id AND a.customer_name=c.name AND a.contact=''
      AND NOT EXISTS (SELECT 1 FROM crm_active_merges x WHERE x.business_id=c.business_id AND x.source_id=c.id)
  );
END;

CREATE TRIGGER scheduling_dependent_link AFTER INSERT ON scheduling_dependent_bookings
BEGIN
  INSERT INTO crm_visit_links(business_id,kind,visit_id,customer_id,appointment_id,entry_id,linked_at)
    VALUES(NEW.business_id,'appointment',NEW.appointment_id,NEW.beneficiary_id,NEW.appointment_id,NULL,
      CAST(unixepoch('subsec')*1000 AS INTEGER));
END;

CREATE TRIGGER scheduling_dependent_identity_update BEFORE UPDATE OF customer_name,contact,branch_id ON appointments
WHEN (NEW.customer_name<>OLD.customer_name OR NEW.contact<>OLD.contact OR NEW.branch_id<>OLD.branch_id)
  AND EXISTS (SELECT 1 FROM scheduling_dependent_bookings d
    WHERE d.business_id=OLD.business_id AND d.appointment_id=OLD.id AND d.beneficiary_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT,'appointment_delegation_unavailable');
END;

CREATE TRIGGER scheduling_dependent_link_remove BEFORE DELETE ON crm_visit_links
WHEN OLD.kind='appointment' AND EXISTS (SELECT 1 FROM scheduling_dependent_bookings d
  WHERE d.business_id=OLD.business_id AND d.appointment_id=OLD.appointment_id AND d.beneficiary_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT,'appointment_delegation_unavailable');
END;

CREATE TRIGGER scheduling_dependent_link_change BEFORE UPDATE ON crm_visit_links
WHEN OLD.kind='appointment' AND EXISTS (SELECT 1 FROM scheduling_dependent_bookings d
  WHERE d.business_id=OLD.business_id AND d.appointment_id=OLD.appointment_id AND d.beneficiary_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT,'appointment_delegation_unavailable');
END;

CREATE TRIGGER scheduling_group_finance_boundary BEFORE INSERT ON scheduling_groups
WHEN NOT EXISTS (SELECT 1 FROM appointments a JOIN operation_services s
  ON s.business_id=a.business_id AND s.id=a.service_id
  WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id AND s.price_minor=0)
  OR EXISTS (SELECT 1 FROM finance_obligations f WHERE f.business_id=NEW.business_id AND f.id='a-'||NEW.appointment_id)
BEGIN
  SELECT RAISE(ABORT,'appointment_group_finance_boundary');
END;

UPDATE foundation_config SET value='48',version=48 WHERE key='schema_version';
