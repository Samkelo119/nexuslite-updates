export type ActivityCounterSample = {
  sessionId: string;
  entityId: string;
  downloadBytes: string;
  uploadBytes: string;
  updatedAt: string;
};

export type ActivitySpeed = { downloadBytesPerSecond: number; uploadBytesPerSecond: number };
export type ActivitySpeedSnapshot = {
  downloadBytes: bigint;
  uploadBytes: bigint;
  /** Timestamp at which the server accepted this cumulative counter sample. */
  sampledAt: number;
  /** Latest measured rate, held briefly while the UI sees the same server snapshot again. */
  rate?: ActivitySpeed;
};

export const ACTIVITY_RATE_HOLD_MS = 15_000;

/** Computes rates from server-side counter update times, not repeated UI poll times. */
export function measureActivitySpeeds(
  samples: ActivityCounterSample[],
  previous: Map<string, ActivitySpeedSnapshot>,
  observedAt: number,
): { rates: Record<string, ActivitySpeed>; snapshots: Map<string, ActivitySpeedSnapshot>; readyEntities: Set<string> } {
  const rates: Record<string, ActivitySpeed> = {};
  const snapshots = new Map<string, ActivitySpeedSnapshot>();
  const readyEntities = new Set<string>();

  for (const sample of samples) {
    let downloadBytes: bigint;
    let uploadBytes: bigint;
    const sampledAt = Date.parse(sample.updatedAt);
    try {
      downloadBytes = BigInt(sample.downloadBytes);
      uploadBytes = BigInt(sample.uploadBytes);
    } catch {
      continue;
    }
    if (!Number.isFinite(sampledAt) || downloadBytes < 0n || uploadBytes < 0n) continue;

    const prior = previous.get(sample.sessionId);
    let rate: ActivitySpeed = { downloadBytesPerSecond: 0, uploadBytesPerSecond: 0 };
    let ready = false;
    if (prior && sampledAt > prior.sampledAt && downloadBytes >= prior.downloadBytes && uploadBytes >= prior.uploadBytes) {
      const elapsedSeconds = (sampledAt - prior.sampledAt) / 1000;
      rate = {
        downloadBytesPerSecond: Number(downloadBytes - prior.downloadBytes) / elapsedSeconds,
        uploadBytesPerSecond: Number(uploadBytes - prior.uploadBytes) / elapsedSeconds,
      };
      ready = true;
    } else if (prior && sampledAt === prior.sampledAt && downloadBytes === prior.downloadBytes && uploadBytes === prior.uploadBytes) {
      // Polls can land between usage reports. Keep the last measured rate, rather than
      // turning every duplicate poll into a misleading 0 B/s; expire it if reports stop.
      const ageMs = Math.max(0, observedAt - prior.sampledAt);
      if (ageMs <= ACTIVITY_RATE_HOLD_MS && prior.rate) {
        rate = prior.rate;
        ready = true;
      }
    }

    const current = rates[sample.entityId] ?? { downloadBytesPerSecond: 0, uploadBytesPerSecond: 0 };
    current.downloadBytesPerSecond += rate.downloadBytesPerSecond;
    current.uploadBytesPerSecond += rate.uploadBytesPerSecond;
    rates[sample.entityId] = current;
    if (ready) readyEntities.add(sample.entityId);
    snapshots.set(sample.sessionId, { downloadBytes, uploadBytes, sampledAt, rate });
  }
  return { rates, snapshots, readyEntities };
}
