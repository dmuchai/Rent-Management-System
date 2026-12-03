import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { selectTrustedAuthority } from '../api/_lib/authority.js';

const memberships = [
  { role: 'landlord', context_owner_id: 'self' },
  { role: 'property_manager', context_owner_id: 'owner-a' },
];

test('manager preference selects only a persisted active membership', () => {
  assert.deepEqual(selectTrustedAuthority(memberships, undefined, undefined, 'property_manager'), memberships[1]);
  assert.deepEqual(selectTrustedAuthority([...memberships].reverse(), undefined, undefined, 'property_manager'), memberships[1]);
});

test('requested owner and role must match the same trusted membership', () => {
  assert.deepEqual(selectTrustedAuthority(memberships, 'property_manager', 'owner-a'), memberships[1]);
  assert.equal(selectTrustedAuthority(memberships, 'property_manager', 'other-owner'), null);
  assert.equal(selectTrustedAuthority(memberships, 'landlord', 'owner-a'), null);
  assert.equal(selectTrustedAuthority([], undefined, undefined, 'property_manager'), null);
});

test('caretaker resolves only an active landlord context, including an explicit selection', () => {
  const active = [{ role: 'caretaker', context_owner_id: 'owner-a' }];
  assert.deepEqual(selectTrustedAuthority(active, undefined, undefined, 'caretaker'), active[0]);
  assert.deepEqual(selectTrustedAuthority(active, 'caretaker', 'owner-a', 'caretaker'), active[0]);
  assert.equal(selectTrustedAuthority(active, 'caretaker', 'owner-b', 'caretaker'), null);
  assert.equal(selectTrustedAuthority(active, 'landlord', 'owner-a', 'caretaker'), null);
  assert.equal(selectTrustedAuthority([], undefined, undefined, 'caretaker'), null);
});

test('a stale selected context cannot silently select a different role or owner', () => {
  const active = [
    { role: 'caretaker', context_owner_id: 'owner-a' },
    { role: 'tenant', context_owner_id: 'owner-b' },
  ];
  assert.equal(selectTrustedAuthority(active, 'caretaker', 'owner-b', 'caretaker'), null);
  assert.equal(selectTrustedAuthority(active, 'property_manager', 'owner-a', 'caretaker'), null);
  assert.deepEqual(selectTrustedAuthority(active, 'tenant', 'owner-b', 'caretaker'), active[1]);
});
