CREATE OR REPLACE FUNCTION public.feltus_execute_app_sql(
    p_app_id UUID,
    p_sql TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, auth
SET row_security = on
AS $$
DECLARE
    v_actor UUID := auth.uid();
    v_tables TEXT[];
    v_scan TEXT := '';
    v_statement TEXT;
    v_character TEXT;
    v_next TEXT;
    v_index INTEGER := 1;
    v_length INTEGER;
    v_closed BOOLEAN;
    v_first_word TEXT;
    v_match TEXT[];
    v_table_name TEXT;
    v_candidate_table TEXT;
    v_function_name TEXT;
    v_operation TEXT;
    v_plan JSONB;
    v_plan_node JSONB;
    v_started_at TIMESTAMPTZ;
    v_rows JSON;
    v_columns JSON;
    v_row_count BIGINT;
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
    END IF;
    IF p_sql IS NULL OR length(p_sql) = 0 OR octet_length(p_sql) > 12000 THEN
        RAISE EXCEPTION 'SQL statement must be between 1 byte and 12 KB' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM public.feltus_applications app
         WHERE app.id = p_app_id
           AND app.owner_id = v_actor
           AND app.lifecycle_status = 'active'
    ) THEN
        RAISE EXCEPTION 'Application unavailable to current owner' USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(array_agg(model.physical_table_name), ARRAY[]::TEXT[])
      INTO v_tables
      FROM public.feltus_models model
     WHERE model.app_id = p_app_id
       AND model.owner_id = v_actor
       AND model.rls_enabled IS TRUE
       AND model.physical_table_name ~ '^fm_[0-9a-f]{8}_[a-z][a-z0-9_]{0,39}$';

    v_length := char_length(p_sql);
    WHILE v_index <= v_length LOOP
        v_character := substr(p_sql, v_index, 1);
        v_next := substr(p_sql, v_index + 1, 1);
        IF v_character = '''' THEN
            v_scan := v_scan || ' ';
            v_index := v_index + 1;
            v_closed := FALSE;
            WHILE v_index <= v_length LOOP
                v_character := substr(p_sql, v_index, 1);
                IF v_character = E'\\' THEN
                    RAISE EXCEPTION 'Backslash escapes are not supported in SQL literals' USING ERRCODE = '22023';
                ELSIF v_character = '''' THEN
                    IF substr(p_sql, v_index + 1, 1) = '''' THEN
                        v_index := v_index + 2;
                    ELSE
                        v_closed := TRUE;
                        v_index := v_index + 1;
                        EXIT;
                    END IF;
                ELSE
                    v_index := v_index + 1;
                END IF;
            END LOOP;
            IF NOT v_closed THEN
                RAISE EXCEPTION 'Unterminated SQL literal' USING ERRCODE = '22023';
            END IF;
        ELSIF v_character = '-' AND v_next = '-' OR v_character = '/' AND v_next = '*' OR
              v_character = '*' AND v_next = '/' THEN
            RAISE EXCEPTION 'SQL comments are not supported' USING ERRCODE = '22023';
        ELSIF v_character IN ('"', ';', '$', E'\\') THEN
            RAISE EXCEPTION 'Quoted identifiers, statement separators, and escapes are not supported' USING ERRCODE = '22023';
        ELSE
            v_scan := v_scan || lower(v_character);
            v_index := v_index + 1;
        END IF;
    END LOOP;

    v_statement := btrim(v_scan);
    v_first_word := (regexp_match(v_statement, '^([a-z_][a-z0-9_]*)'))[1];
    v_operation := upper(COALESCE(v_first_word, ''));
    IF COALESCE(v_first_word, '') NOT IN ('select', 'insert', 'update', 'delete') THEN
        RAISE EXCEPTION 'Only SELECT, INSERT, UPDATE, and DELETE statements are allowed' USING ERRCODE = '22023';
    END IF;
    IF v_statement ~ '\m(drop|alter|copy|grant|revoke|create|truncate|merge|call|do|execute|comment|vacuum|analyze|refresh|reset|listen|notify|lock|prepare|deallocate|discard|transaction|begin|commit|rollback|savepoint|release|with|using|tablesample)\M' THEN
        RAISE EXCEPTION 'The SQL statement contains a disallowed command or clause' USING ERRCODE = '22023';
    END IF;
    IF v_first_word = 'select' AND v_statement ~ '\minto\M' THEN
        RAISE EXCEPTION 'SELECT INTO is not allowed' USING ERRCODE = '22023';
    END IF;
    IF v_first_word IN ('insert', 'update', 'delete') AND v_statement !~ '\mreturning\M' THEN
        RAISE EXCEPTION 'INSERT, UPDATE, and DELETE statements must include RETURNING' USING ERRCODE = '22023';
    END IF;

    FOR v_match IN
        SELECT regexp_matches(v_statement, '\m(from|join|into|update)\M[[:space:]]+(public[.])?([a-z][a-z0-9_]*)\M', 'g')
    LOOP
        v_candidate_table := v_match[3];
        IF v_table_name IS NULL THEN
            v_table_name := v_candidate_table;
        END IF;
        IF v_candidate_table <> ALL(v_tables) OR v_candidate_table !~ '^fm_[0-9a-f]{8}_[a-z][a-z0-9_]{0,39}$' THEN
            RAISE EXCEPTION 'SQL may reference only this app’s registered data tables' USING ERRCODE = '42501';
        END IF;
    END LOOP;
    IF NOT (v_statement ~ '\m(from|join|into|update)\M') THEN
        RAISE EXCEPTION 'SQL must reference at least one registered app table' USING ERRCODE = '22023';
    END IF;
    IF v_statement ~ '\m(from|join)\M[[:space:]]+(public[.])?[a-z][a-z0-9_]*([[:space:]]+[a-z][a-z0-9_]*)?[[:space:]]*,' THEN
        RAISE EXCEPTION 'Comma-separated table references are not supported; use JOIN' USING ERRCODE = '22023';
    END IF;

    FOR v_match IN
        SELECT regexp_matches(v_statement, '\m([a-z_][a-z0-9_]*)[[:space:]]*\(', 'g')
    LOOP
        v_function_name := v_match[1];
        IF v_function_name <> ALL(ARRAY[
            'abs', 'avg', 'coalesce', 'count', 'date_trunc', 'exists',
            'greatest', 'in', 'least', 'length', 'lower', 'max', 'min',
            'nullif', 'round', 'sum', 'upper', 'values'
        ]) AND v_function_name <> ALL(v_tables) THEN
            RAISE EXCEPTION 'SQL function calls are restricted to safe built-ins' USING ERRCODE = '42501';
        END IF;
    END LOOP;
    IF v_statement ~ '::[[:space:]]*(regclass|regtype|regnamespace|regproc|regprocedure|regoper|regoperator|regconfig|regdictionary)\M' THEN
        RAISE EXCEPTION 'Catalog-reference casts are not allowed' USING ERRCODE = '42501';
    END IF;

    v_started_at := clock_timestamp();
    PERFORM set_config('statement_timeout', '5000', TRUE);
    PERFORM set_config('search_path', 'pg_catalog, public', TRUE);
    EXECUTE 'EXPLAIN (FORMAT JSON) ' || p_sql INTO v_plan;
    FOR v_plan_node IN
        SELECT value
          FROM jsonb_path_query(v_plan, '$.** ? (@."Relation Name" != null)') AS item(value)
    LOOP
        IF COALESCE(v_plan_node ->> 'Schema', '') <> 'public'
           OR (v_plan_node ->> 'Relation Name') <> ALL(v_tables)
        THEN
            RAISE EXCEPTION 'SQL plan references a table outside this app' USING ERRCODE = '42501';
        END IF;
    END LOOP;

    EXECUTE
        'WITH __feltus_app_sql_result AS (' || p_sql || '), ' ||
        '__feltus_limited_result AS (SELECT * FROM __feltus_app_sql_result LIMIT 500) ' ||
        'SELECT COALESCE((SELECT json_agg(row_to_json(limited_row)) FROM __feltus_limited_result limited_row), ''[]''::json), ' ||
        '(SELECT count(*) FROM __feltus_app_sql_result)'
        INTO v_rows, v_row_count;
    SELECT COALESCE(json_agg(key_name ORDER BY ordinal), '[]'::json)
      INTO v_columns
      FROM (
          SELECT key_name, ordinal
            FROM json_object_keys(v_rows -> 0) WITH ORDINALITY AS item(key_name, ordinal)
      ) column_names;

    RETURN jsonb_build_object(
        'columns', COALESCE(v_columns, '[]'::json),
        'rows', COALESCE(v_rows, '[]'::json),
        'rowCount', COALESCE(v_row_count, 0),
        'operation', v_operation,
        'physical_table_name', v_table_name,
        'durationMs', GREATEST(0, floor(extract(epoch FROM (clock_timestamp() - v_started_at)) * 1000)::BIGINT)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.feltus_execute_app_sql(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.feltus_execute_app_sql(UUID, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.feltus_read_project_secret(
    p_app_id UUID,
    p_owner_id UUID,
    p_name TEXT,
    p_encryption_key TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_secret TEXT;
BEGIN
    IF p_owner_id IS NULL OR length(COALESCE(p_encryption_key, '')) < 32 OR NOT EXISTS (
        SELECT 1
          FROM public.feltus_applications app
         WHERE app.id = p_app_id
           AND app.owner_id = p_owner_id
    ) THEN
        RAISE EXCEPTION 'Secret access denied' USING ERRCODE = '42501';
    END IF;
    SELECT pgp_sym_decrypt(secret.encrypted_value, p_encryption_key)
      INTO v_secret
      FROM public.feltus_project_secrets secret
     WHERE secret.app_id = p_app_id
       AND secret.owner_id = p_owner_id
       AND secret.name = upper(trim(p_name))
     LIMIT 1;
    RETURN v_secret;
END;
$$;

REVOKE ALL ON FUNCTION public.feltus_read_project_secret(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.feltus_read_project_secret(UUID, UUID, TEXT, TEXT) TO service_role;

NOTIFY pgrst, 'reload schema';
