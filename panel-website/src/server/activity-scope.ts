export type ActivityWorkspaceScope = { creatorId: string; includeFreePlugSessions: boolean };

/** The caller resolves/authorizes the selected creator before building this scope. */
export function activityWorkspaceScope(
  role: string | undefined,
  authenticatedUserId: string,
  resolvedCreatorId: string = authenticatedUserId,
): ActivityWorkspaceScope {
  return { creatorId: resolvedCreatorId, includeFreePlugSessions: role === "owner" || role === "super_admin" };
}
