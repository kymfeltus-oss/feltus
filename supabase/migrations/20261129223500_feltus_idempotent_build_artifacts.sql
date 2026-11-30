CREATE OR REPLACE FUNCTION public.feltus_finish_build_with_artifact(
    p_build_id UUID,
    p_lease_token UUID,
    p_registry_image TEXT,
    p_digest TEXT,
    p_provenance JSONB
)
RETURNS public.feltus_artifacts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_build public.feltus_builds%ROWTYPE;
    v_artifact public.feltus_artifacts%ROWTYPE;
    v_artifact_created BOOLEAN := false;
BEGIN
    IF auth.role() <> 'service_role' THEN RAISE EXCEPTION 'Worker authentication required' USING ERRCODE = '42501'; END IF;
    IF p_registry_image IS NULL OR p_registry_image !~ '^[a-z0-9][a-z0-9._:/-]{2,254}$'
       OR p_registry_image ~ '[@[:space:]]'
       OR p_digest !~ '^sha256:[0-9a-f]{64}$'
       OR jsonb_typeof(p_provenance) <> 'object'
       OR public.feltus_json_contains_sensitive_key(p_provenance) THEN
        RAISE EXCEPTION 'Invalid immutable artifact description' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_build FROM public.feltus_builds
    WHERE id = p_build_id AND lease_token = p_lease_token AND status = 'verifying' AND lease_expires_at > now()
    FOR UPDATE;
    IF NOT FOUND OR v_build.blueprint_id IS NULL THEN RAISE EXCEPTION 'Build lineage is missing or stale' USING ERRCODE = '40001'; END IF;
    IF p_provenance->>'commit_sha' IS DISTINCT FROM v_build.commit_sha
       OR p_provenance->>'blueprint_id' IS DISTINCT FROM v_build.blueprint_id::text THEN
        RAISE EXCEPTION 'Artifact provenance does not match the exact build source' USING ERRCODE = '23514';
    END IF;
    INSERT INTO public.feltus_artifacts (
        organization_id, app_id, build_id, blueprint_id, registry_image, artifact_digest,
        verification_status, provenance, environment_eligibility
    ) VALUES (
        v_build.organization_id, v_build.app_id, v_build.id, v_build.blueprint_id,
        p_registry_image, p_digest, 'pending', p_provenance,
        ARRAY['development','preview','staging','production']::TEXT[]
    )
    ON CONFLICT (app_id, artifact_digest) DO NOTHING
    RETURNING * INTO v_artifact;
    v_artifact_created := FOUND;
    IF NOT v_artifact_created THEN
        SELECT * INTO v_artifact FROM public.feltus_artifacts
        WHERE app_id = v_build.app_id AND artifact_digest = p_digest
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Artifact digest conflict could not be resolved' USING ERRCODE = '40001';
        END IF;
        IF v_artifact.organization_id IS DISTINCT FROM v_build.organization_id
           OR v_artifact.blueprint_id IS DISTINCT FROM v_build.blueprint_id
           OR v_artifact.verification_status IS DISTINCT FROM 'passed'
           OR v_artifact.verified_at IS NULL
           OR v_artifact.provenance->>'commit_sha' IS DISTINCT FROM v_build.commit_sha
           OR v_artifact.provenance->>'blueprint_id' IS DISTINCT FROM v_build.blueprint_id::text
           OR v_artifact.provenance->>'repository_id' IS DISTINCT FROM v_build.repository_id::text
           OR v_artifact.provenance->>'source_branch' IS DISTINCT FROM v_build.source_branch THEN
            RAISE EXCEPTION 'Existing artifact digest does not match the verified build source' USING ERRCODE = '23514';
        END IF;
    END IF;
    UPDATE public.feltus_builds SET status = 'succeeded', completed_at = now(),
        worker_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = now()
    WHERE id = v_build.id AND lease_token = p_lease_token;
    IF v_artifact_created THEN
        UPDATE public.feltus_artifacts SET verification_status = 'passed', verified_at = now()
        WHERE id = v_artifact.id RETURNING * INTO v_artifact;
        INSERT INTO public.feltus_audit_events (
            organization_id, app_id, actor_kind, blueprint_id, commit_sha, build_id,
            artifact_id, event_category, event_severity, action_key, entity_type, entity_id, summary, after_data
        ) VALUES (
            v_build.organization_id, v_build.app_id, 'service', v_build.blueprint_id,
            v_build.commit_sha, v_build.id, v_artifact.id, 'build', 'info',
            'artifact.verified', 'build_artifact', v_artifact.id::text, 'Build artifact verified',
            jsonb_build_object('digest', p_digest, 'image', p_registry_image)
        );
    END IF;
    RETURN v_artifact;
END;
$$;
REVOKE ALL ON FUNCTION public.feltus_finish_build_with_artifact(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.feltus_finish_build_with_artifact(UUID, UUID, TEXT, TEXT, JSONB) TO service_role;
