export type ActivityWorkspaceScope = { creatorId: string; includeFreePlugSessions: boolean };

/** Activity never accepts an Owner-selected Admin context; each role starts in its own workspace. */
export function activityWorkspaceScope(role: string | undefined, authenticatedUserId: string): ActivityWorkspaceScope {
  return { creatorId: authenticatedUserId, includeFreePlugSessions: role === "owner" };
}
