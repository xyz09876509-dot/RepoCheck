import { parseGitHubUrl, PublicApiError } from "./service.js";
import { githubApiFetch, githubResponseError } from "./github.js";
import type { GitHubRequestAuth } from "./github.js";

const REQUEST_TIMEOUT_MS = 60_000;
export const MAX_TREE_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_TREE_TOTAL_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MAX_INVENTORY_ENTRIES = 20_000;
export const MAX_INVENTORY_DEPTH = 32;
export const MAX_TREE_REQUESTS = 256;
const SHA_PATTERN = /^[a-f0-9]{40}$/i;

export type TreeObject = { path: string; type: "blob" | "tree" | "commit"; mode: string; sha: string; size?: number };
type TreeResponse = { tree: TreeObject[]; truncated: boolean };
type Suggestion = "likely-generated-output" | "likely-dependency-directory" | "binary-file-extension";

export type InventoryClassification = "source-code" | "configuration" | "documentation" | "image" | "video" | "audio" | "3d-model" | "ai-model" | "dataset" | "archive" | "generated" | "dependency" | "git-lfs-pointer" | "unknown-binary" | "unknown-file";
export type InventoryClassificationMethod = "extension" | "filename" | "path" | "git-metadata" | "bounded-content" | "unknown";
export type InventoryConfidence = "high" | "medium" | "low" | "unknown";
export type ContentInspectionStatus = "not-requested" | "metadata-only" | "inspected" | "skipped-limit" | "failed";
export type GitLfsPointerStatus = "not-checked" | "pointer" | "not-pointer" | "unknown";

export interface InventoryFileClassification {
  classification: InventoryClassification;
  classificationMethod: InventoryClassificationMethod;
  classificationConfidence: InventoryConfidence;
  contentInspectionStatus: ContentInspectionStatus;
  gitLfsPointerStatus: GitLfsPointerStatus;
}

export interface InventoryFile {
  path: string;
  sizeBytes: number;
  suggestions: Suggestion[];
  classification?: InventoryClassification;
  classificationMethod?: InventoryClassificationMethod;
  classificationConfidence?: InventoryConfidence;
  contentInspectionStatus?: ContentInspectionStatus;
  gitLfsPointerStatus?: GitLfsPointerStatus;
}

export interface InventoryDirectory {
  path: string;
  fileCount: number;
  sizeBytes: number;
  suggestions: Suggestion[];
}

export interface RepositoryInventory {
  inventorySchemaVersion: 1 | 2;
  analysisMode: "inventory";
  coverage: {
    inventoryComplete: boolean;
    filesInventoried: number;
    filesRetrieved: 0;
    filesContentInspected: 0;
    filesMetadataOnly: number;
    filesSkippedByReason: Record<string, number | null>;
    bytesInventoried: number;
    bytesRetrieved: 0;
    bytesContentInspected: 0;
    limitations: Array<{ reason: string; count: number | null; unit: "file" | "directory" | "entry" | "unknown"; bytes: number | null; samplePaths: string[]; affectedCheckIds: string[] }>;
  };
  repository: string;
  commitSha: string;
  reportedRepositorySizeKiB: number;
  complete: boolean;
  recursiveTreeTruncated: boolean;
  githubRequests: number;
  entriesInspected: number;
  fileCount: number;
  blobCount: number;
  trackedBytes: number;
  symlinkCount: number;
  submoduleCount: number;
  largestFiles: InventoryFile[];
  largestDirectories: InventoryDirectory[];
  suggestionsAreHeuristic: true;
  incompleteReason?: string;
  treeEntries?: TreeObject[];
}

export interface InventoryDependencies {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  commitSha?: string;
  includeTreeEntries?: boolean;
  inventorySchemaVersion?: 1 | 2;
  requestAuth?: GitHubRequestAuth;
}

class InventoryBoundReached extends Error {}

function invalidInventory(): PublicApiError {
  return new PublicApiError(502, "GitHub returned an invalid repository inventory.");
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new PublicApiError(504, "Repository inventory timed out or was cancelled.");
}

async function readJsonBounded(response: Response, maxBytes: number, signal: AbortSignal): Promise<{ value: unknown; bytes: number }> {
  const advertised = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertised) && advertised > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new PublicApiError(413, "GitHub's repository inventory response exceeded RepoCheck's safe response limit.");
  }
  if (!response.body) throw invalidInventory();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      checkAbort(signal);
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PublicApiError(413, "GitHub's repository inventory response exceeded RepoCheck's safe response limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const buffer = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)));
    return { value: JSON.parse(buffer.toString("utf8")) as unknown, bytes };
  } catch {
    throw invalidInventory();
  }
}

function safeTreePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

function validateTreeResponse(value: unknown, recursive: boolean): TreeResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidInventory();
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.tree) || typeof raw.truncated !== "boolean") throw invalidInventory();
  const seen = new Set<string>();
  const tree: TreeObject[] = [];
  for (const item of raw.tree) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalidInventory();
    const entry = item as Record<string, unknown>;
    if (!safeTreePath(entry.path) || !["blob", "tree", "commit"].includes(String(entry.type)) || typeof entry.mode !== "string" || !SHA_PATTERN.test(String(entry.sha))) throw invalidInventory();
    const expectedModes: Record<string, string[]> = { blob: ["100644", "100755", "120000"], tree: ["040000"], commit: ["160000"] };
    if (!expectedModes[String(entry.type)].includes(entry.mode)) throw invalidInventory();
    if (!recursive && entry.path.includes("/")) throw invalidInventory();
    const fullPath = entry.path;
    if (seen.has(fullPath)) throw invalidInventory();
    seen.add(fullPath);
    if (entry.type === "blob") {
      if (!Number.isSafeInteger(entry.size) || (entry.size as number) < 0) throw invalidInventory();
      tree.push({ path: entry.path, type: "blob", mode: entry.mode, sha: String(entry.sha), size: entry.size as number });
    } else {
      tree.push({ path: entry.path, type: entry.type as "tree" | "commit", mode: entry.mode, sha: String(entry.sha) });
    }
  }
  return { tree, truncated: raw.truncated };
}

function suggestionsForPath(filePath: string, directory = false): Suggestion[] {
  const lower = filePath.toLowerCase();
  const segments = lower.split("/");
  const name = segments.at(-1) ?? "";
  const dependencyNames = new Set(["node_modules", "vendor", "bower_components", ".venv", "venv", "site-packages"]);
  const generatedNames = new Set(["dist", "build", "coverage", ".next", ".nuxt", "out", "target", "generated"]);
  const suggestions: Suggestion[] = [];
  if (directory && dependencyNames.has(name)) suggestions.push("likely-dependency-directory");
  if (directory && generatedNames.has(name)) suggestions.push("likely-generated-output");
  if (!directory && /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|7z|jar|war|dll|exe|so|dylib|mp4|mp3|woff2?|ttf|otf|wasm)$/i.test(name)) suggestions.push("binary-file-extension");
  return suggestions;
}

const CLASSIFICATION_EXTENSIONS: ReadonlyArray<[RegExp, InventoryClassification]> = [
  [/\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|properties|xml)$/i, "configuration"],
  [/\.(?:[cm]?[jt]sx?|py|rs|go|java|c|h|cc|cpp|hpp|cs|php|rb|swift|kt|kts|scala|sh)$/i, "source-code"],
  [/\.(?:md|mdx|rst|adoc|txt)$/i, "documentation"],
  [/\.(?:png|jpe?g|gif|webp|avif|bmp|ico|tif{1,2}|heic|svg)$/i, "image"],
  [/\.(?:mp4|webm|mov|avi|mkv|mpeg|mpg|m4v)$/i, "video"],
  [/\.(?:mp3|wav|flac|ogg|opus|m4a|aac|aiff)$/i, "audio"],
  [/\.(?:glb|gltf|obj|fbx|blend|stl|dae|usd|usdz|ply)$/i, "3d-model"],
  [/\.(?:safetensors|onnx|gguf|pt|pth|ckpt|pb|tflite)$/i, "ai-model"],
  [/\.(?:csv|tsv|parquet|arrow|jsonl|ndjson|feather|avro)$/i, "dataset"],
  [/\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar|zst)$/i, "archive"],
  [/\.(?:bin)$/i, "unknown-binary"]
];

const CONFIG_FILENAMES = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "tsconfig.json", "jsconfig.json", "pyproject.toml", "cargo.toml", "cargo.lock", "go.mod", "go.sum", "pom.xml",
  "build.gradle", "build.gradle.kts", "gemfile", "gemfile.lock", "composer.json", "composer.lock", "dockerfile",
  "makefile", ".gitignore", ".gitattributes", ".editorconfig", ".npmrc", ".nvmrc"
]);

const DOCUMENTATION_FILENAMES = new Set(["readme", "readme.md", "readme.mdx", "license", "license.md", "contributing.md", "security.md", "changelog.md"]);
const DEPENDENCY_DIRECTORIES = new Set(["node_modules", "vendor", "bower_components", ".venv", "venv", "site-packages"]);
const GENERATED_DIRECTORIES = new Set(["dist", "build", "coverage", ".next", ".nuxt", "out", "target", "generated"]);

/** Classifies a path from Git metadata only. No repository blob content is read here. */
export function classifyInventoryFile(filePath: string, mode = "100644"): InventoryFileClassification {
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.toLowerCase().split("/");
  const fileName = segments.at(-1) ?? "";
  const parentSegments = segments.slice(0, -1);
  if (parentSegments.some(segment => DEPENDENCY_DIRECTORIES.has(segment))) {
    return { classification: "dependency", classificationMethod: "path", classificationConfidence: "medium", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
  }
  if (parentSegments.some(segment => GENERATED_DIRECTORIES.has(segment))) {
    return { classification: "generated", classificationMethod: "path", classificationConfidence: "low", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
  }
  if (parentSegments.some(segment => segment === "docs" || segment === "doc" || segment === "documentation")) {
    return { classification: "documentation", classificationMethod: "path", classificationConfidence: "low", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
  }
  if (DOCUMENTATION_FILENAMES.has(fileName)) {
    return { classification: "documentation", classificationMethod: "filename", classificationConfidence: "high", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
  }
  if (CONFIG_FILENAMES.has(fileName) || /^(?:\.github|\.vscode)\/[^/]+\.(?:ya?ml|json|toml)$/i.test(normalized)) {
    return { classification: "configuration", classificationMethod: "filename", classificationConfidence: "high", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
  }
  for (const [pattern, classification] of CLASSIFICATION_EXTENSIONS) {
    if (pattern.test(fileName)) {
      return { classification, classificationMethod: "extension", classificationConfidence: classification === "unknown-binary" ? "low" : "medium", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
    }
  }
  if (mode === "120000") {
    return { classification: "unknown-file", classificationMethod: "git-metadata", classificationConfidence: "unknown", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
  }
  return { classification: "unknown-file", classificationMethod: "unknown", classificationConfidence: "unknown", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
}

/** Classifies only well-known directory path hints; ordinary trees are unclassified. */
export function classifyInventoryDirectory(directoryPath: string): InventoryFileClassification | undefined {
  const segments = directoryPath.toLowerCase().split("/");
  if (segments.some(segment => DEPENDENCY_DIRECTORIES.has(segment))) return { classification: "dependency", classificationMethod: "path", classificationConfidence: "medium", contentInspectionStatus: "not-requested", gitLfsPointerStatus: "not-checked" };
  if (segments.some(segment => GENERATED_DIRECTORIES.has(segment))) return { classification: "generated", classificationMethod: "path", classificationConfidence: "low", contentInspectionStatus: "not-requested", gitLfsPointerStatus: "not-checked" };
  return undefined;
}

function buildInventory(repository: string, commitSha: string, entries: TreeObject[], complete: boolean, githubRequests: number, recursiveTreeTruncated: boolean, incompleteReason?: string, reportedRepositorySizeKiB = 0, inventorySchemaVersion: 1 | 2 = 1): RepositoryInventory {
  let fileCount = 0;
  let trackedBytes = 0;
  let symlinkCount = 0;
  let submoduleCount = 0;
  const files: InventoryFile[] = [];
  const directories = new Map<string, { fileCount: number; sizeBytes: number }>();
  for (const entry of entries) {
    if (entry.type === "commit") {
      submoduleCount++;
      const parts = entry.path.split("/");
      for (let i = 1; i <= parts.length; i++) {
        const directoryPath = parts.slice(0, i).join("/");
        if (!directories.has(directoryPath)) directories.set(directoryPath, { fileCount: 0, sizeBytes: 0 });
      }
      continue;
    }
    if (entry.type === "tree") {
      if (!directories.has(entry.path)) directories.set(entry.path, { fileCount: 0, sizeBytes: 0 });
      continue;
    }
    if (entry.type !== "blob") continue;
    const sizeBytes = entry.size ?? 0;
    if (!Number.isSafeInteger(trackedBytes + sizeBytes)) throw invalidInventory();
    fileCount++;
    if (entry.mode === "120000") symlinkCount++;
    trackedBytes += sizeBytes;
    files.push({ path: entry.path, sizeBytes, suggestions: suggestionsForPath(entry.path), ...(inventorySchemaVersion === 2 ? classifyInventoryFile(entry.path, entry.mode) : {}) });
    const parts = entry.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const directoryPath = parts.slice(0, i).join("/");
      const aggregate = directories.get(directoryPath) ?? { fileCount: 0, sizeBytes: 0 };
      aggregate.fileCount++;
      aggregate.sizeBytes += sizeBytes;
      directories.set(directoryPath, aggregate);
    }
  }
  const largestFiles = files.sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path)).slice(0, 20);
  const largestDirectories = [...directories].map(([directoryPath, aggregate]) => ({ path: directoryPath, ...aggregate, suggestions: suggestionsForPath(directoryPath, true) }))
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path)).slice(0, 20);
  const limitations = [
    ...(symlinkCount ? [{ reason: "symlink-target-content-not-retrieved", count: symlinkCount, unit: "file" as const, bytes: null, samplePaths: files.filter(file => entries.find(entry => entry.path === file.path)?.mode === "120000").slice(0, 10).map(file => file.path), affectedCheckIds: ["markdown-links", "suspected-secrets", "dynamic-eval", "oversized-source"] }] : []),
    ...(submoduleCount ? [{ reason: "submodule-content-not-retrieved", count: submoduleCount, unit: "directory" as const, bytes: null, samplePaths: entries.filter(entry => entry.type === "commit").slice(0, 10).map(entry => entry.path), affectedCheckIds: ["manifest", "dependency-lockfile", "dependency-freshness", "tests", "suspected-secrets", "dynamic-eval"] }] : []),
    ...(!complete ? [{ reason: "inventory-incomplete", count: null, unit: "entry" as const, bytes: trackedBytes, samplePaths: [], affectedCheckIds: [] }] : [])
  ];
  return { inventorySchemaVersion, analysisMode: "inventory", coverage: { inventoryComplete: complete, filesInventoried: fileCount, filesRetrieved: 0, filesContentInspected: 0, filesMetadataOnly: fileCount, filesSkippedByReason: { "inventory-only-no-content-retrieval": fileCount - symlinkCount, ...(symlinkCount ? { "symlink-target-content-not-retrieved": symlinkCount } : {}) }, bytesInventoried: trackedBytes, bytesRetrieved: 0, bytesContentInspected: 0, limitations }, repository, commitSha, reportedRepositorySizeKiB, complete, recursiveTreeTruncated, githubRequests, entriesInspected: entries.length, fileCount, blobCount: fileCount, trackedBytes, symlinkCount, submoduleCount, largestFiles, largestDirectories, suggestionsAreHeuristic: true, ...(incompleteReason ? { incompleteReason } : {}) };
}

export async function createRepositoryInventory(input: unknown, deps: InventoryDependencies = {}): Promise<RepositoryInventory> {
  const inventorySchemaVersion = deps.inventorySchemaVersion ?? 1;
  const repo = parseGitHubUrl(input);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (deps.signal?.aborted) controller.abort();
  else deps.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? REQUEST_TIMEOUT_MS);
  const fetcher = deps.fetch ?? fetch;
  let totalResponseBytes = 0;
  let requestCount = 0;
  let pinnedCommitSha = "";
  let reportedRepositorySizeKiB = 0;
  let recursiveTreeWasTruncated = false;
  let knownEntries: TreeObject[] = [];
  try {
    const api = `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    const request = async (url: string, authenticate = true): Promise<unknown> => {
      checkAbort(controller.signal);
      if (requestCount >= MAX_TREE_REQUESTS) throw new InventoryBoundReached("GitHub's tree request limit was reached.");
      requestCount++;
      let response: Response;
      try {
        response = await githubApiFetch(url, { signal: controller.signal }, fetcher, authenticate, deps.requestAuth);
      } catch (error) {
        if (error instanceof PublicApiError) throw error;
        checkAbort(controller.signal);
        throw new PublicApiError(502, "GitHub could not be reached while building the repository inventory.");
      }
      if (response.status === 404) throw new PublicApiError(404, "Repository was not found or is not public.");
      if (!response.ok) throw await githubResponseError(response, authenticate, deps.requestAuth);
      const parsed = await readJsonBounded(response, MAX_TREE_RESPONSE_BYTES, controller.signal);
      totalResponseBytes += parsed.bytes;
      if (totalResponseBytes > MAX_TREE_TOTAL_RESPONSE_BYTES) throw new InventoryBoundReached("The total repository inventory response limit was reached.");
      return parsed.value;
    };

    // Confirm public visibility without a credential before any token-authenticated request.
    const metadata = await request(api, false) as Record<string, unknown>;
    if (!metadata || typeof metadata !== "object" || metadata.private !== false || (!deps.commitSha && (typeof metadata.default_branch !== "string" || metadata.default_branch.length > 255))) {
      if (metadata?.private !== false) throw new PublicApiError(404, "Repository was not found or is not public.");
      throw invalidInventory();
    }
    if (typeof metadata.size === "number" && Number.isSafeInteger(metadata.size) && metadata.size >= 0) reportedRepositorySizeKiB = metadata.size;
    if (deps.commitSha && !SHA_PATTERN.test(deps.commitSha)) throw new PublicApiError(400, "A valid inventory commit SHA is required.");
    const commitRef = deps.commitSha?.toLowerCase() ?? metadata.default_branch as string;
    const commitValue = await request(`${api}/commits/${encodeURIComponent(commitRef)}`) as Record<string, unknown>;
    const commit = commitValue?.commit as Record<string, unknown> | undefined;
    const tree = commit?.tree as Record<string, unknown> | undefined;
    const commitSha = commitValue?.sha;
    const rootTreeSha = tree?.sha;
    if (typeof commitSha !== "string" || !SHA_PATTERN.test(commitSha) || typeof rootTreeSha !== "string" || !SHA_PATTERN.test(rootTreeSha)) throw invalidInventory();
    if (deps.commitSha && commitSha.toLowerCase() !== deps.commitSha.toLowerCase()) throw new PublicApiError(409, "The requested inventory commit could not be verified.");
    pinnedCommitSha = commitSha;

    const firstValue = await request(`${api}/git/trees/${rootTreeSha}?recursive=1`);
    const first = validateTreeResponse(firstValue, true);
    let entries: TreeObject[] = first.tree;
    knownEntries = entries;
    let complete = !first.truncated;
    let incompleteReason: string | undefined;
    if (!first.truncated && first.tree.some(entry => entry.path.split("/").length > MAX_INVENTORY_DEPTH)) {
      entries = first.tree.filter(entry => entry.path.split("/").length <= MAX_INVENTORY_DEPTH);
      complete = false;
      incompleteReason = `The repository tree exceeded the ${MAX_INVENTORY_DEPTH}-level inventory depth limit.`;
    }

    const recursiveTreeTruncated = first.truncated;
    recursiveTreeWasTruncated = recursiveTreeTruncated;
    if (first.truncated) {
      entries = [];
      knownEntries = entries;
      const stack: Array<{ sha: string; prefix: string; depth: number }> = [{ sha: rootTreeSha, prefix: "", depth: 0 }];
      while (stack.length) {
        checkAbort(controller.signal);
        if (entries.length >= MAX_INVENTORY_ENTRIES) {
          incompleteReason = `The repository tree reached the ${MAX_INVENTORY_ENTRIES}-entry inventory limit before remaining subtrees could be checked.`;
          break;
        }
        const current = stack.pop()!;
        if (current.depth > MAX_INVENTORY_DEPTH) {
          incompleteReason = `The repository tree exceeded the ${MAX_INVENTORY_DEPTH}-level inventory depth limit.`;
          break;
        }
        let response: TreeResponse;
        try {
          response = validateTreeResponse(await request(`${api}/git/trees/${current.sha}`), false);
        } catch (error) {
          if (error instanceof InventoryBoundReached) { incompleteReason = error.message; break; }
          throw error;
        }
        if (response.truncated) {
          incompleteReason = "GitHub marked a non-recursive subtree as truncated; the inventory is incomplete.";
          break;
        }
        for (const entry of response.tree) {
          if (entries.length >= MAX_INVENTORY_ENTRIES) {
            incompleteReason = `The repository tree exceeded the ${MAX_INVENTORY_ENTRIES}-entry inventory limit.`;
            break;
          }
          const fullPath = current.prefix ? `${current.prefix}/${entry.path}` : entry.path;
          entries.push({ ...entry, path: fullPath });
          knownEntries = entries;
          if (entry.type === "tree") stack.push({ sha: entry.sha, prefix: fullPath, depth: current.depth + 1 });
        }
        if (incompleteReason) break;
      }
      complete = !incompleteReason;
    } else if (entries.length > MAX_INVENTORY_ENTRIES) {
      entries = entries.slice(0, MAX_INVENTORY_ENTRIES);
      complete = false;
      incompleteReason = `The repository tree exceeded the ${MAX_INVENTORY_ENTRIES}-entry inventory limit.`;
    }
    knownEntries = entries;

    const inventory = {
      ...buildInventory(`${repo.owner}/${repo.name}`, commitSha, entries, complete, requestCount, recursiveTreeTruncated, incompleteReason, reportedRepositorySizeKiB, inventorySchemaVersion),
      ...(deps.includeTreeEntries ? { treeEntries: entries } : {})
    };
    if (controller.signal.aborted) checkAbort(controller.signal);
    return inventory;
  } catch (error) {
    if (error instanceof PublicApiError) throw error;
    if (controller.signal.aborted) throw new PublicApiError(504, "Repository inventory timed out or was cancelled.");
    if (error instanceof InventoryBoundReached) return { ...buildInventory(`${repo.owner}/${repo.name}`, pinnedCommitSha, knownEntries, false, requestCount, recursiveTreeWasTruncated, error.message, reportedRepositorySizeKiB, inventorySchemaVersion), ...(deps.includeTreeEntries ? { treeEntries: knownEntries } : {}) };
    throw new PublicApiError(502, "Repository inventory could not be completed.");
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", abort);
  }
}
