export type ContextMembership = { role: string; context_owner_id: string };

export function selectTrustedAuthority(
  memberships: ContextMembership[],
  requestedRole?: string,
  requestedOwner?: string,
  preferredRole?: string,
) {
  const ordered = [...memberships].sort((a, b) =>
    a.role.localeCompare(b.role) || a.context_owner_id.localeCompare(b.context_owner_id));
  const requested = ordered.find((membership) =>
    (!requestedRole || membership.role === requestedRole)
    && (!requestedOwner || membership.context_owner_id === requestedOwner));
  if (requestedRole || requestedOwner) return requested || null;
  return ordered.find((membership) => membership.role === preferredRole) || ordered[0] || null;
}
