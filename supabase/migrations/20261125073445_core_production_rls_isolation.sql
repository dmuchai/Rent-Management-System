-- Core production release candidate. REVIEW ONLY until separately approved.
-- Removes the legacy authenticated-ALL policies that expose every owner's
-- business rows through the Supabase Data API. Server service-role routes
-- remain responsible for scoped access. Preserve the narrow billing, bank
-- statement and payment-channel policies.
BEGIN;

DO $$
DECLARE
  expected_tables text[] := ARRAY[
    'users', 'properties', 'units', 'tenants', 'leases', 'payments',
    'invoices', 'documents', 'maintenance_requests',
    'caretaker_assignments', 'caretaker_invitations'
  ];
  matching_count integer;
  policy_count integer;
  table_count integer;
  grant_count integer;
  realtime_count integer;
BEGIN
  SELECT count(*) INTO matching_count
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = ANY(expected_tables)
    AND policyname = tablename || '_authenticated_all'
    AND cmd = 'ALL'
    AND roles::text = '{authenticated}'
    AND regexp_replace(qual, '["()]', '', 'g') IN ('auth.role = ''authenticated''::text', 'role = ''authenticated''::text')
    AND regexp_replace(with_check, '["()]', '', 'g') IN ('auth.role = ''authenticated''::text', 'role = ''authenticated''::text');
  IF matching_count <> array_length(expected_tables, 1) THEN
    RAISE EXCEPTION 'Core RLS baseline drift: expected 11 legacy authenticated-ALL policies, found %', matching_count;
  END IF;
  SELECT count(*) INTO policy_count FROM pg_policies
  WHERE schemaname = 'public' AND tablename = ANY(expected_tables);
  IF policy_count <> matching_count THEN
    RAISE EXCEPTION 'Core RLS baseline drift: another policy applies to a protected table';
  END IF;
  SELECT count(*) INTO table_count
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = ANY(expected_tables)
    AND c.relkind IN ('r','p') AND c.relrowsecurity;
  IF table_count <> array_length(expected_tables, 1) THEN
    RAISE EXCEPTION 'Core RLS baseline drift: a protected table is missing RLS';
  END IF;
  -- RLS does not protect TRUNCATE. The current authenticated grants include
  -- TRUNCATE, REFERENCES, TRIGGER and MAINTAIN on all 11 tables; server
  -- credentials do not use these grants through the browser role.
  SELECT count(*) INTO grant_count
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = ANY(expected_tables)
    AND has_table_privilege('authenticated', c.oid, 'SELECT')
    AND has_table_privilege('authenticated', c.oid, 'INSERT')
    AND has_table_privilege('authenticated', c.oid, 'UPDATE')
    AND has_table_privilege('authenticated', c.oid, 'DELETE')
    AND has_table_privilege('authenticated', c.oid, 'TRUNCATE')
    AND has_table_privilege('authenticated', c.oid, 'REFERENCES')
    AND has_table_privilege('authenticated', c.oid, 'TRIGGER')
    AND has_table_privilege('authenticated', c.oid, 'MAINTAIN');
  IF grant_count <> array_length(expected_tables, 1) THEN
    RAISE EXCEPTION 'Core RLS baseline drift: authenticated grants differ from the reviewed state';
  END IF;
  SELECT count(*) INTO realtime_count FROM pg_publication_tables
  WHERE pubname='supabase_realtime' AND schemaname='public'
    AND tablename = ANY(ARRAY['properties','units','tenants','leases','payments']);
  IF realtime_count <> 5
     OR (SELECT count(*) FROM pg_publication_tables
         WHERE pubname='supabase_realtime') <> 5 THEN
    RAISE EXCEPTION 'Realtime publication baseline drift: expected exactly five protected tables';
  END IF;
END $$;

DROP POLICY users_authenticated_all ON public.users;
DROP POLICY properties_authenticated_all ON public.properties;
DROP POLICY units_authenticated_all ON public.units;
DROP POLICY tenants_authenticated_all ON public.tenants;
DROP POLICY leases_authenticated_all ON public.leases;
DROP POLICY payments_authenticated_all ON public.payments;
DROP POLICY invoices_authenticated_all ON public.invoices;
DROP POLICY documents_authenticated_all ON public.documents;
DROP POLICY maintenance_requests_authenticated_all ON public.maintenance_requests;
DROP POLICY caretaker_assignments_authenticated_all ON public.caretaker_assignments;
DROP POLICY caretaker_invitations_authenticated_all ON public.caretaker_invitations;

REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLE
  public.users, public.properties, public.units, public.tenants,
  public.leases, public.payments, public.invoices, public.documents,
  public.maintenance_requests, public.caretaker_assignments,
  public.caretaker_invitations
FROM authenticated;

-- The deployed browser subscribed to all events without row filters. With
-- direct reads closed, Postgres Changes cannot safely supply its invalidation
-- hints; DELETE events are not RLS-filtered. Deploy the reviewed polling
-- fallback before applying this migration.
ALTER PUBLICATION supabase_realtime DROP TABLE
  public.properties, public.units, public.tenants, public.leases,
  public.payments;

DO $$
DECLARE
  expected_tables text[] := ARRAY[
    'users', 'properties', 'units', 'tenants', 'leases', 'payments',
    'invoices', 'documents', 'maintenance_requests',
    'caretaker_assignments', 'caretaker_invitations'
  ];
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = ANY(expected_tables)
  ) THEN
    RAISE EXCEPTION 'A protected business-table policy remains';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY(expected_tables)
      AND (NOT c.relrowsecurity
        OR has_table_privilege('authenticated', c.oid, 'TRUNCATE')
        OR has_table_privilege('authenticated', c.oid, 'REFERENCES')
        OR has_table_privilege('authenticated', c.oid, 'TRIGGER')
        OR has_table_privilege('authenticated', c.oid, 'MAINTAIN'))
  ) THEN
    RAISE EXCEPTION 'A protected table still has unsafe authenticated grants or missing RLS';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_publication_tables
             WHERE pubname='supabase_realtime') THEN
    RAISE EXCEPTION 'A direct business-table Realtime publication remains';
  END IF;
END $$;
COMMIT;
