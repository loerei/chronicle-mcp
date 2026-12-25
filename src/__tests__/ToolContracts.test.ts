import { describe, expect, it } from "vitest";
import { parseIsoDateBound, parseTimeRange } from "../storage/filters.js";
import {
  ALLOWED_EXPORT_EXTENSIONS,
  BenchmarkFieldSchema,
  ErrorCodeSchema,
  ErrorEnvelopeSchema,
  formatErrorEnvelope,
  formatWarningLine,
  GuideTopicSchema,
  NonNegativeBudgetSchema,
  parseIsoTimeRange,
  READ_ONLY_ANNOTATIONS,
  resolveTimeRange,
  SAFE_SESSION_ID_RE,
  SearchFieldSchema,
  SessionFieldSchema,
  SessionIdSchema,
  SimpleDetailLevelSchema,
  StepFieldSchema,
  SYNC_ANNOTATIONS,
  TimeRangeSchema,
  ToolDomainError,
  TranscriptDetailLevelSchema,
  TranscriptGranularDetailSchema,
  validateOutputFormatExtension,
  WarningCodeSchema,
} from "../tools/contracts.js";

describe("Tool Contracts (src/tools/contracts.ts)", () => {
  it("enforces SAFE_SESSION_ID_RE charset and exact 128/129 length boundaries", () => {
    expect(SAFE_SESSION_ID_RE.test("abc_123-XYZ")).toBe(true);
    expect(SessionIdSchema.safeParse("a".repeat(128)).success).toBe(true);
    expect(SessionIdSchema.safeParse("a".repeat(129)).success).toBe(false);
    expect(SessionIdSchema.safeParse("").success).toBe(false);
    expect(SessionIdSchema.safeParse("../outside").success).toBe(false);
    expect(SessionIdSchema.safeParse("id with space").success).toBe(false);
  });

  it("validates NonNegativeBudgetSchema (0, null, positive accepted; negative/float rejected)", () => {
    expect(NonNegativeBudgetSchema.safeParse(0).success).toBe(true);
    expect(NonNegativeBudgetSchema.safeParse(null).success).toBe(true);
    expect(NonNegativeBudgetSchema.safeParse(200).success).toBe(true);
    expect(NonNegativeBudgetSchema.safeParse(-1).success).toBe(false);
    expect(NonNegativeBudgetSchema.safeParse(1.5).success).toBe(false);
  });

  it("rejects unknown keys on z.strictObject schemas and validates detailLevel presets", () => {
    expect(SimpleDetailLevelSchema.parse(undefined)).toBe("compact");
    expect(SimpleDetailLevelSchema.safeParse("summary").success).toBe(false);

    expect(TranscriptDetailLevelSchema.safeParse("compact").success).toBe(true);
    expect(TranscriptDetailLevelSchema.safeParse("full").success).toBe(true);
    expect(TranscriptDetailLevelSchema.safeParse("summary").success).toBe(false);
    expect(TranscriptDetailLevelSchema.safeParse({ executions: "summary" }).success).toBe(true);
    expect(TranscriptDetailLevelSchema.safeParse({ unknownKey: true }).success).toBe(false);
    expect(
      TranscriptGranularDetailSchema.safeParse({
        dialogue: "off",
        executions: "off",
        thinking: false,
        system: false,
      }).success,
    ).toBe(false);
    expect(
      TranscriptGranularDetailSchema.safeParse({
        dialogue: "user",
        executions: "off",
        thinking: false,
        system: false,
      }).success,
    ).toBe(true);

    expect(
      ErrorEnvelopeSchema.safeParse({
        error: { code: "INVALID_ARGUMENT", message: "bad", extra: 1 },
      }).success,
    ).toBe(false);
  });

  it("validates canonical camelCase field enums and guide/code enums", () => {
    expect(SessionFieldSchema.safeParse("projectPath").success).toBe(true);
    expect(SessionFieldSchema.safeParse("project_path").success).toBe(false);
    expect(SessionFieldSchema.safeParse("sessionId").success).toBe(false);

    expect(SearchFieldSchema.safeParse("sessionId").success).toBe(true);
    expect(SearchFieldSchema.safeParse("id").success).toBe(false);
    expect(SearchFieldSchema.safeParse("prompt").success).toBe(false);

    expect(StepFieldSchema.safeParse("exitCode").success).toBe(true);
    expect(BenchmarkFieldSchema.safeParse("topTools").success).toBe(true);
    expect(GuideTopicSchema.safeParse("debug_errors").success).toBe(true);
    expect(ErrorCodeSchema.safeParse("INVALID_OUTPUT_PATH").success).toBe(true);
    expect(WarningCodeSchema.safeParse("DELIVERY_UNVERIFIED").success).toBe(true);

    expect(READ_ONLY_ANNOTATIONS.readOnlyHint).toBe(true);
    expect(SYNC_ANNOTATIONS.readOnlyHint).toBe(false);
  });

  it("re-exports ALLOWED_EXPORT_EXTENSIONS and validateOutputFormatExtension", () => {
    expect(ALLOWED_EXPORT_EXTENSIONS.has(".htm")).toBe(true);
    expect(ALLOWED_EXPORT_EXTENSIONS.has(".html")).toBe(true);
    expect(validateOutputFormatExtension("out.md", "markdown").ok).toBe(true);
    expect(validateOutputFormatExtension("out.txt", "markdown").ok).toBe(true);
    expect(validateOutputFormatExtension("out.json", "json").ok).toBe(true);
    expect(validateOutputFormatExtension("out.htm", "html").ok).toBe(true);
    const bad = validateOutputFormatExtension("out.md", "json");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.code).toBe("INVALID_OUTPUT_PATH");
    }
  });

  it("formats error envelopes and warning lines consistently", () => {
    const env = formatErrorEnvelope("SESSION_NOT_FOUND", "missing", { recovery: "call list_sessions" });
    expect(env.isError).toBe(true);
    expect(JSON.parse(env.content[0].text)).toEqual({
      error: {
        code: "SESSION_NOT_FOUND",
        message: "missing",
        recovery: "call list_sessions",
      },
    });
    expect(formatWarningLine("DELIVERY_UNVERIFIED", "no inbox adapter")).toBe(
      "Warning [DELIVERY_UNVERIFIED]: no inbox adapter",
    );
  });

  describe("TimeRangeSchema & parseIsoTimeRange (strict ISO-8601)", () => {
    it("accepts ISO dates and datetimes with explicit timezone offsets (Z, +07:00, -0500, lowercase t/z)", () => {
      expect(TimeRangeSchema.safeParse({ start: "2026-06-20", end: "2026-06-22" }).success).toBe(true);
      expect(TimeRangeSchema.safeParse({ start: "2026-06-20T00:00:00Z" }).success).toBe(true);
      expect(TimeRangeSchema.safeParse({ start: "2026-06-20t00:00:00z" }).success).toBe(true);
      expect(
        TimeRangeSchema.safeParse({ start: "2026-06-20T12:00:00+07:00", end: "2026-06-20T12:00:00-0500" }).success,
      ).toBe(true);

      const parsed = parseIsoTimeRange({ start: "2026-06-20", end: "2026-06-20" });
      expect(parsed).toEqual({
        start: Date.UTC(2026, 5, 20, 0, 0, 0, 0),
        end: Date.UTC(2026, 5, 20, 23, 59, 59, 999),
      });
    });

    it("rejects naive datetimes, bare numeric epochs, empty objects, invalid offsets, and rollover dates", () => {
      expect(TimeRangeSchema.safeParse({}).success).toBe(false);
      expect(TimeRangeSchema.safeParse({ start: "2026-06-20T12:00:00" }).success).toBe(false);
      expect(TimeRangeSchema.safeParse({ start: "1700000000" }).success).toBe(false);
      expect(TimeRangeSchema.safeParse({ start: "2026-06-20T00:00:00+24:00" }).success).toBe(false);
      expect(TimeRangeSchema.safeParse({ start: "2026-06-20T00:00:00+00:60" }).success).toBe(false);
      expect(TimeRangeSchema.safeParse({ start: "2024-02-29" }).success).toBe(true);
      expect(TimeRangeSchema.safeParse({ start: "2026-02-29" }).success).toBe(false);
      expect(TimeRangeSchema.safeParse({ start: "2026-02-30" }).success).toBe(false);
      expect(TimeRangeSchema.safeParse({ start: "2026-06-22", end: "2026-06-20" }).success).toBe(false);

      for (const bad of [
        {},
        { start: "2026-06-20T12:00:00" },
        { start: "1700000000" },
        { start: "2026-06-22", end: "2026-06-20" },
      ]) {
        try {
          parseIsoTimeRange(bad);
          expect.unreachable(`Expected ToolDomainError for ${JSON.stringify(bad)}`);
        } catch (err) {
          expect(err).toBeInstanceOf(ToolDomainError);
          expect((err as ToolDomainError).code).toBe("INVALID_TIME_RANGE");
        }
      }

      expect(() =>
        parseIsoDateBound("1700000000", false, "1700000000", {
          requireTimezone: true,
          allowNumericEpoch: false,
        }),
      ).toThrowError(ToolDomainError);
    });
  });

  describe("storage parseTimeRange / parseIsoDateBound / resolveTimeRange", () => {
    it("handles space-vs-T separators and numeric epoch second-vs-millisecond boundaries", () => {
      const spaceMs = parseIsoDateBound("2026-06-20 12:30:00Z", false, "2026-06-20 12:30:00Z");
      const tMs = parseIsoDateBound("2026-06-20T12:30:00Z", false, "2026-06-20T12:30:00Z");
      expect(spaceMs).toBe(tMs);

      expect(parseTimeRange("999999999:999999999")).toEqual({ start: 999999999, end: 999999999 });
      expect(parseTimeRange("1000000000:1000000000")).toEqual({ start: 1000000000000, end: 1000000000000 });
      expect(parseTimeRange("9999999999:9999999999")).toEqual({ start: 9999999999000, end: 9999999999000 });
    });

    it("validates pre-parsed TimeRangeBounds objects in resolveTimeRange", () => {
      expect(resolveTimeRange({ start: 100, end: 200 })).toEqual({ start: 100, end: 200 });
      expect(resolveTimeRange({ start: null, end: 200 })).toEqual({ start: null, end: 200 });
      expect(() => resolveTimeRange({ start: null, end: null })).toThrow(ToolDomainError);
      expect(() => resolveTimeRange({ start: Number.NaN, end: 200 })).toThrow(ToolDomainError);
      expect(() => resolveTimeRange({ start: 200, end: 100 })).toThrow(ToolDomainError);
    });
  });
});
