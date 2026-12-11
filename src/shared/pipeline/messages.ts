import { z } from "zod";

const id = z.guid();

/** pipeline.executions */
export const pipelineJobMessageSchema = z.object({ executionId: id });

/** step.<key> queues */
export const stepJobMessageSchema = z.object({
  executionId: id,
  stepExecutionId: id,
  waitState: z.record(z.string(), z.unknown()).optional(),
});

export const stepResultMessageSchema = z.looseObject({
  executionId: id,
  stepExecutionId: id,
});

export const connectorQueueMessageSchema = z.union([
  z.object({ mergeRunId: id }),
  z.object({ connectorRunId: id }),
]);

export class InvalidMessageError extends Error {
  constructor(queue: string, issues: string) {
    super(`Invalid message on ${queue}: ${issues}`);
    this.name = "InvalidMessageError";
  }
}

/** Parses a message body (JSON) with `schema`; throws InvalidMessageError when it does not fit. */
export function parseMessage<T extends z.ZodType>(
  queue: string,
  schema: T,
  content: Buffer | string
): z.infer<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(content.toString());
  } catch {
    throw new InvalidMessageError(queue, "body is not JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new InvalidMessageError(
      queue,
      parsed.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ")
    );
  }
  return parsed.data;
}
