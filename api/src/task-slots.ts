import { Schema } from "effect";

/** Public reads preserve SQLite slot drift for the response boundary to diagnose. */
export const PublicTaskSlots = Schema.Union([Schema.Number, Schema.String]);
