-- Reverses migration 0013 so that the previous release can read the El Capitan mappings again. Stop every role and every
-- mapping command first. Only the setting's name changes back. Later settings, credentials and all runs are kept.
-- The previous release reads the number as one total for the whole mapping. See docs/tenant_mappings.md.
DO $$
DECLARE
  -- The journal timestamp of 0013_subscription_concurrency, which identifies it in the migration ledger.
  migration_timestamp CONSTANT bigint := 1798490114654;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('agenticverse.tenant_mappings:el_capitan', 0));
  LOCK TABLE tenant_mappings IN SHARE ROW EXCLUSIVE MODE;

  IF (SELECT max(created_at) FROM drizzle.__drizzle_migrations) IS DISTINCT FROM migration_timestamp THEN
    RAISE EXCEPTION 'Nothing was changed. Migration 0013_subscription_concurrency is not the latest applied migration.';
  END IF;

  -- A row that has both names is malformed. It keeps its content and stays unreadable.
  UPDATE tenant_mappings
  SET configuration = (configuration - 'concurrency_per_subscription')
      || jsonb_build_object('concurrency', configuration -> 'concurrency_per_subscription'),
    revision = revision + 1,
    updated_at = now()
  WHERE target_product = 'el_capitan'
    AND configuration ? 'concurrency_per_subscription'
    AND NOT configuration ? 'concurrency';

  -- Without this row a later upgrade applies the migration again.
  DELETE FROM drizzle.__drizzle_migrations WHERE created_at = migration_timestamp;
END $$;
