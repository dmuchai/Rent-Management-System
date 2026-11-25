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
