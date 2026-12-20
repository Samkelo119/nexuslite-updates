export type ActivityPresenceDevice = { deviceId: string; status: string };
export type ActivityPresenceSession = { deviceId: string };

/** A recent session is online only when its assigned device registration is approved. */
export function getOnlineActivityDeviceIds(
  devices: readonly ActivityPresenceDevice[],
  sessions: readonly ActivityPresenceSession[],
): Set<string> {
  const approvedDeviceIds = new Set(
    devices.filter((device) => device.status === "approved").map((device) => device.deviceId),
  );
  return new Set(sessions.filter((session) => approvedDeviceIds.has(session.deviceId)).map((session) => session.deviceId));
}
