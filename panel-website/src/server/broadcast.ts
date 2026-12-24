import { z } from "zod";

export const broadcastAudienceSchema = z.enum(["customers", "free_plugs", "all", "all_users"]).default("customers");
export const broadcastRequestSchema = z.object({
  message: z.string().trim().min(1).max(1000),
  audience: broadcastAudienceSchema,
  ownerUserId: z.string().uuid().optional(),
});

export type BroadcastAudience = z.infer<typeof broadcastAudienceSchema>;

export function broadcastWritesCustomers(audience: BroadcastAudience): boolean {
  return audience === "customers" || audience === "all" || audience === "all_users";
}

export function broadcastWritesFreePlugs(audience: BroadcastAudience): boolean {
  return audience === "free_plugs" || audience === "all" || audience === "all_users";
}

export function broadcastUsesAllCustomerWorkspaces(audience: BroadcastAudience): boolean {
  return audience === "all_users";
}

export function broadcastAudienceAllowedForRole(role: string | undefined, audience: BroadcastAudience): boolean {
  return role === "owner" || audience === "customers";
}

export function broadcastCounts(customerRecipientCount: number, activePublicPlugCount: number) {
  return {
    customerRecipientCount,
    activePublicPlugCount,
    freePlugReachProxy: activePublicPlugCount,
  };
}
