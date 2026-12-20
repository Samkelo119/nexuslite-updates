export type CustomerScopeDecision = { creatorId: string } | { error: "owner_access_required" };

/** Admins cannot choose a customer owner; the Owner defaults to self and may request an account context. */
export function requestedCustomerCreatorId(role: string | undefined, userId: string, requestedId?: string): CustomerScopeDecision {
  if (role !== "owner" && requestedId) return { error: "owner_access_required" };
  return { creatorId: role === "owner" && requestedId ? requestedId : userId };
}
