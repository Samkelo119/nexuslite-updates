export type CustomerScopeDecision = { creatorId: string } | { error: "owner_access_required" };

/** Admins stay in their own workspace; Owners and Super Admins may request a child Admin workspace. */
export function requestedCustomerCreatorId(role: string | undefined, userId: string, requestedId?: string): CustomerScopeDecision {
  if (role !== "owner" && role !== "super_admin" && requestedId) return { error: "owner_access_required" };
  return { creatorId: (role === "owner" || role === "super_admin") && requestedId ? requestedId : userId };
}
