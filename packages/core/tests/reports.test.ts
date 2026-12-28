import { describe, expect, it } from "vitest";
import { compareReports, createHtmlReport, evaluateSeverityThreshold, formatSkippedFileReasons, stableFindingId } from "../src/reports.js";

const check = (id: string, severity: "critical" | "recommended" | "optional", status: "pass" | "warning" | "fail" | "skipped", category = "project") => ({ id, name: id, severity, status, category });

describe("report comparison", () => {
  it("uses stable scanner identifiers and detects introduced, resolved, severity, and status changes", () => {
    const previous = { scannerVersion: "5.0", scanCompleteness: "complete", score: 60, checks: [check("readme", "critical", "fail"), check("tests", "recommended", "fail"), check("dependabot", "optional", "skipped", "security")] };
    const current = { scannerVersion: "5.0", scanCompleteness: "complete", score: 75, checks: [check("readme", "critical", "warning"), check("tests", "recommended", "pass"), check("dependabot", "recommended", "skipped", "security"), check("secrets", "critical", "warning", "secrets")] };
    const comparison = compareReports(previous, current);
    expect(stableFindingId({ id: "readme" } as never)).toBe("readme");
    expect(comparison.compatible).toBe(true);
    expect(comparison.scoreDifference).toBe(15);
    expect(comparison.newlyIntroduced.map(change => change.id)).toEqual(["secrets"]);
    expect(comparison.resolved.map(change => change.id)).toEqual(["tests"]);
    expect(comparison.severityChanged.map(change => change.id)).toEqual(["dependabot"]);
    expect(comparison.statusChanged.some(change => change.id === "readme")).toBe(true);
    expect(comparison.improvements.length).toBeGreaterThan(0);
    expect(comparison.regressions.length).toBeGreaterThan(0);
    expect(comparison.groups.some(group => group.category === "secrets" && group.severity === "critical")).toBe(true);
  });

  it("handles missing, incompatible, and partially malformed reports without throwing", () => {
    expect(compareReports(undefined, { score: 80, checks: [] })).toMatchObject({ compatible: false, previousScore: null, currentScore: 80, scoreDifference: null });
    const result = compareReports({ score: "bad", checks: [] }, { score: 50, checks: [{ id: "x", status: "unknown", severity: "critical" }] });
    expect(result.compatible).toBe(false);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("does not call unmatched findings new or resolved across scanner versions", () => {
    const previous = { scannerVersion: "4.0", score: 72, checks: [check("old-check", "critical", "fail")] };
    const current = { scannerVersion: "5.0", score: 80, checks: [check("new-check", "critical", "fail")] };
    const result = compareReports(previous, current);
    expect(result.compatible).toBe(false);
    expect(result.scoreDifference).toBeNull();
    expect(result.newlyIntroduced).toEqual([]);
    expect(result.resolved).toEqual([]);
    expect(result.warnings[0]).toContain("Scanner versions are missing or different");
  });

  it("treats reports without scanner versions as incompatible", () => {
    const result = compareReports({ score: 60, checks: [check("old", "critical", "fail")] }, { score: 80, checks: [check("new", "critical", "fail")] });
    expect(result.compatible).toBe(false);
    expect(result.scoreDifference).toBeNull();
    expect(result.newlyIntroduced).toEqual([]);
    expect(result.resolved).toEqual([]);
  });

  it("does not treat a skipped check as a resolved finding or improvement", () => {
    const result = compareReports({ scannerVersion: "5.0", scanCompleteness: "complete", score: 60, checks: [check("security", "critical", "fail")] }, { scannerVersion: "5.0", scanCompleteness: "complete", score: 60, checks: [check("security", "critical", "skipped")] });
    expect(result.resolved).toEqual([]);
    expect(result.improvements.some(change => change.id === "security")).toBe(false);
    expect(result.statusChanged.some(change => change.id === "security")).toBe(true);
  });

  it("withholds score and finding changes when either report is partial or completeness is unknown", () => {
    const complete = { scannerVersion: "5.0", scanCompleteness: "complete", score: 60, checks: [check("security", "critical", "fail")] };
    const partial = { scannerVersion: "5.0", scanCompleteness: "partial", score: 90, checks: [check("security", "critical", "warning")] };
    const comparison = compareReports(complete, partial);
    expect(comparison.compatible).toBe(true);
    expect(comparison.scoreDifference).toBeNull();
    expect(comparison.statusChanged).toEqual([]);
    expect(comparison.improvements).toEqual([]);
    expect(comparison.warnings.some(warning => warning.includes("partial or has unknown completeness"))).toBe(true);
    const legacy = compareReports({ scannerVersion: "5.0", score: 60, checks: [] }, complete);
    expect(legacy.scoreDifference).toBeNull();
    expect(legacy.warnings.some(warning => warning.includes("partial or has unknown completeness"))).toBe(true);
    const malformedSelective = compareReports(complete, { scannerVersion: "5.0", schemaVersion: 3, scanCompleteness: "complete", score: 99, checks: [] });
    expect(malformedSelective.scoreDifference).toBeNull();
    expect(malformedSelective.warnings.some(warning => warning.includes("partial or has unknown completeness"))).toBe(true);
  });

  it("rejects inventory-only results from scored comparison and validates schema 4 coverage", () => {
    const inventory = compareReports({ analysisMode: "inventory", inventorySchemaVersion: 1, complete: true }, { score: 90, checks: [] });
    expect(inventory.scoreDifference).toBeNull();
    expect(inventory.warnings.join(" ")).toContain("inventory-only");
    const malformed = compareReports({ schemaVersion: 4, analysisMode: "full", scanCompleteness: "complete", scannerVersion: "5", score: 80, checks: [], coverage: { inventoryComplete: true, filesInventoried: "many", filesRetrieved: 2, filesContentInspected: 2, limitations: [] } }, { schemaVersion: 4, analysisMode: "full", scanCompleteness: "complete", scannerVersion: "5", score: 90, checks: [], coverage: { inventoryComplete: true, filesInventoried: 2, filesRetrieved: 2, filesContentInspected: 2, limitations: [] } });
    expect(malformed.scoreDifference).toBeNull();
    expect(malformed.warnings.join(" ")).toContain("malformed coverage counts");
  });

  it("withholds score movement when schema 4 coverage reports an incomplete inventory", () => {
    const full = (score: number) => ({ schemaVersion: 4, analysisMode: "full", scanCompleteness: "complete", scannerVersion: "0.8.0", score, checks: [check("readme", "critical", "pass")], coverage: { inventoryComplete: false, filesInventoried: 4, filesRetrieved: 4, filesContentInspected: 1, limitations: [] } });
    const comparison = compareReports(full(70), full(95));
    expect(comparison.scoreDifference).toBeNull();
    expect(comparison.statusChanged).toEqual([]);
  });
});

describe("HTML export safety", () => {
  it("escapes untrusted report content, omits unsafe URLs, and redacts secret values", () => {
    const token = `ghp_${"A".repeat(32)}`;
    const html = createHtmlReport({ score: 72, repository: "<img src=x onerror=alert(1)>", checks: [
      { id: "secrets", name: `Secret ${token}`, category: "secrets", severity: "critical", status: "warning", message: token, recommendation: token, whyItMatters: token, evidence: [`src/config.ts:2 ${token}`], scoreImpact: 3, scoreExplanation: token },
      { id: "readme", name: "<script>alert(1)</script>", category: "documentation", severity: "critical", status: "fail", message: "<img src=x onerror=alert(1)>", recommendation: "Fix <b>content</b>", whyItMatters: "Read < safely", evidence: ["README.md:1"] }
    ] }, { repositoryUrl: "javascript:alert(1)", scanDate: "2026-01-02T00:00:00Z" });
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain(token);
    expect(html).not.toContain("href=\"javascript:");
    expect(html).not.toContain("<script>");
    expect(html).toContain("Secret values are withheld");
  });

  it("rejects missing or incompatible report payloads", () => {
    expect(() => createHtmlReport(null)).toThrow("report object is required");
    expect(() => createHtmlReport({ checks: [] })).toThrow("valid score or checks array");
  });

  it("strips URL query data and tolerates invalid scan dates", () => {
    const html = createHtmlReport({ score: 72, checks: [] }, {
      repositoryUrl: "https://github.com/octo/demo?token=private-query-data#private",
      scanDate: new Date(Number.NaN)
    });
    expect(html).toContain("https://github.com/octo/demo");
    expect(html).not.toContain("?token=");
    expect(html).toContain("Unknown scan date");
  });

  it("marks partial and legacy report completeness in HTML exports", () => {
    const partial = createHtmlReport({ schemaVersion: 2, scanCompleteness: "partial", score: 55, checks: [] });
    const legacy = createHtmlReport({ score: 55, checks: [] });
    expect(partial).toContain("Partial scan");
    expect(legacy).toContain("Completeness unknown");
    expect(createHtmlReport({ schemaVersion: 3, scanCompleteness: "complete", score: 55, checks: [] })).toContain("Completeness unknown");
  });

  it("exports selective scope and safely escapes excluded paths", () => {
    const html = createHtmlReport({ schemaVersion: 3, scanCompleteness: "complete", score: 60, checks: [], selectiveScan: {
      commitSha: "a".repeat(40), userConfirmed: true,
      exclusions: [{ path: "assets/<img src=x>", kind: "directory", excludedFileCount: 4, excludedDirectoryCount: 1 }],
      excludedFileCount: 4, excludedDirectoryCount: 1, uninspectedSymlinkCount: 0,
      affectedCheckIds: ["suspected-secrets"], limitations: ["Selective scan only."]
    } });
    expect(html).toContain("Selective scan scope");
    expect(html).toContain("Partial scan");
    expect(html).toContain("a".repeat(40));
    expect(html).toContain("assets/&lt;img src=x&gt;");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("suspected-secrets");
  });

  it("exports schema 4 coverage while escaping sample paths and redacting secrets", () => {
    const token = `ghp_${"A".repeat(32)}`;
    const html = createHtmlReport({ schemaVersion: 4, analysisMode: "selective", scanCompleteness: "partial", score: 75, checks: [], coverage: { inventoryComplete: true, filesInventoried: 10, filesRetrieved: 8, filesContentInspected: 3, filesMetadataOnly: 5, bytesInventoried: 1000, bytesRetrieved: 800, bytesContentInspected: 100, filesSkippedByReason: { excluded: 2 }, limitations: [{ reason: "user-confirmed-exclusion", count: 2, unit: "file", bytes: 200, samplePaths: [`assets/<img>${token}`], affectedCheckIds: ["suspected-secrets"] }] } });
    expect(html).toContain("Scan coverage");
    expect(html).toContain("assets/&lt;img&gt;[REDACTED]");
    expect(html).not.toContain(token);
    expect(html).not.toContain("<img>");
    expect(() => createHtmlReport({ inventorySchemaVersion: 1, analysisMode: "inventory", coverage: {} })).toThrow("no health score");
  });

  it("renders shared skip-reason labels in HTML with escaped and redacted reason text", () => {
    const token = `ghp_${"A".repeat(32)}`;
    const reasons = formatSkippedFileReasons({ "unsupported-binary-format": 2, "individual-text-size-limit": 1, "user-confirmed-exclusion": 3, [`custom-${token}`]: null });
    expect(reasons).toEqual([
      "Metadata-only: unsupported binary format: 2 file(s)",
      "Skipped: individual text-size limit: 1 file(s)",
      "User-confirmed exclusion (not retrieved): 3 file(s)",
      "Custom [REDACTED]: unknown count"
    ]);
    const html = createHtmlReport({ score: 80, schemaVersion: 4, analysisMode: "full", scanCompleteness: "complete", checks: [], coverage: { inventoryComplete: true, filesInventoried: 3, filesRetrieved: 3, filesContentInspected: 0, filesMetadataOnly: 3, bytesInventoried: 10, bytesRetrieved: 10, bytesContentInspected: 0, filesSkippedByReason: { "unsupported-binary-format": 2, "individual-text-size-limit": 1, [`custom-${token}`]: null }, limitations: [] } });
    expect(html).toContain("Metadata-only: unsupported binary format: 2 file(s)");
    expect(html).toContain("Custom [REDACTED]: unknown count");
    expect(html).not.toContain(token);
  });
});

describe("severity threshold behavior", () => {
  const report = { score: 70, checks: [check("critical-pass", "critical", "pass"), check("recommended-warning", "recommended", "warning"), check("optional-fail", "optional", "fail"), check("critical-skipped", "critical", "skipped")] };
  it("fails only when an active non-passing check reaches the configured threshold", () => {
    expect(evaluateSeverityThreshold(report, "critical").shouldFail).toBe(false);
    expect(evaluateSeverityThreshold(report, "recommended")).toMatchObject({ shouldFail: true, matchedIds: ["recommended-warning"] });
    expect(evaluateSeverityThreshold(report, "optional").matchedIds).toEqual(["recommended-warning", "optional-fail"]);
    expect(evaluateSeverityThreshold(report, "none").shouldFail).toBe(false);
  });
  it("reports malformed threshold input without claiming a match", () => {
    expect(evaluateSeverityThreshold({ score: 20 }, "critical")).toMatchObject({ valid: false, shouldFail: false });
  });
});
