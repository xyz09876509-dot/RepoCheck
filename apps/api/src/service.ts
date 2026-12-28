import { mkdtemp, rm, readdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { analyzeRepository } from "@repocheck/core";
import type { AnalyzeOptions, RepositoryReport } from "@repocheck/core";
import { githubApiFetch, githubResponseError } from "./github.js";
import { PublicApiError } from "./errors.js";

export { PublicApiError } from "./errors.js";

const execFileAsync = promisify(execFile);
const MEBIBYTE = 1024 * 1024;
export const DEFAULT_REPOSITORY_LIMIT_MB = 500;
export const HARD_MAX_REPOSITORY_LIMIT_MB = 500;
export const HARD_MAX_SELECTIVE_REPOSITORY_METADATA_MB = 250;
export const MAX_REPOSITORY_BYTES = DEFAULT_REPOSITORY_LIMIT_MB * MEBIBYTE;
const HARD_MAX_REPOSITORY_BYTES = HARD_MAX_REPOSITORY_LIMIT_MB * MEBIBYTE;
const HARD_MAX_SELECTIVE_REPOSITORY_METADATA_BYTES = HARD_MAX_SELECTIVE_REPOSITORY_METADATA_MB * MEBIBYTE;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_REPOSITORY_METADATA_BYTES = 256 * 1024;
const MAX_EXPANDED_REPOSITORY_SCANS = 2;
const EXPANDED_REPOSITORY_SCAN_THRESHOLD_BYTES = 250 * MEBIBYTE;
let activeExpandedRepositoryScans = 0;

export function configuredRepositoryLimitBytes(rawValue: string | undefined = process.env.REPOCHECK_MAX_REPOSITORY_MB): number {
  if (rawValue === undefined) return MAX_REPOSITORY_BYTES;
  if (!/^\d+$/.test(rawValue)) throw new PublicApiError(500, "REPOCHECK_MAX_REPOSITORY_MB must be a whole number from 1 through 500.");
  const megabytes = Number(rawValue);
  if (!Number.isSafeInteger(megabytes) || megabytes < 1 || megabytes > HARD_MAX_REPOSITORY_LIMIT_MB) throw new PublicApiError(500, "REPOCHECK_MAX_REPOSITORY_MB must be a whole number from 1 through 500.");
  return megabytes * MEBIBYTE;
}

export function configuredSelectiveRepositoryLimitBytes(rawValue: string | undefined = process.env.REPOCHECK_MAX_REPOSITORY_MB): number {
  // Preserve the existing selective default when the full-scan default changes.
  const configuredBytes = rawValue === undefined ? 100 * MEBIBYTE : configuredRepositoryLimitBytes(rawValue);
  return Math.min(configuredBytes, HARD_MAX_SELECTIVE_REPOSITORY_METADATA_BYTES);
}

function reserveExpandedRepositoryScan(): () => void {
  if (activeExpandedRepositoryScans >= MAX_EXPANDED_REPOSITORY_SCANS) throw new PublicApiError(503, "Large repository scan capacity is busy. Try again shortly.");
  activeExpandedRepositoryScans++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeExpandedRepositoryScans--;
  };
}

function limitMegabytes(limitBytes: number): number {
  return Math.ceil(limitBytes / MEBIBYTE);
}

export interface GitHubRepository {
  owner: string;
  name: string;
}

export function parseGitHubUrl(input: unknown): GitHubRepository {
  if (typeof input !== "string" || input.length > 2048) {
    throw new PublicApiError(400, "Enter a valid public GitHub repository URL.");
  }
  let url: URL;
  try { url = new URL(input); } catch {
    throw new PublicApiError(400, "Enter a valid public GitHub repository URL.");
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash) {
    throw new PublicApiError(400, "Only standard HTTPS GitHub repository URLs are supported.");
  }
  const match = url.pathname.match(/^\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/?$/);
  // Encoded separators and dot segments are not part of a canonical repository path.
  if (url.pathname.includes("%") || !match || match[2] === "." || match[2] === "..") {
    throw new PublicApiError(400, "Enter a GitHub URL in the form https://github.com/owner/repository.");
  }
  return { owner: match[1], name: match[2].replace(/\.git$/, "") };
}

async function readRepositoryMetadata(response: Response, signal: AbortSignal): Promise<unknown> {
  const declaredBytes = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredBytes) && declaredBytes > MAX_REPOSITORY_METADATA_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new PublicApiError(502, "GitHub returned an oversized repository metadata response.");
  }
  if (!response.body) throw new PublicApiError(502, "GitHub returned invalid repository metadata.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      if (signal.aborted) throw new PublicApiError(504, "Repository analysis timed out or was cancelled.");
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REPOSITORY_METADATA_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new PublicApiError(502, "GitHub returned an oversized repository metadata response.");
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  try { return JSON.parse(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString("utf8")) as unknown; }
  catch { throw new PublicApiError(502, "GitHub returned invalid repository metadata."); }
}

async function checkPublicAndSize(repo: GitHubRepository, signal: AbortSignal, maxBytes: number, apiFetch: typeof fetch = fetch): Promise<void> {
  let response: Response;
  try {
    response = await githubApiFetch(`https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`, { signal }, apiFetch, false);
  } catch (error) {
    if (error instanceof PublicApiError) throw error;
    throw new PublicApiError(502, "GitHub could not be reached. Try again shortly.");
  }
  if (response.status === 404) throw new PublicApiError(404, "Repository was not found or is not public.");
  if (!response.ok) throw await githubResponseError(response, false);
  const data = await readRepositoryMetadata(response, signal) as { private?: unknown; size?: unknown };
  if (data.private !== false) throw new PublicApiError(404, "Repository was not found or is not public.");
  if (typeof data.size === "number" && Number.isFinite(data.size) && data.size >= 0 && data.size * 1024 > maxBytes) {
    throw new PublicApiError(413, `GitHub reports repository size above RepoCheck's ${limitMegabytes(maxBytes)} MiB preflight ceiling. Its size estimate may include Git history.`);
  }
}

export async function getTreeSize(directory: string, maxBytes: number, signal?: AbortSignal): Promise<number> {
  let total = 0;
  let visited = 0;
  async function visit(current: string, depth: number): Promise<void> {
    if (signal?.aborted) throw new PublicApiError(504, "Repository analysis timed out or was cancelled.");
    if (depth > 32 || visited > 20_000) throw new PublicApiError(413, "This repository exceeds the supported file or directory limits.");
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (signal?.aborted) throw new PublicApiError(504, "Repository analysis timed out or was cancelled.");
      if (++visited > 20_000) throw new PublicApiError(413, "This repository exceeds the supported file or directory limits.");
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(full, depth + 1);
      else if (entry.isFile()) total += (await stat(full)).size;
      if (total > maxBytes) return;
    }
  }
  await visit(directory, 0);
  return total;
}

export function buildPublicCloneArguments(repo: GitHubRepository, destination: string): string[] {
  const url = `https://github.com/${repo.owner}/${repo.name}.git`;
  return ["-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", "-c", "credential.helper=", "-c", `core.hooksPath=${os.devNull}`, "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", "clone", "--depth", "1", "--single-branch", "--no-tags", "--", url, destination];
}

export function createGitEnvironment(globalConfigPath: string): NodeJS.ProcessEnv {
  if (!path.isAbsolute(globalConfigPath)) throw new TypeError("Git global configuration path must be absolute.");
  const environment: NodeJS.ProcessEnv = { ...process.env };
  // Do not inherit host Git hooks, credential helpers, or filters that could run
  // while checking out untrusted repository content.
  for (const key of Object.keys(environment)) if (key.toUpperCase().startsWith("GIT_") || key.toUpperCase() === "GITHUB_TOKEN") delete environment[key];
  environment.GIT_CONFIG_NOSYSTEM = "1";
  environment.GIT_CONFIG_GLOBAL = globalConfigPath;
  environment.GIT_TERMINAL_PROMPT = "0";
  environment.GIT_LFS_SKIP_SMUDGE = "1";
  return environment;
}

async function clonePublicRepository(repo: GitHubRepository, destination: string, signal: AbortSignal, globalConfigPath: string): Promise<void> {
  const environment = createGitEnvironment(globalConfigPath);
  try {
    await execFileAsync("git", buildPublicCloneArguments(repo, destination), {
      timeout: REQUEST_TIMEOUT_MS, maxBuffer: 1024 * 1024, signal, windowsHide: true, env: environment
    });
  } catch {
    if (signal.aborted) throw new PublicApiError(504, "Repository analysis timed out. Try a smaller repository.");
    throw new PublicApiError(404, "Repository could not be retrieved. Check that it is public and available.");
  }
}

function configuredTraversalLimit(name: string): number | undefined {
  const value = process.env[name];
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export async function scanGitHubRepository(input: unknown, deps: {
  retrieve?: (repo: GitHubRepository, destination: string, signal: AbortSignal, globalConfigPath: string) => Promise<void>;
  scan?: (repositoryPath: string, options?: AnalyzeOptions) => Promise<RepositoryReport>;
  tempRoot?: string;
  preflight?: (repo: GitHubRepository, signal: AbortSignal, maxBytes: number) => Promise<void>;
  measureCheckoutBytes?: (directory: string, maxBytes: number) => Promise<number>;
  signal?: AbortSignal;
  removeTemp?: (temporaryPath: string) => Promise<void>;
  githubFetch?: typeof fetch;
} = {}) {
  const repo = parseGitHubUrl(input);
  const maxRepositoryBytes = configuredRepositoryLimitBytes();
  const releaseExpandedScan = maxRepositoryBytes > EXPANDED_REPOSITORY_SCAN_THRESHOLD_BYTES ? reserveExpandedRepositoryScan() : () => undefined;
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (deps.signal?.aborted) controller.abort();
  else deps.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let tempPath: string | undefined;
  try {
    // GitHub's repository size can include historical objects. Use only the hard
    // ceiling here; enforce the configured scan limit against the shallow checkout.
    if (deps.preflight) await deps.preflight(repo, controller.signal, HARD_MAX_REPOSITORY_BYTES);
    else await checkPublicAndSize(repo, controller.signal, HARD_MAX_REPOSITORY_BYTES, deps.githubFetch);
    tempPath = await mkdtemp(path.join(deps.tempRoot ?? os.tmpdir(), "repocheck-"));
    const checkoutPath = path.join(tempPath, "repository");
    const gitConfigPath = path.resolve(tempPath, "gitconfig");
    await writeFile(gitConfigPath, "", { flag: "wx" });
    await (deps.retrieve ?? clonePublicRepository)(repo, checkoutPath, controller.signal, gitConfigPath);
    const checkedOutBytes = await (deps.measureCheckoutBytes ?? getTreeSize)(checkoutPath, maxRepositoryBytes);
    if (checkedOutBytes > maxRepositoryBytes) {
      throw new PublicApiError(413, `Checked-out repository files exceed the configured ${limitMegabytes(maxRepositoryBytes)} MiB scan limit.`);
    }
    const { repositoryPath: _internalPath, ...report } = await (deps.scan ?? analyzeRepository)(checkoutPath, {
      signal: controller.signal,
      traversalLimits: {
        maxEntries: configuredTraversalLimit("REPOCHECK_MAX_ENTRIES"),
        maxDepth: configuredTraversalLimit("REPOCHECK_MAX_DEPTH")
      }
    });
    if (controller.signal.aborted) throw new PublicApiError(504, "Repository analysis timed out. Try a smaller repository.");
    return { repository: `${repo.owner}/${repo.name}`, ...report };
  } catch (error) {
    if (error instanceof PublicApiError) throw error;
    if (controller.signal.aborted) throw new PublicApiError(504, "Repository analysis timed out. Try a smaller repository.");
    throw new PublicApiError(502, "Repository analysis could not be completed.");
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", abortFromCaller);
    try {
      if (tempPath) {
        try { await (deps.removeTemp ?? (temporaryPath => rm(temporaryPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })))(tempPath); }
        catch { throw new PublicApiError(500, "Temporary scan data could not be safely removed."); }
      }
    } finally { releaseExpandedScan(); }
  }
}
