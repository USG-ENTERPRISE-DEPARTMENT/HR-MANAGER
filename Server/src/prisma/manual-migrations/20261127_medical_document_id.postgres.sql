-- staffmedical / dependentmedical: add document_id, the ID of the claim's supporting document in the
-- DMS, generated when the document is scanned or uploaded.
--
-- Deliberately a NEW column: document_ref already exists on both tables and holds the GL posting
-- reference (set on approval), so it cannot double as the document's ID.
--
-- Nullable, no default — existing claims simply have no document ID. Idempotent (ADD COLUMN IF NOT
-- EXISTS), so re-running is a no-op.

BEGIN;

ALTER TABLE staffmedical     ADD COLUMN IF NOT EXISTS document_id VARCHAR(100);
ALTER TABLE dependentmedical ADD COLUMN IF NOT EXISTS document_id VARCHAR(100);

COMMIT;
