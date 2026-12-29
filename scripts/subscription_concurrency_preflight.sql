-- Read-only check before migration 0013. Run it against a database that still has the previous release.
-- It prints each El Capitan mapping with the execution slots it uses now and after the upgrade, then the total of the
-- active ones. It prints no credentials. See docs/tenant_mappings.md.
WITH fields AS (
  SELECT id, status, configuration,
    CASE WHEN configuration ? 'concurrency' THEN 'concurrency' ELSE 'concurrency_per_subscription' END AS field,
    -- Scheme, host and port of an endpoint in plain ASCII without user, query or fragment. Null for anything else.
    regexp_match((configuration ->> 'endpoint') COLLATE "C",
      '^(https?)://([a-z0-9._-]+|\[[0-9a-f:.]+\])(?::(\d{1,5})?)?(?:/[!"$->@-[\]-~]*)?$', 'i') AS url
  FROM tenant_mappings
  WHERE target_product = 'el_capitan'
), subscribed AS (
  SELECT id, status, configuration, field,
    CASE
      WHEN configuration - ARRAY['endpoint', 'definition_version_id', 'content_hash', 'session_definition', field] = '{}'
        AND configuration @? 'strict $.endpoint ? (@.type() == "string")'
        AND length(configuration ->> 'endpoint') <= 2048
        AND (lower(url[1]) = 'https' OR lower(url[2]) IN ('localhost', '127.0.0.1', '[::1]'))
        AND coalesce(url[3], '0')::integer <= 65535
        AND CASE
          WHEN url[2] LIKE '[%' THEN url[2] LIKE '%:%' AND pg_input_is_valid(btrim(url[2], '[]'), 'inet')
          -- URL parsers read a host that ends in a number as an IPv4 address.
          WHEN url[2] ~* '(^|\.)(\d+|0x[0-9a-f]*)\.?$'
            THEN url[2] ~ '^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(?!$)|$)){4}$'
          ELSE TRUE
        END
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
  SELECT id, status, subscription_count,
    CASE WHEN subscription_count IS NOT NULL THEN trunc((configuration ->> field)::numeric) END AS concurrency
  FROM subscribed
)
SELECT id::text AS mapping_id, status, concurrency, subscription_count AS subscriptions,
  concurrency AS slots_now, concurrency * subscription_count AS slots_after,
  CASE
    WHEN concurrency IS NULL AND status = 'active' THEN 'blocks the migration: malformed configuration'
    WHEN concurrency IS NULL THEN 'left unchanged: malformed configuration'
    WHEN subscription_count > 1 THEN 'slots double'
    ELSE 'slots unchanged'
  END AS result
FROM counted
UNION ALL
SELECT 'total active', NULL, NULL, NULL, coalesce(sum(concurrency), 0), coalesce(sum(concurrency * subscription_count), 0),
  CASE
    WHEN count(*) > count(concurrency) THEN 'blocked: malformed active mapping'
    WHEN sum(concurrency * subscription_count) > 32 THEN 'blocked: more than 32 slots'
    ELSE 'ready'
  END
FROM counted
WHERE status = 'active'
ORDER BY mapping_id;
