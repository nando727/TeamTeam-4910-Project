-- usability: a deleted account keeps its row, so the audit log and sales history stay whole
-- Safe to rerun: MODIFY to the same definition changes nothing
ALTER TABLE users MODIFY COLUMN status ENUM('active', 'disabled', 'revoked', 'deleted') NOT NULL DEFAULT 'active';
