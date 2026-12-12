import { randomUUID } from "node:crypto";
import path from "node:path";
import { env } from "@/shared/utils/env.ts";
import { StepPermanentError } from "@/services/worker/types/service.ts";

/** Basename for a DataValueSet JSON file under OUTPUTS_DIR (unique per run). */
export function uniqueDataValueSetFilename(prefix: string): string {
  const safe = prefix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "datavalueset";
  return `${safe}-${randomUUID()}.json`;
}

/**
 * Absolute path of a file a previous step left under OUTPUTS_DIR. The name comes from step
 * input, so it must be a bare file name: no folders, no `..`, nothing that resolves outside
 * OUTPUTS_DIR. Throws `StepPermanentError` otherwise (another attempt cannot help).
 */
export function resolveOutputFile(filename: string): string {
  const root = path.resolve(env.OUTPUTS_DIR);
  const isBareName =
    filename.length > 0 &&
    filename === path.basename(filename) &&
    !filename.includes("/") &&
    !filename.includes("\\") &&
    !filename.includes("\0") &&
    filename !== "." &&
    filename !== "..";
  const filePath = path.resolve(root, filename);
  if (!isBareName || path.dirname(filePath) !== root) {
    throw new StepPermanentError(
      `Refusing to read "${filename}": the previous step's file must be a plain file name under the outputs folder`
    );
  }
  return filePath;
}
