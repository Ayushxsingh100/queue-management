INSERT OR IGNORE INTO businesses VALUES ('alpha'), ('beta');
INSERT OR IGNORE INTO branches VALUES ('alpha', 'north'), ('beta', 'south');
INSERT OR IGNORE INTO staff VALUES ('alpha', 'north', 'staff-one'), ('beta', 'south', 'staff-one');
INSERT OR IGNORE INTO lanes (tenant_id, branch_id, id) VALUES ('alpha', 'north', 'general'), ('beta', 'south', 'general');
