import { z } from "zod";
import { SAFE_SESSION_ID_RE, ToolDomainError, type ToolErrorCode, type ToolWarningCode } from "../adapters/types.js";
import { ALLOWED_EXPORT_EXTENSIONS, type OutputErrorCode, validateOutputFormatExtension } from "../output.js";
import { parseIsoDateBound, resolveTimeRange, type TimeRangeBounds } from "../storage/filters.js";

export {
  ALLOWED_EXPORT_EXTENSIONS,
  type OutputErrorCode,
  resolveTimeRange,
  SAFE_SESSION_ID_RE,
  type TimeRangeBounds,
  ToolDomainError,
  type ToolErrorCode,
  type ToolWarningCode,
  validateOutputFormatExtension,
};

export const ErrorCodeSchema = z.enum([
  "INVALID_ARGUMENT",
  "INVALID_TIME_RANGE",
  "SESSION_NOT_FOUND",
  "INVALID_SESSION_PREFIX",
  "AMBIGUOUS_SESSION_ID",
  "NO_ACTIVE_PROJECT",
  "INVALID_OUTPUT_PATH",
  "PATH_BLOCKED",
  "IO_ERROR",
  "EMBEDDING_UNAVAILABLE",
  "SYNC_FAILED",
  "STORE_ERROR",
]) satisfies z.ZodType<ToolErrorCode, ToolErrorCode>;

export const WarningCodeSchema = z.enum([
  "EMBEDDING_FALLBACK_TO_KEYWORD",
  "TRANSCRIPT_BUDGET_TRUNCATED",
  "FIELD_TRUNCATED",
  "MISSING_SESSIONS_SKIPPED",
  "MIXED_TOKEN_SOURCES",
  "ARTIFACT_SKIPPED",
  "SYNC_SKIPPED_COOLDOWN",
  "SYNC_CANCELLED",
  "SYNC_PARTIAL_FAILURE",
  "DELIVERY_UNVERIFIED",
]) satisfies z.ZodType<ToolWarningCode, ToolWarningCode>;

// Compile-time subset assertion: every OutputErrorCode must belong to ToolErrorCode.
type AssertAssignable<T extends U, U> = T;
export type _AssertOutputErrorCodeSubset = AssertAssignable<OutputErrorCode, ToolErrorCode>;

export const SessionIdSchema = z
  .string()
  .regex(SAFE_SESSION_ID_RE, "Session ID must be 1-128 characters matching [a-zA-Z0-9_-].");

export const NonEmptyString = z.string().trim().min(1);

export const NonZeroInt = z
  .number()
  .int()
  .refine((n) => n !== 0, "Value must be a non-zero integer.");

export const AdapterNameSchema = z.enum(["antigravity", "cursor"]);

export const LifecycleStatusSchema = z.enum(["completed", "interrupted_mid_turn", "in_flight", "orphaned"]);

export const FormatSchema = z.enum(["markdown", "json"]).default("markdown");

export const ScopeSchema = z.enum(["all", "workspace"]).default("all");

const ISO_TIME_RANGE_OPTIONS = {
  requireTimezone: true,
  allowNumericEpoch: false,
} as const;

export const IsoDateOrDateTimeSchema = z
  .string()
  .min(1)
  .superRefine((val, ctx) => {
    try {
      parseIsoDateBound(val, false, val, ISO_TIME_RANGE_OPTIONS);
    } catch (err: unknown) {
      ctx.addIssue({
        code: "custom",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

export const TimeRangeSchema = z
  .strictObject({
    start: IsoDateOrDateTimeSchema.optional(),
    end: IsoDateOrDateTimeSchema.optional(),
  })
  .superRefine((range, ctx) => {
    if (range.start === undefined && range.end === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Provide start, end, or both.",
      });
      return;
    }
    let startMs: number | null = null;
    let endMs: number | null = null;
    try {
      if (range.start !== undefined) {
        startMs = parseIsoDateBound(range.start, false, range.start, ISO_TIME_RANGE_OPTIONS);
      }
      if (range.end !== undefined) {
        endMs = parseIsoDateBound(range.end, true, range.end, ISO_TIME_RANGE_OPTIONS);
      }
    } catch {
      // Field-level IsoDateOrDateTimeSchema already recorded the validation issue.
      return;
    }
    if (startMs !== null && endMs !== null && startMs > endMs) {
      ctx.addIssue({
        code: "custom",
        message: "Invalid timeRange: start must be less than or equal to end.",
      });
    }
  });

export const NonNegativeBudgetSchema = z.number().int().min(0).nullable();

export const ExportPathSchema = z.string().trim().min(1);

export const SimpleDetailLevelSchema = z.enum(["compact", "full"]).default("compact");

export const TranscriptGranularDetailSchema = z
  .strictObject({
    dialogue: z.enum(["off", "user", "assistant", "both"]).optional(),
    executions: z.enum(["off", "summary", "args", "result", "error", "both"]).optional(),
    thinking: z.boolean().optional(),
    system: z.boolean().optional(),
  })
  .refine(
    (v) => !(v.dialogue === "off" && v.executions === "off" && v.thinking === false && v.system === false),
    "At least one transcript component must be enabled.",
  );

export const TranscriptDetailLevelSchema = z.union([z.enum(["compact", "full"]), TranscriptGranularDetailSchema]);

export const SessionFieldSchema = z.enum([
  "id",
  "title",
  "projectPath",
  "totalTurns",
  "totalSteps",
  "totalTokens",
  "createdAt",
  "lastActiveAt",
  "firstPrompt",
  "filesTouched",
  "artifacts",
  "errorCount",
  "role",
  "adapter",
  "metadata",
  "lifecycle",
  "parentId",
  "rootId",
  "depth",
]);

export const SearchFieldSchema = z.enum([
  "sessionId",
  "turnIndex",
  "score",
  "title",
  "role",
  "projectPath",
  "matchedUserPrompt",
  "matchedAssistantSnippet",
  "snippet",
  "createdAt",
  "conversationLink",
]);

export const StepFieldSchema = z.enum([
  "sessionId",
  "turnIndex",
  "stepIndex",
  "category",
  "kind",
  "type",
  "status",
  "toolName",
  "serverName",
  "filePath",
  "exitCode",
  "durationMs",
  "subagentSessionId",
  "createdAt",
  "content",
  "input",
  "output",
  "error",
]);

export const BenchmarkFieldSchema = z.enum([
  "sessionId",
  "title",
  "adapter",
  "role",
  "projectPath",
  "totalTurns",
  "totalSteps",
  "durationMs",
  "totalTokens",
  "inputTokens",
  "outputTokens",
  "cacheHitTokens",
  "cacheMissTokens",
  "costSavingsPercent",
  "errorCount",
  "toolCount",
  "topTools",
]);

export const GuideTopicSchema = z.enum([
  "general",
  "search",
  "artifacts",
  "subagents",
  "benchmarks",
  "debug_errors",
  "all",
]);

export const ErrorEnvelopeSchema = z.strictObject({
  error: z.strictObject({
    code: ErrorCodeSchema,
    message: z.string(),
    recovery: z.string().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const SYNC_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export type AdapterName = z.infer<typeof AdapterNameSchema>;
export type LifecycleStatus = z.infer<typeof LifecycleStatusSchema>;
export type OutputFormat = z.infer<typeof FormatSchema>;
export type SearchScope = z.infer<typeof ScopeSchema>;
export type TimeRangeInput = z.infer<typeof TimeRangeSchema>;
export type NonNegativeBudget = z.infer<typeof NonNegativeBudgetSchema>;
export type SimpleDetailLevel = z.infer<typeof SimpleDetailLevelSchema>;
export type TranscriptGranularDetail = z.infer<typeof TranscriptGranularDetailSchema>;
export type TranscriptDetailLevelInput = z.infer<typeof TranscriptDetailLevelSchema>;
export type SessionField = z.infer<typeof SessionFieldSchema>;
export type SearchField = z.infer<typeof SearchFieldSchema>;
export type StepField = z.infer<typeof StepFieldSchema>;
export type BenchmarkField = z.infer<typeof BenchmarkFieldSchema>;
export type GuideTopic = z.infer<typeof GuideTopicSchema>;
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

/**
 * Parses a structured ISO-8601 timeRange object into epoch millisecond bounds.
 * Rejects empty ranges, naive datetimes without timezone offsets, bare numeric epochs,
 * invalid calendar dates, and inverted ranges with ToolDomainError("INVALID_TIME_RANGE").
 */
export function parseIsoTimeRange(range: TimeRangeInput): TimeRangeBounds {
  if (range.start === undefined && range.end === undefined) {
    throw new ToolDomainError("INVALID_TIME_RANGE", "Invalid timeRange: provide start, end, or both.");
  }
  const start =
    range.start !== undefined ? parseIsoDateBound(range.start, false, range.start, ISO_TIME_RANGE_OPTIONS) : null;
  const end = range.end !== undefined ? parseIsoDateBound(range.end, true, range.end, ISO_TIME_RANGE_OPTIONS) : null;
  if (start === null && end === null) {
    throw new ToolDomainError("INVALID_TIME_RANGE", "Invalid timeRange: provide start, end, or both.");
  }
  if (start !== null && end !== null && start > end) {
    throw new ToolDomainError("INVALID_TIME_RANGE", "Invalid timeRange: start must be less than or equal to end.");
  }
  return { start, end };
}

export function formatErrorEnvelope(
  code: ToolErrorCode,
  message: string,
  opts?: { recovery?: string; details?: Record<string, unknown> },
): { isError: true; content: Array<{ type: "text"; text: string }> } {
  const envelope: ErrorEnvelope = {
    error: {
      code,
      message,
      ...(opts?.recovery !== undefined ? { recovery: opts.recovery } : {}),
      ...(opts?.details !== undefined ? { details: opts.details } : {}),
    },
  };
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(envelope),
      },
    ],
  };
}

export function formatWarningLine(code: ToolWarningCode, message: string): string {
  return `Warning [${code}]: ${message}`;
}
