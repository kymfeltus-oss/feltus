INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('feltus-app-assets', 'feltus-app-assets', FALSE, 20971520)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    public = FALSE,
    file_size_limit = EXCLUDED.file_size_limit;

DROP POLICY IF EXISTS feltus_project_assets_select ON storage.objects;
CREATE POLICY feltus_project_assets_select
ON storage.objects
FOR SELECT
TO authenticated
USING (
    bucket_id = 'feltus-app-assets'
    AND CASE
        WHEN name ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/.+$'
        THEN public.feltus_app_data_owner_or_user(split_part(name, '/', 1)::UUID)
        ELSE FALSE
    END
);

DROP POLICY IF EXISTS feltus_project_assets_insert ON storage.objects;
CREATE POLICY feltus_project_assets_insert
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'feltus-app-assets'
    AND CASE
        WHEN name ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/.+$'
        THEN public.feltus_app_data_owner_or_user(split_part(name, '/', 1)::UUID)
        ELSE FALSE
    END
);

DROP POLICY IF EXISTS feltus_project_assets_update ON storage.objects;
CREATE POLICY feltus_project_assets_update
ON storage.objects
FOR UPDATE
TO authenticated
USING (
    bucket_id = 'feltus-app-assets'
    AND CASE
        WHEN name ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/.+$'
        THEN public.feltus_app_data_owner_or_user(split_part(name, '/', 1)::UUID)
        ELSE FALSE
    END
)
WITH CHECK (
    bucket_id = 'feltus-app-assets'
    AND CASE
        WHEN name ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/.+$'
        THEN public.feltus_app_data_owner_or_user(split_part(name, '/', 1)::UUID)
        ELSE FALSE
    END
);

DROP POLICY IF EXISTS feltus_project_assets_delete ON storage.objects;
CREATE POLICY feltus_project_assets_delete
ON storage.objects
FOR DELETE
TO authenticated
USING (
    bucket_id = 'feltus-app-assets'
    AND CASE
        WHEN name ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/.+$'
        THEN public.feltus_app_data_owner_or_user(split_part(name, '/', 1)::UUID)
        ELSE FALSE
    END
);

