-- Production security-only candidate. Do not apply without separate approval.
-- Keep property-images public and preserve all existing public URLs. This
-- changes only authenticated writes; private reads need a later transition.
BEGIN;

DO $$
DECLARE
  expected_policies text[] := ARRAY[
    'Authenticated users can upload property images',
    'Public access to property images',
    'Users can delete their property images',
    'Users can update their property images'
  ];
BEGIN
  IF (SELECT count(*) FROM pg_policies
      WHERE schemaname = 'storage' AND tablename = 'objects') <> 4
     OR (SELECT count(*) FROM pg_policies
         WHERE schemaname = 'storage' AND tablename = 'objects'
           AND policyname = ANY(expected_policies)
           AND permissive = 'PERMISSIVE'
           AND (
             (policyname = 'Authenticated users can upload property images'
               AND roles::text = '{authenticated}' AND cmd = 'INSERT'
               AND qual IS NULL
               AND with_check = '(bucket_id = ''property-images''::text)')
             OR (policyname = 'Public access to property images'
               AND roles::text = '{public}' AND cmd = 'SELECT'
               AND qual = '(bucket_id = ''property-images''::text)'
               AND with_check IS NULL)
             OR (policyname = 'Users can delete their property images'
               AND roles::text = '{authenticated}' AND cmd = 'DELETE'
               AND qual = '(bucket_id = ''property-images''::text)'
               AND with_check IS NULL)
             OR (policyname = 'Users can update their property images'
               AND roles::text = '{authenticated}' AND cmd = 'UPDATE'
               AND qual = '(bucket_id = ''property-images''::text)'
               AND with_check IS NULL)
           )) <> 4 THEN
    RAISE EXCEPTION 'Storage policy baseline drift: expected exactly four reviewed policies';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='storage' AND c.relname='objects' AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'Storage objects RLS is not enabled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets
                 WHERE id = 'property-images' AND public = true)
     OR EXISTS (SELECT 1 FROM storage.objects
                WHERE bucket_id = 'property-images' AND owner_id IS NULL)
     OR EXISTS (
       SELECT 1 FROM public.properties p
       LEFT JOIN storage.objects o
         ON o.bucket_id = 'property-images'
        AND o.name = split_part(p.image_url,
          '/storage/v1/object/public/property-images/', 2)
       WHERE p.image_url LIKE '%/storage/v1/object/public/property-images/%'
         AND (o.id IS NULL OR o.owner_id IS DISTINCT FROM p.owner_id)
     ) THEN
    RAISE EXCEPTION 'Storage bucket, owner, or legacy image-link baseline drift';
  END IF;
  IF to_regnamespace('landee_internal') IS NOT NULL THEN
    RAISE EXCEPTION 'Private helper schema already exists; inspect before applying';
  END IF;
END $$;

-- A SECURITY DEFINER lookup is required because public.users becomes
-- default-deny for direct authenticated reads in the preceding migration.
-- Keep it outside the exposed public schema; authenticated gets only USAGE
-- on this dedicated schema and EXECUTE on the one boolean helper.
CREATE SCHEMA landee_internal;
REVOKE ALL ON SCHEMA landee_internal FROM PUBLIC;
GRANT USAGE ON SCHEMA landee_internal TO authenticated;
CREATE FUNCTION landee_internal.can_upload_property_image_v1()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = (SELECT auth.uid())::text
      AND u.role IN ('landlord', 'property_manager')
      AND u.status = 'active'
  );
$$;
REVOKE ALL ON FUNCTION landee_internal.can_upload_property_image_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION landee_internal.can_upload_property_image_v1() TO authenticated;

ALTER POLICY "Authenticated users can upload property images"
ON storage.objects
WITH CHECK (
  bucket_id = 'property-images'
  AND owner_id = (SELECT auth.uid())::text
  AND (SELECT landee_internal.can_upload_property_image_v1())
);

ALTER POLICY "Users can update their property images"
ON storage.objects
USING (bucket_id = 'property-images' AND owner_id = (SELECT auth.uid())::text)
WITH CHECK (bucket_id = 'property-images' AND owner_id = (SELECT auth.uid())::text);

ALTER POLICY "Users can delete their property images"
ON storage.objects
USING (bucket_id = 'property-images' AND owner_id = (SELECT auth.uid())::text);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage.buckets
                 WHERE id = 'property-images' AND public = true)
     OR (SELECT count(*) FROM pg_policies
         WHERE schemaname = 'storage' AND tablename = 'objects') <> 4
     OR has_schema_privilege('anon', 'landee_internal', 'USAGE')
     OR has_function_privilege('anon',
          'landee_internal.can_upload_property_image_v1()', 'EXECUTE')
     OR NOT has_schema_privilege('authenticated', 'landee_internal', 'USAGE')
     OR NOT has_function_privilege('authenticated',
          'landee_internal.can_upload_property_image_v1()', 'EXECUTE')
     OR NOT EXISTS (
       SELECT 1 FROM pg_policies WHERE schemaname='storage'
         AND tablename='objects' AND policyname='Public access to property images'
         AND cmd='SELECT' AND roles::text='{public}'
         AND qual = '(bucket_id = ''property-images''::text)'
     ) THEN
    RAISE EXCEPTION 'Storage public-read compatibility changed unexpectedly';
  END IF;
END $$;
COMMIT;
