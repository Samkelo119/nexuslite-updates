export function isMissingDurationSecondsColumn(error: unknown): boolean {
  const details = error as { code?: unknown; message?: unknown } | null;
  return details?.code === "ER_BAD_FIELD_ERROR" &&
    typeof details.message === "string" &&
    details.message.includes("duration_seconds");
}

export function durationSecondsSelect(hasDurationSeconds: boolean): string {
  return hasDurationSeconds
    ? "p.duration_seconds AS durationSeconds"
    : "CAST(CAST(p.days AS UNSIGNED) * 86400 AS CHAR) AS durationSeconds";
}
