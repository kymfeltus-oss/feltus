BEGIN;
SET LOCAL request.jwt.claim.role = 'service_role';

DO $$
DECLARE
    v_app_id UUID := '10000000-0000-0000-0000-000000000001';
    v_repository_id UUID := '40000000-0000-0000-0000-000000000001';
    v_blueprint_id UUID := '50000000-0000-0000-0000-000000000001';
    v_build_one UUID := '90000000-0000-0000-0000-000000000001';
    v_build_two UUID := '90000000-0000-0000-0000-000000000002';
    v_build_mismatch UUID := '90000000-0000-0000-0000-000000000003';
    v_lease_one UUID := '91000000-0000-0000-0000-000000000001';
    v_lease_two UUID := '91000000-0000-0000-0000-000000000002';
    v_lease_mismatch UUID := '91000000-0000-0000-0000-000000000003';
    v_digest TEXT := 'sha256:' || repeat('f', 64);
    v_artifact_one public.feltus_artifacts%ROWTYPE;
    v_artifact_two public.feltus_artifacts%ROWTYPE;
    v_organization_id UUID;
    v_artifact_count INTEGER;
    v_mismatch_rejected BOOLEAN := false;
BEGIN
    SELECT organization_id INTO STRICT v_organization_id
    FROM public.feltus_applications WHERE id = v_app_id;

    INSERT INTO public.feltus_builds (
        id, organization_id, app_id, repository_id, source_branch, commit_sha,
        status, build_provider, blueprint_id, worker_id, lease_token, lease_expires_at
    ) VALUES
        (v_build_one, v_organization_id, v_app_id, v_repository_id, 'main', repeat('b', 40),
         'verifying', 'synthetic', v_blueprint_id, 'artifact-idempotency-test', v_lease_one, now() + interval '10 minutes'),
        (v_build_two, v_organization_id, v_app_id, v_repository_id, 'main', repeat('b', 40),
         'verifying', 'synthetic', v_blueprint_id, 'artifact-idempotency-test', v_lease_two, now() + interval '10 minutes'),
        (v_build_mismatch, v_organization_id, v_app_id, v_repository_id, 'main', repeat('c', 40),
         'verifying', 'synthetic', v_blueprint_id, 'artifact-idempotency-test', v_lease_mismatch, now() + interval '10 minutes');

    SELECT * INTO STRICT v_artifact_one
    FROM public.feltus_finish_application_build(
        v_build_one,
        v_lease_one,
        'ghcr.io/kymfeltus-oss/synthetic:build-one',
        v_digest,
        jsonb_build_object(
            'builder', 'synthetic-test',
            'build_id', v_build_one,
            'app_id', v_app_id,
            'blueprint_id', v_blueprint_id,
            'repository_id', v_repository_id,
            'source_branch', 'main',
            'commit_sha', repeat('b', 40),
            'image_reference', 'ghcr.io/kymfeltus-oss/synthetic:build-one',
            'artifact_digest', v_digest
        )
    );
    SELECT * INTO STRICT v_artifact_two
    FROM public.feltus_finish_application_build(
        v_build_two,
        v_lease_two,
        'ghcr.io/kymfeltus-oss/synthetic:build-two',
        v_digest,
        jsonb_build_object(
            'builder', 'synthetic-test',
            'build_id', v_build_two,
            'app_id', v_app_id,
            'blueprint_id', v_blueprint_id,
            'repository_id', v_repository_id,
            'source_branch', 'main',
            'commit_sha', repeat('b', 40),
            'image_reference', 'ghcr.io/kymfeltus-oss/synthetic:build-two',
            'artifact_digest', v_digest
        )
    );

    IF v_artifact_one.id IS DISTINCT FROM v_artifact_two.id
       OR v_artifact_two.build_id IS DISTINCT FROM v_build_one
       OR v_artifact_two.registry_image IS DISTINCT FROM 'ghcr.io/kymfeltus-oss/synthetic:build-one'
       OR v_artifact_two.verification_status IS DISTINCT FROM 'passed'
       OR v_artifact_two.verified_at IS NULL THEN
        RAISE EXCEPTION 'Repeated identical build did not reuse the original verified artifact';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.feltus_builds
        WHERE id = v_build_two AND status = 'succeeded' AND exit_code = 0
    ) OR NOT EXISTS (
        SELECT 1 FROM public.feltus_audit_events
        WHERE app_id = v_app_id AND build_id = v_build_two
          AND artifact_id = v_artifact_one.id AND action_key = 'build.succeeded'
    ) THEN
        RAISE EXCEPTION 'Repeated build did not complete successfully with artifact audit lineage';
    END IF;
    SELECT count(*) INTO v_artifact_count FROM public.feltus_artifacts
    WHERE app_id = v_app_id AND artifact_digest = v_digest;
    IF v_artifact_count <> 1 THEN
        RAISE EXCEPTION 'Repeated identical build created duplicate artifact rows';
    END IF;

    BEGIN
        PERFORM public.feltus_finish_application_build(
            v_build_mismatch,
            v_lease_mismatch,
            'ghcr.io/kymfeltus-oss/synthetic:build-mismatch',
            v_digest,
            jsonb_build_object(
                'builder', 'synthetic-test',
                'build_id', v_build_mismatch,
                'app_id', v_app_id,
                'blueprint_id', v_blueprint_id,
                'repository_id', v_repository_id,
                'source_branch', 'main',
                'commit_sha', repeat('c', 40),
                'image_reference', 'ghcr.io/kymfeltus-oss/synthetic:build-mismatch',
                'artifact_digest', v_digest
            )
        );
    EXCEPTION WHEN SQLSTATE '23514' THEN
        v_mismatch_rejected := true;
    END;
    IF NOT v_mismatch_rejected OR NOT EXISTS (
        SELECT 1 FROM public.feltus_builds
        WHERE id = v_build_mismatch AND status = 'verifying'
    ) THEN
        RAISE EXCEPTION 'Artifact reuse accepted a different source lineage or partially finalized its build';
    END IF;

    RAISE NOTICE 'PASS duplicate artifact digest is idempotent for the same verified source';
END;
$$;

ROLLBACK;
