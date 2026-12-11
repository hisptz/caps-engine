import type { ZodType } from "zod";
import { z } from "zod";
import type { HandlerOutputs } from "@/shared/handlers/plugin.ts";
import { getPlugin, PLUGIN_REGISTRY } from "@/shared/handlers/registry.ts";

/** JSON Schema object returned on GET /handlers (draft-2020-12). */
export type HandlerJsonSchema = Record<string, unknown>;

export type HandlerDescriptor = {
  key: string;
  displayName: string;
  description: string;
  tags: string[];
  queueName: string;
  schemas?: {
    config?: HandlerJsonSchema;
    context?: HandlerJsonSchema;
  };
  /** Fields of the step's result (`step_<n>_output.<key>`), for connector conditions */
  outputs: HandlerOutputs;
};

const JSON_SCHEMA_TARGET = "draft-2020-12" as const;

function zodToJsonSchema(schema: ZodType): HandlerJsonSchema {
  return z.toJSONSchema(schema, { target: JSON_SCHEMA_TARGET, io: "input" }) as HandlerJsonSchema;
}

function getRegistryConfigSchema(key: string): ZodType | undefined {
  return getPlugin(key)?.schemas.config;
}

function getRegistryContextSchema(key: string): ZodType | undefined {
  return getPlugin(key)?.schemas.context;
}

/** Context keys that replace the handler config value whole rather than merging into it. */
export function getHandlerContextReplaceKeys(handlerKey: string): string[] {
  return getPlugin(handlerKey)?.contextReplaces ?? [];
}

export function hasHandlerContextSchema(handlerKey: string): boolean {
  return getRegistryContextSchema(handlerKey) !== undefined;
}

export function listHandlerDescriptors(): HandlerDescriptor[] {
  const descriptors: HandlerDescriptor[] = [];
  for (const [key, entry] of PLUGIN_REGISTRY) {
    const schemas: HandlerDescriptor["schemas"] = {};
    if (entry.schemas.config) {
      schemas.config = zodToJsonSchema(entry.schemas.config);
    }
    if (entry.schemas.context) {
      schemas.context = zodToJsonSchema(entry.schemas.context);
    }
    descriptors.push({
      key,
      displayName: entry.displayName,
      description: entry.description,
      tags: entry.tags,
      queueName: entry.queueName,
      outputs: entry.outputs,
      ...(Object.keys(schemas).length > 0 ? { schemas } : {}),
    });
  }
  return descriptors;
}

export function getHandlerDescriptor(key: string): HandlerDescriptor | undefined {
  return listHandlerDescriptors().find((d) => d.key === key);
}

export function isKnownHandlerKey(key: string): boolean {
  return PLUGIN_REGISTRY.has(key);
}

export function getHandlerQueueName(key: string): string | undefined {
  return getPlugin(key)?.queueName;
}

/** Resolves the RabbitMQ queue for a pipeline step from its handler key. */
export function resolveStepQueueName(handlerKey: string): string | undefined {
  return getHandlerQueueName(handlerKey);
}

export type HandlerConfigValidationResult =
  | { success: true }
  | { success: false; issues: z.core.$ZodIssue[] };

export function validateHandlerConfig(
  handlerKey: string,
  handlerConfig: unknown
): HandlerConfigValidationResult {
  const configSchema = getRegistryConfigSchema(handlerKey);
  if (!configSchema) {
    return { success: true };
  }
  if (handlerConfig === undefined || handlerConfig === null) {
    return {
      success: false,
      issues: [
        {
          code: "custom",
          message: "handlerConfig is required for this handler",
          path: [],
        } as z.core.$ZodIssue,
      ],
    };
  }
  const result = configSchema.safeParse(handlerConfig);
  if (result.success) {
    return { success: true };
  }
  return { success: false, issues: result.error.issues };
}

export function formatHandlerConfigIssues(issues: z.core.$ZodIssue[]): {
  error: string;
  details: Array<{ path: string; message: string }>;
} {
  return {
    error: "Invalid handler configuration",
    details: issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    })),
  };
}

export type HandlerContextValidationResult =
  /** `data` is the parsed override (unknown keys stripped); absent when nothing was parsed */
  | { success: true; data?: Record<string, unknown> }
  | { success: false; issues: z.core.$ZodIssue[] };

export function validateHandlerContext(
  handlerKey: string,
  contextOverride: unknown
): HandlerContextValidationResult {
  const contextSchema = getRegistryContextSchema(handlerKey);
  if (!contextSchema) {
    return { success: true };
  }
  if (contextOverride === undefined || contextOverride === null) {
    return { success: true };
  }
  const result = contextSchema.safeParse(contextOverride);
  if (result.success) {
    return { success: true, data: result.data as Record<string, unknown> };
  }
  return { success: false, issues: result.error.issues };
}

export function formatHandlerContextIssues(issues: z.core.$ZodIssue[]): {
  error: string;
  details: Array<{ path: string; message: string }>;
} {
  return {
    error: "Invalid handler context",
    details: issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    })),
  };
}
