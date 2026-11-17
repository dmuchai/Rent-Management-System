#!/usr/bin/env node
// Read-only post-run inspection of the isolated Step 3 staging fixtures.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const postgres = require('postgres');
const projectRef = 'mcclctunrpyhumubpeyo';

if (existsSync('.env.test.local')) {
  for (const line of readFileSync('.env.test.local', 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (match[1] === 'DATABASE_URL' && !process.env.STAGING_DATABASE_URL) process.env.STAGING_DATABASE_URL = value;
    if (match[1] === 'SUPABASE_URL' && !process.env.STAGING_SUPABASE_URL) process.env.STAGING_SUPABASE_URL = value;
  }
}

const databaseUrl = process.env.STAGING_DATABASE_URL;
const supabaseUrl = process.env.STAGING_SUPABASE_URL;
assert.equal(process.env.STAGING_SUPABASE_PROJECT_REF || projectRef, projectRef);
assert.ok(databaseUrl && supabaseUrl, 'Staging database and Supabase URLs are required');
assert.equal(new URL(supabaseUrl).hostname, `${projectRef}.supabase.co`, 'Refusing non-staging Supabase URL');
assert.ok(new URL(databaseUrl).username.includes(projectRef), 'Refusing non-staging database URL');

const sql = postgres(databaseUrl, { ssl: 'require', prepare: false, max: 1 });
let transactionStarted = false;
try {
  await sql`BEGIN READ ONLY`;
  transactionStarted = true;
  const [state] = await sql`
    WITH identities AS (
      SELECT
        max(id) FILTER (WHERE email='step3-manager-a@staging.landee.test') AS manager_id,
        max(id) FILTER (WHERE email='step3-caretaker-unit-a@staging.landee.test') AS caretaker_id,
        max(id) FILTER (WHERE email='step3-landlord-a@staging.landee.test') AS owner_a_id,
        max(id) FILTER (WHERE email='step3-landlord-b@staging.landee.test') AS owner_b_id
      FROM public.users
    )
    SELECT
      (SELECT count(*)::int FROM public.users
        WHERE email LIKE 'step3-%@staging.landee.test' AND status='active') AS active_identities,
      (SELECT count(*)::int FROM public.user_context_memberships m, identities i
        WHERE m.user_id=i.manager_id AND m.status='active') AS manager_active_memberships,
      (SELECT count(*)::int FROM public.user_context_memberships m, identities i
        WHERE m.user_id=i.manager_id AND m.context_owner_id=i.owner_b_id
          AND m.role='property_manager') AS temporary_manager_memberships,
      (SELECT count(*)::int FROM public.caretaker_assignments a, identities i
        WHERE a.caretaker_id=i.caretaker_id AND a.landlord_id=i.owner_a_id
          AND a.property_id IS NULL AND a.unit_id='step3-unit-a1' AND a.status='active') AS caretaker_assignments,
      (SELECT count(*)::int FROM public.user_context_memberships m, identities i
        WHERE m.user_id=i.caretaker_id AND m.context_owner_id=i.owner_a_id
          AND m.role='caretaker' AND m.status='active') AS caretaker_memberships,
      (SELECT image_url IS NULL FROM public.properties WHERE id='step3-property-a') AS property_image_clear,
      (SELECT count(*)::int FROM storage.objects WHERE bucket_id='property-images') AS storage_objects,
      (SELECT count(*)::int FROM storage.objects o
        LEFT JOIN public.properties p ON p.image_url='storage:property-images:' || o.name
        WHERE o.bucket_id='property-images' AND p.id IS NULL) AS orphan_objects,
      (SELECT count(*)::int FROM public.caretaker_invitations
        WHERE email='step3-caretaker-unit-a@staging.landee.test'
          AND status='accepted') AS historical_accepted_invitations,
      (SELECT count(*)::int FROM public.caretaker_invitations
        WHERE email='step3-caretaker-unit-a@staging.landee.test'
          AND status<>'accepted') AS remaining_invitations,
      (SELECT count(*)::int FROM public.units
        WHERE id='step3-unit-a1' AND property_id='step3-property-a'
          AND unit_number='A1' AND rent_amount=1000 AND is_occupied=true
          AND bedrooms=3 AND bathrooms IS NULL AND size IS NULL) AS unit_a1_baseline,
      (SELECT count(*)::int FROM public.units
        WHERE id IN ('step3-unit-a1', 'step3-unit-a2', 'step3-unit-b1')
          AND (unit_number IN ('A2-HACK', 'B1-HACK') OR bedrooms IN (8, 9))) AS denied_probe_residue
  `;
  const expected = {
    active_identities: 7,
    manager_active_memberships: 1,
    temporary_manager_memberships: 0,
    caretaker_assignments: 1,
    caretaker_memberships: 1,
    property_image_clear: true,
    storage_objects: 0,
    orphan_objects: 0,
    historical_accepted_invitations: 2,
    remaining_invitations: 0,
    unit_a1_baseline: 1,
    denied_probe_residue: 0,
  };
  const mismatches = Object.entries(expected).filter(([key, value]) => state[key] !== value).map(([key]) => key);
  console.log(JSON.stringify({ projectRef, readOnly: true, state, result: mismatches.length ? 'FAIL' : 'PASS', mismatches }));
  assert.equal(mismatches.length, 0, 'Staging fixture cleanup incomplete');
} catch (error) {
  console.error(`Residual-state validation failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (transactionStarted) {
    try { await sql`ROLLBACK`; } catch { process.exitCode = 1; }
  }
  await sql.end();
}
