import type { CheckSeverity, CheckStatus, RepositoryCheck, RepositoryReport } from "./index.js";

const severities = ["critical", "recommended", "optional"] as const;
const statuses = ["pass", "warning", "fail", "skipped"] as const;
const severityRank: Record<CheckSeverity, number> = { critical: 3, recommended: 2, optional: 1 };

export function stableFindingId(check: Pick<RepositoryCheck, "id">): string {
  return check.id.trim();
}

export type ComparisonKind = "introduced" | "resolved" | "severity-changed" | "status-changed" | "score-changed";
export interface ComparisonEvent {
  kind: ComparisonKind;
  id: string;
  name: string;
  category: string;
  severity: CheckSeverity | "optional";
  previousSeverity?: CheckSeverity;
  currentSeverity?: CheckSeverity;
  previousStatus?: CheckStatus;
  currentStatus?: CheckStatus;
  message: string;
}
export interface ComparisonGroup { category: string; severity: CheckSeverity | "optional"; changes: ComparisonEvent[]; }
export interface ReportComparison {
  compatible: boolean;
  warnings: string[];
  previousScore: number | null;
  currentScore: number | null;
  scoreDifference: number | null;
  newlyIntroduced: ComparisonEvent[];
  resolved: ComparisonEvent[];
  severityChanged: ComparisonEvent[];
  statusChanged: ComparisonEvent[];
  improvements: ComparisonEvent[];
  regressions: ComparisonEvent[];
  groups: ComparisonGroup[];
}

interface NormalizedCheck {
  id: string;
  name: string;
  category: string;
  severity: CheckSeverity;
  status: CheckStatus;
}
interface NormalizedReport { score: number; checks: NormalizedCheck[]; scannerVersion?: string; scanCompleteness: "complete" | "partial" | "unknown"; analysisMode?: "full" | "selective"; }

function normalizeReport(input: unknown, label: string, warnings: string[]): NormalizedReport | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) { warnings.push(`${label} report is missing or is not an object.`); return undefined; }
  let value = input as Record<string, unknown>;
  if (value.report && typeof value.report === "object" && !Array.isArray(value.report)) value = value.report as Record<string, unknown>;
  if (value.analysisMode === "inventory" || value.inventorySchemaVersion === 1) { warnings.push(`${label} is an inventory-only result and has no repository health score to compare.`); return undefined; }
  if (typeof value.score !== "number" || !Number.isFinite(value.score) || value.score < 0 || value.score > 100) { warnings.push(`${label} report has a missing or invalid score.`); return undefined; }
  if (value.schemaVersion === 4 && ((value.analysisMode !== "full" && value.analysisMode !== "selective") || !value.coverage || typeof value.coverage !== "object" || Array.isArray(value.coverage))) { warnings.push(`${label} schema version 4 report has incompatible analysis-mode or coverage metadata.`); return undefined; }
  if (!Array.isArray(value.checks)) { warnings.push(`${label} report has no compatible checks array.`); return undefined; }
  const checks: NormalizedCheck[] = [];
  const seen = new Set<string>();
  value.checks.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { warnings.push(`${label} check ${index + 1} was ignored because it is not an object.`); return; }
    const check = raw as Record<string, unknown>;
    if (typeof check.id !== "string" || !check.id.trim() || !severities.includes(check.severity as CheckSeverity) || !statuses.includes(check.status as CheckStatus)) {
      warnings.push(`${label} check ${index + 1} was ignored because its identifier, severity, or status is incompatible.`); return;
    }
    const id = check.id.trim();
    if (seen.has(id)) { warnings.push(`${label} contains duplicate finding identifier '${id}'; later duplicates were ignored.`); return; }
    seen.add(id);
    checks.push({ id, name: typeof check.name === "string" ? check.name : id, category: typeof check.category === "string" ? check.category : "uncategorized", severity: check.severity as CheckSeverity, status: check.status as CheckStatus });
  });
  const hasSelectiveScope = !!value.selectiveScan && typeof value.selectiveScan === "object" && !Array.isArray(value.selectiveScan);
  const coverage = value.coverage as Record<string, unknown> | undefined;
  const validCoverageCount = (item: unknown) => item === null || (typeof item === "number" && Number.isSafeInteger(item) && item >= 0);
  const invalidCoverage = value.schemaVersion === 4 && (typeof coverage?.inventoryComplete !== "boolean" || !validCoverageCount(coverage.filesInventoried) || !validCoverageCount(coverage.filesRetrieved) || !validCoverageCount(coverage.filesContentInspected) || !Array.isArray(coverage.limitations));
  if (invalidCoverage) { warnings.push(`${label} schema version 4 report has malformed coverage counts.`); return undefined; }
  const scanCompleteness = hasSelectiveScope || value.schemaVersion === 4 && (value.analysisMode === "selective" || coverage?.inventoryComplete === false) ? "partial" : value.schemaVersion === 3 ? "unknown" : value.scanCompleteness === "complete" || value.scanCompleteness === "partial" ? value.scanCompleteness : "unknown";
  return { score: value.score, checks, scannerVersion: typeof value.scannerVersion === "string" ? value.scannerVersion : undefined, scanCompleteness, ...(value.analysisMode === "full" || value.analysisMode === "selective" ? { analysisMode: value.analysisMode } : {}) };
}

function isActive(check: NormalizedCheck | undefined): check is NormalizedCheck {
  return !!check && (check.status === "fail" || check.status === "warning");
}

export function compareReports(previousInput: unknown, currentInput: unknown): ReportComparison {
  const warnings: string[] = [];
  const previous = normalizeReport(previousInput, "Previous", warnings);
  const current = normalizeReport(currentInput, "Current", warnings);
  const versionsCompatible = !!previous && !!current && typeof previous.scannerVersion === "string" && previous.scannerVersion.length > 0 && previous.scannerVersion === current.scannerVersion;
  if (previous && current && !versionsCompatible) warnings.push("Scanner versions are missing or different. Only matching finding IDs are compared; unmatched findings and score movement are not treated as comparable.");
  const completeScopes = !!previous && !!current && previous.scanCompleteness === "complete" && current.scanCompleteness === "complete" && (!previous.analysisMode || !current.analysisMode || previous.analysisMode === current.analysisMode);
  if (previous && current && !completeScopes) warnings.push("At least one report is partial or has unknown completeness. Score movement and finding changes are withheld because inspection scopes may differ.");
  const base: ReportComparison = { compatible: !!previous && !!current && versionsCompatible, warnings, previousScore: previous?.score ?? null, currentScore: current?.score ?? null, scoreDifference: versionsCompatible && completeScopes && previous && current ? current.score - previous.score : null, newlyIntroduced: [], resolved: [], severityChanged: [], statusChanged: [], improvements: [], regressions: [], groups: [] };
  if (!previous || !current) return base;
  if (!completeScopes) return base;

  const oldById = new Map(previous.checks.map(check => [check.id, check]));
  const newById = new Map(current.checks.map(check => [check.id, check]));
  const events: ComparisonEvent[] = [];
  const event = (kind: ComparisonKind, before: NormalizedCheck | undefined, after: NormalizedCheck | undefined, message: string): ComparisonEvent => {
    const check = after ?? before!;
    return { kind, id: check.id, name: check.name, category: after?.category ?? before?.category ?? "uncategorized", severity: after?.severity ?? before?.severity ?? "optional", previousSeverity: before?.severity, currentSeverity: after?.severity, previousStatus: before?.status, currentStatus: after?.status, message };
  };

  for (const now of current.checks) {
    const before = oldById.get(now.id);
    if (isActive(now) && before && !isActive(before)) {
      const change = event("introduced", before, now, `${now.name} is now ${now.status}.`);
      base.newlyIntroduced.push(change); base.regressions.push(change); events.push(change);
    } else if (isActive(now) && !before && versionsCompatible) {
      const change = event("introduced", before, now, `${now.name} is now ${now.status}.`);
      base.newlyIntroduced.push(change); base.regressions.push(change); events.push(change);
    }
    if (before && before.severity !== now.severity) {
      const change = event("severity-changed", before, now, `${now.name} severity changed from ${before.severity} to ${now.severity}.`);
      base.severityChanged.push(change);
      (severityRank[now.severity] > severityRank[before.severity] ? base.regressions : base.improvements).push(change);
      events.push(change);
    }
    if (before && before.status !== now.status) {
      const change = event("status-changed", before, now, `${now.name} status changed from ${before.status} to ${now.status}.`);
      base.statusChanged.push(change);
      if (isActive(before) && now.status === "pass") base.improvements.push(change);
      else if (before.status === "fail" && now.status === "warning") base.improvements.push(change);
      else if (now.status === "fail" || now.status === "warning") base.regressions.push(change);
      events.push(change);
    }
  }
  for (const before of previous.checks) {
    if (isActive(before) && newById.get(before.id)?.status === "pass") {
      const change = event("resolved", before, newById.get(before.id), `${before.name} is no longer an active finding.`);
      base.resolved.push(change); base.improvements.push(change); events.push(change);
    } else if (isActive(before) && !newById.has(before.id) && versionsCompatible) {
      const change = event("resolved", before, undefined, `${before.name} is no longer an active finding.`);
      base.resolved.push(change); base.improvements.push(change); events.push(change);
    }
  }
  if (base.scoreDifference !== null && base.scoreDifference !== 0) {
    const change: ComparisonEvent = { kind: "score-changed", id: "score", name: "Overall score", category: "summary", severity: "optional", message: `Score ${base.scoreDifference! > 0 ? "improved" : "declined"} by ${Math.abs(base.scoreDifference!)} points.` };
    (base.scoreDifference! > 0 ? base.improvements : base.regressions).push(change); events.push(change);
  }
  const grouped = new Map<string, ComparisonGroup>();
  for (const change of events) {
    const key = `${change.category}\u0000${change.severity}`;
    const group = grouped.get(key) ?? { category: change.category, severity: change.severity, changes: [] };
    group.changes.push(change); grouped.set(key, group);
  }
  base.groups = [...grouped.values()].sort((a, b) => a.category.localeCompare(b.category) || severityRank[b.severity] - severityRank[a.severity]);
  return base;
}

export type SeverityThreshold = "none" | CheckSeverity;
export interface ThresholdEvaluation { valid: boolean; shouldFail: boolean; threshold: SeverityThreshold; matchedIds: string[]; message: string; }

export function evaluateSeverityThreshold(input: unknown, threshold: SeverityThreshold): ThresholdEvaluation {
  if (threshold === "none") return { valid: true, shouldFail: false, threshold, matchedIds: [], message: "No severity threshold is configured." };
  const warnings: string[] = [];
  const report = normalizeReport(input, "Report", warnings);
  if (!report) return { valid: false, shouldFail: false, threshold, matchedIds: [], message: warnings.join(" ") };
  const rank = severityRank[threshold];
  const matchedIds = report.checks.filter(check => check.status !== "pass" && check.status !== "skipped" && severityRank[check.severity] >= rank).map(check => check.id);
  return { valid: true, shouldFail: matchedIds.length > 0, threshold, matchedIds, message: matchedIds.length ? `${matchedIds.length} non-passing check(s) meet the ${threshold} threshold.` : `No non-passing checks meet the ${threshold} threshold.` };
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

const skipReasonLabels: Record<string, string> = {
  "metadata-only-not-selected-for-text-analysis": "Metadata-only: not selected for text analysis",
  "unsupported-binary-format": "Metadata-only: unsupported binary format",
  "individual-text-size-limit": "Skipped: individual text-size limit",
  "aggregate-text-size-limit": "Skipped: aggregate text-size limit",
  "file-unreadable-or-disappeared": "Skipped: file unreadable or disappeared",
  symlink: "Metadata-only: symlink not followed",
  "ignored-directory-file-count-unknown": "Excluded directory contents: file count unknown",
  "unreadable-directory-file-count-unknown": "Unreadable directory contents: file count unknown",
  "user-confirmed-exclusion": "User-confirmed exclusion (not retrieved)",
  "inventory-only-no-content-retrieval": "Inventory-only: content not retrieved",
  submodule: "Submodule content not retrieved"
};

export function formatSkippedFileReasons(input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  return Object.entries(input as Record<string, unknown>).slice(0, 100).flatMap(([reason, count]) => {
    if (count !== null && (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)) return [];
    const safeReason = redactSensitiveText(reason);
    const label = redactSensitiveText(skipReasonLabels[reason] ?? safeReason.replace(/[-_]+/g, " ").replace(/\b\w/g, letter => letter.toUpperCase()));
    return [`${label}: ${count === null ? "unknown count" : `${count.toLocaleString()} file(s)`}`];
  });
}

function redactSensitiveText(value: unknown): string {
  return String(value ?? "")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\b((?:api[_-]?key|client[_-]?secret|access[_-]?token|password)\s*[:=]\s*["']?)[A-Za-z0-9_+\/=.-]{12,}/gi, "$1[REDACTED]");
}

function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password) return undefined;
    // Query strings and fragments can carry tokens or private scan context.
    return `https://github.com${url.pathname}`;
  } catch { return undefined; }
}

export interface HtmlReportOptions { repositoryName?: string; repositoryUrl?: string; scanDate?: string | Date; }

export function createHtmlReport(input: unknown, options: HtmlReportOptions = {}): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("A RepoCheck report object is required for HTML export.");
  const report = input as Partial<RepositoryReport> & Record<string, unknown>;
  if (String(report["analysisMode"] ?? "") === "inventory" || report["inventorySchemaVersion"] === 1) throw new TypeError("Inventory-only results have no health score and cannot be exported as a scored analysis report.");
  if (typeof report.score !== "number" || !Number.isFinite(report.score) || !Array.isArray(report.checks)) throw new TypeError("The report is missing a valid score or checks array.");
  const checks = report.checks.filter((check): check is RepositoryCheck => !!check && typeof check === "object" && typeof check.id === "string" && typeof check.name === "string");
  const repoName = redactSensitiveText(options.repositoryName ?? (typeof report.repository === "string" ? report.repository : typeof report.repositoryPath === "string" ? report.repositoryPath.split(/[\\/]/).filter(Boolean).at(-1) : "Repository report"));
  const url = safeUrl(options.repositoryUrl);
  const candidateDate = options.scanDate instanceof Date ? options.scanDate : typeof options.scanDate === "string" ? new Date(options.scanDate) : new Date();
  const dateValue = Number.isFinite(candidateDate.getTime()) ? candidateDate.toISOString() : "Unknown scan date";
  const score = Math.max(0, Math.min(100, Math.round(report.score)));
  const statusCount = (status: CheckStatus) => checks.filter(check => check.status === status).length;
  const breakdown = (key: "severity" | "category") => [...new Set(checks.map(check => String(check[key] ?? "uncategorized")))].sort().map(name => `<li><span>${escapeHtml(name)}</span><strong>${checks.filter(check => String(check[key] ?? "uncategorized") === name).length}</strong></li>`).join("");
  const rows = checks.map(check => {
    const secret = check.category === "secrets";
    const evidenceItems: string[] = Array.isArray(check.evidence) ? check.evidence.filter((item): item is string => typeof item === "string") : [];
    const details = [
      `<p>${escapeHtml(secret ? "Pattern-based results only. Secret values are withheld and matches are not verified credentials." : redactSensitiveText(check.message))}</p>`,
      `<p><strong>Why it matters</strong> ${escapeHtml(secret ? "A committed credential can enable unauthorized access; pattern matches can be false positives." : redactSensitiveText(check.whyItMatters))}</p>`,
      `<p><strong>Recommendation</strong> ${escapeHtml(secret ? "Review the cited source lines locally. If a match is a real credential, revoke or rotate it." : redactSensitiveText(check.recommendation))}</p>`,
      evidenceItems.length ? `<ul>${evidenceItems.map((item: string) => {
        const redactedEvidence = redactSensitiveText(item);
        const safeEvidence = secret ? (/^.+?:\d+ suspected [A-Za-z -]+; value redacted$/.test(redactedEvidence) || /^.+?: not inspected$/.test(redactedEvidence) ? redactedEvidence : "Secret-related evidence withheld; review locally.") : redactedEvidence;
        return `<li>${escapeHtml(safeEvidence)}</li>`;
      }).join("")}</ul>` : "",
      typeof check.scoreImpact === "number" ? `<p class="impact">Score impact: ${escapeHtml(check.scoreImpact)} points. ${escapeHtml(secret ? "Secret category status contributes using the configured severity weight." : redactSensitiveText(check.scoreExplanation))}</p>` : ""
    ].join("");
    return `<details class="finding ${escapeHtml(check.status)}"><summary><span class="status">${escapeHtml(check.status)}</span><span class="severity ${escapeHtml(check.severity)}">${escapeHtml(check.severity)}</span><span class="category">${escapeHtml(check.category)}</span><strong>${escapeHtml(redactSensitiveText(check.name))}</strong></summary><div class="detail">${details}</div></details>`;
  }).join("\n");
  const readiness = typeof report.openSourceReadiness === "number" ? Math.max(0, Math.min(100, Math.round(report.openSourceReadiness))) : undefined;
  const scopeRaw = report.selectiveScan && typeof report.selectiveScan === "object" && !Array.isArray(report.selectiveScan) ? report.selectiveScan as unknown as Record<string, unknown> : undefined;
  const coverageRaw = report.coverage && typeof report.coverage === "object" && !Array.isArray(report.coverage) ? report.coverage as unknown as Record<string, unknown> : undefined;
  const legacySchema = (input as Record<string, unknown>)["schemaVersion"];
  const scanCompleteness = scopeRaw || report.analysisMode === "selective" || coverageRaw?.inventoryComplete === false ? "partial" : legacySchema === 3 ? "unknown (invalid selective report)" : legacySchema === 4 && !coverageRaw ? "unknown (missing coverage metadata)" : report.scanCompleteness === "complete" || report.scanCompleteness === "partial" ? report.scanCompleteness : checks.some(check => check.id === "scan-limits" && check.status === "warning") ? "partial" : "unknown (legacy report)";
  const completenessNotice = scanCompleteness === "complete" ? "" : `<span class="completeness">${escapeHtml(scanCompleteness === "partial" ? "Partial scan" : "Completeness unknown")}</span>`;
  const scanDate = `${escapeHtml(redactSensitiveText(dateValue))} ${completenessNotice}`;
  const safeCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const scopeExclusions = Array.isArray(scopeRaw?.exclusions) ? scopeRaw.exclusions.filter(item => !!item && typeof item === "object" && !Array.isArray(item)).slice(0, 100) as Array<Record<string, unknown>> : [];
  const scopeHtml = scopeRaw ? `<section class="panel scope"><h2>Selective scan scope</h2><p>Commit: <code>${escapeHtml(typeof scopeRaw.commitSha === "string" && /^[a-f0-9]{40}$/i.test(scopeRaw.commitSha) ? scopeRaw.commitSha : "Unverified")}</code></p><p>${safeCount(scopeRaw.excludedFileCount)} file(s), ${safeCount(scopeRaw.excludedDirectoryCount)} directory entries excluded.</p><ul>${scopeExclusions.map(item => `<li><strong>${escapeHtml(typeof item.kind === "string" ? item.kind : "unknown")}</strong> <code>${escapeHtml(redactSensitiveText(typeof item.path === "string" ? item.path : "invalid path"))}</code> (${safeCount(item.excludedFileCount)} file(s), ${safeCount(item.excludedDirectoryCount)} directory entries)</li>`).join("")}</ul><p>Affected checks: ${escapeHtml(Array.isArray(scopeRaw.affectedCheckIds) ? scopeRaw.affectedCheckIds.filter((item): item is string => typeof item === "string").slice(0, 100).join(", ") || "none identified" : "not provided")}</p>${Array.isArray(scopeRaw.limitations) ? scopeRaw.limitations.filter((item): item is string => typeof item === "string").slice(0, 50).map(item => `<p>${escapeHtml(redactSensitiveText(item))}</p>`).join("") : ""}</section>` : "";
  const safeNullableCount = (value: unknown) => value === null || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 ? "Unknown" : value.toLocaleString();
  const coverageLimitations = Array.isArray(coverageRaw?.limitations) ? coverageRaw.limitations.filter(item => !!item && typeof item === "object" && !Array.isArray(item)).slice(0, 100) as Array<Record<string, unknown>> : [];
  const skippedReasonsHtml = formatSkippedFileReasons(coverageRaw?.filesSkippedByReason).map(line => `<li>${escapeHtml(redactSensitiveText(line))}</li>`).join("");
  const coverageHtml = coverageRaw ? `<section class="panel scope"><h2>Scan coverage</h2><p>Mode: ${escapeHtml(report.analysisMode === "selective" ? "selective" : "full")}; inventory ${coverageRaw.inventoryComplete === true ? "complete" : "incomplete or unknown"}.</p><p>Files: ${safeNullableCount(coverageRaw.filesInventoried)} inventoried, ${safeNullableCount(coverageRaw.filesRetrieved)} retrieved, ${safeNullableCount(coverageRaw.filesContentInspected)} content-inspected, ${safeNullableCount(coverageRaw.filesMetadataOnly)} metadata-only.</p><p>Bytes: ${safeNullableCount(coverageRaw.bytesInventoried)} inventoried, ${safeNullableCount(coverageRaw.bytesRetrieved)} retrieved, ${safeNullableCount(coverageRaw.bytesContentInspected)} content-inspected.</p><h3>Skipped and metadata-only reasons</h3>${skippedReasonsHtml ? `<ul>${skippedReasonsHtml}</ul>` : "<p>None recorded.</p>"}<ul>${coverageLimitations.map(item => `<li><strong>${escapeHtml(redactSensitiveText(typeof item.reason === "string" ? item.reason : "unknown limitation"))}</strong> (${safeNullableCount(item.count)} ${escapeHtml(typeof item.unit === "string" ? item.unit : "item")}(s); ${safeNullableCount(item.bytes)} bytes)${Array.isArray(item.samplePaths) ? `<ul>${item.samplePaths.filter((entry): entry is string => typeof entry === "string").slice(0, 10).map(entry => `<li><code>${escapeHtml(redactSensitiveText(entry))}</code></li>`).join("")}</ul>` : ""}</li>`).join("")}</ul></section>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RepoCheck report — ${escapeHtml(repoName)}</title>
<style>
:root{font-family:Inter,Segoe UI,Arial,sans-serif;color:#18243a;background:#f3f6fa;font-synthesis:none}*{box-sizing:border-box}body{margin:0}.page{max-width:1040px;margin:32px auto;padding:0 20px}.header{background:#101a2b;color:#fff;padding:30px;border-radius:16px}.brand{font-size:13px;color:#9fb9eb;font-weight:700;letter-spacing:.12em;text-transform:uppercase}.header h1{margin:12px 0 5px;font-size:clamp(25px,4vw,38px);overflow-wrap:anywhere}.meta{color:#b7c4d9;font-size:13px}.meta a{color:#a9c4ff}.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin:16px 0}.card,.panel{background:#fff;border:1px solid #e0e6ef;border-radius:12px;padding:17px}.card span{display:block;color:#64728a;font-size:12px}.card strong{display:block;margin-top:8px;font-size:27px}.score{color:#2e5cc5}.columns{display:grid;grid-template-columns:1fr 1fr;gap:14px}.panel h2{margin:0 0 12px;font-size:16px}.breakdown{list-style:none;margin:0;padding:0}.breakdown li{display:flex;justify-content:space-between;padding:8px 0;border-top:1px solid #edf0f4;text-transform:capitalize}.findings{margin-top:18px}.finding{background:#fff;border:1px solid #dfe5ee;border-radius:10px;margin:9px 0;overflow:hidden}.finding summary{display:flex;align-items:center;gap:9px;list-style:none;padding:13px;cursor:pointer}.finding summary::-webkit-details-marker{display:none}.finding summary strong{flex:1}.status,.severity,.category{padding:4px 8px;border-radius:20px;background:#eef2f7;color:#46536a;font-size:10px;font-weight:700;text-transform:uppercase}.severity.critical{background:#ffeded;color:#a4323b}.severity.recommended{background:#fff3d8;color:#815c12}.severity.optional{background:#edf1f6}.pass .status{background:#e7f5ed;color:#18754f}.warning .status{background:#fff3d8;color:#815c12}.fail .status{background:#ffeded;color:#a4323b}.skipped .status{background:#edf1f6}.detail{padding:0 16px 15px 16px;color:#45536b;font-size:13px;line-height:1.55}.detail p{margin:8px 0}.detail ul{padding-left:19px;overflow-wrap:anywhere}.impact{color:#63748e;font-size:12px}.limitations{margin-top:18px;background:#eaf0f9;color:#3e4f69}.footer{margin:22px 0;color:#69768a;font-size:12px}@media(max-width:620px){.page{margin:12px auto;padding:0 10px}.header{padding:22px}.columns{grid-template-columns:1fr}.finding summary{flex-wrap:wrap}.finding summary strong{flex-basis:100%;order:4}}@media print{body{background:#fff}.page{max-width:none;margin:0;padding:0}.header{background:#fff;color:#17243b;border:1px solid #ccd4df}.meta{color:#53627a}.finding{break-inside:avoid}.finding:not([open])>.detail{display:block}.summary{grid-template-columns:repeat(4,1fr)}a{color:inherit;text-decoration:none}}
</style></head><body><main class="page"><header class="header"><div class="brand">RepoCheck Repository Health</div><h1>${escapeHtml(repoName)}</h1><div class="meta">Scanned: ${scanDate} · ${url ? `<a href="${escapeHtml(url)}" rel="noopener noreferrer">${escapeHtml(url)}</a>` : "Repository URL not provided"}</div></header>
<section class="summary" aria-label="Report summary"><div class="card"><span>Overall score</span><strong class="score">${score}/100</strong></div>${readiness === undefined ? "" : `<div class="card"><span>Open-source readiness</span><strong>${readiness}/100</strong></div>`}<div class="card"><span>Passed</span><strong>${statusCount("pass")}</strong></div><div class="card"><span>Warnings</span><strong>${statusCount("warning")}</strong></div><div class="card"><span>Failed</span><strong>${statusCount("fail")}</strong></div><div class="card"><span>Skipped</span><strong>${statusCount("skipped")}</strong></div>${typeof report.suspectedSecretCount === "number" ? `<div class="card"><span>Suspected patterns</span><strong>${escapeHtml(report.suspectedSecretCount)}</strong><small>Not verified; values withheld</small></div>` : ""}</section>
<section class="columns"><div class="panel"><h2>Severity breakdown</h2><ul class="breakdown">${breakdown("severity") || "<li>No checks</li>"}</ul></div><div class="panel"><h2>Category breakdown</h2><ul class="breakdown">${breakdown("category") || "<li>No checks</li>"}</ul></div></section>
${scopeHtml}${coverageHtml}<section class="findings"><h2>Checks and findings</h2>${rows || "<p>No compatible checks are present in this report.</p>"}</section>
<section class="panel limitations"><h2>Scanner limitations</h2><p>RepoCheck uses bounded static inspection and does not execute repository code, install dependencies, run tests, validate license text, or prove a repository is secure. Secret-pattern matches are suspected only and can be false positives or miss other formats. Dependency freshness is limited to supported direct npm lockfile comparisons. External Markdown links are not fetched.</p></section><p class="footer">Generated by RepoCheck. Findings are evidence signals for review, not a security guarantee.</p></main></body></html>`;
}
