import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

export type CheckSeverity = "critical" | "recommended" | "optional";
export type CheckStatus = "pass" | "warning" | "fail" | "skipped";
export type CheckCategory = "project" | "documentation" | "dependencies" | "secrets" | "code-quality" | "testing" | "security";

export interface RepositoryCheck {
  id: string;
  name: string;
  category: CheckCategory;
  severity: CheckSeverity;
  status: CheckStatus;
  message: string;
  recommendation: string;
  whyItMatters: string;
  evidence: string[];
  scoreImpact: number;
  scoreExplanation: string;
}

export interface RepositoryReport {
  schemaVersion: 4;
  analysisMode: "full" | "selective";
  coverage: ScanCoverage;
  scannerVersion: string;
  scanCompleteness: "complete" | "partial";
  repositoryPath: string;
  score: number;
  openSourceReadiness: number;
  totalChecks: number;
  applicableChecks: number;
  passed: number;
  warnings: number;
  failed: number;
  skipped: number;
  criticalIssues: number;
  recommendedImprovements: number;
  optionalImprovements: number;
  suspectedSecretCount: number;
  verifiedSecretCount: 0;
  scoring: { weights: Record<CheckSeverity, number>; explanation: string };
  checks: RepositoryCheck[];
  selectiveScan?: SelectiveScanScope;
}

export interface CoverageLimitation {
  reason: string;
  count: number | null;
  unit: "file" | "directory" | "finding" | "entry" | "unknown";
  bytes: number | null;
  samplePaths: string[];
  affectedCheckIds: string[];
}

export interface ScanCoverage {
  inventoryComplete: boolean;
  filesInventoried: number | null;
  filesRetrieved: number | null;
  filesContentInspected: number | null;
  filesMetadataOnly: number | null;
  filesSkippedByReason: Record<string, number | null>;
  bytesInventoried: number | null;
  bytesRetrieved: number | null;
  bytesContentInspected: number | null;
  limitations: CoverageLimitation[];
}

export interface CoverageInput {
  filesInventoried: number | null;
  bytesInventoried: number | null;
  filesRetrieved: number | null;
  bytesRetrieved: number | null;
  inventoryComplete: boolean;
  limitations?: CoverageLimitation[];
  filesSkippedByReason?: Record<string, number | null>;
  fileSizesByPath?: Record<string, number | null>;
}

export interface ConfirmedExclusion {
  path: string;
  kind: "file" | "directory" | "submodule";
}

export interface SelectiveScanExclusion extends ConfirmedExclusion {
  excludedFileCount: number;
  excludedDirectoryCount: number;
}

export interface SelectiveScanScope {
  commitSha: string;
  userConfirmed: true;
  exclusions: SelectiveScanExclusion[];
  excludedFileCount: number;
  excludedDirectoryCount: number;
  uninspectedSymlinkCount: number;
  affectedCheckIds: string[];
  limitations: string[];
}

export const SEVERITY_WEIGHTS: Readonly<Record<CheckSeverity, number>> = { critical: 5, recommended: 2, optional: 1 };
export const SCANNER_VERSION = "0.8.0";
const SCORE_EXPLANATION = "Weighted score = earned applicable check weight ÷ total applicable check weight × 100. Critical checks weigh 5, recommended checks 2, and optional checks 1. Pass earns full weight, warning earns half, fail earns zero. Skipped checks are excluded from both totals.";
const DEFAULT_MAX_ENTRIES = 10_000;
const MAX_ALLOWED_ENTRIES = 25_000;
const DEFAULT_MAX_DEPTH = 20;
const MAX_ALLOWED_DEPTH = 32;
const MAX_TEXT_BYTES = 1_000_000;
const MAX_SECRET_FINDINGS = 100;
const MAX_TOTAL_TEXT_BYTES = 32_000_000;
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", "vendor"]);
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|rs|go|java|c|h|cc|cpp|hpp|cs|php|rb|swift|kt|kts|scala|sh)$/i;
const JS_TS_FILE = /\.[cm]?[jt]sx?$/i;
const BINARY_FILE = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|7z|rar|tar|jar|war|dll|exe|so|dylib|mp4|mov|avi|mp3|wav|woff2?|ttf|otf|wasm|bin|onnx|pt|pth|safetensors|gguf|parquet|arrow)$/i;

interface FileEntry { relativePath: string; absolutePath: string; directory: boolean; }
interface WalkResult { entries: FileEntry[]; truncated: boolean; entryLimitReached: boolean; depthLimitReached: boolean; entryLimitPath?: string; depthLimitPath?: string; unreadableDirectories: number; unreadableDirectoryPaths: string[]; ignoredDirectoryCount: number; gitMetadataDirectoryCount: number; nonGitIgnoredDirectoryCount: number; ignoredDirectories: string[]; gitMetadataPaths: string[]; symlinkCount: number; symlinkPaths: string[]; }
export interface TraversalLimits { maxEntries: number; maxDepth: number; }
interface CheckDraft extends Omit<RepositoryCheck, "scoreImpact" | "scoreExplanation"> {}

function withinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function safeStat(root: string, relativePath: string) {
  if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).some(part => part === ".." || part === "")) return undefined;
  const target = path.resolve(root, relativePath);
  if (!withinRoot(root, target)) return undefined;
  const parts = path.relative(root, target).split(path.sep);
  let current = root;
  try {
    for (const part of parts) {
      current = path.join(current, part);
      const info = await lstat(current);
      if (info.isSymbolicLink()) return undefined;
    }
    return await lstat(target);
  } catch { return undefined; }
}

async function hasSymlinkComponent(root: string, relativePath: string): Promise<boolean> {
  let current = root;
  for (const part of relativePath.split(/[\\/]/).filter(Boolean)) {
    if (part === "." || part === "..") continue;
    current = path.join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) return true; }
    catch { return false; }
  }
  return false;
}

function markdownTargetCandidates(relativeTarget: string, originalTarget: string): string[] {
  const clean = relativeTarget.replace(/\\/g, "/");
  const extension = path.posix.extname(originalTarget);
  const candidates = [clean];
  if (!extension) candidates.push(`${clean}.md`, `${clean}.html`, `${clean}/index.md`, `${clean}/index.html`, `${clean}/README.md`);
  else if (/\.html$/i.test(extension)) candidates.push(clean.replace(/\.html$/i, ".md"));
  return [...new Set(candidates)];
}

async function safeReadText(root: string, relativePath: string): Promise<string | undefined> {
  const info = await safeStat(root, relativePath);
  if (!info?.isFile() || info.size > MAX_TEXT_BYTES) return undefined;
  try { return await readFile(path.resolve(root, relativePath), "utf8"); } catch { return undefined; }
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(value)));
}

export function normalizeTraversalLimits(input: Partial<TraversalLimits> | undefined): TraversalLimits {
  return {
    maxEntries: boundedInteger(input?.maxEntries, DEFAULT_MAX_ENTRIES, 100, MAX_ALLOWED_ENTRIES),
    maxDepth: boundedInteger(input?.maxDepth, DEFAULT_MAX_DEPTH, 1, MAX_ALLOWED_DEPTH)
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Repository analysis aborted", "AbortError");
}

async function walk(root: string, limits: TraversalLimits, signal?: AbortSignal): Promise<WalkResult> {
  const entries: FileEntry[] = [];
  let truncated = false;
  let entryLimitReached = false;
  let depthLimitReached = false;
  let entryLimitPath: string | undefined;
  let depthLimitPath: string | undefined;
  let unreadableDirectories = 0;
  const unreadableDirectoryPaths: string[] = [];
  let ignoredDirectoryCount = 0;
  let gitMetadataDirectoryCount = 0;
  let nonGitIgnoredDirectoryCount = 0;
  let symlinkCount = 0;
  const ignoredDirectories: string[] = [];
  const gitMetadataPaths: string[] = [];
  const symlinkPaths: string[] = [];
  async function visit(directory: string, relativeDirectory: string, depth: number): Promise<void> {
    throwIfAborted(signal);
    if (depth > limits.maxDepth) { truncated = true; depthLimitReached = true; depthLimitPath ??= relativeDirectory || "."; return; }
    if (entries.length >= limits.maxEntries) { truncated = true; entryLimitReached = true; entryLimitPath ??= relativeDirectory || "."; return; }
    let children;
    try { children = await readdir(directory, { withFileTypes: true }); } catch { unreadableDirectories++; if (unreadableDirectoryPaths.length < 100) unreadableDirectoryPaths.push(relativeDirectory || "."); truncated = true; return; }
    children.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || a.name.localeCompare(b.name));
    for (const child of children) {
      throwIfAborted(signal);
      if (entries.length >= limits.maxEntries) { truncated = true; entryLimitReached = true; entryLimitPath ??= relativeDirectory || "."; return; }
      const relativePath = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name;
      if (child.isSymbolicLink()) { symlinkCount++; if (symlinkPaths.length < 100) symlinkPaths.push(relativePath); continue; }
      if (child.isDirectory() && IGNORED_DIRECTORIES.has(child.name)) { ignoredDirectoryCount++; if (child.name === ".git") { gitMetadataDirectoryCount++; if (gitMetadataPaths.length < 100) gitMetadataPaths.push(relativePath); } else { nonGitIgnoredDirectoryCount++; if (ignoredDirectories.length < 100) ignoredDirectories.push(relativePath); } continue; }
      const absolutePath = path.join(directory, child.name);
      if (child.isDirectory()) {
        entries.push({ relativePath, absolutePath, directory: true });
        await visit(absolutePath, relativePath, depth + 1);
      } else if (child.isFile()) entries.push({ relativePath, absolutePath, directory: false });
    }
  }
  await visit(root, "", 0);
  return { entries, truncated, entryLimitReached, depthLimitReached, entryLimitPath, depthLimitPath, unreadableDirectories, unreadableDirectoryPaths, ignoredDirectoryCount, gitMetadataDirectoryCount, nonGitIgnoredDirectoryCount, ignoredDirectories, gitMetadataPaths, symlinkCount, symlinkPaths };
}

function compareVersion(a: string, b: string): number | undefined {
  const parse = (version: string) => version.replace(/^v/, "").split("-")[0].split("+")[0].split(".").map(part => /^\d+$/.test(part) ? Number(part) : NaN);
  const left = parse(a); const right = parse(b);
  if (left.length !== 3 || right.length !== 3 || [...left, ...right].some(Number.isNaN)) return undefined;
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  return 0;
}

async function lookupNpmLatest(packageName: string, externalSignal?: AbortSignal): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const encodedName = packageName.startsWith("@") ? `@${encodeURIComponent(packageName.slice(1)).replace("%2F", "%2f")}` : encodeURIComponent(packageName);
    const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
    const response = await fetch(`https://registry.npmjs.org/${encodedName}`, { signal, redirect: "error", headers: { accept: "application/vnd.npm.install-v1+json" } });
    if (!response.ok) return undefined;
    if (Number(response.headers.get("content-length")) > 512_000) { await response.body?.cancel(); return undefined; }
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 512_000) { await reader.cancel(); return undefined; }
      chunks.push(chunk.value);
    }
    const data = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) as { "dist-tags"?: { latest?: unknown } };
    return typeof data["dist-tags"]?.latest === "string" ? data["dist-tags"].latest : undefined;
  } catch { return undefined; } finally { clearTimeout(timer); }
}

async function parseLockVersions(text: string): Promise<Map<string, string> | undefined> {
  try {
    const lock = JSON.parse(text) as { lockfileVersion?: number; packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string }> };
    const versions = new Map<string, string>();
    for (const [key, value] of Object.entries(lock.packages ?? {})) {
      if (key.startsWith("node_modules/") && value.version) versions.set(key.slice("node_modules/".length), value.version);
    }
    for (const [key, value] of Object.entries(lock.dependencies ?? {})) if (value.version && !versions.has(key)) versions.set(key, value.version);
    return versions;
  } catch { return undefined; }
}

function packageDependencies(manifest: Record<string, unknown>): string[] {
  const names = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const entries = manifest[field];
    if (entries && typeof entries === "object" && !Array.isArray(entries)) {
      for (const name of Object.keys(entries as Record<string, unknown>)) names.add(name);
    }
  }
  return [...names].sort();
}

function detectSecrets(text: string): Array<{ line: number; kind: string }> {
  const patterns: Array<[string, RegExp]> = [
    ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/g],
    ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
    ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g],
    ["Credential-like assignment", /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|password)\s*[:=]\s*["']?([A-Za-z0-9_+\/=.-]{16,})/gi],
    ["Private key material", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g]
  ];
  const findings: Array<{ line: number; kind: string }> = [];
  const lines = text.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length && findings.length < MAX_SECRET_FINDINGS; lineIndex++) {
    const line = lines[lineIndex];
    for (const [kind, pattern] of patterns) {
      pattern.lastIndex = 0;
      const match = pattern.exec(line);
      if (!match) continue;
      if (/(?:example|sample|placeholder|dummy|fake|test credential)/i.test(line)) continue;
      if (["AWS access key", "GitHub token", "Slack token"].includes(kind)) {
        const body = match[0].replace(/^(?:AKIA|gh[pousr]_|github_pat_|xox[baprs]-)/, "");
        if (/^(.)\1{19,}$/.test(body)) continue;
      }
      if (kind === "Credential-like assignment") {
        const value = (match[1] ?? "").toLowerCase();
        const placeholder = /^(?:your|replace|insert|example|sample|dummy|fake|test|changeme|change_me|placeholder|redacted|none|null|todo|xxx|<|\$\{)/.test(value)
          || /(?:example|placeholder|dummy|fake|changeme|your[_ -]?password|your[_ -]?key)/i.test(line)
          || /^(.)\1{15,}$/.test(value);
        if (placeholder) continue;
      }
      findings.push({ line: lineIndex + 1, kind });
      if (findings.length >= MAX_SECRET_FINDINGS) break;
    }
  }
  return findings;
}

function redactKnownSecretText(value: string): string {
  return value
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\b((?:api[_-]?key|client[_-]?secret|access[_-]?token|password)\s*[:=]\s*["']?)[A-Za-z0-9_+\/=.-]{12,}/gi, "$1[REDACTED]");
}

function markdownLinks(text: string): Array<{ target: string; line: number; unresolvedReference?: string }> {
  const links: Array<{ target: string; line: number; unresolvedReference?: string }> = [];
  const lines = text.split(/\r?\n/);
  const definitions = new Map<string, string>();
  const definitionLines = new Set<number>();
  const labelKey = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();
  let fenced: { marker: string; length: number } | undefined;
  const visibleLines = lines.map((line, index) => {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (!fenced) fenced = { marker: fence[1][0], length: fence[1].length };
      else if (fence[1][0] === fenced.marker && fence[1].length >= fenced.length) fenced = undefined;
      return " ".repeat(line.length);
    }
    if (fenced) return " ".repeat(line.length);
    const definition = line.match(/^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))(?:\s+.*)?$/);
    if (definition && !definition[1].startsWith("^")) {
      const key = labelKey(definition[1]);
      if (!definitions.has(key)) definitions.set(key, definition[2] ?? definition[3]);
      definitionLines.add(index);
      return " ".repeat(line.length);
    }
    return line.replace(/(`+)(.*?)\1/g, (_whole, ticks: string, code: string) => " ".repeat(ticks.length + code.length + ticks.length));
  });
  const source = visibleLines.join("\n");
  const lineStarts = [0];
  for (let index = 0; index < source.length; index++) if (source[index] === "\n") lineStarts.push(index + 1);
  const lineAt = (offset: number) => {
    let low = 0; let high = lineStarts.length;
    while (low < high) { const middle = (low + high) >>> 1; if (lineStarts[middle] <= offset) low = middle + 1; else high = middle; }
    return low;
  };
  const inlineStart = /!?\[[^\]]*\]\(/g;
  for (const match of source.matchAll(inlineStart)) {
    let cursor = (match.index ?? 0) + match[0].length;
    while (/\s/.test(source[cursor] ?? "")) cursor++;
    let target = "";
    if (source[cursor] === "<") {
      cursor++;
      while (cursor < source.length && source[cursor] !== ">" && source[cursor] !== "\n") {
        if (source[cursor] === "\\" && cursor + 1 < source.length) cursor++;
        target += source[cursor++];
      }
    } else {
      let parentheses = 0;
      while (cursor < source.length) {
        const character = source[cursor];
        if (character === "\\" && cursor + 1 < source.length) { target += source[cursor + 1]; cursor += 2; continue; }
        if (character === "(" ) { parentheses++; target += character; cursor++; continue; }
        if (character === ")") { if (parentheses === 0) break; parentheses--; target += character; cursor++; continue; }
        if (/\s/.test(character) && parentheses === 0) break;
        target += character; cursor++;
      }
    }
    if (target) links.push({ target, line: lineAt(match.index ?? 0) });
  }
  const referencePattern = /!?\[([^\]]+)\](?:\[\s*([^\]]*)\])?/g;
  for (const match of source.matchAll(referencePattern)) {
    const offset = match.index ?? 0;
    const lineIndex = lineAt(offset) - 1;
    if (definitionLines.has(lineIndex) || source[offset + match[0].length] === "(") continue;
    const explicitReference = match[2] !== undefined;
    const label = explicitReference && match[2] ? match[2] : match[1];
    if (label.startsWith("^")) continue;
    const target = definitions.get(labelKey(label));
    if (target) links.push({ target, line: lineIndex + 1 });
    else if (explicitReference) links.push({ target: "", line: lineIndex + 1, unresolvedReference: label });
  }
  return links;
}

function maskJavaScriptNonCode(source: string): string {
  const characters = source.split("");
  const mask = (start: number, end: number) => {
    for (let index = start; index < end; index++) if (characters[index] !== "\n" && characters[index] !== "\r") characters[index] = " ";
  };
  const regexCanStartAfter = new Set(["", "(", "[", "{", "=", ":", ",", ";", "!", "?", "&&", "||", "??", "return", "throw", "case", "delete", "void", "typeof", "yield", "await", "=>"]);

  function scanQuoted(start: number, quote: string): number {
    let index = start + 1;
    while (index < source.length) {
      if (source[index] === "\\") { index += 2; continue; }
      if (source[index] === quote) return index + 1;
      index++;
    }
    return source.length;
  }

  function scanRegex(start: number): number {
    let index = start + 1;
    let inClass = false;
    while (index < source.length && source[index] !== "\n" && source[index] !== "\r") {
      if (source[index] === "\\") { index += 2; continue; }
      if (source[index] === "[") inClass = true;
      else if (source[index] === "]") inClass = false;
      else if (source[index] === "/" && !inClass) {
        index++;
        while (/[a-z]/i.test(source[index] ?? "")) index++;
        return index;
      }
      index++;
    }
    return start + 1;
  }

  function scanCode(start: number, stopAtTemplateBrace = false, recursion = 0): number {
    let index = start;
    let braceDepth = stopAtTemplateBrace ? 1 : 0;
    let previousToken = "";
    while (index < source.length) {
      const character = source[index];
      if (/\s/.test(character)) { index++; continue; }
      if (stopAtTemplateBrace && character === "{") { braceDepth++; previousToken = "{"; index++; continue; }
      if (stopAtTemplateBrace && character === "}") {
        braceDepth--;
        if (braceDepth === 0) return index + 1;
        previousToken = "}"; index++; continue;
      }
      if (character === "'" || character === '"') {
        const end = scanQuoted(index, character); mask(index, end); index = end; previousToken = "value"; continue;
      }
      if (character === "`") {
        const templateStart = index++;
        let templateClosed = false;
        let hasInterpolation = false;
        while (index < source.length) {
          if (source[index] === "\\") { index += 2; continue; }
          if (source[index] === "`") { index++; templateClosed = true; break; }
          if (source[index] === "$" && source[index + 1] === "{") {
            hasInterpolation = true;
            mask(templateStart, index + 2);
            if (recursion > 64) return source.length;
            index = scanCode(index + 2, true, recursion + 1);
            const nextTemplateStart = index;
            while (index < source.length && source[index] !== "`" && !(source[index] === "$" && source[index + 1] === "{")) {
              if (source[index] === "\\") index += 2;
              else index++;
            }
            mask(nextTemplateStart, index);
            if (source[index] === "$" && source[index + 1] === "{") {
              mask(index, index + 2);
              index = scanCode(index + 2, true, recursion + 1);
            }
            continue;
          }
          index++;
        }
        if (templateClosed) { if (!hasInterpolation) mask(templateStart, index); previousToken = "value"; continue; }
        mask(templateStart, source.length); return source.length;
      }
      if (character === "/" && source[index + 1] === "/") {
        const end = source.indexOf("\n", index);
        const stop = end < 0 ? source.length : end;
        mask(index, stop); index = stop; continue;
      }
      if (character === "/" && source[index + 1] === "*") {
        const end = source.indexOf("*/", index + 2);
        const stop = end < 0 ? source.length : end + 2;
        mask(index, stop); index = stop; continue;
      }
      if (character === "/" && regexCanStartAfter.has(previousToken)) {
        const end = scanRegex(index);
        if (end > index + 1) { mask(index, end); index = end; previousToken = "value"; continue; }
      }
      if (character === "=" && source[index + 1] === ">") { previousToken = "=>"; index += 2; continue; }
      if (/[A-Za-z_$]/.test(character)) {
        const startWord = index++;
        while (/[A-Za-z0-9_$]/.test(source[index] ?? "")) index++;
        previousToken = source.slice(startWord, index);
        continue;
      }
      if (character === "." && source[index + 1] === ".") { previousToken = "."; index++; continue; }
      previousToken = character;
      index++;
    }
    return index;
  }

  scanCode(0);
  return characters.join("");
}

function findDirectEvalCalls(source: string): number[] {
  const code = maskJavaScriptNonCode(source);
  const linesBeforeMatch = (position: number) => code.slice(0, position).split("\n").length;
  const findings: number[] = [];
  const matcher = /(?<![A-Za-z0-9_$?.])eval\s*\(/g;
  for (const match of code.matchAll(matcher)) findings.push(linesBeforeMatch(match.index ?? 0));
  return findings;
}

export interface ScoreSummary {
  score: number; openSourceReadiness: number; applicableChecks: number; passed: number; warnings: number; failed: number; skipped: number;
  criticalIssues: number; recommendedImprovements: number; optionalImprovements: number;
}

function percentage(earned: number, possible: number): number {
  if (possible <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((earned / possible) * 100)));
}

export function calculateScore(checks: readonly Pick<RepositoryCheck, "severity" | "status">[]): ScoreSummary {
  let earnedWeight = 0; let possibleWeight = 0; let criticalEarned = 0; let criticalPossible = 0;
  let passed = 0; let warnings = 0; let failed = 0; let skipped = 0; let criticalIssues = 0; let recommendedImprovements = 0; let optionalImprovements = 0;
  for (const check of checks) {
    if (check.status === "skipped") { skipped++; continue; }
    const weight = SEVERITY_WEIGHTS[check.severity]; possibleWeight += weight;
    if (check.severity === "critical") criticalPossible += weight;
    if (check.status !== "pass") {
      if (check.severity === "critical") criticalIssues++;
      if (check.severity === "recommended") recommendedImprovements++;
      if (check.severity === "optional") optionalImprovements++;
    }
    if (check.status === "pass") { passed++; earnedWeight += weight; if (check.severity === "critical") criticalEarned += weight; }
    else if (check.status === "warning") { warnings++; earnedWeight += weight * 0.5; if (check.severity === "critical") criticalEarned += weight * 0.5; }
    else failed++;
  }
  return { score: percentage(earnedWeight, possibleWeight), openSourceReadiness: percentage(criticalEarned, criticalPossible), applicableChecks: checks.length - skipped, passed, warnings, failed, skipped, criticalIssues, recommendedImprovements, optionalImprovements };
}

export interface AnalyzeOptions {
  npmLatestVersion?: (name: string, signal?: AbortSignal) => Promise<string | undefined>;
  signal?: AbortSignal;
  traversalLimits?: Partial<TraversalLimits>;
  selectiveScan?: SelectiveScanScope;
  coverageInput?: CoverageInput;
}

export function affectedChecksForExcludedPaths(excludedPaths: readonly string[]): string[] {
  const paths = excludedPaths.map(item => item.replace(/\\/g, "/").toLowerCase());
  const has = (predicate: (value: string) => boolean) => paths.some(predicate);
  const basenameIs = (names: RegExp) => has(value => names.test(value.split("/").at(-1) ?? ""));
  const source = /\.(?:[cm]?[jt]sx?|py|rs|go|java|c|h|cc|cpp|hpp|cs|php|rb|swift|kt|kts|scala|sh)$/i;
  const manifests = /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|requirements(?:\.txt)?|cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|composer\.json)$/i;
  const ids = new Set<string>();
  if (paths.length) ids.add("markdown-links");
  if (has(value => !value.includes("/") && /^readme(?:\.|$)/i.test(value))) ids.add("readme");
  if (has(value => !value.includes("/") && /^licen[cs]e(?:\.|$)/i.test(value))) ids.add("license");
  if (has(value => !value.includes("/") && /^contributing(?:\.|$)/i.test(value))) ids.add("contributing");
  if (basenameIs(/^security(?:_policy)?\.md$/i)) ids.add("security");
  if (has(value => value === ".gitignore")) ids.add("gitignore");
  if (basenameIs(manifests) || basenameIs(/^tsconfig\.json$/i)) ids.add("manifest");
  if (basenameIs(manifests)) { ids.add("dependency-lockfile"); ids.add("dependency-freshness"); }
  if (basenameIs(/^(?:package\.json|jest\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s|pytest\.ini|tox\.ini|cargo\.toml|go\.mod)$/i) || has(value => /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)/i.test(value) || /\.(?:test|spec)\.[^.]+$/i.test(value))) ids.add("tests");
  if (basenameIs(/^(?:\.nycrc(?:\.json)?|\.coveragerc|coverage\.config\.[cm]?[jt]s)$/i) || has(value => /(?:^|\/)coverage(?:\/|$)/i.test(value))) ids.add("coverage-readiness");
  if (has(value => /^\.github\/dependabot\.ya?ml$/i.test(value))) ids.add("dependabot");
  if (has(value => /^\.github\/workflows\/.+\.ya?ml$/i.test(value))) ids.add("ci");
  if (has(value => /^\.github\/issue_template(?:\/|$)/i.test(value))) ids.add("issue-templates");
  if (has(value => /^(?:codeowners|\.github\/codeowners|docs\/codeowners)$/i.test(value))) ids.add("codeowners");
  if (has(value => source.test(value) || /(?:^|\/)\.env(?:\.|$)/i.test(value))) ids.add("suspected-secrets");
  if (has(value => source.test(value))) ids.add("oversized-source");
  if (has(value => /\.[cm]?[jt]sx?$/i.test(value))) ids.add("dynamic-eval");
  return [...ids].sort();
}

export async function analyzeRepository(repositoryPath: string, options: AnalyzeOptions = {}): Promise<RepositoryReport> {
  const root = path.resolve(repositoryPath);
  const rootInfo = await safeStat(path.dirname(root), path.basename(root));
  if (!rootInfo?.isDirectory()) throw new Error(`Repository directory not found: ${root}`);
  const limits = normalizeTraversalLimits(options.traversalLimits);
  const { entries, truncated, entryLimitReached, depthLimitReached, entryLimitPath, depthLimitPath, unreadableDirectories, unreadableDirectoryPaths, ignoredDirectoryCount, gitMetadataDirectoryCount, nonGitIgnoredDirectoryCount, ignoredDirectories, gitMetadataPaths, symlinkCount, symlinkPaths } = await walk(root, limits, options.signal);
  const textCache = new Map<string, string | undefined>();
  const textInspectionLimited = new Set<string>();
  const textSkipReasons = new Map<string, string>();
  const textSkipBytes = new Map<string, number | null>();
  const unreadableOrMissingPaths = new Set<string>();
  const contentInspected = new Set<string>();
  const contentInspectedBytes = new Map<string, number>();
  let remainingTextBytes = MAX_TOTAL_TEXT_BYTES;
  async function readText(relativePath: string): Promise<string | undefined> {
    throwIfAborted(options.signal);
    if (textCache.has(relativePath)) return textCache.get(relativePath);
    const info = await safeStat(root, relativePath);
    if (!info?.isFile()) { if (fileSet.has(relativePath)) { unreadableOrMissingPaths.add(relativePath); textInspectionLimited.add(relativePath); } textCache.set(relativePath, undefined); return undefined; }
    if (info.size > MAX_TEXT_BYTES || info.size > remainingTextBytes) { if (fileSet.has(relativePath)) { textInspectionLimited.add(relativePath); textSkipReasons.set(relativePath, info.size > MAX_TEXT_BYTES ? "individual-text-size-limit" : "aggregate-text-size-limit"); textSkipBytes.set(relativePath, info.size); } textCache.set(relativePath, undefined); return undefined; }
    remainingTextBytes -= info.size;
    const content = await safeReadText(root, relativePath);
    if (content === undefined && fileSet.has(relativePath)) { unreadableOrMissingPaths.add(relativePath); textInspectionLimited.add(relativePath); }
    if (content !== undefined) { contentInspected.add(relativePath); contentInspectedBytes.set(relativePath, info.size); }
    textCache.set(relativePath, content);
    return content;
  }
  const fileSet = new Set(entries.filter(entry => !entry.directory).map(entry => entry.relativePath.replace(/\\/g, "/")));
  const directories = new Set(entries.filter(entry => entry.directory).map(entry => entry.relativePath.replace(/\\/g, "/")));
  let discoveredFileBytes = 0;
  let discoveredFileBytesKnown = true;
  const discoveredFileSizes = new Map<string, number | null>();
  let discoveredRegularFileCount = 0;
  for (const file of fileSet) {
    const info = await safeStat(root, file);
    if (info?.isFile() && Number.isSafeInteger(discoveredFileBytes + info.size)) { discoveredFileBytes += info.size; discoveredFileSizes.set(file, info.size); discoveredRegularFileCount++; }
    else { discoveredFileSizes.set(file, null); discoveredFileBytesKnown = false; unreadableOrMissingPaths.add(file); }
  }
  const drafts: CheckDraft[] = [];
  const evidenceOmissions = new Map<string, number>();
  const evidenceCapUnknownPaths = new Set<string>();
  function add(check: Omit<CheckDraft, "evidence"> & { evidence?: string[] }): void { drafts.push({ ...check, evidence: check.evidence ?? [] }); }
  async function firstSafeFile(files: string[]): Promise<string | undefined> { for (const file of files) if (await readText(file) !== undefined) return file; return undefined; }
  function basic(id: string, name: string, category: CheckCategory, severity: CheckSeverity, present: boolean, missing: string, recommendation: string, why: string, evidence: string[] = []): void {
    add({ id, name, category, severity, status: present ? "pass" : truncated ? "warning" : "fail", message: present ? `${name} found.` : truncated ? `Could not confirm whether ${name.toLowerCase()} is present because repository traversal was partial.` : missing, recommendation: present ? "Keep this repository evidence current as the project evolves." : recommendation, whyItMatters: why, evidence: present ? evidence : [] });
  }

  const readmeFile = await firstSafeFile(["README.md", "README"]);
  const readmeText = readmeFile ? await readText(readmeFile) : undefined;
  const readmeLines = readmeText?.split(/\r?\n/).map(line => line.trim()).filter(Boolean) ?? [];
  const readmeIncomplete = readmeText !== undefined && (readmeText.trim().length < 50 || readmeLines.length < 3);
  add({ id: "readme", name: "README documentation", category: "documentation", severity: "critical", status: !readmeFile ? truncated ? "warning" : "fail" : readmeText === undefined ? "warning" : readmeIncomplete ? "warning" : "pass", message: !readmeFile ? truncated ? "README presence could not be confirmed because repository traversal was partial." : "No readable README file was found." : readmeText === undefined ? "A README path exists but could not be safely read or exceeded the text inspection limit." : readmeIncomplete ? `The README is unusually short or incomplete (${readmeText.trim().length} characters, ${readmeLines.length} non-empty lines).` : "A README file with basic project information was found.", recommendation: !readmeFile ? "Add a README explaining the project's purpose, installation, and use." : readmeIncomplete || readmeText === undefined ? "Add project purpose, setup instructions, and basic usage details." : "Keep the README accurate as the project changes.", whyItMatters: "A README helps people understand the project and get started; file presence alone does not establish completeness.", evidence: readmeFile ? [`${readmeFile}: ${readmeText?.trim().length ?? "not readable"} characters, ${readmeLines.length} non-empty lines`] : [] });
  const brokenLinks: string[] = [];
  const rootRelativeLinks: string[] = [];
  for (const entry of entries.filter(item => !item.directory && /\.md$/i.test(item.relativePath))) {
    throwIfAborted(options.signal);
    const text = await readText(entry.relativePath);
    if (text === undefined) continue;
    for (const link of markdownLinks(text)) {
      if (link.unresolvedReference) { brokenLinks.push(`${entry.relativePath}:${link.line} undefined Markdown reference: ${link.unresolvedReference}`); continue; }
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(link.target) || link.target.startsWith("#")) continue;
      const targetPath = link.target.split(/[?#]/, 1)[0];
      if (!targetPath) continue;
      let decoded: string;
      try { decoded = decodeURIComponent(targetPath); } catch { brokenLinks.push(`${entry.relativePath}:${link.line} invalid URL encoding`); continue; }
      if (decoded.startsWith("/")) { rootRelativeLinks.push(`${entry.relativePath}:${link.line} site-root URL not resolved locally: ${decoded}`); continue; }
      const resolved = path.resolve(root, path.dirname(entry.relativePath), decoded.replace(/\\/g, "/"));
      if (!withinRoot(root, resolved)) { brokenLinks.push(`${entry.relativePath}:${link.line} path escapes repository`); continue; }
      const relativeTarget = path.relative(root, resolved) || ".";
      let found = false;
      let unsafeSymlink = false;
      for (const candidate of markdownTargetCandidates(relativeTarget, decoded)) {
        if (await safeStat(root, candidate)) { found = true; break; }
        if (await hasSymlinkComponent(root, candidate)) { unsafeSymlink = true; break; }
      }
      if (!found) brokenLinks.push(`${entry.relativePath}:${link.line} ${unsafeSymlink ? "unsafe symlink target" : decoded}`);
    }
  }
  const markdownFiles = entries.filter(item => !item.directory && /\.md$/i.test(item.relativePath));
  const unreadableMarkdown = markdownFiles.filter(item => textInspectionLimited.has(item.relativePath)).length;
  const markdownIncomplete = truncated || unreadableMarkdown > 0;
  const markdownStatus: CheckStatus = brokenLinks.length ? "fail" : !markdownFiles.length && !markdownIncomplete ? "skipped" : markdownIncomplete || rootRelativeLinks.length ? "warning" : "pass";
  const markdownMessage = [
    brokenLinks.length ? `${brokenLinks.length} confirmed broken or unsafe relative Markdown link(s) were found.` : "No confirmed broken relative Markdown links were found in inspected files.",
    rootRelativeLinks.length ? `${rootRelativeLinks.length} site-root link(s) were not resolved because their generated-site base is unknown.` : "",
    markdownIncomplete ? `Inspection was partial (${unreadableMarkdown} unreadable Markdown file(s); traversal limits may also have omitted files).` : "",
    !markdownFiles.length && !markdownIncomplete ? "No Markdown files were detected." : ""
  ].filter(Boolean).join(" ");
  const markdownEvidence = [...brokenLinks.slice(0, 100), ...rootRelativeLinks.slice(0, 20), ...markdownFiles.filter(item => textInspectionLimited.has(item.relativePath)).slice(0, 20).map(item => `${item.relativePath}: not inspected`)];
  const markdownEvidenceCount = brokenLinks.length + rootRelativeLinks.length + unreadableMarkdown;
  const markdownEvidenceRetained = Math.min(markdownEvidenceCount, markdownEvidence.length, 100);
  if (markdownEvidenceCount > markdownEvidenceRetained) evidenceOmissions.set("markdown-links", markdownEvidenceCount - markdownEvidenceRetained);
  add({ id: "markdown-links", name: "Markdown relative links", category: "documentation", severity: "recommended", status: markdownStatus, message: markdownMessage, recommendation: brokenLinks.length ? "Correct confirmed broken or escaping file links. Review site-root URLs against the project’s generated documentation routes." : rootRelativeLinks.length || markdownIncomplete ? "Review site-root URLs in the documentation build and inspect files omitted by scan limits." : "Recheck relative links when documentation files move.", whyItMatters: "Broken documentation links make referenced guides and assets unavailable; generated-site root URLs cannot always be validated from repository files alone.", evidence: markdownEvidence.slice(0, 100) });

  const licenseFile = await firstSafeFile(["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md"]);
  basic("license", "Open-source license", "project", "critical", !!licenseFile, "No readable license file was found.", "Add an appropriate open-source license.", "A license states how others may use, modify, and distribute the project.", licenseFile ? [licenseFile] : []);
  const contributing = await firstSafeFile(["CONTRIBUTING.md", "CONTRIBUTING"]);
  basic("contributing", "Contribution guidelines", "project", "recommended", !!contributing, "Contribution guidelines are missing.", "Create CONTRIBUTING.md to explain how people can contribute.", "Clear contribution steps help contributors make useful changes consistently.", contributing ? [contributing] : []);
  const securityFiles = ["SECURITY.md", ".github/SECURITY.md", ".github/SECURITY_POLICY.md"].filter(file => fileSet.has(file));
  basic("security", "Security policy", "security", "recommended", securityFiles.length > 0, "No recognized repository security policy file was found.", "Create SECURITY.md with responsible vulnerability reporting instructions.", "A security policy gives researchers a clear way to report vulnerabilities privately.", securityFiles);
  const gitignore = await firstSafeFile([".gitignore"]);
  basic("gitignore", "Git ignore configuration", "security", "recommended", !!gitignore, "No readable .gitignore file was found.", "Add .gitignore to prevent committing generated or sensitive files.", "Ignore rules reduce accidental commits of generated files and local data.", gitignore ? [gitignore] : []);

  const manifestNames = ["package.json", "tsconfig.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts", "composer.json"];
  let manifest: string | undefined;
  for (const name of manifestNames) if ((await safeStat(root, name))?.isFile()) { manifest = name; break; }
  const sourceFiles = entries.filter(entry => !entry.directory && SOURCE_FILE.test(entry.relativePath));
  const codeDetected = sourceFiles.length > 0;
  add({ id: "manifest", name: "Project configuration", category: "project", severity: "critical", status: manifest ? "pass" : truncated ? "warning" : codeDetected ? "fail" : "skipped", message: manifest ? `Recognized project manifest found: ${manifest}.` : truncated ? "Project configuration could not be fully evaluated because repository traversal was partial." : codeDetected ? "No supported project manifest was found for detected source files." : "No source files were detected, so a project manifest is not applicable.", recommendation: manifest ? "Keep dependency and project metadata accurate." : codeDetected ? "Add the appropriate project manifest or dependency configuration." : "No action is needed for a repository without detected source files.", whyItMatters: "A manifest can document dependencies and project configuration for maintainers and tooling.", evidence: manifest ? [manifest] : sourceFiles.slice(0, 20).map(entry => entry.relativePath) });
  if (!manifest && sourceFiles.length > 20) evidenceOmissions.set("manifest", sourceFiles.length - 20);

  const packageText = await readText("package.json");
  let packageJson: Record<string, unknown> | undefined;
  let packageNames: string[] = [];
  if (packageText !== undefined) {
    try { const parsed: unknown = JSON.parse(packageText); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { packageJson = parsed as Record<string, unknown>; packageNames = packageDependencies(packageJson); } } catch { /* the project manifest check remains based on detectable file evidence */ }
  }
  const npmLockFile = ["package-lock.json", "npm-shrinkwrap.json"].find(name => fileSet.has(name));
  const unsupportedNpmLock = ["pnpm-lock.yaml", "yarn.lock"].find(name => fileSet.has(name));
  const lockText = npmLockFile ? await readText(npmLockFile) : undefined;
  const lockVersions = lockText ? await parseLockVersions(lockText) : undefined;
  const missingLockedDependencies = lockVersions ? packageNames.filter(name => !lockVersions.has(name)) : [];
  const supportedNpmProject = !!packageJson;
  const packageManager = typeof packageJson?.packageManager === "string" ? packageJson.packageManager : "";
  const explicitlyOtherManager = /^(?:pnpm|yarn)@/i.test(packageManager);
  const hasDeclaredDependencies = packageNames.length > 0;
  const lockStatus = !supportedNpmProject || explicitlyOtherManager || unsupportedNpmLock || !hasDeclaredDependencies ? "skipped" : truncated ? "warning" : !npmLockFile || !lockVersions || missingLockedDependencies.length ? "fail" : "pass";
  add({ id: "dependency-lockfile", name: "Dependency lockfile", category: "dependencies", severity: "recommended", status: lockStatus, message: lockStatus === "skipped" ? !supportedNpmProject ? "npm lockfile consistency is not applicable to this manifest." : explicitlyOtherManager ? `Detected ${packageManager}; this scanner does not parse that lockfile format.` : unsupportedNpmLock ? `Detected ${unsupportedNpmLock}; this scanner does not parse that lockfile format.` : "No direct dependencies are declared, so an npm lockfile is not required by this check." : lockStatus === "warning" ? "Lockfile consistency could not be fully determined because repository traversal was partial." : lockStatus === "fail" ? !npmLockFile ? "Declared npm dependencies do not have a package-lock.json or npm-shrinkwrap.json." : !lockVersions ? "The npm lockfile could not be read as valid JSON with resolved package versions." : `The npm lockfile has no resolved entries for ${missingLockedDependencies.length} declared direct dependencies.` : `Readable ${npmLockFile} found with entries for all declared direct dependencies.`, recommendation: lockStatus === "fail" ? "Commit a valid npm lockfile with resolved entries for every direct dependency and keep it synchronized with package.json." : lockStatus === "pass" ? "Keep the lockfile synchronized with package.json." : "No supported npm lockfile action is required for this detected project type.", whyItMatters: "A lockfile records resolved dependency versions for more repeatable installations.", evidence: npmLockFile ? [...[npmLockFile], ...missingLockedDependencies.slice(0, 20).map(name => `${name}: no direct lock entry`)] : unsupportedNpmLock ? [unsupportedNpmLock] : packageText !== undefined && hasDeclaredDependencies ? ["package.json declares dependencies"] : [] });
  if (missingLockedDependencies.length > 20) evidenceOmissions.set("dependency-lockfile", missingLockedDependencies.length - 20);

  let dependencyStatus: CheckStatus = "skipped";
  let dependencyMessage = "Dependency freshness is skipped because no supported npm dependency lockfile is available.";
  let dependencyRecommendation = "Use a supported npm manifest and lockfile to compare resolved versions.";
  let dependencyEvidence: string[] = [];
  if (supportedNpmProject && hasDeclaredDependencies && npmLockFile && lockVersions) {
    const provider = options.npmLatestVersion ?? lookupNpmLatest;
    const names = packageNames.slice(0, 100);
    const lookups: Array<{ name: string; locked?: string; latest?: string }> = [];
    for (let offset = 0; offset < names.length; offset += 8) {
      if (options.signal?.aborted) throw new Error("Repository analysis aborted");
      const batch = await Promise.all(names.slice(offset, offset + 8).map(async name => ({ name, locked: lockVersions.get(name), latest: await provider(name, options.signal) })));
      lookups.push(...batch);
    }
    const outdated = lookups.filter(item => item.locked && item.latest && compareVersion(item.latest, item.locked) === 1);
    const unavailable = lookups.filter(item => !item.locked || !item.latest || compareVersion(item.latest, item.locked) === undefined);
    if (outdated.length) {
      dependencyStatus = "fail";
      dependencyMessage = `${outdated.length} locked dependency version(s) are behind the npm registry's latest tag${packageNames.length > names.length ? ` among the first ${names.length} of ${packageNames.length} dependencies checked` : ""}.`;
      dependencyRecommendation = "Review registry versions and update dependencies through your normal change and test process.";
      dependencyEvidence = outdated.slice(0, 100).map(item => `${item.name}: locked ${item.locked}, registry latest ${item.latest}`);
    } else if (unavailable.length) {
      dependencyStatus = "warning";
      dependencyMessage = `Could not compare ${unavailable.length} of ${lookups.length} dependency version(s); registry information or a direct lock entry was unavailable.`;
      dependencyRecommendation = "Check registry connectivity and ensure the lockfile includes resolved versions, then scan again.";
      dependencyEvidence = unavailable.slice(0, 100).map(item => `${item.name}: comparison unavailable`);
    } else if (packageNames.length > names.length) {
      dependencyStatus = "warning";
      dependencyMessage = `The first ${names.length} of ${packageNames.length} direct dependencies were compared; the remaining ${packageNames.length - names.length} were not checked.`;
      dependencyRecommendation = "Review the unchecked dependencies or configure a future scan mode with a higher safe dependency lookup cap.";
      dependencyEvidence = [`${packageNames.length - names.length} direct dependencies were beyond the current lookup cap.`];
    } else {
      dependencyStatus = "pass";
      dependencyMessage = `All ${lookups.length} direct dependencies match the npm registry's latest tag at scan time.`;
      dependencyRecommendation = "Repeat this check periodically; registry versions can change.";
      dependencyEvidence = lookups.map(item => `${item.name}: ${item.locked} (latest ${item.latest})`);
    }
  }
  add({ id: "dependency-freshness", name: "Dependency freshness", category: "dependencies", severity: "recommended", status: dependencyStatus, message: dependencyMessage, recommendation: dependencyRecommendation, whyItMatters: "Outdated direct dependencies may miss fixes and improvements; version information is time-sensitive.", evidence: dependencyEvidence });

  const testFiles = entries.filter(entry => !entry.directory && /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry.relativePath));
  const testDirectories = entries.filter(entry => entry.directory && /(?:^|\/)(?:test|tests|__tests__)$/i.test(entry.relativePath));
  const testConfigFiles = entries.filter(entry => !entry.directory && /(?:^|\/)(?:jest|vitest|playwright|cypress)\.config\.[cm]?[jt]s$/i.test(entry.relativePath));
  const declaredTestTools = ["jest", "vitest", "mocha", "playwright", "@playwright/test", "cypress"].filter(name => {
    const all = ["dependencies", "devDependencies"].flatMap(field => Object.keys((packageJson?.[field] as Record<string, unknown> | undefined) ?? {}));
    return all.includes(name);
  });
  const testFound = testFiles.length + testDirectories.length + testConfigFiles.length + declaredTestTools.length > 0;
  const testEvidence = [...testFiles.slice(0, 10).map(item => item.relativePath), ...testDirectories.slice(0, 5).map(item => `${item.relativePath}/`), ...testConfigFiles.slice(0, 10).map(item => item.relativePath), ...declaredTestTools.map(item => `package.json: ${item}`)];
  basic("tests", "Automated test readiness", "testing", "recommended", testFound, "No recognizable test files, test directories, test configuration, or declared common test framework were detected.", "Add an automated test suite and configure a test framework appropriate for the project.", "A test suite provides a repeatable way to check behavior as code changes. RepoCheck does not execute tests or claim measured coverage.", testEvidence);
  const coverageFiles = entries.filter(entry => !entry.directory && /(?:^|\/)(?:lcov\.info|coverage-final\.json|cobertura\.xml|jacoco\.xml)$/i.test(entry.relativePath));
  const coverageConfigs = entries.filter(entry => !entry.directory && /(?:^|\/)(?:\.nycrc(?:\.json)?|\.coveragerc|coverage\.config\.[cm]?[jt]s)$/i.test(entry.relativePath));
  const coverageStatus: CheckStatus = coverageFiles.length || coverageConfigs.length ? "pass" : truncated ? "warning" : testFound ? "fail" : "skipped";
  add({ id: "coverage-readiness", name: "Coverage configuration and reports", category: "testing", severity: "optional", status: coverageStatus, message: coverageFiles.length || coverageConfigs.length ? `Found ${coverageConfigs.length} coverage configuration file(s) and ${coverageFiles.length} coverage report artifact(s). This does not establish current measured coverage.` : truncated ? "Coverage evidence could not be fully evaluated because repository traversal was partial." : testFound ? "No recognized coverage configuration or report artifact was found." : "Coverage readiness is skipped because no test setup was detected.", recommendation: coverageStatus === "fail" ? "Consider configuring coverage reporting for the existing test suite." : coverageStatus === "pass" ? "Review coverage artifacts in their generating workflow; their presence alone does not indicate coverage quality." : coverageStatus === "warning" ? "Review the scan-limit details and rerun with higher bounded traversal limits." : "Establish a test suite before adding coverage configuration.", whyItMatters: "Coverage tooling can show which code paths test runs reached, but RepoCheck does not run tests or calculate coverage.", evidence: [...coverageConfigs.map(item => item.relativePath), ...coverageFiles.map(item => item.relativePath)] });

  const dependabot = [".github/dependabot.yml", ".github/dependabot.yaml"].find(file => fileSet.has(file));
  basic("dependabot", "Dependabot configuration", "security", "recommended", !!dependabot, "No Dependabot configuration file was found.", "Add .github/dependabot.yml to configure automated dependency update proposals.", "Automated update proposals can help maintainers review dependency updates regularly.", dependabot ? [dependabot] : []);
  const workflows = entries.filter(entry => !entry.directory && /^\.github\/workflows\/[^/]+\.(?:yml|yaml)$/i.test(entry.relativePath));
  basic("ci", "GitHub Actions workflows", "security", "recommended", workflows.length > 0, "No GitHub Actions workflow files were found.", "Add a GitHub Actions workflow for automated checks that fit the project.", "Workflows can run checks consistently when changes are proposed.", workflows.slice(0, 20).map(item => item.relativePath));
  if (workflows.length > 20) evidenceOmissions.set("ci", workflows.length - 20);
  const issueTemplates = fileSet.has(".github/ISSUE_TEMPLATE") || directories.has(".github/ISSUE_TEMPLATE") || entries.some(entry => entry.relativePath.startsWith(".github/ISSUE_TEMPLATE/"));
  basic("issue-templates", "Issue templates", "project", "optional", issueTemplates, "No GitHub issue template directory was found.", "Add issue templates to help users report bugs and request features.", "Templates can help issue reports include useful details.", issueTemplates ? [".github/ISSUE_TEMPLATE"] : []);
  const codeowners = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"].find(file => fileSet.has(file));
  basic("codeowners", "Code ownership", "project", "optional", !!codeowners, "No CODEOWNERS file was found.", "Consider adding CODEOWNERS to clarify project ownership.", "Ownership rules can help route review requests to the right maintainers.", codeowners ? [codeowners] : []);

  const secretEvidence: string[] = [];
  let secretFilesScanned = 0;
  let suspectedSecretCount = 0;
  for (const entry of entries) {
    throwIfAborted(options.signal);
    if (entry.directory || (!SOURCE_FILE.test(entry.relativePath) && !/^\.env(?:\.|$)/.test(path.basename(entry.relativePath)))) continue;
    const text = await readText(entry.relativePath);
    if (text === undefined) continue;
    secretFilesScanned++;
    const secretFindings = detectSecrets(text);
    if (secretFindings.length >= MAX_SECRET_FINDINGS) evidenceCapUnknownPaths.add(entry.relativePath);
    for (const finding of secretFindings) {
      suspectedSecretCount++;
      if (secretEvidence.length < MAX_SECRET_FINDINGS) secretEvidence.push(`${redactKnownSecretText(entry.relativePath)}:${finding.line} suspected ${finding.kind}; value redacted`);
      else evidenceOmissions.set("suspected-secrets", (evidenceOmissions.get("suspected-secrets") ?? 0) + 1);
    }
  }
  const secretInspectionIncomplete = truncated || evidenceCapUnknownPaths.size > 0 || [...textInspectionLimited].some(file => SOURCE_FILE.test(file) || /^\.env(?:\.|$)/.test(path.basename(file)));
  add({ id: "suspected-secrets", name: "Suspected exposed credentials", category: "secrets", severity: "critical", status: suspectedSecretCount || secretInspectionIncomplete ? "warning" : !secretFilesScanned ? "skipped" : "pass", message: suspectedSecretCount ? `Found ${suspectedSecretCount} suspected sensitive pattern(s). Matches are not verified active credentials; values are redacted.${secretInspectionIncomplete ? " Inspection was partial, so additional patterns may be present." : ""}` : secretInspectionIncomplete ? "Traversal or text limits prevented inspection of all eligible source and environment files; this scan cannot rule out matching patterns." : !secretFilesScanned ? "Skipped because no supported source or environment files could be inspected." : "No supported credential-like patterns were found in scanned source and environment files. This is not proof that the repository contains no secrets.", recommendation: suspectedSecretCount ? "Review the cited lines privately. If a value is a real credential, revoke or rotate it and remove it from repository history." : secretInspectionIncomplete ? "Review files listed under scan limits manually." : "Continue using secret storage outside source control and review future changes.", whyItMatters: "Committed credentials can enable unauthorized access. Pattern matching can produce false positives and cannot verify whether a value is active.", evidence: [...secretEvidence, ...(secretInspectionIncomplete ? [...textInspectionLimited].filter(file => SOURCE_FILE.test(file) || /^\.env(?:\.|$)/.test(path.basename(file))).slice(0, 20).map(file => `${redactKnownSecretText(file)}: not inspected`) : [])] });

  const oversized: typeof sourceFiles = [];
  for (const entry of sourceFiles) {
    throwIfAborted(options.signal);
    const info = await safeStat(root, entry.relativePath);
    if (info && info.size > 100_000) oversized.push(entry);
  }
  if (oversized.length > 100) evidenceOmissions.set("oversized-source", oversized.length - 100);
  add({ id: "oversized-source", name: "Oversized source files", category: "code-quality", severity: "optional", status: oversized.length || truncated ? "warning" : sourceFiles.length ? "pass" : "skipped", message: oversized.length ? `${oversized.length} source file(s) exceed the 100 KB static inspection threshold.${truncated ? " The file inventory is partial." : ""}` : truncated ? "The source-file inventory is partial, so this check could not determine whether additional oversized files exist." : sourceFiles.length ? "No source file larger than 100 KB was detected." : "Skipped because no supported source files were detected.", recommendation: oversized.length ? "Review large files for natural module boundaries; file size alone does not prove a maintainability problem." : truncated ? "Review the traversal limit details and scan again with a higher bounded entry or depth limit." : "Recheck file size as the codebase grows.", whyItMatters: "Very large files can be harder to navigate, though size alone does not establish code quality.", evidence: [...oversized.slice(0, 100).map(item => item.relativePath), ...(truncated ? ["Source inventory incomplete because repository traversal stopped early."] : [])] });
  const evalEvidence: string[] = [];
  for (const entry of sourceFiles.filter(item => JS_TS_FILE.test(item.relativePath))) {
    throwIfAborted(options.signal);
    const text = await readText(entry.relativePath);
    if (text === undefined) continue;
    for (const lineNumber of findDirectEvalCalls(text)) evalEvidence.push(`${entry.relativePath}:${lineNumber} contains a direct dynamic evaluation call`);
  }
  const evalInspectionIncomplete = truncated || [...textInspectionLimited].some(file => JS_TS_FILE.test(file));
  if (evalEvidence.length > 100) evidenceOmissions.set("dynamic-eval", evalEvidence.length - 100);
  add({ id: "dynamic-eval", name: "JavaScript dynamic evaluation usage", category: "code-quality", severity: "recommended", status: evalEvidence.length || evalInspectionIncomplete ? "warning" : sourceFiles.some(item => JS_TS_FILE.test(item.relativePath)) ? "pass" : "skipped", message: evalEvidence.length ? `Found ${evalEvidence.length} direct dynamic evaluation call(s) in JavaScript/TypeScript code. Comments and string literals are ignored; static matching cannot determine whether a call is exploitable.${evalInspectionIncomplete ? " Inspection was partial; additional calls may be present." : ""}` : evalInspectionIncomplete ? "Traversal or text limits prevented complete JavaScript/TypeScript inspection; no conclusion can be made about uninspected files." : sourceFiles.some(item => JS_TS_FILE.test(item.relativePath)) ? "No direct dynamic evaluation calls were found in scanned JavaScript/TypeScript code." : "Skipped because no JavaScript or TypeScript source files were detected.", recommendation: evalEvidence.length ? "Review each executable call and prefer explicit parsing or other non-dynamic alternatives where possible." : evalInspectionIncomplete ? "Review files listed under scan limits or scan again with higher bounded limits." : "Keep dynamic evaluation usage reviewed during code changes.", whyItMatters: "Direct eval can make behavior harder to audit and may create injection risks depending on its inputs.", evidence: [...evalEvidence.slice(0, 100), ...(evalInspectionIncomplete ? ["JavaScript/TypeScript inspection was incomplete."] : [])] });

  const incomplete = truncated || textInspectionLimited.size > 0 || nonGitIgnoredDirectoryCount > 0 || symlinkCount > 0 || evidenceCapUnknownPaths.size > 0 || unreadableOrMissingPaths.size > 0;
  const limitDetails = [
    entryLimitReached ? `Traversal stopped at maxEntries=${limits.maxEntries}${entryLimitPath ? ` in ${entryLimitPath}` : ""}.` : "",
    depthLimitReached ? `Traversal stopped beyond maxDepth=${limits.maxDepth}${depthLimitPath ? ` in ${depthLimitPath}` : ""}.` : "",
    unreadableDirectories ? `${unreadableDirectories} directory or directories could not be enumerated.` : "",
    nonGitIgnoredDirectoryCount ? `${nonGitIgnoredDirectoryCount} generated or dependency directory exclusion(s) were not traversed (${ignoredDirectories.slice(0, 10).join(", ")}).` : "",
    symlinkCount ? `${symlinkCount} symlink(s) were not followed (${[...symlinkPaths].slice(0, 10).join(", ")}).` : "",
    textInspectionLimited.size ? `${textInspectionLimited.size} text file(s) exceeded safe inspection limits.` : ""
  ].filter(Boolean);
  if (incomplete) add({ id: "scan-limits", name: "Repository scan limits", category: "project", severity: "recommended", status: "warning", message: `${limitDetails.join(" ")} Some findings may be incomplete.`, recommendation: "Review the listed files and configure higher limits within the documented hard bounds before rescanning.", whyItMatters: "Resource limits protect the scanner, but incomplete traversal or text inspection can omit repository evidence.", evidence: [...limitDetails, ...textInspectionLimited].slice(0, 100) });

  const selectiveScan = options.selectiveScan;
  if (selectiveScan) {
    const affected = new Set(selectiveScan.affectedCheckIds);
    const exclusionEvidence = selectiveScan.exclusions.map(item => `${item.path} (${item.kind}; ${item.excludedFileCount} file(s), ${item.excludedDirectoryCount} directory(s))`);
    for (const check of drafts) {
      if (!affected.has(check.id)) continue;
      const priorStatus = check.status;
      if (priorStatus === "fail" || priorStatus === "pass") check.status = "warning";
      check.message += priorStatus === "fail"
        ? " This apparent failure is not conclusive because user-confirmed exclusions may contain the missing evidence."
        : priorStatus === "pass"
          ? " This check is partial because user-confirmed exclusions may contain additional findings."
          : " This check may be affected by user-confirmed exclusions; see the scan scope. ";
      check.evidence = [...new Set([...check.evidence, ...exclusionEvidence.map(item => `Excluded scope: ${item}`)])];
    }
    add({ id: "scan-exclusions", name: "User-confirmed scan exclusions", category: "project", severity: "recommended", status: "warning", message: `${selectiveScan.excludedFileCount} file(s) and ${selectiveScan.excludedDirectoryCount} directory entries were omitted by explicit user selection. This is a partial scan.`, recommendation: "Review the recorded excluded paths and run a full scan if those files must be included in the assessment.", whyItMatters: "Excluded repository content was not analyzed and can contain evidence relevant to repository checks.", evidence: [...exclusionEvidence, ...selectiveScan.limitations] });
  }

  const omittedContentChecks = new Set<string>();
  if (nonGitIgnoredDirectoryCount || unreadableDirectories) for (const id of ["manifest", "dependency-lockfile", "dependency-freshness", "tests", "suspected-secrets", "dynamic-eval", "oversized-source"]) omittedContentChecks.add(id);
  if (symlinkCount) for (const id of ["markdown-links", "suspected-secrets", "dynamic-eval", "oversized-source"]) omittedContentChecks.add(id);
  if (unreadableOrMissingPaths.size) for (const id of affectedChecksForExcludedPaths([...unreadableOrMissingPaths])) omittedContentChecks.add(id);
  for (const check of drafts) if (omittedContentChecks.has(check.id) && (check.status === "pass" || check.status === "fail")) {
    check.status = "warning";
    check.message += " This result is provisional because configured directory exclusions or uninspected symlinks may contain relevant files.";
  }

  const summary = calculateScore(drafts);
  const totalWeight = drafts.reduce((sum, check) => sum + (check.status === "skipped" ? 0 : SEVERITY_WEIGHTS[check.severity]), 0);
  const checks: RepositoryCheck[] = drafts.map(check => {
    const weight = check.status === "skipped" ? 0 : SEVERITY_WEIGHTS[check.severity];
    const lostShare = totalWeight ? ((weight * (check.status === "pass" ? 0 : check.status === "warning" ? 0.5 : 1)) / totalWeight) * 100 : 0;
    const scoreImpact = Math.round(lostShare * 10) / 10;
    return { ...check, scoreImpact, scoreExplanation: check.status === "skipped" ? "No score impact: this check was excluded as not applicable or not evaluable." : check.status === "pass" ? `No points lost; this check contributes ${Math.round((weight / totalWeight) * 1000) / 10} possible score points.` : `${scoreImpact} points are lost from this check at the current applicable weight denominator.` };
  });
  const reportIncomplete = incomplete || !!selectiveScan;
  const scopeExplanation = selectiveScan ? ` This is a selective scan of commit ${selectiveScan.commitSha}; excluded paths are listed in selectiveScan, and affected checks are marked for review.` : "";
  const filesInventoried = options.coverageInput ? options.coverageInput.filesInventoried : fileSet.size + symlinkCount;
  const bytesInventoried = options.coverageInput ? options.coverageInput.bytesInventoried : symlinkCount || !discoveredFileBytesKnown ? null : discoveredFileBytes;
  const filesRetrieved = options.coverageInput ? options.coverageInput.filesRetrieved : discoveredRegularFileCount + symlinkCount;
  const bytesRetrieved = options.coverageInput ? options.coverageInput.bytesRetrieved : symlinkCount ? null : discoveredFileBytes;
  const skippedByReason: Record<string, number | null> = { ...(options.coverageInput?.filesSkippedByReason ?? {}) };
  const binaryEntries = entries.filter(entry => !entry.directory && BINARY_FILE.test(entry.relativePath));
  const allInspectionSkippedPaths = new Set([...textInspectionLimited, ...unreadableOrMissingPaths]);
  const metadataOnlyOther = filesRetrieved === null ? null : Math.max(0, filesRetrieved - contentInspected.size - symlinkCount - allInspectionSkippedPaths.size - binaryEntries.length);
  if (metadataOnlyOther !== null && metadataOnlyOther > 0) skippedByReason["metadata-only-not-selected-for-text-analysis"] = metadataOnlyOther;
  const textSkippedGroups = new Map<string, number>();
  for (const reason of textSkipReasons.values()) textSkippedGroups.set(reason, (textSkippedGroups.get(reason) ?? 0) + 1);
  for (const [reason, count] of textSkippedGroups) skippedByReason[reason] = (skippedByReason[reason] ?? 0) === null ? null : ((skippedByReason[reason] ?? 0) as number) + count;
  if (unreadableOrMissingPaths.size) skippedByReason["file-unreadable-or-disappeared"] = unreadableOrMissingPaths.size;
  if (symlinkCount) skippedByReason.symlink = symlinkCount;
  if (nonGitIgnoredDirectoryCount) skippedByReason["ignored-directory-file-count-unknown"] = null;
  if (unreadableDirectories) skippedByReason["unreadable-directory-file-count-unknown"] = null;
  if (binaryEntries.length) skippedByReason["unsupported-binary-format"] = binaryEntries.length;
  if (options.coverageInput?.filesSkippedByReason) for (const [reason, count] of Object.entries(options.coverageInput.filesSkippedByReason)) skippedByReason[reason] = count;
  const coverageLimitations: CoverageLimitation[] = [...(options.coverageInput?.limitations ?? [])];
  if (nonGitIgnoredDirectoryCount) coverageLimitations.push({ reason: "configured-directory-exclusion", count: nonGitIgnoredDirectoryCount, unit: "directory", bytes: null, samplePaths: ignoredDirectories.slice(0, 10), affectedCheckIds: ["manifest", "dependency-lockfile", "dependency-freshness", "tests", "suspected-secrets", "dynamic-eval", "oversized-source"] });
  if (gitMetadataDirectoryCount) coverageLimitations.push({ reason: "git-metadata-excluded", count: gitMetadataDirectoryCount, unit: "directory", bytes: null, samplePaths: gitMetadataPaths.slice(0, 10), affectedCheckIds: [] });
  if (symlinkCount) coverageLimitations.push({ reason: "symlink-not-followed", count: symlinkCount, unit: "file", bytes: null, samplePaths: symlinkPaths.slice(0, 10), affectedCheckIds: ["markdown-links", "suspected-secrets", "dynamic-eval", "oversized-source"] });
  if (truncated) coverageLimitations.push({ reason: "traversal-limit", count: null, unit: "entry", bytes: null, samplePaths: [entryLimitPath, depthLimitPath].filter((item): item is string => !!item).slice(0, 10), affectedCheckIds: checks.filter(check => check.status === "warning" && check.message.includes("partial")).map(check => check.id).slice(0, 30) });
  if (unreadableDirectories) coverageLimitations.push({ reason: "unreadable-directory", count: unreadableDirectories, unit: "directory", bytes: null, samplePaths: unreadableDirectoryPaths.slice(0, 10), affectedCheckIds: ["manifest", "dependency-lockfile", "dependency-freshness", "tests", "suspected-secrets", "dynamic-eval", "oversized-source"] });
  if (textSkippedGroups.size) {
  for (const [reason, count] of textSkippedGroups) {
    const affectedPaths = [...textSkipReasons].filter(([, itemReason]) => itemReason === reason);
    const byteValues = affectedPaths.map(([file]) => textSkipBytes.get(file));
    coverageLimitations.push({ reason, count, unit: "file", bytes: byteValues.some(value => value === null || value === undefined) ? null : byteValues.reduce<number>((sum, value) => sum + (value ?? 0), 0), samplePaths: affectedPaths.slice(0, 10).map(([file]) => file), affectedCheckIds: ["readme", "markdown-links", "dependency-lockfile", "dependency-freshness", "suspected-secrets", "dynamic-eval"] });
  }
  }
  if (unreadableOrMissingPaths.size) coverageLimitations.push({ reason: "file-unreadable-or-disappeared", count: unreadableOrMissingPaths.size, unit: "file", bytes: null, samplePaths: [...unreadableOrMissingPaths].slice(0, 10), affectedCheckIds: ["readme", "markdown-links", "manifest", "dependency-lockfile", "dependency-freshness", "tests", "suspected-secrets", "dynamic-eval", "oversized-source"] });
  const fileSizes = options.coverageInput?.fileSizesByPath;
  const knownBinarySizes = binaryEntries.map(entry => fileSizes && Object.hasOwn(fileSizes, entry.relativePath) ? fileSizes[entry.relativePath] : discoveredFileSizes.get(entry.relativePath));
  const binaryBytes = knownBinarySizes.some(size => typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) ? null : knownBinarySizes.reduce<number>((sum, size) => sum + (size ?? 0), 0);
  if (binaryEntries.length) coverageLimitations.push({ reason: "unsupported-binary-format", count: binaryEntries.length, unit: "file", bytes: binaryBytes, samplePaths: binaryEntries.slice(0, 10).map(entry => entry.relativePath), affectedCheckIds: [] });
  if (evidenceOmissions.size || evidenceCapUnknownPaths.size) coverageLimitations.push({ reason: "evidence-cap", count: evidenceCapUnknownPaths.size ? null : [...evidenceOmissions.values()].reduce((sum, count) => sum + count, 0), unit: "finding", bytes: null, samplePaths: [...evidenceCapUnknownPaths].slice(0, 10).map(redactKnownSecretText), affectedCheckIds: [...new Set([...evidenceOmissions.keys(), ...(evidenceCapUnknownPaths.size ? ["suspected-secrets"] : [])])].slice(0, 30) });
  const contentBytes = [...contentInspectedBytes.values()].reduce((sum, value) => sum + value, 0);
  const coverage: ScanCoverage = { inventoryComplete: options.coverageInput?.inventoryComplete ?? (!truncated && nonGitIgnoredDirectoryCount === 0 && symlinkCount === 0 && unreadableOrMissingPaths.size === 0), filesInventoried, filesRetrieved, filesContentInspected: contentInspected.size, filesMetadataOnly: filesRetrieved === null ? null : Math.max(0, filesRetrieved - contentInspected.size), filesSkippedByReason: skippedByReason, bytesInventoried, bytesRetrieved, bytesContentInspected: contentBytes, limitations: coverageLimitations.slice(0, 100) };
  return { schemaVersion: 4, analysisMode: selectiveScan ? "selective" : "full", coverage, repositoryPath: root, scannerVersion: SCANNER_VERSION, scanCompleteness: reportIncomplete ? "partial" : "complete", ...(selectiveScan ? { selectiveScan } : {}), ...summary, totalChecks: checks.length, suspectedSecretCount, verifiedSecretCount: 0, scoring: { weights: { ...SEVERITY_WEIGHTS }, explanation: reportIncomplete ? `${SCORE_EXPLANATION} This report is partial; checks that could not be fully evaluated are marked with warnings.${scopeExplanation}` : SCORE_EXPLANATION }, checks };
}

export { compareReports, createHtmlReport, evaluateSeverityThreshold, formatSkippedFileReasons, stableFindingId } from "./reports.js";
export type { ComparisonEvent, ComparisonGroup, HtmlReportOptions, ReportComparison, SeverityThreshold, ThresholdEvaluation } from "./reports.js";
