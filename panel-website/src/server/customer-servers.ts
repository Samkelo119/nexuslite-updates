export function normalizeCustomerServerIds(defaultServerId: string, requestedServerIds?: string[]): string[] | null {
  const serverIds = [...new Set(requestedServerIds ?? [defaultServerId])];
  if (!defaultServerId || serverIds.length === 0 || !serverIds.includes(defaultServerId)) return null;
  return serverIds;
}

export function customerMaySelectServer(serverId: string, assignedServerIds: readonly string[]): boolean {
  return assignedServerIds.includes(serverId);
}
