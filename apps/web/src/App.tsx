import { useState } from "react";
import { compareReports, createHtmlReport, formatSkippedFileReasons } from "@repocheck/core/reports";
import type { ReportComparison } from "@repocheck/core/reports";
import { InventoryExplorer } from "./InventoryExplorer.js";

type Severity = "critical" | "recommended" | "optional";
type Check = { id: string; name: string; category: string; severity: Severity; status: "pass" | "warning" | "fail" | "skipped"; message: string; recommendation: string; whyItMatters: string; evidence: string[]; scoreImpact: number; scoreExplanation: string };
type ScanScope = { commitSha: string; userConfirmed: true; exclusions: Array<{ path: string; kind: "file" | "directory" | "submodule"; excludedFileCount: number; excludedDirectoryCount: number }>; excludedFileCount: number; excludedDirectoryCount: number; uninspectedSymlinkCount: number; affectedCheckIds: string[]; limitations: string[] };
type CoverageLimitation = { reason: string; count: number | null; unit: string; bytes: number | null; samplePaths: string[]; affectedCheckIds: string[] };
type Coverage = { inventoryComplete: boolean; filesInventoried: number | null; filesRetrieved: number | null; filesContentInspected: number | null; filesMetadataOnly: number | null; filesSkippedByReason: Record<string, number | null>; bytesInventoried: number | null; bytesRetrieved: number | null; bytesContentInspected: number | null; limitations: CoverageLimitation[] };
type Report = { schemaVersion?: 2 | 3 | 4; analysisMode?: "full" | "selective"; coverage?: Coverage; scannerVersion?: string; repository: string; score: number; openSourceReadiness: number; totalChecks: number; applicableChecks: number; passed: number; warnings: number; failed: number; skipped: number; criticalIssues: number; recommendedImprovements: number; optionalImprovements: number; suspectedSecretCount: number; verifiedSecretCount: number; scanCompleteness: "complete" | "partial" | "unknown"; scoring: { weights: Record<Severity, number>; explanation: string }; checks: Check[]; selectiveScan?: ScanScope };
type InventoryClassification = "source-code" | "configuration" | "documentation" | "image" | "video" | "audio" | "3d-model" | "ai-model" | "dataset" | "archive" | "generated" | "dependency" | "git-lfs-pointer" | "unknown-binary" | "unknown-file";
type InventoryItem = { path: string; sizeBytes: number; suggestions: string[]; fileCount?: number; classification?: InventoryClassification; classificationMethod?: "extension" | "filename" | "path" | "git-metadata" | "bounded-content" | "unknown"; classificationConfidence?: "high" | "medium" | "low" | "unknown"; contentInspectionStatus?: "not-requested" | "metadata-only" | "inspected" | "skipped-limit" | "failed"; gitLfsPointerStatus?: "not-checked" | "pointer" | "not-pointer" | "unknown" };
type Inventory = { inventorySchemaVersion?: 1 | 2; analysisMode?: "inventory"; coverage?: Coverage; repository: string; commitSha: string; complete: boolean; recursiveTreeTruncated: boolean; githubRequests: number; entriesInspected: number; fileCount: number; blobCount: number; trackedBytes: number; symlinkCount: number; submoduleCount: number; largestFiles: InventoryItem[]; largestDirectories: InventoryItem[]; suggestionsAreHeuristic: true; incompleteReason?: string };
function apiRequestHeaders(githubToken: string): Record<string, string> {
  return { "content-type": "application/json", ...(githubToken ? { "x-repocheck-github-token": githubToken } : {}) };
}
type DuplicateBlobConflict = { sha: string; sizeBytes: number; excludedPaths: string[]; includedPaths: string[] };
type DuplicateBlobDiagnostics = { kind: "duplicate-git-content"; commitSha: string; conflicts: DuplicateBlobConflict[] };

function normalizeDuplicateBlobDiagnostics(value: unknown, commitSha: string): DuplicateBlobDiagnostics | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "duplicate-git-content" || raw.commitSha !== commitSha || !Array.isArray(raw.conflicts)) return null;
  const conflicts: DuplicateBlobConflict[] = [];
  for (const value of raw.conflicts) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (typeof item.sha !== "string" || !/^[a-f0-9]{40}$/i.test(item.sha) || typeof item.sizeBytes !== "number" || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0 || !Array.isArray(item.excludedPaths) || !Array.isArray(item.includedPaths)) return null;
    const paths = [...item.excludedPaths, ...item.includedPaths];
    if (paths.some(path => typeof path !== "string" || !path || path.length > 4096) || !item.excludedPaths.length || !item.includedPaths.length) return null;
    conflicts.push({ sha: item.sha, sizeBytes: item.sizeBytes, excludedPaths: item.excludedPaths as string[], includedPaths: item.includedPaths as string[] });
  }
  return conflicts.length ? { kind: "duplicate-git-content", commitSha, conflicts } : null;
}

function normalizeInventory(value: unknown): Inventory | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.repository !== "string" || typeof raw.commitSha !== "string" || !/^[a-f0-9]{40}$/i.test(raw.commitSha) || typeof raw.complete !== "boolean" || typeof raw.recursiveTreeTruncated !== "boolean" || raw.suggestionsAreHeuristic !== true || !Array.isArray(raw.largestFiles) || !Array.isArray(raw.largestDirectories)) return null;
  const normalizeItems = (items: unknown[], directory: boolean): InventoryItem[] => items.flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (typeof row.path !== "string" || typeof row.sizeBytes !== "number" || !Number.isSafeInteger(row.sizeBytes) || row.sizeBytes < 0) return [];
    const categories: InventoryClassification[] = ["source-code", "configuration", "documentation", "image", "video", "audio", "3d-model", "ai-model", "dataset", "archive", "generated", "dependency", "git-lfs-pointer", "unknown-binary", "unknown-file"];
    const methods = ["extension", "filename", "path", "git-metadata", "bounded-content", "unknown"] as const;
    const confidence = ["high", "medium", "low", "unknown"] as const;
    const inspection = ["not-requested", "metadata-only", "inspected", "skipped-limit", "failed"] as const;
    const lfs = ["not-checked", "pointer", "not-pointer", "unknown"] as const;
    const classification = categories.find(candidate => candidate === row.classification);
    const classificationMethod = methods.find(candidate => candidate === row.classificationMethod);
    const classificationConfidence = confidence.find(candidate => candidate === row.classificationConfidence);
    const contentInspectionStatus = inspection.find(candidate => candidate === row.contentInspectionStatus);
    const gitLfsPointerStatus = lfs.find(candidate => candidate === row.gitLfsPointerStatus);
    return [{ path: row.path.slice(0, 4096), sizeBytes: row.sizeBytes, suggestions: Array.isArray(row.suggestions) ? row.suggestions.filter((entry): entry is string => typeof entry === "string").slice(0, 5) : [], ...(!directory && classification ? { classification, ...(classificationMethod ? { classificationMethod } : {}), ...(classificationConfidence ? { classificationConfidence } : {}), ...(contentInspectionStatus ? { contentInspectionStatus } : {}), ...(gitLfsPointerStatus ? { gitLfsPointerStatus } : {}) } : {}), ...(directory ? { fileCount: finiteCount(row.fileCount, 0) } : {}) }];
  });
  return { inventorySchemaVersion: raw.inventorySchemaVersion === 1 || raw.inventorySchemaVersion === 2 ? raw.inventorySchemaVersion : undefined, analysisMode: raw.analysisMode === "inventory" ? "inventory" : undefined, coverage: normalizeCoverage(raw.coverage), repository: raw.repository.slice(0, 500), commitSha: raw.commitSha, complete: raw.complete, recursiveTreeTruncated: raw.recursiveTreeTruncated, githubRequests: finiteCount(raw.githubRequests, 0), entriesInspected: finiteCount(raw.entriesInspected, 0), fileCount: finiteCount(raw.fileCount, 0), blobCount: finiteCount(raw.blobCount, finiteCount(raw.fileCount, 0)), trackedBytes: finiteCount(raw.trackedBytes, 0), symlinkCount: finiteCount(raw.symlinkCount, 0), submoduleCount: finiteCount(raw.submoduleCount, 0), largestFiles: normalizeItems(raw.largestFiles, false), largestDirectories: normalizeItems(raw.largestDirectories, true), suggestionsAreHeuristic: true, ...(typeof raw.incompleteReason === "string" ? { incompleteReason: raw.incompleteReason.slice(0, 1000) } : {}) };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 ** 3)).toFixed(2)} GiB`;
}

function suggestionLabel(suggestion: string): string {
  return suggestion === "likely-generated-output" ? "Possible generated output" : suggestion === "likely-dependency-directory" ? "Possible dependency directory" : suggestion === "binary-file-extension" ? "Binary-like extension" : "Heuristic suggestion";
}

function selectedByteEstimate(inventory: Inventory | null, selectedPaths: string[], extraFileSizes: ReadonlyMap<string, number> = new Map()): { excluded: number; included: number } | null {
  if (!inventory?.complete || !Number.isSafeInteger(inventory.trackedBytes)) return null;
  const selected = selectedPaths.map(path => {
    const directory = inventory.largestDirectories.find(item => item.path === path);
    const file = inventory.largestFiles.find(item => item.path === path);
    if (directory) return { path, bytes: directory.sizeBytes, directory: true };
    if (file || extraFileSizes.has(path)) return { path, bytes: file?.sizeBytes ?? extraFileSizes.get(path)!, directory: false };
    return null;
  });
  if (selected.some(item => item === null)) return null;
  const items = selected as Array<{ path: string; bytes: number; directory: boolean }>;
  const directoryRoots = items.filter(item => item.directory && !items.some(parent => parent.directory && parent.path !== item.path && item.path.startsWith(parent.path + "/")));
  const filesOutsideDirectories = items.filter(item => !item.directory && !items.some(directory => directory.directory && item.path.startsWith(directory.path + "/")));
  const excluded = [...directoryRoots, ...filesOutsideDirectories].reduce((total, item) => total + item.bytes, 0);
  if (!Number.isSafeInteger(excluded) || excluded > inventory.trackedBytes) return null;
  return { excluded, included: inventory.trackedBytes - excluded };
}

function finiteCount(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function normalizeReport(value: unknown): Report | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.checks) || typeof raw.score !== "number" || !Number.isFinite(raw.score)) return null;
  const checks: Check[] = [];
  for (const item of raw.checks) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const check = item as Record<string, unknown>;
    if (typeof check.id !== "string" || !check.id || typeof check.name !== "string" || !["critical", "recommended", "optional"].includes(String(check.severity)) || !["pass", "warning", "fail", "skipped"].includes(String(check.status))) continue;
    checks.push({
      id: check.id.slice(0, 200), name: check.name.slice(0, 500), category: typeof check.category === "string" ? check.category.slice(0, 120) : "uncategorized",
      severity: check.severity as Severity, status: check.status as Check["status"],
      message: typeof check.message === "string" ? check.message.slice(0, 5000) : "No explanation was included in this report.",
      recommendation: typeof check.recommendation === "string" ? check.recommendation.slice(0, 5000) : "Review this check manually.",
      whyItMatters: typeof check.whyItMatters === "string" ? check.whyItMatters.slice(0, 5000) : "No rationale was included in this report.",
      evidence: Array.isArray(check.evidence) ? check.evidence.filter((entry): entry is string => typeof entry === "string").slice(0, 100).map(entry => entry.slice(0, 2000)) : [],
      scoreImpact: finiteCount(check.scoreImpact, 0), scoreExplanation: typeof check.scoreExplanation === "string" ? check.scoreExplanation.slice(0, 1000) : "Score impact was not provided."
    });
  }
  const count = (status: Check["status"]) => checks.filter(check => check.status === status).length;
  const scoring = raw.scoring && typeof raw.scoring === "object" ? raw.scoring as Record<string, unknown> : {};
  const weights = scoring.weights && typeof scoring.weights === "object" ? scoring.weights as Record<string, unknown> : {};
  const selectiveScan = normalizeScanScope(raw.selectiveScan);
  if (raw.schemaVersion === 3 && !selectiveScan) return null;
  const coverage = normalizeCoverage(raw.coverage);
  if (raw.schemaVersion === 4 && (!coverage || (raw.analysisMode !== "full" && raw.analysisMode !== "selective"))) return null;
  return {
    schemaVersion: raw.schemaVersion === 2 || raw.schemaVersion === 3 || raw.schemaVersion === 4 ? raw.schemaVersion : undefined,
    ...(raw.analysisMode === "full" || raw.analysisMode === "selective" ? { analysisMode: raw.analysisMode } : {}),
    ...(coverage ? { coverage } : {}),
    scannerVersion: typeof raw.scannerVersion === "string" ? raw.scannerVersion : undefined,
    repository: typeof raw.repository === "string" ? raw.repository.slice(0, 500) : "Repository report",
    score: Math.max(0, Math.min(100, Math.round(raw.score))),
    openSourceReadiness: Math.max(0, Math.min(100, finiteCount(raw.openSourceReadiness, 0))),
    totalChecks: finiteCount(raw.totalChecks, checks.length), applicableChecks: finiteCount(raw.applicableChecks, checks.length - count("skipped")),
    passed: finiteCount(raw.passed, count("pass")), warnings: finiteCount(raw.warnings, count("warning")), failed: finiteCount(raw.failed, count("fail")), skipped: finiteCount(raw.skipped, count("skipped")),
    criticalIssues: finiteCount(raw.criticalIssues, checks.filter(check => check.severity === "critical" && check.status !== "pass" && check.status !== "skipped").length),
    recommendedImprovements: finiteCount(raw.recommendedImprovements, 0), optionalImprovements: finiteCount(raw.optionalImprovements, 0),
    suspectedSecretCount: finiteCount(raw.suspectedSecretCount, 0), verifiedSecretCount: 0,
    scanCompleteness: selectiveScan || (raw.schemaVersion === 4 && coverage?.inventoryComplete === false) ? "partial" : raw.scanCompleteness === "partial" || raw.scanCompleteness === "complete" ? raw.scanCompleteness : checks.some(check => check.id === "scan-limits" && check.status === "warning") ? "partial" : "unknown",
    scoring: { weights: { critical: finiteCount(weights.critical, 5), recommended: finiteCount(weights.recommended, 2), optional: finiteCount(weights.optional, 1) }, explanation: typeof scoring.explanation === "string" ? scoring.explanation.slice(0, 2000) : "Weighted score details are unavailable for this report." }, checks,
    ...(selectiveScan ? { selectiveScan } : {})
  };
}

function normalizeCoverage(value: unknown): Coverage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const nullableCount = (input: unknown): number | null => input === null ? null : typeof input === "number" && Number.isSafeInteger(input) && input >= 0 ? input : null;
  if (typeof raw.inventoryComplete !== "boolean" || !Array.isArray(raw.limitations)) return undefined;
  const limitations = raw.limitations.slice(0, 100).flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (typeof row.reason !== "string") return [];
    return [{ reason: row.reason.slice(0, 200), count: nullableCount(row.count), unit: typeof row.unit === "string" ? row.unit.slice(0, 30) : "unknown", bytes: nullableCount(row.bytes), samplePaths: Array.isArray(row.samplePaths) ? row.samplePaths.filter((entry): entry is string => typeof entry === "string").slice(0, 10).map(entry => entry.slice(0, 4096)) : [], affectedCheckIds: Array.isArray(row.affectedCheckIds) ? row.affectedCheckIds.filter((entry): entry is string => typeof entry === "string").slice(0, 30) : [] }];
  });
  const reasons: Record<string, number | null> = {};
  if (raw.filesSkippedByReason && typeof raw.filesSkippedByReason === "object" && !Array.isArray(raw.filesSkippedByReason)) for (const [key, count] of Object.entries(raw.filesSkippedByReason as Record<string, unknown>).slice(0, 100)) reasons[key.slice(0, 120)] = nullableCount(count);
  return { inventoryComplete: raw.inventoryComplete, filesInventoried: nullableCount(raw.filesInventoried), filesRetrieved: nullableCount(raw.filesRetrieved), filesContentInspected: nullableCount(raw.filesContentInspected), filesMetadataOnly: nullableCount(raw.filesMetadataOnly), filesSkippedByReason: reasons, bytesInventoried: nullableCount(raw.bytesInventoried), bytesRetrieved: nullableCount(raw.bytesRetrieved), bytesContentInspected: nullableCount(raw.bytesContentInspected), limitations };
}

function normalizeScanScope(value: unknown): ScanScope | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.commitSha !== "string" || !/^[a-f0-9]{40}$/i.test(raw.commitSha) || raw.userConfirmed !== true || !Array.isArray(raw.exclusions)) return undefined;
  const exclusions = raw.exclusions.flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.path !== "string" || !["file", "directory", "submodule"].includes(String(record.kind))) return [];
    return [{ path: record.path.slice(0, 4096), kind: record.kind as "file" | "directory" | "submodule", excludedFileCount: finiteCount(record.excludedFileCount, 0), excludedDirectoryCount: finiteCount(record.excludedDirectoryCount, 0) }];
  });
  return { commitSha: raw.commitSha, userConfirmed: true, exclusions, excludedFileCount: finiteCount(raw.excludedFileCount, 0), excludedDirectoryCount: finiteCount(raw.excludedDirectoryCount, 0), uninspectedSymlinkCount: finiteCount(raw.uninspectedSymlinkCount, 0), affectedCheckIds: Array.isArray(raw.affectedCheckIds) ? raw.affectedCheckIds.filter((item): item is string => typeof item === "string").slice(0, 100) : [], limitations: Array.isArray(raw.limitations) ? raw.limitations.filter((item): item is string => typeof item === "string").slice(0, 100).map(item => item.slice(0, 1000)) : [] };
}

function validRepositoryUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && url.hostname === "github.com" && !url.port && !url.username && !url.password && !url.search && !url.hash && /^\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}(?:\.git)?\/?$/.test(url.pathname);
  } catch { return false; }
}

function App() {
  const [repository, setRepository] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [showGithubToken, setShowGithubToken] = useState(false);
  const [report, setReport] = useState<Report | null>(null);
  const [reportRepositoryUrl, setReportRepositoryUrl] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [inventoryLoading, setInventoryLoading] = useState(false);
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [explorerComplete, setExplorerComplete] = useState<boolean | null>(null);
  const [inventoryError, setInventoryError] = useState("");
  const [selectedExclusions, setSelectedExclusions] = useState<string[]>([]);
  const [exclusionsConfirmed, setExclusionsConfirmed] = useState(false);
  const [duplicateBlobDiagnostics, setDuplicateBlobDiagnostics] = useState<DuplicateBlobDiagnostics | null>(null);
  const [severityFilter, setSeverityFilter] = useState<"all" | Severity>("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [comparison, setComparison] = useState<ReportComparison | null>(null);
  const [comparisonError, setComparisonError] = useState("");
  const [scanDate, setScanDate] = useState("");

  const visibleChecks = report?.checks.filter(check => (severityFilter === "all" || check.severity === severityFilter) && (categoryFilter === "all" || check.category === categoryFilter)) ?? [];
  const categoryCounts = report?.checks.reduce<Record<string, number>>((counts, check) => { counts[check.category] = (counts[check.category] ?? 0) + 1; return counts; }, {}) ?? {};
  const checkedOutLimitMatch = error.match(/checked-out repository files exceed the configured (\d+) MiB scan limit/i);
  const selectedContentLimitMatch = error.match(/selected repository content exceeds the configured (\d+) MiB scan limit/i);
  const conflictFileSizes = new Map<string, number>();
  for (const conflict of duplicateBlobDiagnostics?.conflicts ?? []) for (const itemPath of [...conflict.excludedPaths, ...conflict.includedPaths]) conflictFileSizes.set(itemPath, conflict.sizeBytes);
  const byteEstimate = selectedByteEstimate(inventory, selectedExclusions, conflictFileSizes);

  function continueFromSizeError() {
    if (!inventory) {
      void inspectInventory();
      return;
    }
    const heading = document.getElementById("inventory-title");
    heading?.scrollIntoView?.({ block: "start" });
    heading?.focus();
  }

  async function analyze(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    const url = repository.trim();
    if (!validRepositoryUrl(url)) {
      setError("Enter a public GitHub URL in the form https://github.com/owner/repository.");
      setReport(null);
      return;
    }
    if (selectedExclusions.length && (!inventory?.complete || explorerComplete === false || !exclusionsConfirmed)) {
      setError(!inventory?.complete || explorerComplete === false ? "Run a complete repository inventory before scanning with exclusions." : "Review and confirm the selected exclusions before scanning.");
      return;
    }
    setLoading(true);
    setError("");
    setDuplicateBlobDiagnostics(null);
    setReport(null);
    setComparison(null);
    setComparisonError("");
    try {
      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: selectedExclusions.length ? apiRequestHeaders(githubToken) : { "content-type": "application/json" },
        body: JSON.stringify({ repositoryUrl: url, ...(selectedExclusions.length ? { commitSha: inventory!.commitSha, excludedPaths: selectedExclusions, exclusionsConfirmed: true } : {}) })
      });
      let data: unknown;
      try { data = await response.json(); } catch { throw new Error("The API returned an invalid response. Try again shortly."); }
      if (!response.ok) {
        const apiData = data && typeof data === "object" ? data as Record<string, unknown> : {};
        const apiError = apiData.error;
        const message = typeof apiError === "string" ? apiError : "Analysis could not be completed.";
        if (selectedExclusions.length && inventory) setDuplicateBlobDiagnostics(normalizeDuplicateBlobDiagnostics(apiData.details, inventory.commitSha));
        throw new Error(message);
      }
      const normalized = normalizeReport(data);
      if (!normalized) throw new Error("The API response did not contain a compatible RepoCheck report.");
      setReport(normalized);
      setReportRepositoryUrl(url);
      setScanDate(new Date().toISOString());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not connect to the RepoCheck API. Try again.");
    } finally { setLoading(false); }
  }

  async function inspectInventory() {
    if (loading || inventoryLoading) return;
    const url = repository.trim();
    if (!validRepositoryUrl(url)) {
      setInventory(null);
      setDuplicateBlobDiagnostics(null);
      setInventoryError("Enter a public GitHub URL in the form https://github.com/owner/repository.");
      return;
    }
    setInventoryLoading(true);
    setInventoryError("");
    setInventory(null);
    setExplorerComplete(null);
    setSelectedExclusions([]);
    setExclusionsConfirmed(false);
    setDuplicateBlobDiagnostics(null);
    try {
      const response = await fetch("/api/inventory", { method: "POST", headers: apiRequestHeaders(githubToken), body: JSON.stringify({ repositoryUrl: url, inventorySchemaVersion: 2 }) });
      let data: unknown;
      try { data = await response.json(); } catch { throw new Error("The API returned an invalid inventory response."); }
      if (!response.ok) {
        const apiError = data && typeof data === "object" ? (data as Record<string, unknown>).error : undefined;
        throw new Error(typeof apiError === "string" ? apiError : "Repository inventory could not be created.");
      }
      const normalized = normalizeInventory(data);
      if (!normalized) throw new Error("The API response did not contain a compatible repository inventory.");
      setInventory(normalized);
    } catch (cause) {
      setInventoryError(cause instanceof Error ? cause.message : "Could not connect to the repository inventory API.");
    } finally { setInventoryLoading(false); }
  }

  function toggleExclusion(itemPath: string) {
    setSelectedExclusions(current => current.includes(itemPath) ? current.filter(item => item !== itemPath) : [...current, itemPath]);
    setExclusionsConfirmed(false);
    setError("");
  }

  function selectedInventoryItem(itemPath: string): InventoryItem | undefined {
    const item = inventory?.largestFiles.find(row => row.path === itemPath) ?? inventory?.largestDirectories.find(row => row.path === itemPath);
    if (item) return item;
    const sizeBytes = conflictFileSizes.get(itemPath);
    return sizeBytes === undefined ? undefined : { path: itemPath, sizeBytes, suggestions: [] };
  }

  async function comparePrevious(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file || !report) return;
    setComparisonError("");
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error("Previous reports must be 5 MB or smaller.");
      const priorReport: unknown = JSON.parse(await file.text());
      const result = compareReports(priorReport, report);
      setComparison(result);
      if (!result.compatible) setComparisonError("Some report data was missing or incompatible. The available comparison details are shown with notes.");
    } catch (cause) {
      setComparison(null);
      setComparisonError(cause instanceof Error && cause.message.includes("5 MB") ? cause.message : "That file could not be read as a RepoCheck JSON report.");
    }
  }

  function downloadHtml() {
    if (!report) return;
    try {
      const html = createHtmlReport(report, { repositoryName: report.repository, repositoryUrl: reportRepositoryUrl, scanDate });
      const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
      const link = document.createElement("a");
      const safeName = report.repository.replace(/[^A-Za-z0-9._-]+/g, "-") || "repository";
      link.href = url;
      link.download = `repocheck-${safeName}.html`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { setError("The HTML report could not be generated from this scan."); }
  }

  return (
    <main className="app">
      <nav className="navbar">
        <a className="brand" href="/"><span className="brand-icon">R</span>RepoCheck</a>
        <div className="nav-links"><a href="#features">Features</a><a href="https://github.com" target="_blank" rel="noreferrer">GitHub ↗</a></div>
      </nav>
      <section className="hero">
        <div className="eyebrow"><span className="status-dot" />OPEN-SOURCE REPOSITORY ANALYSIS</div>
        <h1>Build better repositories.<span> Ship with confidence.</span></h1>
        <p className="hero-description">Understand your repository health, discover missing essentials, and get actionable recommendations to improve your project.</p>
        <form className="scan-panel" onSubmit={analyze} aria-busy={loading}>
          <label htmlFor="repository">Repository location</label>
          <div className="scan-input">
            <span className="repository-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 4v7m0 0-5 4m5-4 5 4M7 15v5m10-5v5" /><circle cx="12" cy="4" r="2" /><circle cx="7" cy="15" r="2" /><circle cx="17" cy="15" r="2" /></svg></span>
            <input id="repository" type="url" value={repository} disabled={loading || inventoryLoading} onChange={event => { setRepository(event.target.value); setInventory(null); setExplorerComplete(null); setSelectedExclusions([]); setExclusionsConfirmed(false); setInventoryError(""); }} placeholder="https://github.com/owner/repository" aria-describedby={["repository-hint", ...(error ? ["repository-error"] : []), ...(inventoryError ? ["inventory-error"] : [])].join(" ")} aria-invalid={error && !validRepositoryUrl(repository) ? true : undefined} />
            <button type="button" className="inventory-button" onClick={inspectInventory} disabled={loading || inventoryLoading || !repository.trim()}>{inventoryLoading ? "Inspecting…" : "Preview inventory"}</button>
            <button type="submit" disabled={loading || inventoryLoading || !repository.trim() || (selectedExclusions.length > 0 && !exclusionsConfirmed)}>{loading ? "Analyzing…" : selectedExclusions.length ? "Analyze selected scope →" : "Analyze →"}</button>
          </div>
          <p className="input-hint" id="repository-hint">Enter a public GitHub repository URL. Example: https://github.com/owner/repository.</p>
          <details className="github-token-setting">
            <summary>GitHub API token <span>(optional)</span></summary>
            <p className="token-intro">Use your own GitHub API rate limit for inventory and selective scans. A token is not required for public repositories.</p>
            <p>To create one, open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">GitHub token settings</a> and make a fine-grained token with read-only public repository metadata and contents access. RepoCheck only makes GitHub GET requests; no write permission is needed. GitHub can still apply rate limits.</p>
            <label htmlFor="github-token">Personal access token</label>
            <div className="github-token-control">
              <input id="github-token" type={showGithubToken ? "text" : "password"} autoComplete="off" spellCheck={false} value={githubToken} onChange={event => setGithubToken(event.target.value)} placeholder="Optional GitHub token" aria-describedby="github-token-note" />
              <button type="button" className="token-visibility" aria-pressed={showGithubToken} onClick={() => setShowGithubToken(value => !value)}>{showGithubToken ? "Hide token" : "Show token"}</button>
              <button type="button" className="token-clear" disabled={!githubToken} onClick={() => { setGithubToken(""); setShowGithubToken(false); }}>Clear</button>
            </div>
            <p className="token-security-note" id="github-token-note">The token stays in this page's memory and is sent only in the existing API request header. Refreshing or closing the page clears it. RepoCheck does not save it to browser storage or cookies, or include it in reports, URLs, or logs.</p>
          </details>
          {loading && <p className="loading-message" role="status">Cloning and checking this public repository…</p>}
          {inventoryLoading && <p className="loading-message" role="status">Reading bounded GitHub tree metadata. Repository files are not downloaded for this preview…</p>}
          {checkedOutLimitMatch ? <section className="size-limit-warning" id="repository-error" role="alert" aria-labelledby="size-limit-heading">
            <span className="size-limit-icon" aria-hidden="true">!</span>
            <div className="size-limit-copy">
              <span className="warning-kicker">FULL SCAN STOPPED</span>
              <h2 id="size-limit-heading">Repository exceeds the full-scan limit</h2>
              <p>This repository is larger than the configured <strong>{checkedOutLimitMatch[1]} MiB checkout limit</strong>, so the full scan was stopped. {inventory ? "Your inventory preview remains available." : "You can still request a metadata-only inventory preview."}</p>
              <p>You can review it and explicitly choose files or directories for a selective analysis. Selective analysis is partial; RepoCheck never excludes files automatically.</p>
              {!inventory ? <button className="explorer-primary warning-action" type="button" disabled={inventoryLoading || loading} onClick={continueFromSizeError}>Preview inventory and choose exclusions</button> : !inventory.complete ? <p className="warning-inventory-note">This inventory is incomplete, so it cannot be used for a selective scan. Request a fresh inventory preview.</p> : <button className="explorer-primary warning-action" type="button" disabled={inventoryLoading || loading} onClick={continueFromSizeError}>Preview inventory and choose exclusions</button>}
            </div>
          </section> : error && <div className="error-message" id="repository-error" role="alert"><p>{error}</p>{/complete repository inventory/i.test(error) && <p>The pinned inventory is unavailable or incomplete. Request a fresh inventory preview before selecting exclusions.</p>}{selectedContentLimitMatch && <p>The selected content still exceeds the configured {selectedContentLimitMatch[1]} MiB limit. Select additional files or directories to exclude, review the updated estimate, and confirm again. No scan was started.</p>}</div>}
          {inventoryError && <p className="error-message" id="inventory-error" role="alert">{inventoryError}</p>}
        </form>
        <div className="trust-line"><span>✓ Free to use</span><span>✓ Open source</span><span>✓ Developer focused</span></div>
      </section>

      {inventory && <section className="inventory-panel" aria-labelledby="inventory-title">
        <div className="inventory-heading"><div><span className="section-kicker">REPOSITORY INVENTORY</span><h2 id="inventory-title" tabIndex={-1}>{inventory.repository}</h2></div><span className={`inventory-state ${inventory.complete ? "complete" : "partial"}`}>{inventory.complete ? "Complete metadata inventory" : "Incomplete metadata inventory"}</span></div>
        <p className="inventory-commit">Pinned to commit <code>{inventory.commitSha}</code>. This preview reads GitHub tree metadata; it does not download files or exclude anything from a scan.</p>
        {!inventory.complete && <p className="scan-completeness partial" role="status"><strong>Inventory is incomplete:</strong> {inventory.incompleteReason ?? "A safe inventory limit was reached."} The byte and file totals shown are lower bounds.</p>}
        <div className="inventory-metrics"><div><strong>{formatBytes(inventory.trackedBytes)}</strong><span>Tracked blob bytes{inventory.complete ? "" : " (at least)"}</span></div><div><strong>{inventory.blobCount.toLocaleString()}</strong><span>Tracked blobs{inventory.complete ? "" : " (at least)"}</span></div><div><strong>{inventory.entriesInspected.toLocaleString()}</strong><span>Tree entries inspected</span></div><div><strong>{inventory.githubRequests.toLocaleString()}</strong><span>GitHub API requests</span></div></div>
        {inventory.coverage && <div className="inventory-note"><p>Inventory-only coverage: {inventory.coverage.filesInventoried ?? "Unknown"} file entries inventoried, 0 retrieved, and 0 content-inspected. This preview has no health score.</p>{inventory.coverage.limitations.map((item, index) => <p key={`${item.reason}-${index}`}><strong>{item.reason}</strong>: {item.count ?? "unknown"} {item.unit}(s); {item.bytes === null ? "bytes unknown" : formatBytes(item.bytes)}{item.samplePaths.length ? <>. Examples: <code>{item.samplePaths.join(", ")}</code></> : null}</p>)}</div>}
        <p className="inventory-note">Directory bytes sum blobs beneath each directory; a file is counted once in each ancestor directory total. Symlink blobs use their stored link-target bytes ({inventory.symlinkCount} symlink(s)); submodule contents are not fetched or counted ({inventory.submoduleCount} submodule(s)). Labels are path and extension heuristics only. RepoCheck does not automatically exclude any content.{inventory.recursiveTreeTruncated ? " GitHub truncated the recursive tree response; bounded subtree retrieval was used." : ""}</p>
        <div className="inventory-columns"><section><h3>Largest directories</h3>{inventory.largestDirectories.length ? <ul className="inventory-list">{inventory.largestDirectories.map(item => <li key={item.path}><label className="inventory-select"><input type="checkbox" aria-label={`Exclude directory ${item.path}`} checked={selectedExclusions.includes(item.path)} disabled={!inventory.complete || explorerComplete === false || loading} onChange={() => toggleExclusion(item.path)} /><code>{item.path}/</code><span>{item.fileCount?.toLocaleString()} files</span></label><strong>{formatBytes(item.sizeBytes)}</strong>{item.suggestions.map(label => <small key={label}>{suggestionLabel(label)}</small>)}</li>)}</ul> : <p className="empty-state">No directory size data was available.</p>}</section><section><h3>Largest files</h3>{inventory.largestFiles.length ? <ul className="inventory-list">{inventory.largestFiles.map(item => <li key={item.path}><label className="inventory-select"><input type="checkbox" aria-label={`Exclude file ${item.path}`} checked={selectedExclusions.includes(item.path)} disabled={!inventory.complete || explorerComplete === false || loading} onChange={() => toggleExclusion(item.path)} /><code>{item.path}</code></label><strong>{formatBytes(item.sizeBytes)}</strong>{item.classification && <small>Class: {item.classification} · {item.classificationConfidence ?? "unknown"} confidence · {item.classificationMethod ?? "unknown"} evidence · {item.contentInspectionStatus ?? "not requested"} · LFS pointer {item.gitLfsPointerStatus ?? "unknown"}</small>}{item.suggestions.map(label => <small key={label}>{suggestionLabel(label)}</small>)}</li>)}</ul> : <p className="empty-state">No file size data was available.</p>}</section></div>
        {selectedExclusions.length > 0 && <section className="exclusion-review" aria-labelledby="exclusion-review-title"><h3 id="exclusion-review-title">Review exclusions before scanning</h3><p>Only checked paths are selected. Overlapping selections are recorded individually; excluded file and directory totals are deduplicated by the API.</p><ul>{selectedExclusions.map(itemPath => { const item = selectedInventoryItem(itemPath); const kind = inventory.largestDirectories.some(row => row.path === itemPath) ? "Directory" : "File"; return <li key={itemPath}><span><strong>{kind}:</strong> <code>{itemPath}</code>{item && <small> {formatBytes(item.sizeBytes)}</small>}</span><button type="button" onClick={() => toggleExclusion(itemPath)} aria-label={`Remove exclusion ${itemPath}`}>Remove</button></li>; })}</ul><label className="exclusion-confirm"><input type="checkbox" checked={exclusionsConfirmed} onChange={event => setExclusionsConfirmed(event.target.checked)} />I reviewed these exact paths and confirm they should be omitted from this partial scan.</label><p className="exclusion-warning">Excluded content will not be downloaded or analyzed. The report will be partial and affected checks will be marked for review.</p></section>}
        {duplicateBlobDiagnostics && <section className="exclusion-review duplicate-blob-conflicts" aria-labelledby="duplicate-blob-conflicts-title"><h3 id="duplicate-blob-conflicts-title">Duplicate Git content conflicts</h3><p>These diagnostics use pinned commit <code>{duplicateBlobDiagnostics.commitSha}</code>. An excluded path and an included path share identical Git blob content. If you keep the excluded copy selected, every listed included path for that blob must also be explicitly excluded. Nothing is selected automatically.</p>{!inventory.complete || explorerComplete === false ? <p role="status">A complete, current inventory is required to act on these paths. Generate a fresh inventory preview before continuing.</p> : null}<ul>{duplicateBlobDiagnostics.conflicts.map(conflict => <li key={conflict.sha}><strong>Shared Git blob</strong> <code>{conflict.sha}</code> ({formatBytes(conflict.sizeBytes)})<p>Excluded paths:</p><ul>{conflict.excludedPaths.map(itemPath => <li key={itemPath}><code>{itemPath}</code></li>)}</ul><p>Included paths that must also be excluded, or the original exclusion must be removed:</p><ul>{conflict.includedPaths.map(itemPath => <li key={itemPath}><code>{itemPath}</code>{selectedExclusions.includes(itemPath) ? <span> — selected for exclusion</span> : <button type="button" className="secondary-button" disabled={!inventory.complete || explorerComplete === false || loading} onClick={() => toggleExclusion(itemPath)} aria-label={`Exclude conflicting included path ${itemPath}`}>Exclude this path</button>}</li>)}</ul></li>)}</ul><p>After changing selections, review the updated tracked-byte estimates and confirm the exact exclusions again before retrying.</p></section>}
        {selectedExclusions.length > 0 && <p className="inventory-note">{byteEstimate ? <>Estimated tracked blob bytes excluded: {formatBytes(byteEstimate.excluded)}. Estimated tracked blob bytes included: {formatBytes(byteEstimate.included)}. These estimates use pinned inventory metadata and do not guarantee the eventual checkout size.</> : "Included and excluded byte estimates are unavailable for this selection or incomplete inventory."}</p>}
        <InventoryExplorer repositoryUrl={repository} summary={inventory} githubToken={githubToken} onCompletenessChange={setExplorerComplete} />
      </section>}

      {report && <section className="results">
        <div className="results-heading" aria-live="polite" aria-atomic="true"><div><span className="section-kicker">ANALYSIS REPORT</span><h2>{report.repository}</h2></div><div className="report-actions"><a href={reportRepositoryUrl} target="_blank" rel="noreferrer">View on GitHub ↗</a><button type="button" className="export-button" onClick={downloadHtml}>Export HTML report</button></div></div>
        {report.scanCompleteness === "partial" && <p className="scan-completeness partial" role="status"><strong>Partial scan:</strong> {report.selectiveScan ? "user-confirmed exclusions or resource limits prevented complete repository inspection." : "one or more resource limits prevented complete repository inspection."} Review the scan-limit and affected check details before treating this score as comprehensive.</p>}
        {report.selectiveScan && <section className="report-scope" aria-labelledby="report-scope-title"><h3 id="report-scope-title">Selective scan scope</h3><p>Commit <code>{report.selectiveScan.commitSha}</code>; {report.selectiveScan.excludedFileCount} file(s) and {report.selectiveScan.excludedDirectoryCount} directory entries excluded.</p><ul>{report.selectiveScan.exclusions.map(item => <li key={`${item.kind}-${item.path}`}><strong>{item.kind}:</strong> <code>{item.path}</code> ({item.excludedFileCount} file(s), {item.excludedDirectoryCount} directory entries)</li>)}</ul><p>Affected checks: {report.selectiveScan.affectedCheckIds.length ? report.selectiveScan.affectedCheckIds.join(", ") : "none identified"}.</p>{report.selectiveScan.limitations.map((item, index) => <p key={index}>{item}</p>)}</section>}
        {report.scanCompleteness === "unknown" && <p className="scan-completeness unknown" role="status"><strong>Completeness unknown:</strong> this legacy report does not record whether all repository files were inspected.</p>}
        {report.coverage && <section className="report-scope" aria-labelledby="coverage-title"><h3 id="coverage-title">Scan coverage</h3><p>Mode: {report.analysisMode ?? "legacy"}. Inventory {report.coverage.inventoryComplete ? "complete" : "incomplete"}. Files: {report.coverage.filesInventoried ?? "unknown"} inventoried, {report.coverage.filesRetrieved ?? "unknown"} retrieved, {report.coverage.filesContentInspected ?? "unknown"} content-inspected, {report.coverage.filesMetadataOnly ?? "unknown"} metadata-only.</p><p>Bytes: {report.coverage.bytesInventoried === null ? "unknown" : formatBytes(report.coverage.bytesInventoried)} inventoried, {report.coverage.bytesRetrieved === null ? "unknown" : formatBytes(report.coverage.bytesRetrieved)} retrieved, {report.coverage.bytesContentInspected === null ? "unknown" : formatBytes(report.coverage.bytesContentInspected)} content-inspected.</p><h4>Skipped and metadata-only reasons</h4>{formatSkippedFileReasons(report.coverage.filesSkippedByReason).length ? <ul>{formatSkippedFileReasons(report.coverage.filesSkippedByReason).map((reason, index) => <li key={`${index}-${reason}`}>{reason}</li>)}</ul> : <p>None recorded.</p>}{report.coverage.limitations.length ? <ul>{report.coverage.limitations.map((item, index) => <li key={`${item.reason}-${index}`}><strong>{item.reason}</strong>: {item.count ?? "unknown"} {item.unit}(s); {item.bytes === null ? "bytes unknown" : formatBytes(item.bytes)}{item.samplePaths.length ? <>. Examples: <code>{item.samplePaths.join(", ")}</code></> : null}</li>)}</ul> : <p>No scan coverage limitations were recorded.</p>}</section>}
        <div className="summary-grid">
          <article className="score-card"><span>Repository health</span><strong>{report.score}<small>/100</small></strong><div className="score-track"><span style={{ width: `${report.score}%` }} /></div></article>
          <article className="metric-card readiness-metric"><span>Open-source readiness</span><strong>{report.openSourceReadiness}<small>/100</small></strong></article>
          <article className="metric-card"><span>Total checks</span><strong>{report.totalChecks}</strong></article>
          <article className="metric-card pass-metric"><span>Passed</span><strong>{report.passed}</strong></article>
          <article className="metric-card warning-metric"><span>Warnings</span><strong>{report.warnings}</strong></article>
          <article className="metric-card fail-metric"><span>Failed</span><strong>{report.failed}</strong></article>
        </div>
        <div className="improvement-summary">
          <div><strong>{report.criticalIssues}</strong><span>Critical issues</span></div>
          <div><strong>{report.recommendedImprovements}</strong><span>Recommended improvements</span></div>
          <div><strong>{report.optionalImprovements}</strong><span>Optional improvements</span></div>
          <div><strong>{report.skipped}</strong><span>Not applicable / skipped</span></div>
        </div>
        <div className="secret-summary"><strong>Secret pattern review:</strong> {report.suspectedSecretCount} suspected pattern(s), {report.verifiedSecretCount} verified. Pattern matches can be false positives; values are never included in this report.</div>
        <div className="category-summary" aria-label="Checks by category">{Object.entries(categoryCounts).sort(([a], [b]) => a.localeCompare(b)).map(([category, count]) => <button type="button" key={category} aria-pressed={categoryFilter === category} onClick={() => setCategoryFilter(categoryFilter === category ? "all" : category)}><span>{category}</span><strong>{count}</strong></button>)}</div>
        <details className="scoring-info"><summary>How this score is calculated</summary><p>{report.scoring.explanation}</p><p>Weights: Critical {report.scoring.weights.critical}, Recommended {report.scoring.weights.recommended}, Optional {report.scoring.weights.optional}.</p></details>
        <section className="comparison-panel" aria-labelledby="comparison-title"><div className="comparison-heading"><div><span className="section-kicker">REPORT COMPARISON</span><h3 id="comparison-title">Compare with a previous report</h3></div><label className="file-picker">Choose previous JSON report<input type="file" accept="application/json,.json" onChange={comparePrevious} /></label></div>
          <p className="comparison-help">Exported or CLI <code>--json</code> RepoCheck reports are supported. Findings are matched by their stable scanner IDs.</p>
          {comparisonError && <p className="comparison-error" role="status">{comparisonError}</p>}
          {comparison && <div className="comparison-results"><div className="comparison-scores"><div><span>Previous</span><strong>{comparison.previousScore === null ? "Unavailable" : `${comparison.previousScore}/100`}</strong></div><div><span>Current</span><strong>{comparison.currentScore === null ? "Unavailable" : `${comparison.currentScore}/100`}</strong></div><div><span>Difference</span><strong className={comparison.scoreDifference === null ? "" : comparison.scoreDifference >= 0 ? "positive" : "negative"}>{comparison.scoreDifference === null ? "Unavailable" : `${comparison.scoreDifference > 0 ? "+" : ""}${comparison.scoreDifference}`}</strong></div></div>
            <div className="comparison-counts"><span>{comparison.newlyIntroduced.length} new</span><span>{comparison.resolved.length} resolved</span><span>{comparison.severityChanged.length} severity changes</span><span>{comparison.improvements.length} improvements</span><span>{comparison.regressions.length} regressions</span></div>
            {comparison.warnings.map((warning, index) => <p className="comparison-error" key={index}>{warning}</p>)}
            {comparison.groups.map(group => <details className="comparison-group" key={`${group.category}-${group.severity}`}><summary>{group.category} · {group.severity} · {group.changes.length} changes</summary><ul>{group.changes.map((change, index) => <li key={`${change.id}-${change.kind}-${index}`}><strong>{change.kind.replaceAll("-", " ")}:</strong> {change.name} — {change.message}</li>)}</ul></details>)}
            {!comparison.groups.length && <p className="empty-state">No check changes were found between these reports.</p>}
          </div>}
        </section>
        <div className="checks-heading"><h3>Repository findings</h3><span>{report.checks.length} checks completed</span></div>
        <div className="finding-filters">
          <label>Severity<select value={severityFilter} onChange={event => setSeverityFilter(event.target.value as "all" | Severity)}><option value="all">All severities</option><option value="critical">Critical</option><option value="recommended">Recommended</option><option value="optional">Optional</option></select></label>
          <label>Category<select value={categoryFilter} onChange={event => setCategoryFilter(event.target.value)}><option value="all">All categories</option>{[...new Set(report.checks.map(check => check.category))].sort().map(category => <option key={category} value={category}>{category}</option>)}</select></label>
          <span>{visibleChecks.length} shown</span>
        </div>
        <div className="check-list">{visibleChecks.map(check => <details className={`check-card ${check.status}`} key={check.id}>
          <summary><span className={`check-icon ${check.status}`} aria-label={check.status}>{check.status === "pass" ? "✓" : check.status === "warning" ? "!" : check.status === "skipped" ? "–" : "×"}</span><span className="check-summary-copy"><span className="check-title"><strong>{check.name}</strong><span className="category-label">{check.category}</span><span className={`severity-label ${check.severity}`}>{check.severity}</span><span className={`status-label ${check.status}`}>{check.status}</span></span><span className="summary-message">{check.message}</span></span><span className="expand-hint">Details</span></summary>
          <div className="check-copy"><p><strong>Why it matters:</strong> {check.whyItMatters}</p><p className="recommendation"><strong>Recommendation:</strong> {check.recommendation}</p>{check.evidence.length > 0 ? <ul className="evidence-list" aria-label="Evidence">{check.evidence.map((evidence, index) => <li key={`${check.id}-${index}`}>{evidence}</li>)}</ul> : <p className="no-evidence">No repository evidence was recorded for this check.</p>}<div className="score-impact"><span>Score impact: {check.scoreImpact} points</span><div className="impact-track" role="img" aria-label={check.scoreExplanation}><span style={{ width: `${Math.min(100, check.scoreImpact)}%` }} /></div><p>{check.scoreExplanation}</p></div>{check.status === "skipped" && <p className="skip-explanation">Skipped means this check was not applicable or could not be evaluated from available evidence. Skipped checks do not count toward the score.</p>}</div>
        </details>)}</div>
        {visibleChecks.length === 0 && <p className="empty-state">No findings match these filters. Choose another severity or category to see more checks.</p>}
      </section>}

      <section className="features" id="features"><div className="section-heading"><span>BUILT FOR REPOSITORY CARE</span><h2>A clearer picture of your repository.</h2><p>Review the evidence, understand the gaps, and decide what to improve next.</p></div>
        <div className="feature-grid">
          <article className="feature-card"><div className="feature-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12.5 9.2 17 19 7" /><path d="M12 3a9 9 0 1 0 9 9" /></svg></div><h3>Repository health</h3><p>Check project essentials such as documentation, licensing, tests, and security configuration.</p></article>
          <article className="feature-card"><div className="feature-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 5.5h6l2 2H20v11H4z" /><path d="M8 12h8M8 15.5h5" /></svg></div><h3>Commit-pinned inventory</h3><p>Preview repository paths, sizes, and metadata classifications before requesting a scan.</p></article>
          <article className="feature-card"><div className="feature-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 7h7l2 2h7v9H4z" /><path d="M8 13h8M8 16h5" /><path d="m17 4 3 3-3 3" /></svg></div><h3>User-controlled selective scans</h3><p>Review and confirm exact exclusions when a full scan is not suitable. Nothing is excluded automatically.</p></article>
          <article className="feature-card"><div className="feature-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 4h10l4 4v12H5z" /><path d="M15 4v5h4M8 13h8M8 16.5h6" /></svg></div><h3>Evidence-led reports</h3><p>Explore findings and recommendations, export HTML, and compare a scan with a previous report.</p></article>
        </div>
      </section>
      <footer><a className="brand" href="/"><span className="brand-icon">R</span>RepoCheck</a><p>Open source. Built for developers.</p><span>Version 0.1.0</span></footer>
    </main>
  );
}

export default App;
