DO $$
DECLARE
    v_physical_table_name TEXT;
BEGIN
    SELECT physical_table_name
      INTO v_physical_table_name
      FROM public.feltus_models
     WHERE app_id = '89d74494-13c5-402a-87f7-1804c1b7247f'::UUID
       AND logical_name = 'bookings'
     LIMIT 1;

    IF FOUND THEN
        IF v_physical_table_name !~ '^fm_[0-9a-f]{8}_bookings$' THEN
            RAISE EXCEPTION 'Maya Beauty bookings model has an invalid physical table name.';
        END IF;

        IF to_regclass(format('public.%I', v_physical_table_name)) IS NULL THEN
            RAISE EXCEPTION 'Maya Beauty bookings model table is missing.';
        END IF;

        EXECUTE format(
            'GRANT DELETE ON TABLE public.%I TO service_role',
            v_physical_table_name
        );
        EXECUTE format(
            'GRANT SELECT (id) ON TABLE public.%I TO service_role',
            v_physical_table_name
        );
    END IF;
END;
$$;

