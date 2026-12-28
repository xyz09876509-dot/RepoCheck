import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { PublicApiError, scanGitHubRepository } from "./service.js";
import { createRepositoryInventory } from "./inventory.js";
import { scanGitHubRepositorySelective } from "./selective.js";
import { InventorySnapshotStore, type SnapshotPageOptions } from "./inventory-snapshots.js";
import type { RepositoryInventory } from "./inventory.js";
import type { GitHubRequestAuth } from "./github.js";

const MAX_BODY_BYTES = 4096;
const MAX_BODY_TIME_MS = 15_000;
const DEFAULT_RATE_LIMIT = 20;
const DEFAULT_AGGREGATE_RATE_LIMIT = DEFAULT_RATE_LIMIT * 8;
const RATE_WINDOW_MS = 60_000;
const DEFAULT_MAX_CONCURRENT = 8;
const MAX_RATE_LIMIT_CLIENTS = 4096;
const MAX_TRUSTED_PROXY_IPS = 32;

interface ApiServerOptions { rateLimit?: number; aggregateRateLimit?: number; maxConcurrent?: number; rateWindowMs?: number; maxRateLimitClients?: number; trustedProxyIps?: readonly string[]; now?: () => number; }
type ApiScan = (repositoryUrl: unknown, signal?: AbortSignal) => Promise<unknown>;
type ApiInventory = (repositoryUrl: unknown, signal?: AbortSignal, inventorySchemaVersion?: unknown, requestAuth?: GitHubRequestAuth) => Promise<unknown>;
type ApiSnapshotInventory = (repositoryUrl: unknown, signal?: AbortSignal, requestAuth?: GitHubRequestAuth) => Promise<RepositoryInventory>;
type ApiSelectiveScan = (repositoryUrl: unknown, commitSha: unknown, excludedPaths: unknown, confirmed: unknown, signal?: AbortSignal, requestAuth?: GitHubRequestAuth) => Promise<unknown>;

const USER_TOKEN_PATTERN = /^(?:github_pat_|ghp_)[A-Za-z0-9_]{20,240}$/;
function requestGitHubAuth(request: IncomingMessage): GitHubRequestAuth | undefined {
  const value = request.headers["x-repocheck-github-token"];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 256 || !USER_TOKEN_PATTERN.test(value)) {
    throw new PublicApiError(400, "The optional GitHub token has an unsupported format. Clear it or enter a GitHub personal access token.");
  }
  return { token: value, source: "user" };
}

function normalizeIpAddress(value: string): string | undefined {
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return undefined;

  // WHATWG URL hostname parsing applies the standard IPv6 canonical form,
  // including compression, lowercase hex, and mapped dotted-decimal input.
  let canonical: string;
  try {
    const hostname = new URL(`http://[${value}]/`).hostname;
    canonical = hostname.slice(1, -1);
  } catch {
    return undefined;
  }

  // IPv4-mapped addresses share the same rate-limit identity as their IPv4
  // address, regardless of whether the mapped suffix was written in dotted
  // decimal or hexadecimal form.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(canonical);
  if (mapped) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`;
  }
  return canonical;
}

function configuredTrustedProxyIps(values: readonly string[] | undefined, rawValue = process.env.REPOCHECK_TRUSTED_PROXY_IPS): Set<string> {
  if (values === undefined && rawValue !== undefined && rawValue.length > 2048) throw new TypeError("REPOCHECK_TRUSTED_PROXY_IPS is too long.");
  const configured = values ?? (rawValue ? rawValue.split(",") : []);
  if (configured.length > MAX_TRUSTED_PROXY_IPS) throw new TypeError(`REPOCHECK_TRUSTED_PROXY_IPS may contain at most ${MAX_TRUSTED_PROXY_IPS} exact IP addresses.`);
  const result = new Set<string>();
  for (const value of configured) {
    const normalized = typeof value === "string" ? normalizeIpAddress(value.trim()) : undefined;
    if (!normalized) throw new TypeError("Trusted proxy configuration must contain exact IPv4 or IPv6 addresses only.");
    result.add(normalized);
  }
  return result;
}

function clientRateLimitIdentity(request: IncomingMessage, trustedProxyIps: ReadonlySet<string>): string {
  const peer = request.socket.remoteAddress ?? "unknown";
  const normalizedPeer = normalizeIpAddress(peer);
  if (normalizedPeer && trustedProxyIps.has(normalizedPeer)) {
    const forwarded = request.headers["x-real-ip"];
    const normalizedForwarded = typeof forwarded === "string" ? normalizeIpAddress(forwarded) : undefined;
    if (!normalizedForwarded) throw new PublicApiError(400, "The trusted proxy did not provide one valid client IP address.");
    return `client:${normalizedForwarded}`;
  }
  return `peer:${normalizedPeer ?? peer}`;
}

function pruneTimestamps(timestamps: number[], now: number, rateWindow: number): void {
  let firstValid = 0;
  while (firstValid < timestamps.length && now - timestamps[firstValid] >= rateWindow) firstValid++;
  if (firstValid > 0) timestamps.splice(0, firstValid);
}

function retryAfterSeconds(timestamps: readonly number[], now: number, rateWindow: number): number {
  return Math.max(1, Math.ceil((rateWindow - (now - timestamps[0])) / 1000));
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload), "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(payload);
}

export function watchSnapshotResponse(response: ServerResponse, controller: AbortController, snapshotStore: InventorySnapshotStore, getSnapshotId: () => string | undefined): () => void {
  const onClose = () => {
    if (!response.writableFinished) {
      controller.abort();
      const snapshotId = getSnapshotId();
      if (snapshotId) snapshotStore.delete(snapshotId);
    }
  };
  response.on("close", onClose);
  return () => response.off("close", onClose);
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new PublicApiError(413, "Request body is too large.");
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new PublicApiError(400, "Request body must be valid JSON."); }
}

export function createApiServer(scan: ApiScan | undefined = undefined, options: ApiServerOptions & { inventory?: ApiInventory; snapshotInventory?: ApiSnapshotInventory; snapshotStore?: InventorySnapshotStore; selectiveScan?: ApiSelectiveScan } = {}) {
  const runScan: ApiScan = scan ?? ((repositoryUrl, signal) => scanGitHubRepository(repositoryUrl, { signal }));
  const runInventory: ApiInventory = options.inventory ?? ((repositoryUrl, signal, inventorySchemaVersion, requestAuth) => {
    if (inventorySchemaVersion !== undefined && inventorySchemaVersion !== 1 && inventorySchemaVersion !== 2) throw new PublicApiError(400, "Inventory schema version must be 1 or 2.");
    return createRepositoryInventory(repositoryUrl, { signal, inventorySchemaVersion: inventorySchemaVersion === 2 ? 2 : 1, ...(requestAuth ? { requestAuth } : {}) });
  });
  const runSelective: ApiSelectiveScan = options.selectiveScan ?? ((repositoryUrl, commitSha, excludedPaths, confirmed, signal, requestAuth) => scanGitHubRepositorySelective(repositoryUrl, commitSha, excludedPaths, confirmed, { signal, ...(requestAuth ? { requestAuth } : {}) }));
  const snapshotStore = options.snapshotStore ?? new InventorySnapshotStore();
  const runSnapshotInventory: ApiSnapshotInventory = options.snapshotInventory ?? ((repositoryUrl, signal, requestAuth) => createRepositoryInventory(repositoryUrl, { signal, includeTreeEntries: true, inventorySchemaVersion: 1, ...(requestAuth ? { requestAuth } : {}) }));
  const rateLimit = options.rateLimit ?? DEFAULT_RATE_LIMIT;
  const aggregateRateLimit = options.aggregateRateLimit ?? DEFAULT_AGGREGATE_RATE_LIMIT;
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const rateWindow = options.rateWindowMs ?? RATE_WINDOW_MS;
  const maxRateLimitClients = options.maxRateLimitClients ?? MAX_RATE_LIMIT_CLIENTS;
  if (!Number.isSafeInteger(rateLimit) || rateLimit < 1 || rateLimit > DEFAULT_RATE_LIMIT || !Number.isSafeInteger(aggregateRateLimit) || aggregateRateLimit < 1 || aggregateRateLimit > DEFAULT_AGGREGATE_RATE_LIMIT) throw new TypeError("API rate limits must be positive safe integers and may not exceed their hard ceilings.");
  if (!Number.isSafeInteger(maxRateLimitClients) || maxRateLimitClients < 1 || maxRateLimitClients > MAX_RATE_LIMIT_CLIENTS) throw new TypeError(`API rate-limit client capacity must be between 1 and ${MAX_RATE_LIMIT_CLIENTS}.`);
  if (!Number.isSafeInteger(rateWindow) || rateWindow < 1) throw new TypeError("API rate-limit window must be a positive safe integer.");
  const trustedProxyIps = configuredTrustedProxyIps(options.trustedProxyIps);
  const clientRequests = new Map<string, number[]>();
  const aggregateRequests: number[] = [];
  const now = options.now ?? Date.now;
  let lastCleanupAt = now();
  let active = 0;
  const server = createServer(async (request, response) => {
    const endpoint = request.url;
    if (request.method !== "POST" || !["/api/analyze", "/api/inventory", "/api/inventory/snapshots", "/api/inventory/snapshots/page"].includes(endpoint ?? "")) {
      send(response, 404, { error: "Endpoint not found." });
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
      send(response, 415, { error: "Send a JSON request body." });
      return;
    }
    let client: string;
    try { client = clientRateLimitIdentity(request, trustedProxyIps); }
    catch (error) {
      const publicError = error instanceof PublicApiError ? error : new PublicApiError(400, "The trusted proxy did not provide a valid client address.");
      send(response, publicError.status, { error: publicError.message });
      return;
    }
    const currentTime = now();
    if (currentTime - lastCleanupAt >= rateWindow || clientRequests.size >= maxRateLimitClients) {
      for (const [address, timestamps] of clientRequests) {
        pruneTimestamps(timestamps, currentTime, rateWindow);
        if (timestamps.length === 0) clientRequests.delete(address);
      }
      lastCleanupAt = currentTime;
    }
    pruneTimestamps(aggregateRequests, currentTime, rateWindow);
    const recent = clientRequests.get(client) ?? [];
    pruneTimestamps(recent, currentTime, rateWindow);
    if (!clientRequests.has(client) && clientRequests.size >= maxRateLimitClients) {
      send(response, 503, { error: "The analysis service is busy. Try again shortly." });
      return;
    }
    if (recent.length >= rateLimit || aggregateRequests.length >= aggregateRateLimit) {
      const limitedRequests = recent.length >= rateLimit ? recent : aggregateRequests;
      response.setHeader("retry-after", String(retryAfterSeconds(limitedRequests, currentTime, rateWindow)));
      send(response, 429, { error: "Too many analysis requests. Try again shortly." });
      return;
    }
    recent.push(currentTime);
    clientRequests.set(client, recent);
    aggregateRequests.push(currentTime);
    if (active >= maxConcurrent) {
      send(response, 503, { error: "The analysis service is busy. Try again shortly." });
      return;
    }
    active++;
    const scanController = new AbortController();
    let createdSnapshotId: string | undefined;
    const removeCloseHandler = watchSnapshotResponse(response, scanController, snapshotStore, () => createdSnapshotId);
    request.socket.setTimeout(MAX_BODY_TIME_MS, () => request.destroy());
    try {
      const body = await readBody(request) as Record<string, unknown> | null;
      const requestAuth = requestGitHubAuth(request);
      // This is an idle-body timeout; do not keep it enabled during a long scan.
      request.socket.setTimeout(0);
      let result: unknown;
      if (endpoint === "/api/inventory/snapshots") {
        const reservation = snapshotStore.reserve(body?.pageSize, body?.sort, body?.filters);
        try {
          const inventory = await runSnapshotInventory(body?.repositoryUrl, scanController.signal, requestAuth);
          checkNotCancelled(scanController.signal);
          result = snapshotStore.createReserved(inventory, reservation, scanController.signal);
          createdSnapshotId = (result as { snapshotId: string }).snapshotId;
        } finally {
          snapshotStore.releaseReservation(reservation);
        }
      } else if (endpoint === "/api/inventory/snapshots/page") {
        result = snapshotStore.page({ snapshotId: body?.snapshotId, commitSha: body?.commitSha, cursor: body?.cursor, pageSize: body?.pageSize, sort: body?.sort, filters: body?.filters, signal: scanController.signal } satisfies SnapshotPageOptions);
      } else if (endpoint === "/api/inventory") result = await runInventory(body?.repositoryUrl, scanController.signal, body?.inventorySchemaVersion, requestAuth);
      else if (body && Object.prototype.hasOwnProperty.call(body, "excludedPaths") && !(Array.isArray(body.excludedPaths) && body.excludedPaths.length === 0)) {
        result = await runSelective(body.repositoryUrl, body.commitSha, body.excludedPaths, body.exclusionsConfirmed, scanController.signal, requestAuth);
      } else result = await runScan(body?.repositoryUrl, scanController.signal);
      if (!scanController.signal.aborted && !response.destroyed && !response.writableEnded) send(response, 200, result);
    } catch (error) {
      if (createdSnapshotId) snapshotStore.delete(createdSnapshotId);
      const publicError = error instanceof PublicApiError ? error : new PublicApiError(500, "Analysis could not be completed.");
      if (!response.destroyed && !response.writableEnded) send(response, publicError.status, { error: publicError.message, ...(publicError.details === undefined ? {} : { details: publicError.details }) });
    } finally {
      if (scanController.signal.aborted && createdSnapshotId) snapshotStore.delete(createdSnapshotId);
      removeCloseHandler();
      active--;
      if (request.socket && !request.socket.destroyed) request.socket.setTimeout(0);
    }
  });
  server.on("close", () => snapshotStore.close());
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

function checkNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new PublicApiError(504, "Inventory snapshot request was cancelled.");
}

const port = Number(process.env.PORT ?? 8787);
if (process.env.NODE_ENV !== "test") {
  createApiServer().listen(port, "127.0.0.1", () => console.log(`RepoCheck API listening on http://127.0.0.1:${port}`));
}
