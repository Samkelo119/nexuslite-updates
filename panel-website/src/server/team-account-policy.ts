export function ownerMayDeleteSuperAdminDirectly(actorRole: string, targetRole: unknown): boolean {
  return actorRole === "owner" && targetRole === "super_admin";
}
