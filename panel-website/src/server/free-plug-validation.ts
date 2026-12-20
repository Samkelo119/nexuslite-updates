import { z } from "zod";

/** Accept the MySQL TINYINT representations returned by legacy panel clients, then normalize to boolean. */
export const freePlugActiveSchema = z
  .union([z.boolean(), z.literal(0), z.literal(1), z.literal("0"), z.literal("1")])
  .transform((value) => value === true || value === 1 || value === "1");
