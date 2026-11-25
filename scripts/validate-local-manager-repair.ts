import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { createClient } from '@supabase/supabase-js';

const root = path.resolve(process.env.LANDEE_CANDIDATE_ROOT || '');
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
assert.ok(root.startsWith('/tmp/') && root !== '/tmp', 'candidate must be an isolated /tmp worktree');
assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' }).trim(), 'codex/production-manager-repair');
assert.equal(process.env.LOCAL_RESTORE_SOURCE, 'production');
assert.equal(process.env.ENABLE_SUBSCRIPTIONS, 'false');
for (const key of ['DATABASE_URL', 'SUPABASE_URL'] as const) {
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(new URL(process.env[key] || '').hostname));
}
for (const key of ['BREVO_API_KEY', 'INFOBIP_API_KEY', 'MPESA_CONSUMER_KEY', 'PESAPAL_CONSUMER_KEY', 'REVENUECAT_WEBHOOK_SECRET']) {
  assert.equal(process.env[key], undefined);
}

// Keep the release worktree untouched. Only its local-test copy changes the
// database transport from TLS-required to loopback plaintext for native CLI.
const copyRoot = await mkdtemp('/tmp/landee-manager-route-check-');
const sql = postgres(process.env.DATABASE_URL!, { ssl: false, prepare: false, max: 1 });
const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const anon = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const roles = ['landlordA', 'landlordB', 'manager', 'caretaker', 'caretakerB', 'tenantA', 'tenantB'] as const;
type RoleKey = typeof roles[number];
const identities = {} as Record<RoleKey, { id: string; email: string; token: string }>;
const tag = randomBytes(8).toString('hex');
const password = randomBytes(24).toString('base64url');
const localPhone = `+25472${String(parseInt(tag.slice(0, 7), 16) % 10000000).padStart(7, '0')}`;
const progressFile = '/tmp/landee-manager-repair-hook-progress.txt';
async function progress(stage: string) { await appendFile(progressFile, `${stage}\n`, { mode: 0o600 }); }

async function route(name: string, identity: RoleKey, query: Record<string, string> = {}, owner?: string,
  method = 'GET', body?: Record<string, unknown>) {
  const { default: handler } = await import(pathToFileURL(path.join(copyRoot, `api/${name}.ts`)).href);
  const headers = {
    authorization: `Bearer ${identities[identity].token}`,
    ...(owner ? { 'x-landee-context-role': 'property_manager', 'x-landee-context-owner': owner } : {}),
  };
  const req = { method, body, query, headers, cookies: {}, url: `/api/${name}` } as any;
  const res = {
    statusCode: 200, body: undefined as any,
    setHeader() { return this; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: any) { this.body = body; return this; },
    end() { return this; },
  } as any;
  await handler(req, res);
  return { status: res.statusCode as number, body: res.body };
}

function assertRows(result: { status: number; body: any }, a: string, b: string, wrapper?: string) {
  assert.equal(result.status, 200);
  const rows = wrapper ? result.body?.[wrapper] : result.body;
  assert.ok(Array.isArray(rows));
  const ids = new Set(rows.map((row: any) => row.id));
  assert.ok(ids.has(a), 'assigned portfolio fixture missing');
  assert.ok(!ids.has(b), 'other landlord fixture exposed');
}

try {
  await progress('copy-handlers');
  await cp(path.join(root, 'api'), path.join(copyRoot, 'api'), { recursive: true });
  await cp(path.join(root, 'shared'), path.join(copyRoot, 'shared'), { recursive: true });
  await symlink(path.join(repositoryRoot, 'node_modules'), path.join(copyRoot, 'node_modules'));
  const dbFile = path.join(copyRoot, 'api/_lib/db.ts');
  const dbSource = await readFile(dbFile, 'utf8');
  assert.equal(dbSource.split("ssl: 'require'").length, 2);
  await writeFile(dbFile, dbSource.replace("ssl: 'require'", 'ssl: false'));
  await writeFile(path.join(copyRoot, 'api/_lib/emailService.ts'),
    'export const emailService = { sendTenantInvitation: async () => undefined };\n');

  for (const key of roles) {
    await progress(`create-${key}`);
    const email = `manager-repair-${key}-${tag}@example.invalid`;
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    assert.ifError(error);
    assert.ok(data.user?.id);
    const appRole = key.startsWith('landlord') ? 'landlord'
      : key.startsWith('tenant') ? 'tenant' : key === 'manager' ? 'property_manager' : 'caretaker';
    await sql`INSERT INTO public.users (id,email,role,status) VALUES
      (${data.user.id},${email},${appRole},'active')
      ON CONFLICT (id) DO UPDATE SET role=EXCLUDED.role,status='active',created_by=NULL`;
    const { data: login, error: loginError } = await anon.auth.signInWithPassword({ email, password });
    assert.ifError(loginError);
    assert.ok(login.session?.access_token);
    identities[key] = { id: data.user.id, email, token: login.session.access_token };
  }
  const a = identities.landlordA.id, b = identities.landlordB.id;
  await progress('unassigned-auth');
  const originalError = console.error;
  console.error = () => undefined;
  let unassignedManager;
  try { unassignedManager = await route('auth', 'manager', { action: 'user' }); }
  finally { console.error = originalError; }
  assert.equal(unassignedManager.status, 403, 'unassigned manager must remain denied');
  for (const [key, owner, role] of [
    ['landlordA', a, 'landlord'], ['landlordB', b, 'landlord'], ['manager', a, 'property_manager'],
    ['caretaker', a, 'caretaker'], ['caretakerB', b, 'caretaker'],
    ['tenantA', a, 'tenant'], ['tenantB', b, 'tenant'],
  ] as const) {
    await progress(`membership-${key}`);
    await sql`INSERT INTO public.user_context_memberships
      (user_id,context_owner_id,role,authority_source) VALUES
      (${identities[key].id},${owner},${role},'administrator')`;
  }
  await progress('insert-fixtures');
  const [pa] = await sql<{ id: string }[]>`INSERT INTO public.properties
    (name,address,property_type,total_units,owner_id) VALUES ('Local A','Loopback','apartment',1,${a}) RETURNING id`;
  const [pb] = await sql<{ id: string }[]>`INSERT INTO public.properties
    (name,address,property_type,total_units,owner_id) VALUES ('Local B','Loopback','apartment',1,${b}) RETURNING id`;
  const [ua] = await sql<{ id: string }[]>`INSERT INTO public.units
    (property_id,unit_number,rent_amount) VALUES (${pa.id},'LOCAL-A',1000) RETURNING id`;
  const [ub] = await sql<{ id: string }[]>`INSERT INTO public.units
    (property_id,unit_number,rent_amount) VALUES (${pb.id},'LOCAL-B',1000) RETURNING id`;
  const [ta] = await sql<{ id: string }[]>`INSERT INTO public.tenants
    (landlord_id,user_id,first_name,last_name,email,phone) VALUES
    (${a},${identities.tenantA.id},'Local','Tenant A',${identities.tenantA.email},${`+25470${tag.slice(0,7)}`}) RETURNING id`;
  const [tb] = await sql<{ id: string }[]>`INSERT INTO public.tenants
    (landlord_id,user_id,first_name,last_name,email,phone) VALUES
    (${b},${identities.tenantB.id},'Local','Tenant B',${identities.tenantB.email},${`+25471${tag.slice(0,7)}`}) RETURNING id`;
  const [la] = await sql<{ id: string }[]>`INSERT INTO public.leases
    (tenant_id,unit_id,start_date,end_date,monthly_rent) VALUES
    (${ta.id},${ua.id},'2026-11-01','2027-10-31',1000) RETURNING id`;
  const [lb] = await sql<{ id: string }[]>`INSERT INTO public.leases
    (tenant_id,unit_id,start_date,end_date,monthly_rent) VALUES
    (${tb.id},${ub.id},'2026-11-01','2027-10-31',1000) RETURNING id`;
  const [ia] = await sql<{ id: string }[]>`INSERT INTO public.invoices
    (lease_id,landlord_id,tenant_id,amount,billing_period_start,billing_period_end,due_date,reference_code)
    VALUES (${la.id},${a},${ta.id},1000,'2026-11-01','2026-11-30','2026-11-05',${`MR${tag.slice(0,8)}A`}) RETURNING id`;
  const [ib] = await sql<{ id: string }[]>`INSERT INTO public.invoices
    (lease_id,landlord_id,tenant_id,amount,billing_period_start,billing_period_end,due_date,reference_code)
    VALUES (${lb.id},${b},${tb.id},1000,'2026-11-01','2026-11-30','2026-11-05',${`MR${tag.slice(0,8)}B`}) RETURNING id`;
  const [paya] = await sql<{ id: string }[]>`INSERT INTO public.payments
    (lease_id,invoice_id,amount,due_date,payment_source,status)
    VALUES (${la.id},${ia.id},100,'2026-11-05','manual','pending') RETURNING id`;
  const [payb] = await sql<{ id: string }[]>`INSERT INTO public.payments
    (lease_id,invoice_id,amount,due_date,payment_source,status)
    VALUES (${lb.id},${ib.id},100,'2026-11-05','manual','pending') RETURNING id`;
  const [ma] = await sql<{ id: string }[]>`INSERT INTO public.maintenance_requests
    (unit_id,tenant_id,title,description) VALUES (${ua.id},${ta.id},'Local A','Fixture') RETURNING id`;
  const [mb] = await sql<{ id: string }[]>`INSERT INTO public.maintenance_requests
    (unit_id,tenant_id,title,description) VALUES (${ub.id},${tb.id},'Local B','Fixture') RETURNING id`;
  const [ca] = await sql<{ id: string }[]>`INSERT INTO public.caretaker_assignments
    (caretaker_id,landlord_id,property_id,status) VALUES
    (${identities.caretaker.id},${a},${pa.id},'active') RETURNING id`;
  const [cb] = await sql<{ id: string }[]>`INSERT INTO public.caretaker_assignments
    (caretaker_id,landlord_id,property_id,status) VALUES
    (${identities.caretakerB.id},${b},${pb.id},'active') RETURNING id`;

  await progress('manager-auth');
  const managerAuth = await route('auth', 'manager', { action: 'user' }, a);
  assert.equal(managerAuth.status, 200);
  assert.equal(managerAuth.body?.role, 'property_manager');
  assert.equal(managerAuth.body?.contextOwnerId, a);
  console.error = () => undefined;
  let wrongOwner;
  try { wrongOwner = await route('auth', 'manager', { action: 'user' }, b); }
  finally { console.error = originalError; }
  assert.equal(wrongOwner.status, 403);
  await progress('manager-reads');
  assertRows(await route('properties/index', 'manager', {}, a), pa.id, pb.id);
  assertRows(await route('units/index', 'manager', {}, a), ua.id, ub.id);
  assertRows(await route('tenants/index', 'manager', {}, a), ta.id, tb.id);
  assertRows(await route('leases/index', 'manager', {}, a), la.id, lb.id);
  assertRows(await route('payments/index', 'manager', {}, a), paya.id, payb.id, 'data');
  assertRows(await route('invoices/index', 'manager', {}, a), ia.id, ib.id, 'data');
  assertRows(await route('maintenance-requests/index', 'manager', {}, a), ma.id, mb.id, 'data');
  assertRows(await route('caretakers/index', 'manager', {}, a), identities.caretaker.id, identities.caretakerB.id);
  assertRows(await route('caretakers/assignments', 'manager', {}, a), ca.id, cb.id);
  assert.equal((await route('caretaker-invitations/index', 'manager', {}, a)).status, 200);
  assert.equal((await route('dashboard/stats', 'manager', {}, a)).body?.totalProperties, 1);
  assert.equal((await route('properties/index', 'manager', { id: pb.id }, a)).status, 403);
  assert.equal((await route('leases/index', 'manager', { id: lb.id }, a)).status, 403);
  assert.equal((await route('tenants/index', 'manager', { id: tb.id }, a)).status, 404);

  await progress('other-role-reads');
  assertRows(await route('properties/index', 'landlordA'), pa.id, pb.id);
  assertRows(await route('properties/index', 'landlordB'), pb.id, pa.id);
  assert.equal((await route('properties/index', 'caretaker')).status, 403);
  assert.equal((await route('properties/index', 'tenantA')).status, 403);
  assertRows(await route('leases/index', 'caretaker'), la.id, lb.id);
  assertRows(await route('leases/index', 'tenantA'), la.id, lb.id);
  assertRows(await route('invoices/index', 'tenantA', {}), ia.id, ib.id, 'data');
  assertRows(await route('payments/index', 'tenantA', {}), paya.id, payb.id, 'data');
  await progress('manager-core-writes');
  const propertyCreate = await route('properties/index', 'manager', {}, a, 'POST', {
    name: 'Local Managed', address: 'Loopback', propertyType: 'apartment',
  });
  assert.equal(propertyCreate.status, 201);
  assert.equal(propertyCreate.body?.ownerId, a, 'manager must create under the landlord');
  const managedPropertyId = propertyCreate.body.id as string;
  assert.equal((await route('properties/index', 'manager', { id: managedPropertyId }, a, 'PUT',
    { name: 'Managed update' })).status, 200);
  assert.equal((await route('properties/index', 'manager', { id: pb.id }, a, 'PUT',
    { name: 'Forbidden update' })).status, 403);
  await progress('property-writes-passed');
  const unitCreate = await route('units/index', 'manager', {}, a, 'POST', {
    propertyId: managedPropertyId, unitNumber: 'LOCAL-M', rentAmount: '1000',
  });
  assert.equal(unitCreate.status, 201);
  const managedUnitId = unitCreate.body.id as string;
  assert.equal((await route('units/index', 'manager', {}, a, 'PUT', {
    id: managedUnitId, propertyId: managedPropertyId, unitNumber: 'LOCAL-M2', rentAmount: '1100',
  })).status, 200);
  assert.equal((await route('units/index', 'manager', {}, a, 'PUT', {
    id: ub.id, propertyId: pb.id, unitNumber: 'FORBIDDEN', rentAmount: '1100',
  })).status, 403);
  await progress('unit-writes-passed');
  const tenantCreate = await route('tenants/index', 'manager', {}, a, 'POST', {
    firstName: 'Local', lastName: 'Managed', email: `managed-${tag}@example.invalid`,
    phone: localPhone,
  });
  assert.equal(tenantCreate.status, 201);
  assert.equal(tenantCreate.body?.landlordId, a, 'manager must create tenant under the landlord');
  const managedTenantId = tenantCreate.body.id as string;
  assert.equal((await route('tenants/index', 'manager', { id: managedTenantId }, a, 'PUT',
    { firstName: 'Updated', lastName: 'Managed', email: `managed-${tag}@example.invalid`,
      phone: localPhone })).status, 200);
  assert.equal((await route('tenants/index', 'manager', { id: tb.id }, a, 'PUT',
    { firstName: 'Forbidden' })).status, 404);
  assert.equal((await route('tenants/index', 'manager', { id: managedTenantId, action: 'approve' },
    a, 'POST')).status, 200);
  await progress('tenant-writes-passed');
  const leaseCreate = await route('leases/index', 'manager', {}, a, 'POST', {
    tenantId: managedTenantId, unitId: managedUnitId, startDate: '2026-12-01',
    endDate: '2027-11-30', monthlyRent: 1100,
  });
  assert.equal(leaseCreate.status, 201);
  assert.equal(leaseCreate.body?.status, 'pending_landlord_signature');
  assert.equal(leaseCreate.body?.landlord_signed_by, null, 'manager must not sign for landlord');
  const managedLeaseId = leaseCreate.body.id as string;
  assert.equal((await route('leases/index', 'manager', { id: managedLeaseId }, a, 'PUT', {
    tenantId: managedTenantId, unitId: managedUnitId, startDate: '2026-12-02',
    endDate: '2027-11-30', monthlyRent: 1100,
  })).status, 200);
  assert.equal((await route('leases/index', 'manager', { id: lb.id }, a, 'PUT', {
    tenantId: tb.id, unitId: ub.id, startDate: '2026-12-02',
    endDate: '2027-11-30', monthlyRent: 1100,
  })).status, 403);
  assert.equal((await route('leases/index', 'manager', { id: managedLeaseId, action: 'landlord-sign' },
    a, 'POST')).status, 403);
  assert.equal((await route('leases/index', 'landlordA', { id: managedLeaseId, action: 'landlord-sign' },
    undefined, 'POST')).status, 200, 'landlord must retain signature authority');
  await progress('lease-writes-passed');
  assert.equal((await route('properties/index', 'tenantA', {}, undefined, 'POST', {
    name: 'Forbidden', address: 'Loopback', propertyType: 'apartment',
  })).status, 403);
  assert.equal((await route('payments/index', 'manager', {}, a, 'POST', {
    leaseId: managedLeaseId, amount: 100, dueDate: '2026-12-01',
  })).status, 403, 'manager must not gain payment posting authority');
  const [storedLease] = await sql`SELECT status, landlord_signed_by, created_by FROM public.leases
    WHERE id=${managedLeaseId}`;
  assert.equal(storedLease.status, 'pending_tenant_signature');
  assert.equal(storedLease.landlord_signed_by, a);
  assert.equal(storedLease.created_by, identities.manager.id);
  await progress('write-checks-complete');
  await progress('plan-check');
  const managerPlan = await route('subscription', 'manager', {}, a);
  const landlordPlan = await route('subscription', 'landlordA');
  assert.equal(managerPlan.status, 200);
  assert.equal(landlordPlan.status, 200);
  assert.equal(managerPlan.body?.access?.planCode, landlordPlan.body?.access?.planCode);
  assert.equal(managerPlan.body?.access?.legacyFreeEligible, landlordPlan.body?.access?.legacyFreeEligible);
  assert.equal(managerPlan.body?.usage?.activeUnits, landlordPlan.body?.usage?.activeUnits);
  await progress('revocation-check');
  await sql`UPDATE public.user_context_memberships SET status='revoked'
    WHERE user_id=${identities.manager.id} AND context_owner_id=${a} AND role='property_manager'`;
  console.error = () => undefined;
  let revokedManager;
  try { revokedManager = await route('auth', 'manager', { action: 'user' }, a); }
  finally { console.error = originalError; }
  assert.equal(revokedManager.status, 403, 'revoked manager context must not fall back to a profile role');
  await sql`UPDATE public.user_context_memberships SET status='active'
    WHERE user_id=${identities.manager.id} AND context_owner_id=${a} AND role='property_manager'`;
  await sql`UPDATE public.users SET status='suspended' WHERE id=${identities.manager.id}`;
  console.error = () => undefined;
  let suspendedManager;
  try { suspendedManager = await route('auth', 'manager', { action: 'user' }, a); }
  finally { console.error = originalError; }
  assert.equal(suspendedManager.status, 403, 'suspended profile must not use an active membership');

  await progress('complete');
  console.log(`LANDEE_MANAGER_FIXTURE_RESULT=${JSON.stringify({
    status: 'passed', candidateBaseSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    candidateWorktreeClean: execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() === '',
    syntheticIdentities: roles.length, syntheticLandlordPortfolios: 2,
    unassignedManagerDenied: true, revokedManagerDenied: true, suspendedManagerDenied: true,
    managerPortfolioReadRoutes: 11, crossOwnerDetailDenials: 3,
    managerCoreWriteChecks: 'property, unit, tenant, lease and landlord signature passed; payment posting denied',
    landlordCaretakerTenantRegressions: 'passed',
    inheritedPlanAndLegacyFreeAllowance: true,
    databaseTransportAdaptation: 'TLS disabled only in private loopback test copy',
    productionDataChanged: false,
  })}`);
} finally {
  await sql.end();
  await rm(copyRoot, { recursive: true, force: true });
}
// Supabase's local HTTP client retains idle sockets after assertions complete.
// This is a standalone disposable test process, so exit after cleanup.
process.exit(0);
