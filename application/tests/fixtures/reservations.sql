CREATE TABLE reservable_resources (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  id TEXT NOT NULL,
  PRIMARY KEY (business_id, id)
) STRICT;

CREATE TABLE resource_branches (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  PRIMARY KEY (business_id, branch_id, resource_id),
  FOREIGN KEY (business_id, branch_id) REFERENCES branches(business_id, id),
  FOREIGN KEY (business_id, resource_id) REFERENCES reservable_resources(business_id, id)
) STRICT;

CREATE TABLE reservations (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  state TEXT NOT NULL CHECK (state IN ('draft', 'held', 'booked', 'cancelled')),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, branch_id, resource_id) REFERENCES resource_branches(business_id, branch_id, resource_id)
) STRICT;

CREATE INDEX reservation_active_window ON reservations (business_id, resource_id, ends_at, starts_at)
WHERE state IN ('held', 'booked');

CREATE TRIGGER reservation_insert_no_overlap BEFORE INSERT ON reservations
WHEN NEW.state IN ('held','booked') AND EXISTS (
  SELECT 1 FROM reservations r
  WHERE r.business_id = NEW.business_id AND r.resource_id = NEW.resource_id
    AND r.state IN ('held','booked') AND r.starts_at < NEW.ends_at AND NEW.starts_at < r.ends_at
)
BEGIN
  SELECT RAISE(ABORT, 'reservation_overlap');
END;

CREATE TRIGGER reservation_update_no_overlap BEFORE UPDATE ON reservations
BEGIN
  SELECT RAISE(ABORT, 'reservation_identity_immutable')
    WHERE NEW.business_id <> OLD.business_id OR NEW.id <> OLD.id;
  SELECT RAISE(ABORT, 'reservation_overlap')
    WHERE NEW.state IN ('held','booked') AND EXISTS (
      SELECT 1 FROM reservations r
      WHERE r.business_id = NEW.business_id AND r.resource_id = NEW.resource_id AND r.id <> OLD.id
        AND r.state IN ('held','booked') AND r.starts_at < NEW.ends_at AND NEW.starts_at < r.ends_at
    );
END;
