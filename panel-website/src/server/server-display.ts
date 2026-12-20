import { z } from "zod";

export const serverSpeedTierSchema = z.enum(["FAST", "SLOW"]);

const displaySchema = z.object({
  speedTier: serverSpeedTierSchema.optional(),
  serverMessage: z.string().trim().max(1000).optional(),
}).strict().refine((value) => value.speedTier !== undefined || value.serverMessage !== undefined);

export type ServerDisplayUpdate = z.infer<typeof displaySchema>;

export function parseServerDisplayUpdate(role: string | undefined, input: unknown):
  | { ok: true; value: ServerDisplayUpdate }
  | { ok: false; reason: "invalid" | "owner_required" } {
  const parsed = displaySchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  if (parsed.data.serverMessage !== undefined && role !== "owner") {
    return { ok: false, reason: "owner_required" };
  }
  return { ok: true, value: parsed.data };
}
