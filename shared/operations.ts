import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const operationSchema = z.object({
  id: z.string(),
  kind: z.string(),
  /** Sandbox name the operation works on. */
  target: z.string(),
  status: z.enum(["running", "done", "failed"]),
  error: z.string().nullable(),
  result: z.json().nullable(),
  startedAt: z.number(),
});
/** A sandbox operation; slow ones return as running and are polled with `operation.get`. */
export type OperationView = z.infer<typeof operationSchema>;

export const getOperationRpc = defineRpc({
  name: "operation.get",
  input: z.object({ id: z.string() }),
  output: operationSchema.nullable(),
});
