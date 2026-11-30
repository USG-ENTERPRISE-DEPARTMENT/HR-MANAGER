-- staffmedical / dependentmedical: add document_id (DMS ID of the claim's scanned/uploaded document).
-- See 20261127_medical_document_id.postgres.sql — a new column because document_ref is the GL reference.
-- MySQL has no ADD COLUMN IF NOT EXISTS; running this twice fails with "Duplicate column name", which
-- changes nothing.

ALTER TABLE staffmedical     ADD COLUMN document_id VARCHAR(100) NULL;
ALTER TABLE dependentmedical ADD COLUMN document_id VARCHAR(100) NULL;
