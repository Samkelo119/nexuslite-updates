import { z } from "zod";

export const freePlugNoteSchema = z.string().trim().max(1000).default("");
