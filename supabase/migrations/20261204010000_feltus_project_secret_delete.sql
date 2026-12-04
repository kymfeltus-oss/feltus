-- Removing a stored project secret.
--
-- Project secrets are written and read only through SECURITY DEFINER functions granted to
-- service_role (feltus_set_project_secret, feltus_read_project_secret); no role holds DELETE on
-- public.feltus_project_secrets, so a stored secret could never be removed (the /api/secrets
-- DELETE route and switching a project's Supabase connection away from stored keys both failed
-- with "permission denied").
--
-- This adds the matching delete function instead of a table-wide grant: it removes at most one
-- named secret, only for the project's owner, and only service_role may call it.

CREATE OR REPLACE FUNCTION public.feltus_delete_project_secret(
    p_app_id UUID,
    p_owner_id UUID,
    p_name TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_deleted INTEGER;
BEGIN
    IF p_owner_id IS NULL OR NOT EXISTS (
        SELECT 1
          FROM public.feltus_applications app
         WHERE app.id = p_app_id
           AND app.owner_id = p_owner_id
    ) THEN
        RAISE EXCEPTION 'Secret access denied' USING ERRCODE = '42501';
    END IF;
    IF p_name IS NULL OR char_length(trim(p_name)) < 1 THEN
        RAISE EXCEPTION 'Invalid secret name' USING ERRCODE = '22023';
    END IF;

    DELETE FROM public.feltus_project_secrets secret
     WHERE secret.app_id = p_app_id
       AND secret.owner_id = p_owner_id
       AND secret.name = upper(trim(p_name));
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.feltus_delete_project_secret(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.feltus_delete_project_secret(UUID, UUID, TEXT) TO service_role;

NOTIFY pgrst, 'reload schema';
