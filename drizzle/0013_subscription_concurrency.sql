-- El Capitan SDK 0.4.0 gives every subscribed definition its own execution slots, so the stored setting changes its name.
-- The number is kept. A mapping with a session definition therefore uses twice as many slots as before.
-- docs/tenant_mappings.md describes the preflight, the rollout and the rollback.
DO $$
DECLARE
  -- Fixed here on purpose. The migration must not change when the application limit does.
  max_execution_slots CONSTANT integer := 32;
  malformed_ids text;
  slot_report text;
  execution_slots numeric;
  convertible_ids uuid[];
BEGIN
  -- The operator commands take the same lock. The table lock also stops a disable, which does not.
  PERFORM pg_advisory_xact_lock(hashtextextended('agenticverse.tenant_mappings:el_capitan', 0));
  LOCK TABLE "tenant_mappings" IN SHARE ROW EXCLUSIVE MODE;

  WITH fields AS (
    SELECT id, status, configuration,
      CASE WHEN configuration ? 'concurrency' THEN 'concurrency' ELSE 'concurrency_per_subscription' END AS field
    FROM "tenant_mappings"
    WHERE target_product = 'el_capitan'
  ), subscribed AS (
    -- Null when the configuration is malformed, including when it has both names.
    SELECT id, status, configuration, field,
      CASE
        WHEN configuration - ARRAY['endpoint', 'definition_version_id', 'content_hash', 'session_definition', field] = '{}'
          AND configuration @? 'strict $.endpoint ? (@.type() == "string")'
          AND configuration @? 'strict $.definition_version_id ? (@ like_regex "^[A-Za-z0-9_-]{1,128}$")'
          AND configuration @? 'strict $.content_hash ? (@ like_regex "^[a-f0-9]{64}$")'
          AND jsonb_build_object('value', configuration -> field) @? 'strict $.value ? (@ >= 1 && @ <= 8 && @.floor() == @)'
        THEN CASE
          WHEN NOT configuration ? 'session_definition' THEN 1
          WHEN jsonb_typeof(configuration -> 'session_definition') <> 'object' THEN NULL
          WHEN (configuration -> 'session_definition')
              - ARRAY['definition_version_id', 'content_hash', 'suspension_timeout_ms'] = '{}'
            AND configuration @? 'strict $.session_definition.definition_version_id ? (@ like_regex "^[A-Za-z0-9_-]{1,128}$")'
            AND configuration @? 'strict $.session_definition.content_hash ? (@ like_regex "^[a-f0-9]{64}$")'
            AND (NOT configuration -> 'session_definition' ? 'suspension_timeout_ms' OR configuration @?
              'strict $.session_definition.suspension_timeout_ms ? (@ >= 1 && @ <= 9223372036854 && @.floor() == @)')
          THEN 2
        END
      END AS subscription_count
    FROM fields
  ), counted AS (
    SELECT id, status, field, subscription_count,
      CASE WHEN subscription_count IS NOT NULL
        THEN subscription_count * (configuration ->> field)::numeric END AS slots
    FROM subscribed
  )
  SELECT
    string_agg(id::text, ', ' ORDER BY id) FILTER (WHERE status = 'active' AND slots IS NULL),
    string_agg(id || ' (' || trunc(slots) || ')', ', ' ORDER BY id) FILTER (WHERE status = 'active'),
    coalesce(sum(slots) FILTER (WHERE status = 'active'), 0),
    array_agg(id) FILTER (WHERE slots IS NOT NULL AND field = 'concurrency')
  INTO malformed_ids, slot_report, execution_slots, convertible_ids
  FROM counted;

  IF malformed_ids IS NOT NULL THEN
    RAISE EXCEPTION 'Nothing was migrated. These active El Capitan mappings have a malformed configuration: %. Disable them with the previous release, then migrate again.', malformed_ids;
  END IF;
  IF execution_slots > max_execution_slots THEN
    RAISE EXCEPTION 'Nothing was migrated. Active El Capitan mappings would use % execution slots and the limit is %. Lower their concurrency or disable some with the previous release, then migrate again. Slots by mapping: %', trunc(execution_slots), max_execution_slots, slot_report;
  END IF;

  -- A malformed disabled mapping keeps its content, so it stays visible as unreadable.
  UPDATE "tenant_mappings"
  SET configuration = (configuration - 'concurrency')
      || jsonb_build_object('concurrency_per_subscription', configuration -> 'concurrency'),
    revision = revision + 1,
    updated_at = now()
  WHERE id = ANY (convertible_ids);
END $$;
