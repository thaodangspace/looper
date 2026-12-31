import { z } from "zod";

const errorCode = z.enum([
  "INVALID_INPUT", "NOT_FOUND", "CONFLICT", "UNAVAILABLE",
  "INCOMPATIBLE", "BLOCKED", "GAP", "INTERNAL",
]);
export type ErrorCode = z.infer<typeof errorCode>;

export const wireError = z.strictObject({
  code: errorCode,
  message: z.string().min(1).max(1024),
  retryable: z.boolean(),
  details: z.strictObject({
    firstSequence: z.int().positive().optional(),
    lastSequence: z.int().nonnegative().optional(),
  }),
});
export type WireError = z.infer<typeof wireError>;

// Never forward raw JSON, decoder diagnostics or validation issues to a peer.
export class ProtocolError extends Error {
  constructor(
    readonly code: "INVALID_INPUT" | "INCOMPATIBLE",
    message: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}
