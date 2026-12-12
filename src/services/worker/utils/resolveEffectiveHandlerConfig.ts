import { merge, pick } from "lodash-es";
import {
  formatHandlerConfigIssues,
  formatHandlerContextIssues,
  getHandlerContextReplaceKeys,
  hasHandlerContextSchema,
  validateHandlerConfig,
  validateHandlerContext,
} from "@/shared/handlers/catalog.ts";

export function extractStepContextOverride(
  pipelineContext: Record<string, unknown>,
  stepId: string
): Record<string, unknown> | undefined {
  const steps = pipelineContext.steps;
  if (steps === null || typeof steps !== "object" || Array.isArray(steps)) {
    return undefined;
  }
  const slice = (steps as Record<string, unknown>)[stepId];
  if (slice === null || typeof slice !== "object" || Array.isArray(slice)) {
    return undefined;
  }
  return slice as Record<string, unknown>;
}

export class EffectiveHandlerConfigError extends Error {
  constructor(
    message: string,
    readonly details?: Array<{ path: string; message: string }>
  ) {
    super(message);
    this.name = "EffectiveHandlerConfigError";
  }
}

/**
 * Keeps only the override fields the handler's context schema declares, as parsed by it, so a
 * run cannot change config-only fields (e.g. a push step's route). A handler without a context
 * schema takes no overrides.
 */
function sanitizeOverride(
  handlerKey: string,
  override: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (override === undefined || Object.keys(override).length === 0) return undefined;
  if (!hasHandlerContextSchema(handlerKey)) return undefined;
  const contextResult = validateHandlerContext(handlerKey, override);
  if (!contextResult.success) {
    const formatted = formatHandlerContextIssues(contextResult.issues);
    throw new EffectiveHandlerConfigError(formatted.error, formatted.details);
  }
  const parsed = contextResult.data ?? {};
  return pick(
    parsed,
    Object.keys(override).filter((key) => key in parsed)
  );
}

/**
 * Merges pipeline execution context step overrides onto static handlerConfig.
 * Context wins on conflicts (deep merge), except for the handler's `contextReplaces` keys,
 * which the context replaces whole. Validates override and merged config.
 */
export function resolveEffectiveHandlerConfig(args: {
  handlerKey: string;
  handlerConfig: Record<string, unknown> | null;
  pipelineContext: Record<string, unknown>;
  stepId: string;
}): Record<string, unknown> {
  const base = args.handlerConfig ?? {};
  const override = sanitizeOverride(
    args.handlerKey,
    extractStepContextOverride(args.pipelineContext, args.stepId)
  );

  let merged = base;
  if (override !== undefined && Object.keys(override).length > 0) {
    merged = merge({}, base, override);
    for (const key of getHandlerContextReplaceKeys(args.handlerKey)) {
      if (key in override) {
        merged[key] = override[key];
      }
    }
  }

  const configResult = validateHandlerConfig(args.handlerKey, merged);
  if (!configResult.success) {
    const formatted = formatHandlerConfigIssues(configResult.issues);
    throw new EffectiveHandlerConfigError(formatted.error, formatted.details);
  }

  return merged;
}
