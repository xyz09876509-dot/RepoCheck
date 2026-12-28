import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, open, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeRepository, affectedChecksForExcludedPaths } from "@repocheck/core";
import type { AnalyzeOptions, ConfirmedExclusion, CoverageLimitation, RepositoryReport, SelectiveScanExclusion } from "@repocheck/core";
import { createRepositoryInventory, type TreeObject } from "./inventory.js";
import { configuredSelectiveRepositoryLimitBytes, getTreeSize, HARD_MAX_SELECTIVE_REPOSITORY_METADATA_MB, PublicApiError } from "./service.js";
import { githubApiFetch, githubResponseError } from "./github.js";
import type { GitHubRequestAuth } from "./github.js";

const MEBIBYTE = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_CONFIRMED_EXCLUSIONS = 20;
export const MAX_SELECTIVE_BLOB_REQUESTS = 48;
const MAX_GITHUB_BLOB_BYTES = 100_000_000;
const MAX_PARALLEL_BLOB_REQUESTS = 4;
const SHA_PATTERN = /^[a-f0-9]{40}$/i;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;

interface SelectiveDependencies {
  signal?: AbortSignal;
  fetch?: typeof fetch;
  tempRoot?: string;
  removeTemp?: (directory: string) => Promise<void>;
  inventory?: typeof createRepositoryInventory;
  scan?: (directory: string, options?: AnalyzeOptions) => Promise<RepositoryReport>;
  measureBytes?: typeof getTreeSize;
  requestAuth?: GitHubRequestAuth;
}

function validUserPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.startsWith("/") || value.endsWith("/") || value.includes("\\") || value.includes("%") || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.normalize("NFC") !== value) return false;
  return safeMaterializedPath(value) && value.split("/").every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

function safeMaterializedPath(value: string): boolean {
  return value.normalize("NFC") === value && /^[\x20-\x7e]+$/.test(value) && !value.includes("%") && !value.includes("\\") && value.split("/").every(segment => segment.length > 0 && segment !== "." && segment !== ".." && !/[<>:"|?*]/.test(segment) && !/[. ]$/.test(segment) && !WINDOWS_RESERVED.test(segment) && segment.toLowerCase() !== ".git");
}

function validateTreeTopology(entries: readonly TreeObject[]): void {
  const byPath = new Map<string, TreeObject>();
  for (const entry of entries) {
    if (byPath.has(entry.path)) throw new PublicApiError(422, "The pinned inventory contains a duplicate repository path.");
    byPath.set(entry.path, entry);
  }
  for (const entry of entries) {
    const parts = entry.path.split("/");
    for (let index = 1; index < parts.length; index++) {
      const parent = byPath.get(parts.slice(0, index).join("/"));
      if (!parent) throw new PublicApiError(422, "The pinned inventory is missing a parent directory entry for a repository path.");
      if (parent.type !== "tree") throw new PublicApiError(422, "The pinned inventory contains a file-versus-directory path collision.");
    }
  }
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function retrieveBlobToCache(repoUrl: string, blob: TreeObject, cachePath: string, signal: AbortSignal, fetcher: typeof fetch, requestAuth?: GitHubRequestAuth): Promise<void> {
  if (blob.type !== "blob" || blob.size === undefined || blob.size > MAX_GITHUB_BLOB_BYTES) throw new PublicApiError(413, "A selected repository file exceeds GitHub's supported blob retrieval size.");
  let response: Response;
  try {
    response = await githubApiFetch(`${repoUrl}/git/blobs/${blob.sha}`, { headers: { accept: "application/vnd.github.raw+json" }, signal }, fetcher, true, requestAuth);
  } catch (error) {
    if (error instanceof PublicApiError) throw error;
    if (signal.aborted) throw new PublicApiError(504, "Selective repository retrieval timed out or was cancelled.");
    throw new PublicApiError(502, "GitHub could not provide a selected repository file.");
  }
  if (response.status === 404) throw new PublicApiError(502, "GitHub did not return a file recorded by the pinned repository inventory.");
  if (!response.ok) throw await githubResponseError(response, true, requestAuth);
  if (!response.body) throw new PublicApiError(502, "GitHub could not provide a selected repository file.");

  const output = await open(cachePath, "wx", 0o600);
  const hash = createHash("sha1");
  hash.update(`blob ${blob.size}\0`);
  const reader = response.body.getReader();
  let actualBytes = 0;
  try {
    while (true) {
      if (signal.aborted) throw new PublicApiError(504, "Selective repository retrieval timed out or was cancelled.");
      const { done, value } = await reader.read();
      if (done) break;
      actualBytes += value.byteLength;
      if (actualBytes > blob.size) {
        await reader.cancel().catch(() => undefined);
        throw new PublicApiError(413, "GitHub returned more file data than the pinned inventory declared.");
      }
      const chunk = Buffer.from(value);
      hash.update(chunk);
      await output.write(chunk);
    }
    if (actualBytes !== blob.size || hash.digest("hex").toLowerCase() !== blob.sha.toLowerCase()) throw new PublicApiError(502, "A downloaded file did not match the pinned repository inventory.");
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    await output.close().catch(() => undefined);
    await rm(cachePath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  await output.close();
}

function excludedBy(pathValue: string, exclusions: string[]): boolean {
  return exclusions.some(exclusion => pathValue === exclusion || pathValue.startsWith(`${exclusion}/`));
}

function classifyExcludedPath(entry: TreeObject): ConfirmedExclusion["kind"] {
  return entry.type === "blob" ? "file" : entry.type === "commit" ? "submodule" : "directory";
}

function materializedPath(root: string, relative: string): string {
  const resolved = path.resolve(root, ...relative.split("/"));
  if (!inside(root, resolved)) throw new PublicApiError(400, "A selected repository path is unsafe.");
  return resolved;
}

async function createSymlinkFromBlob(root: string, entry: TreeObject, cachePath: string): Promise<void> {
  const bytes = await readFile(cachePath);
  let target: string;
  try { target = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new PublicApiError(422, "A repository symlink target cannot be represented safely on this platform."); }
  const parentPath = entry.path.split("/").slice(0, -1).join("/");
  const resolvedTarget = path.posix.normalize(path.posix.join(parentPath, target));
  const windowsTargetRoot = path.win32.parse(target).root;
  if (!target || target.includes("\0") || target.includes("\\") || path.posix.isAbsolute(target) || windowsTargetRoot || resolvedTarget === ".." || resolvedTarget.startsWith("../") || path.posix.isAbsolute(resolvedTarget)) {
    throw new PublicApiError(422, "A repository symlink target would be ambiguous or escape the temporary snapshot.");
  }
  const destination = materializedPath(root, entry.path);
  await mkdir(path.dirname(destination), { recursive: true });
  try {
    await symlink(target, destination, process.platform === "win32" ? "file" : undefined);
  } catch {
    throw new PublicApiError(422, "A repository symlink could not be recreated safely on this platform.");
  }
}

export async function scanGitHubRepositorySelective(repositoryUrl: unknown, commitShaInput: unknown, excludedPathsInput: unknown, confirmed: unknown, deps: SelectiveDependencies = {}) {
  if (typeof commitShaInput !== "string" || !SHA_PATTERN.test(commitShaInput)) throw new PublicApiError(400, "A valid inventory commit SHA is required.");
  if (!Array.isArray(excludedPathsInput) || excludedPathsInput.length === 0 || excludedPathsInput.length > MAX_CONFIRMED_EXCLUSIONS || excludedPathsInput.some(item => !validUserPath(item))) {
    throw new PublicApiError(400, `Select between 1 and ${MAX_CONFIRMED_EXCLUSIONS} valid repository-relative exclusion paths.`);
  }
  if (confirmed !== true) throw new PublicApiError(400, "Confirm the selected exclusions before starting a partial scan.");
  const excludedPaths = excludedPathsInput as string[];
  if (new Set(excludedPaths).size !== excludedPaths.length) throw new PublicApiError(400, "Duplicate exclusion paths are not allowed.");

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (deps.signal?.aborted) controller.abort();
  else deps.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let temporaryDirectory: string | undefined;
  try {
    const inventory = await (deps.inventory ?? createRepositoryInventory)(repositoryUrl, { commitSha: commitShaInput, includeTreeEntries: true, signal: controller.signal, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.requestAuth ? { requestAuth: deps.requestAuth } : {}) });
    if (inventory.commitSha.toLowerCase() !== commitShaInput.toLowerCase()) throw new PublicApiError(409, "The repository inventory commit did not match the requested commit.");
    if (!inventory.complete || !inventory.treeEntries) throw new PublicApiError(413, "Selective scanning requires a complete repository inventory. No files were retrieved.");
    if (inventory.reportedRepositorySizeKiB * 1024 > HARD_MAX_SELECTIVE_REPOSITORY_METADATA_MB * MEBIBYTE) throw new PublicApiError(413, `GitHub reports repository size above RepoCheck's ${HARD_MAX_SELECTIVE_REPOSITORY_METADATA_MB} MiB preflight ceiling. Its size estimate may include Git history.`);

    const treeEntries = inventory.treeEntries;
    validateTreeTopology(treeEntries);
    const entryByPath = new Map(treeEntries.map(entry => [entry.path, entry]));
    for (const exclusion of excludedPaths) {
      if (!entryByPath.has(exclusion)) throw new PublicApiError(400, "An exclusion path is not present in the pinned repository inventory.");
    }
    const excludedEntries = treeEntries.filter(entry => excludedBy(entry.path, excludedPaths));
    const includedEntries = treeEntries.filter(entry => !excludedBy(entry.path, excludedPaths));
    const excludedFileCount = excludedEntries.filter(entry => entry.type === "blob").length;
    const excludedDirectoryCount = excludedEntries.filter(entry => entry.type === "tree" || entry.type === "commit").length;
    const selectedScopes: SelectiveScanExclusion[] = excludedPaths.map(exclusion => {
      const rootEntry = entryByPath.get(exclusion)!;
      const matched = treeEntries.filter(entry => entry.path === exclusion || entry.path.startsWith(`${exclusion}/`));
      return { path: exclusion, kind: classifyExcludedPath(rootEntry), excludedFileCount: matched.filter(entry => entry.type === "blob").length, excludedDirectoryCount: matched.filter(entry => entry.type === "tree" || entry.type === "commit").length };
    });

    let selectedBytes = 0;
    const blobs = includedEntries.filter(entry => entry.type === "blob");
    const excludedBlobsBySha = new Map<string, TreeObject[]>();
    for (const entry of excludedEntries) if (entry.type === "blob") {
      const key = entry.sha.toLowerCase();
      const paths = excludedBlobsBySha.get(key) ?? [];
      paths.push(entry);
      excludedBlobsBySha.set(key, paths);
    }
    const includedBlobsBySha = new Map<string, TreeObject[]>();
    for (const entry of blobs) {
      const key = entry.sha.toLowerCase();
      const excludedCopies = excludedBlobsBySha.get(key);
      if (!excludedCopies) continue;
      const paths = includedBlobsBySha.get(key) ?? [];
      paths.push(entry);
      includedBlobsBySha.set(key, paths);
    }
    if (includedBlobsBySha.size) {
      const conflicts = [...includedBlobsBySha.entries()].map(([sha, includedCopies]) => {
        const excludedCopies = excludedBlobsBySha.get(sha)!;
        const sizes = new Set([...excludedCopies, ...includedCopies].map(entry => entry.size));
        if (sizes.size !== 1 || [...sizes].some(size => !Number.isSafeInteger(size) || (size as number) < 0)) throw new PublicApiError(422, "The pinned inventory contains inconsistent sizes for duplicate Git blob metadata.");
        return {
          sha,
          sizeBytes: excludedCopies[0]!.size,
          excludedPaths: excludedCopies.map(entry => entry.path).sort((a, b) => a < b ? -1 : a > b ? 1 : 0),
          includedPaths: includedCopies.map(entry => entry.path).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
        };
      }).sort((a, b) => a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0);
      throw new PublicApiError(422, "An excluded file shares a Git blob with included content. Exclude every included path listed for a conflict, or remove the corresponding exclusion. No file blobs were retrieved.", { kind: "duplicate-git-content", commitSha: inventory.commitSha, conflicts });
    }
    for (const entry of blobs) {
      if (!Number.isSafeInteger(entry.size) || (entry.size as number) < 0 || !Number.isSafeInteger(selectedBytes + (entry.size as number))) throw new PublicApiError(413, "The selected repository file sizes exceed safe accounting limits.");
      selectedBytes += entry.size as number;
    }
    const maxRepositoryBytes = configuredSelectiveRepositoryLimitBytes();
    if (selectedBytes > maxRepositoryBytes) throw new PublicApiError(413, `Selected repository content exceeds the configured ${Math.ceil(maxRepositoryBytes / MEBIBYTE)} MiB scan limit. Choose additional exclusions and confirm them before scanning.`);
    const uniqueBlobs = new Map<string, TreeObject>();
    for (const blob of blobs) uniqueBlobs.set(blob.sha.toLowerCase(), blob);
    if (uniqueBlobs.size > MAX_SELECTIVE_BLOB_REQUESTS) throw new PublicApiError(413, `Selective retrieval is bounded to ${MAX_SELECTIVE_BLOB_REQUESTS} unique file blobs per scan. This repository selection needs ${uniqueBlobs.size}; no files were retrieved.`);
    const actualRetrievedBytes = [...uniqueBlobs.values()].reduce((sum, entry) => sum + (entry.size ?? 0), 0);
    for (const entry of includedEntries) if (!safeMaterializedPath(entry.path)) throw new PublicApiError(422, "The selected repository contains a path that cannot be materialized safely on Windows and Unix. Exclude that exact path or its directory.");
    const caseKeys = new Map<string, string>();
    for (const entry of includedEntries) {
      const key = entry.path.normalize("NFC").toLowerCase();
      const prior = caseKeys.get(key);
      if (prior && prior !== entry.path) throw new PublicApiError(422, "The selected repository contains case-colliding paths that cannot be materialized consistently on Windows and Unix.");
      caseKeys.set(key, entry.path);
    }

    temporaryDirectory = await mkdtemp(path.join(deps.tempRoot ?? os.tmpdir(), "repocheck-selective-"));
    const checkout = path.join(temporaryDirectory, "snapshot");
    const cache = path.join(temporaryDirectory, "blobs");
    await mkdir(checkout, { recursive: true });
    await mkdir(cache, { recursive: true });
    for (const entry of includedEntries) {
      if (controller.signal.aborted) throw new PublicApiError(504, "Selective repository retrieval timed out or was cancelled.");
      if (entry.type === "tree" || entry.type === "commit") await mkdir(materializedPath(checkout, entry.path), { recursive: true });
    }

    const fetcher = deps.fetch ?? fetch;
    const unique = [...uniqueBlobs.values()];
    let next = 0;
    const workers = Array.from({ length: Math.min(MAX_PARALLEL_BLOB_REQUESTS, unique.length) }, async () => {
      while (true) {
        if (controller.signal.aborted) throw new PublicApiError(504, "Selective repository retrieval timed out or was cancelled.");
        const index = next++;
        if (index >= unique.length) return;
        const blob = unique[index];
        await retrieveBlobToCache(`https://api.github.com/repos/${inventory.repository}`, blob, path.join(cache, blob.sha.toLowerCase()), controller.signal, fetcher, deps.requestAuth);
      }
    });
    try { await Promise.all(workers); }
    catch (error) {
      controller.abort();
      await Promise.allSettled(workers);
      throw error;
    }

    for (const entry of blobs) {
      if (controller.signal.aborted) throw new PublicApiError(504, "Selective repository retrieval timed out or was cancelled.");
      const cachePath = path.join(cache, entry.sha.toLowerCase());
      const destination = materializedPath(checkout, entry.path);
      await mkdir(path.dirname(destination), { recursive: true });
      if (entry.mode === "120000") await createSymlinkFromBlob(checkout, entry, cachePath);
      else {
        try { await link(cachePath, destination); }
        catch { throw new PublicApiError(500, "A verified repository file could not be materialized safely."); }
      }
    }
    await rm(cache, { recursive: true, force: true });
    const actualBytes = await (deps.measureBytes ?? getTreeSize)(checkout, maxRepositoryBytes, controller.signal);
    if (actualBytes > maxRepositoryBytes || actualBytes !== selectedBytes - blobs.filter(entry => entry.mode === "120000").reduce((sum, entry) => sum + (entry.size ?? 0), 0)) {
      throw new PublicApiError(413, "The materialized repository snapshot did not match its bounded file-size inventory.");
    }
    const symlinkCount = blobs.filter(entry => entry.mode === "120000").length;
    const submoduleCount = includedEntries.filter(entry => entry.type === "commit").length;
    const limitations = [
      "This selective report covers only the pinned commit and exact files included by the confirmed scope.",
      ...(symlinkCount ? [`${symlinkCount} symlink(s) were recreated as links; the shared scanner does not follow symlinks.`] : []),
      ...(submoduleCount ? [`${submoduleCount} submodule reference(s) were not fetched; this matches RepoCheck's existing no-submodule-fetch behavior.`] : [])
    ];
    const selectiveScan = {
      commitSha: inventory.commitSha,
      userConfirmed: true as const,
      exclusions: selectedScopes,
      excludedFileCount,
      excludedDirectoryCount,
      uninspectedSymlinkCount: symlinkCount,
      affectedCheckIds: affectedChecksForExcludedPaths(excludedEntries.map(entry => entry.path)),
      limitations
    };
    const excludedBytes = excludedEntries.filter(entry => entry.type === "blob").reduce((sum, entry) => sum + (Number.isSafeInteger(entry.size) ? entry.size! : 0), 0);
    const coverageLimitations: CoverageLimitation[] = [{ reason: "user-confirmed-exclusion", count: excludedFileCount, unit: "file", bytes: excludedBytes, samplePaths: excludedEntries.filter(entry => entry.type === "blob").slice(0, 10).map(entry => entry.path), affectedCheckIds: selectiveScan.affectedCheckIds }];
    if (submoduleCount) coverageLimitations.push({ reason: "submodule-content-not-retrieved", count: submoduleCount, unit: "directory", bytes: null, samplePaths: includedEntries.filter(entry => entry.type === "commit").slice(0, 10).map(entry => entry.path), affectedCheckIds: ["manifest", "dependency-lockfile", "dependency-freshness", "tests", "suspected-secrets", "dynamic-eval"] });
    const fileSizesByPath = Object.fromEntries(blobs.map(entry => [entry.path, entry.size ?? null]));
    const { repositoryPath: _repositoryPath, ...report } = await (deps.scan ?? analyzeRepository)(checkout, { signal: controller.signal, selectiveScan, coverageInput: { filesInventoried: inventory.fileCount, bytesInventoried: inventory.trackedBytes, filesRetrieved: includedEntries.filter(entry => entry.type === "blob").length, bytesRetrieved: actualRetrievedBytes, inventoryComplete: inventory.complete, filesSkippedByReason: { "user-confirmed-exclusion": excludedFileCount }, fileSizesByPath, limitations: coverageLimitations } });
    if (controller.signal.aborted) throw new PublicApiError(504, "Selective repository scan timed out or was cancelled.");
    return { repository: inventory.repository, ...report };
  } catch (error) {
    if (error instanceof PublicApiError) throw error;
    if (controller.signal.aborted) throw new PublicApiError(504, "Selective repository scan timed out or was cancelled.");
    throw new PublicApiError(502, "Selective repository scan could not be completed safely.");
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", abort);
    if (temporaryDirectory) {
      try { await (deps.removeTemp ?? (directory => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })))(temporaryDirectory); }
      catch { throw new PublicApiError(500, "Temporary scan data could not be safely removed."); }
    }
  }
}
