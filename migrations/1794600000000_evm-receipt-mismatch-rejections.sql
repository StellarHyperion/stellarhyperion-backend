-- Up Migration

-- Receipt-backed ingestion can reject a log whose canonical receipt is reverted, removed or
-- mismatched without treating the whole range as a provider contradiction.
ALTER TABLE ingestion_rejection
  DROP CONSTRAINT IF EXISTS ingestion_rejection_error_class_check;
ALTER TABLE ingestion_rejection
  ADD CONSTRAINT ingestion_rejection_error_class_check
  CHECK (
    error_class IN (
      'decode_error',
      'unknown_event',
      'unsupported_payload',
      'ordering_conflict',
      'receipt_mismatch'
    )
  );

-- Down Migration

UPDATE ingestion_rejection SET error_class = 'unsupported_payload' WHERE error_class = 'receipt_mismatch';
ALTER TABLE ingestion_rejection
  DROP CONSTRAINT IF EXISTS ingestion_rejection_error_class_check;
ALTER TABLE ingestion_rejection
  ADD CONSTRAINT ingestion_rejection_error_class_check
  CHECK (
    error_class IN ('decode_error', 'unknown_event', 'unsupported_payload', 'ordering_conflict')
  );
