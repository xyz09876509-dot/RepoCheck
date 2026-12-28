import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../src/server.js";
import { PublicApiError } from "../src/service.js";
import { InventorySnapshotStore } from "../src/inventory-snapshots.js";
import type { RepositoryInventory } from "../src/inventory.js";
import { watchSnapshotResponse } from "../src/server.js";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scanGitHubRepository } from "../src/service.js";
import type { GitHubRequestAuth } from "../src/github.js";
import { githubApiFetch } from "../src/github.js";

describe("POST /api/analyze", () => {
  let server: Server;
  let baseUrl: string;
  let tempRoot: string | undefined;
  afterEach(async () => { if (server?.listening) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } });
  async function start(scan: (url: unknown) => Promise<unknown>, options?: { maxConcurrent?: number; rateLimit?: number; aggregateRateLimit?: number; rateWindowMs?: number; maxRateLimitClients?: number; trustedProxyIps?: readonly string[]; now?: () => number; inventory?: (url: unknown, signal?: AbortSignal, version?: unknown, requestAuth?: GitHubRequestAuth) => Promise<unknown>; snapshotInventory?: (url: unknown, signal?: AbortSignal, requestAuth?: GitHubRequestAuth) => Promise<RepositoryInventory>; snapshotStore?: InventorySnapshotStore; selectiveScan?: (url: unknown, commit: unknown, paths: unknown, confirmed: unknown, signal?: AbortSignal, requestAuth?: GitHubRequestAuth) => Promise<unknown> }) {
    server = createApiServer(scan, options);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }
  it("returns structured successful scanner results", async () => {
    const expected = { repository: "octo/demo", score: 90, totalChecks: 10, passed: 9, warnings: 0, failed: 1, checks: [] };
    await start(async url => { expect(url).toBe("https://github.com/octo/demo"); return expected; });
    const response = await fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
  });
  it("returns the configured checkout-size rejection as a safe structured API error", async () => {
    await start(async () => { throw new PublicApiError(413, "Checked-out repository files exceed the configured 100 MiB scan limit."); });
    const response = await fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Checked-out repository files exceed the configured 100 MiB scan limit." });
  });
  it("returns additive duplicate-blob diagnostics from selective validation", async () => {
    const details = { kind: "duplicate-git-content", commitSha: "a".repeat(40), conflicts: [{ sha: "b".repeat(40), sizeBytes: 12, excludedPaths: ["releases/copy.bin"], includedPaths: ["assets/copy.bin"] }] };
    await start(async () => ({}), { selectiveScan: async () => { throw new PublicApiError(422, "Duplicate Git blob conflict.", details); } });
    const response = await fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo", commitSha: "a".repeat(40), excludedPaths: ["releases"], exclusionsConfirmed: true }) });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "Duplicate Git blob conflict.", details });
  });
  it("enforces the real post-checkout byte limit through the HTTP endpoint and cleans the temporary checkout", async () => {
    const priorLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "1";
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "repocheck-api-limit-test-"));
    let payloadBytes = 0;
    await start(url => scanGitHubRepository(url, {
      tempRoot,
      preflight: async () => undefined,
      retrieve: async (_repo, destination) => {
        await mkdir(destination);
        await writeFile(path.join(destination, "payload.bin"), Buffer.alloc(payloadBytes));
      },
      scan: async () => ({ repository: "octo/demo", score: 90 } as never)
    }));
    const post = () => fetch(baseUrl + "/api/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    try {
      payloadBytes = 1024 * 1024 - 1;
      expect((await post()).status).toBe(200);
      payloadBytes = 1024 * 1024;
      expect((await post()).status).toBe(200);
      payloadBytes = 1024 * 1024 + 1;
      const rejected = await post();
      expect(rejected.status).toBe(413);
      expect(await rejected.json()).toEqual({ error: "Checked-out repository files exceed the configured 1 MiB scan limit." });
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      if (priorLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB;
      else process.env.REPOCHECK_MAX_REPOSITORY_MB = priorLimit;
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });
  it("serves bounded repository inventory separately from analysis", async () => {
    const inventory = { repository: "octo/demo", commitSha: "a".repeat(40), complete: true, entriesInspected: 1, fileCount: 1, trackedBytes: 123, largestFiles: [], largestDirectories: [], suggestionsAreHeuristic: true };
    let scanCalls = 0;
    let inventoryCalls = 0;
    await start(async () => { scanCalls++; return { score: 90 }; }, { inventory: async url => { inventoryCalls++; expect(url).toBe("https://github.com/octo/demo"); return inventory; } });
    const response = await fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(inventory);
    expect(inventoryCalls).toBe(1);
    expect(scanCalls).toBe(0);
  });
  it("supports explicit inventory schema v2 while preserving legacy v1 requests", async () => {
    const versions: unknown[] = [];
    await start(async () => ({ score: 90 }), { inventory: async (_url, _signal, version) => { versions.push(version); return { inventorySchemaVersion: version ?? 1 }; } });
    const post = (body: unknown) => fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(await (await post({ repositoryUrl: "https://github.com/octo/demo" })).json()).toEqual({ inventorySchemaVersion: 1 });
    expect(await (await post({ repositoryUrl: "https://github.com/octo/demo", inventorySchemaVersion: 2 })).json()).toEqual({ inventorySchemaVersion: 2 });
    expect(versions).toEqual([undefined, 2]);
  });
  it("keeps user tokens request-scoped across different users and never places them in responses or bodies", async () => {
    const observed: Array<string | undefined> = [];
    await start(async () => ({}), { rateLimit: 10, inventory: async (_url, _signal, _version, auth) => { observed.push(auth?.token); return { inventorySchemaVersion: 2, repository: "octo/demo" }; } });
    const tokenOne = `github_pat_${"a".repeat(40)}`;
    const tokenTwo = `ghp_${"b".repeat(40)}`;
    const post = (token: string) => fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json", "x-repocheck-github-token": token }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo", inventorySchemaVersion: 2 }) });
    const first = await post(tokenOne);
    const firstBody = await first.text();
    const second = await post(tokenTwo);
    const secondBody = await second.text();
    expect(observed).toEqual([tokenOne, tokenTwo]);
    expect(firstBody).not.toContain(tokenOne);
    expect(secondBody).not.toContain(tokenTwo);
  });
  it.each([false, true])("isolates simultaneous user GitHub tokens regardless of invocation order (%s)", async reverseStart => {
    const tokenA = `github_pat_test_token_user_a_${"a".repeat(32)}`;
    const tokenB = `github_pat_test_token_user_b_${"b".repeat(32)}`;
    const entered = new Set<string>();
    let releaseBoth!: () => void;
    const bothEntered = new Promise<void>(resolve => { releaseBoth = resolve; });
    const seenByRequest = new Map<string, string[]>();
    const mockedGitHubFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const requestId = url.searchParams.get("request") ?? "unknown";
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      const token = authorization.replace(/^Bearer /, "");
      const values = seenByRequest.get(requestId) ?? [];
      values.push(token);
      seenByRequest.set(requestId, values);
      entered.add(requestId);
      if (entered.size === 2) releaseBoth();
      await bothEntered;
      return new Response(JSON.stringify({ requestId }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    await start(async () => ({}), {
      rateLimit: 10,
      inventory: async (_url, _signal, _version, auth) => {
        const requestId = auth?.token === tokenA ? "user-a" : auth?.token === tokenB ? "user-b" : "unknown";
        if (requestId === "unknown") throw new Error("unexpected request token");
        const response = await githubApiFetch(`https://api.github.com/repos/octo/demo?request=${requestId}`, {}, mockedGitHubFetch, true, auth);
        return { requestId, githubResult: await response.json() };
      }
    });
    const post = (token: string) => fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json", "x-repocheck-github-token": token }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo", inventorySchemaVersion: 2 }) });
    const requests = reverseStart ? [post(tokenB), post(tokenA)] : [post(tokenA), post(tokenB)];
    const responses = await Promise.all(requests);
    const bodies = await Promise.all(responses.map(response => response.json()));
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(new Map((bodies as Array<{ requestId: string; githubResult: { requestId: string } }>).map(body => [body.requestId, body.githubResult.requestId]))).toEqual(new Map([["user-a", "user-a"], ["user-b", "user-b"]]));
    expect(entered).toEqual(new Set(["user-a", "user-b"]));
    expect(seenByRequest.get("user-a")).toEqual([tokenA]);
    expect(seenByRequest.get("user-b")).toEqual([tokenB]);
    expect(mockedGitHubFetch).toHaveBeenCalledTimes(2);
    const responseText = JSON.stringify(bodies);
    expect(responseText).not.toContain(tokenA);
    expect(responseText).not.toContain(tokenB);
  });
  it("keeps a failing user's token and error isolated while another user's request completes", async () => {
    const tokenA = `github_pat_test_token_user_a_${"a".repeat(32)}`;
    const tokenB = `github_pat_test_token_user_b_${"b".repeat(32)}`;
    let userBStarted!: () => void;
    const started = new Promise<void>(resolve => { userBStarted = resolve; });
    const seen: Array<{ requestId: string; token: string }> = [];
    const mockedGitHubFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const requestId = new URL(input instanceof Request ? input.url : input).searchParams.get("request") ?? "unknown";
      const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
      seen.push({ requestId, token });
      if (requestId === "user-a") {
        await started;
        return new Response(JSON.stringify({ message: `Bad credentials ${token}` }), { status: 401 });
      }
      userBStarted();
      await Promise.resolve();
      return new Response(JSON.stringify({ requestId }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    await start(async () => ({}), {
      rateLimit: 10,
      inventory: async (_url, _signal, _version, auth) => {
        const requestId = auth?.token === tokenA ? "user-a" : auth?.token === tokenB ? "user-b" : "unknown";
        const response = await githubApiFetch(`https://api.github.com/repos/octo/demo?request=${requestId}`, {}, mockedGitHubFetch, true, auth);
        if (!response.ok) throw new PublicApiError(401, "GitHub rejected the supplied token. It may be invalid or expired.");
        return { requestId, githubResult: await response.json() };
      }
    });
    const post = (token: string) => fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json", "x-repocheck-github-token": token }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo", inventorySchemaVersion: 2 }) });
    const [responseA, responseB] = await Promise.all([post(tokenA), post(tokenB)]);
    const [bodyA, bodyB] = await Promise.all([responseA.text(), responseB.text()]);
    expect(responseA.status).toBe(401);
    expect(bodyA).toContain("invalid or expired");
    expect(bodyA).not.toContain(tokenA);
    expect(bodyA).not.toContain(tokenB);
    expect(responseB.status).toBe(200);
    expect(bodyB).toContain('"requestId":"user-b"');
    expect(bodyB).not.toContain(tokenA);
    expect(bodyB).not.toContain(tokenB);
    expect(seen).toEqual([{ requestId: "user-a", token: tokenA }, { requestId: "user-b", token: tokenB }]);
  });
  it("keeps a cancelled user's token isolated while another user's request continues", async () => {
    const tokenA = `github_pat_test_token_user_a_${"a".repeat(32)}`;
    const tokenB = `github_pat_test_token_user_b_${"b".repeat(32)}`;
    const entered = new Set<string>();
    let releaseBoth!: () => void;
    const bothEntered = new Promise<void>(resolve => { releaseBoth = resolve; });
    const seen: Array<{ requestId: string; token: string }> = [];
    const mockedGitHubFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const requestId = new URL(input instanceof Request ? input.url : input).searchParams.get("request") ?? "unknown";
      const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
      seen.push({ requestId, token });
      entered.add(requestId);
      if (entered.size === 2) releaseBoth();
      if (requestId === "user-a") {
        return bothEntered.then(() => new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) { reject(new Error("missing request cancellation signal")); return; }
          if (signal.aborted) { reject(new DOMException("aborted", "AbortError")); return; }
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        }));
      }
      return bothEntered.then(() => new Response(JSON.stringify({ requestId }), { headers: { "content-type": "application/json" } }));
    }) as unknown as typeof fetch;
    await start(async () => ({}), {
      rateLimit: 10,
      inventory: async (_url, signal, _version, auth) => {
        const requestId = auth?.token === tokenA ? "user-a" : auth?.token === tokenB ? "user-b" : "unknown";
        return githubApiFetch(`https://api.github.com/repos/octo/demo?request=${requestId}`, { signal }, mockedGitHubFetch, true, auth).then(async response => ({ requestId, githubResult: await response.json() }));
      }
    });
    const clientAbort = new AbortController();
    const post = (token: string, signal?: AbortSignal) => fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json", "x-repocheck-github-token": token }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo", inventorySchemaVersion: 2 }), signal });
    const cancelledRequest = post(tokenA, clientAbort.signal);
    const continuingRequest = post(tokenB);
    await bothEntered;
    clientAbort.abort();
    const [cancelled, completed] = await Promise.allSettled([cancelledRequest, continuingRequest]);
    expect(cancelled.status).toBe("rejected");
    expect(completed.status).toBe("fulfilled");
    if (completed.status !== "fulfilled") throw completed.reason;
    expect(completed.value.status).toBe(200);
    const responseBody = await completed.value.text();
    expect(responseBody).toContain('"requestId":"user-b"');
    expect(responseBody).not.toContain(tokenA);
    expect(responseBody).not.toContain(tokenB);
    expect(seen).toEqual([{ requestId: "user-a", token: tokenA }, { requestId: "user-b", token: tokenB }]);
  });
  it("rejects malformed user tokens without falling back to the configured operator token", async () => {
    const priorToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = `github_pat_${"c".repeat(40)}`;
    let inventoryCalls = 0;
    await start(async () => ({}), { inventory: async () => { inventoryCalls++; return {}; } });
    try {
      const response = await fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json", "x-repocheck-github-token": "bad token" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
      expect(response.status).toBe(400);
      const payload = await response.text();
      expect(payload).not.toContain(process.env.GITHUB_TOKEN);
      expect(inventoryCalls).toBe(0);
    } finally { if (priorToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = priorToken; }
  });
  it("passes a validated user token only to the request's selective scan callback", async () => {
    const seen: string[] = [];
    await start(async () => ({}), { selectiveScan: async (_url, _commit, _paths, _confirmed, _signal, auth) => { seen.push(auth?.token ?? ""); return { schemaVersion: 4, score: 80 }; } });
    const token = `github_pat_${"s".repeat(40)}`;
    const response = await fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json", "x-repocheck-github-token": token }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo", commitSha: "a".repeat(40), excludedPaths: ["assets"], exclusionsConfirmed: true }) });
    const result = await response.text();
    expect(seen).toEqual([token]);
    expect(result).not.toContain(token);
  });
  it("validates snapshot page settings and reserves capacity before inventory retrieval", async () => {
    const store = new InventorySnapshotStore({ maxSnapshots: 1 });
    let inventoryCalls = 0;
    const held = store.reserve();
    await start(async () => ({}), { snapshotStore: store, snapshotInventory: async () => { inventoryCalls++; throw new Error("must not run"); } });
    const post = (body: unknown) => fetch(`${baseUrl}/api/inventory/snapshots`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const invalid = await post({ repositoryUrl: "https://github.com/octo/demo", pageSize: 101 });
    expect(invalid.status).toBe(400);
    store.releaseReservation(held);
    const capacity = store.reserve();
    const exhausted = await post({ repositoryUrl: "https://github.com/octo/demo" });
    expect(exhausted.status).toBe(503);
    expect(inventoryCalls).toBe(0);
    store.releaseReservation(capacity);
  });
  it("accepts bounded classification filters and binds page requests to them without repeating inventory", async () => {
    const store = new InventorySnapshotStore({ pageSize: 1 });
    let inventoryCalls = 0;
    const snapshot: RepositoryInventory = {
      inventorySchemaVersion: 2, analysisMode: "inventory", coverage: { inventoryComplete: true, filesInventoried: 3, filesRetrieved: 0, filesContentInspected: 0, filesMetadataOnly: 3, filesSkippedByReason: {}, bytesInventoried: 3, bytesRetrieved: 0, bytesContentInspected: 0, limitations: [] },
      repository: "octo/demo", commitSha: "a".repeat(40), reportedRepositorySizeKiB: 1, complete: true, recursiveTreeTruncated: false, githubRequests: 2, entriesInspected: 3, fileCount: 3, blobCount: 3, trackedBytes: 3, symlinkCount: 0, submoduleCount: 0,
      largestFiles: [], largestDirectories: [], suggestionsAreHeuristic: true, treeEntries: [
        { path: "a.ts", type: "blob", mode: "100644", sha: "b".repeat(40), size: 1 },
        { path: "b.ts", type: "blob", mode: "100644", sha: "c".repeat(40), size: 1 },
        { path: "c.png", type: "blob", mode: "100644", sha: "d".repeat(40), size: 1 }
      ]
    };
    await start(async () => ({}), { snapshotStore: store, snapshotInventory: async () => { inventoryCalls++; return snapshot; } });
    const post = (path: string, body: unknown) => fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const invalid = await post("/api/inventory/snapshots", { repositoryUrl: "https://github.com/octo/demo", filters: { categories: ["bogus"] } });
      expect(invalid.status).toBe(400);
      expect(inventoryCalls).toBe(0);
      const response = await post("/api/inventory/snapshots", { repositoryUrl: "https://github.com/octo/demo", filters: { categories: ["source-code"] } });
      expect(response.status).toBe(200);
      const first = await response.json() as { snapshotId: string; commitSha: string; entries: Array<{ path: string; classification: string | null }>; nextCursor: string | null };
      expect(first.entries).toMatchObject([{ path: "a.ts", classification: "source-code" }]);
      expect(first.nextCursor).toBeTruthy();
      const mismatch = await post("/api/inventory/snapshots/page", { snapshotId: first.snapshotId, commitSha: first.commitSha, cursor: first.nextCursor, filters: { categories: ["image"] } });
      expect(mismatch.status).toBe(409);
      const next = await post("/api/inventory/snapshots/page", { snapshotId: first.snapshotId, commitSha: first.commitSha, cursor: first.nextCursor });
      expect((await next.json()).entries).toMatchObject([{ path: "b.ts", classification: "source-code" }]);
      expect(inventoryCalls).toBe(1);
    } finally { store.close(); }
  });
  it("releases snapshot reservations after inventory errors and timeout errors", async () => {
    const store = new InventorySnapshotStore({ maxSnapshots: 1 });
    let fail = true;
    await start(async () => ({}), { snapshotStore: store, snapshotInventory: async () => {
      if (fail) throw new PublicApiError(504, "Inventory timed out safely.");
      throw new PublicApiError(502, "Inventory failed safely.");
    } });
    const post = () => fetch(`${baseUrl}/api/inventory/snapshots`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect((await post()).status).toBe(504);
    const reservation = store.reserve();
    store.releaseReservation(reservation);
    fail = false;
    expect((await post()).status).toBe(502);
    expect(() => store.reserve()).not.toThrow();
  });
  it("removes only the undelivered snapshot and preserves one after a finished response", () => {
    const store = new InventorySnapshotStore({ pageSize: 1, cleanupIntervalMs: 60_000 });
    try {
      const makeInventory = (repo: string): RepositoryInventory => ({
        inventorySchemaVersion: 1, analysisMode: "inventory", coverage: { inventoryComplete: true, filesInventoried: 2, filesRetrieved: 0, filesContentInspected: 0, filesMetadataOnly: 2, filesSkippedByReason: {}, bytesInventoried: 2, bytesRetrieved: 0, bytesContentInspected: 0, limitations: [] },
        repository: repo, commitSha: "a".repeat(40), reportedRepositorySizeKiB: 1, complete: true, recursiveTreeTruncated: false, githubRequests: 3, entriesInspected: 2, fileCount: 2, blobCount: 2, trackedBytes: 2, symlinkCount: 0, submoduleCount: 0,
        largestFiles: [], largestDirectories: [], suggestionsAreHeuristic: true, treeEntries: [{ path: "a.ts", type: "blob", mode: "100644", sha: "b".repeat(40), size: 1 }, { path: "b.ts", type: "blob", mode: "100644", sha: "c".repeat(40), size: 1 }]
      });
      const undelivered = store.create(makeInventory("octo/undelivered"));
      const delivered = store.create(makeInventory("octo/delivered"));
      const response = new EventEmitter() as EventEmitter & { writableFinished: boolean };
      response.writableFinished = false;
      const controller = new AbortController();
      const detach = watchSnapshotResponse(response as never, controller, store, () => undelivered.snapshotId);
      response.emit("close");
      detach();
      expect(controller.signal.aborted).toBe(true);
      expect(() => store.page({ snapshotId: undelivered.snapshotId, commitSha: undelivered.commitSha, cursor: undelivered.nextCursor })).toThrow("snapshot has expired");

      const finishedResponse = new EventEmitter() as EventEmitter & { writableFinished: boolean };
      finishedResponse.writableFinished = true;
      const finishedController = new AbortController();
      const detachFinished = watchSnapshotResponse(finishedResponse as never, finishedController, store, () => delivered.snapshotId);
      finishedResponse.emit("close");
      detachFinished();
      expect(finishedController.signal.aborted).toBe(false);
      expect(store.page({ snapshotId: delivered.snapshotId, commitSha: delivered.commitSha, cursor: delivered.nextCursor }).entries[0].path).toBe("b.ts");
    } finally { store.close(); }
  });
  it("releases a snapshot reservation after client cancellation", async () => {
    const store = new InventorySnapshotStore({ maxSnapshots: 1 });
    let startedResolve!: () => void;
    let abortedResolve!: () => void;
    const started = new Promise<void>(resolve => { startedResolve = resolve; });
    const aborted = new Promise<void>(resolve => { abortedResolve = resolve; });
    await start(async () => ({}), { snapshotStore: store, snapshotInventory: async (_url, signal) => {
      startedResolve();
      return await new Promise<RepositoryInventory>((_resolve, reject) => signal?.addEventListener("abort", () => { reject(new PublicApiError(504, "Inventory request cancelled.")); abortedResolve(); }, { once: true }));
    } });
    const controller = new AbortController();
    const pending = fetch(`${baseUrl}/api/inventory/snapshots`, { method: "POST", signal: controller.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await aborted;
    await new Promise<void>(resolve => setImmediate(resolve));
    const reservation = store.reserve();
    store.releaseReservation(reservation);
  });
  it("keeps snapshot stores and cursor keys independent across API server instances", async () => {
    const makeInventory = (): RepositoryInventory => ({
      inventorySchemaVersion: 1, analysisMode: "inventory", coverage: { inventoryComplete: true, filesInventoried: 2, filesRetrieved: 0, filesContentInspected: 0, filesMetadataOnly: 2, filesSkippedByReason: {}, bytesInventoried: 2, bytesRetrieved: 0, bytesContentInspected: 0, limitations: [] },
      repository: "octo/demo", commitSha: "f".repeat(40), reportedRepositorySizeKiB: 1, complete: true, recursiveTreeTruncated: false, githubRequests: 3, entriesInspected: 2, fileCount: 2, blobCount: 2, trackedBytes: 2, symlinkCount: 0, submoduleCount: 0,
      largestFiles: [], largestDirectories: [], suggestionsAreHeuristic: true, treeEntries: [{ path: "a.ts", type: "blob", mode: "100644", sha: "a".repeat(40), size: 1 }, { path: "b.ts", type: "blob", mode: "100644", sha: "b".repeat(40), size: 1 }]
    });
    const makeServer = () => createApiServer(async () => ({}), { snapshotInventory: async () => makeInventory() });
    const firstServer = makeServer();
    const secondServer = makeServer();
    server = firstServer;
    let secondAddress = "";
    try {
      await new Promise<void>(resolve => firstServer.listen(0, "127.0.0.1", () => resolve()));
      await new Promise<void>(resolve => secondServer.listen(0, "127.0.0.1", () => resolve()));
      const firstAddress = firstServer.address();
      const second = secondServer.address();
      if (!firstAddress || typeof firstAddress === "string" || !second || typeof second === "string") throw new Error("No test server address");
      baseUrl = `http://127.0.0.1:${firstAddress.port}`;
      secondAddress = `http://127.0.0.1:${second.port}`;
      const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const request = { repositoryUrl: "https://github.com/octo/demo", pageSize: 1 };
      const first = await (await post(`${baseUrl}/api/inventory/snapshots`, request)).json() as { snapshotId: string; commitSha: string; nextCursor: string };
      const secondSnapshot = await (await post(`${secondAddress}/api/inventory/snapshots`, request)).json() as { snapshotId: string; commitSha: string; nextCursor: string };
      const crossInstance = await post(`${secondAddress}/api/inventory/snapshots/page`, { snapshotId: secondSnapshot.snapshotId, commitSha: secondSnapshot.commitSha, cursor: first.nextCursor });
      expect(crossInstance.status).toBe(400);
      const localPage = await post(`${secondAddress}/api/inventory/snapshots/page`, { snapshotId: secondSnapshot.snapshotId, commitSha: secondSnapshot.commitSha, cursor: secondSnapshot.nextCursor });
      expect(localPage.status).toBe(200);
    } finally {
      secondServer.closeAllConnections();
      if (secondServer.listening) await new Promise<void>(resolve => secondServer.close(() => resolve()));
    }
  });
  it("dispatches confirmed exclusion requests to the selective scanner and leaves empty exclusions on the full-scan path", async () => {
    const calls: unknown[][] = [];
    const full = { mode: "full" };
    const selective = { mode: "selective" };
    await start(async () => full, { selectiveScan: async (...args) => { calls.push(args); return selective; } });
    const post = (body: unknown) => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const selectedResponse = await post({ repositoryUrl: "https://github.com/octo/demo", commitSha: "a".repeat(40), excludedPaths: ["dist"], exclusionsConfirmed: true });
    expect(selectedResponse.status).toBe(200);
    expect(await selectedResponse.json()).toEqual(selective);
    expect(calls).toEqual([["https://github.com/octo/demo", "a".repeat(40), ["dist"], true, expect.any(AbortSignal), undefined]]);
    const fullResponse = await post({ repositoryUrl: "https://github.com/octo/demo", excludedPaths: [] });
    expect(await fullResponse.json()).toEqual(full);
    expect(calls).toHaveLength(1);
  });
  it("returns safe errors for failed API requests", async () => {
    await start(async () => { throw new PublicApiError(404, "Repository was not found or is not public."); });
    const response = await fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/missing" }) });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Repository was not found or is not public." });
    await expect(fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).resolves.toMatchObject({ status: 400 });
    const wrongType = await fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    expect(wrongType.status).toBe(415);
    const tooLarge = await fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "x".repeat(5000) }) });
    expect(tooLarge.status).toBe(413);
  });

  it("limits request rates without exposing internal errors", async () => {
    server = createApiServer(async () => ({ score: 90 }), { rateLimit: 1 });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
    const sendRequest = () => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect((await sendRequest()).status).toBe(200);
    const limited = await sendRequest();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    expect(await limited.json()).toEqual({ error: "Too many analysis requests. Try again shortly." });
  });

  it("gives separate clients behind a trusted proxy separate buckets while preserving token isolation", async () => {
    const tokenA = `github_pat_rate_user_a_${"a".repeat(32)}`;
    const tokenB = `github_pat_rate_user_b_${"b".repeat(32)}`;
    const seen: Array<{ ip: string | undefined; token: string | undefined }> = [];
    await start(async () => ({}), {
      rateLimit: 1,
      aggregateRateLimit: 3,
      trustedProxyIps: ["127.0.0.1"],
      inventory: async (_url, _signal, _version, auth) => { seen.push({ token: auth?.token, ip: auth?.token === tokenA ? "user-a" : "user-b" }); return { ok: true }; }
    });
    const post = (ip: string, token: string) => fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip, "x-repocheck-github-token": token }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    const firstA = await post("198.51.100.10", tokenA);
    const firstB = await post("198.51.100.11", tokenB);
    const repeatedA = await post("198.51.100.10", tokenA);
    expect(firstA.status).toBe(200);
    expect(firstB.status).toBe(200);
    expect(repeatedA.status).toBe(429);
    expect(repeatedA.headers.get("retry-after")).toBeTruthy();
    expect(seen).toEqual([{ ip: "user-a", token: tokenA }, { ip: "user-b", token: tokenB }]);
    expect(JSON.stringify(await firstA.json())).not.toContain(tokenA);
    expect(JSON.stringify(await firstB.json())).not.toContain(tokenB);
  });

  it("allows simultaneous requests from distinct trusted proxy client IPs", async () => {
    let enteredCount = 0;
    let releaseBoth!: () => void;
    const bothEntered = new Promise<void>(resolve => { releaseBoth = resolve; });
    await start(async () => ({}), {
      rateLimit: 1,
      aggregateRateLimit: 2,
      trustedProxyIps: ["127.0.0.1"],
      inventory: async () => {
        enteredCount++;
        if (enteredCount === 2) releaseBoth();
        await bothEntered;
        return { concurrent: true };
      }
    });
    const post = (ip: string) => fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    const responses = await Promise.all([post("198.51.100.20"), post("198.51.100.21")]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(enteredCount).toBe(2);
  });

  it("uses one rate-limit identity for equivalent compressed, expanded, and case-varied IPv6 addresses", async () => {
    await start(async () => ({}), { rateLimit: 1, aggregateRateLimit: 5, trustedProxyIps: ["127.0.0.1"] });
    const post = (ip: string) => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect((await post("2001:0DB8:0000:0000:0000:0000:0000:0001")).status).toBe(200);
    const equivalent = await post("2001:db8::1");
    expect(equivalent.status).toBe(429);
    expect(equivalent.headers.get("retry-after")).toBeTruthy();
  });

  it("normalizes IPv4-mapped IPv6 in dotted and hexadecimal forms to the IPv4 bucket", async () => {
    await start(async () => ({}), { rateLimit: 1, aggregateRateLimit: 5, trustedProxyIps: ["127.0.0.1"] });
    const post = (ip: string) => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect((await post("192.0.2.15")).status).toBe(200);
    expect((await post("::FFFF:192.0.2.15")).status).toBe(429);
    expect((await post("::ffff:c000:20f")).status).toBe(429);
  });

  it("matches an equivalent uppercase hexadecimal IPv4-mapped trusted proxy address to the socket peer", async () => {
    await start(async () => ({}), { rateLimit: 1, aggregateRateLimit: 5, trustedProxyIps: ["::FFFF:7F00:0001"] });
    const post = (ip: string) => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect((await post("198.51.100.70")).status).toBe(200);
    // A second identity succeeds only if the configured proxy address matched
    // the actual loopback socket peer and X-Real-IP was trusted.
    expect((await post("198.51.100.71")).status).toBe(200);
  });

  it("ignores spoofed forwarded identities from direct clients and untrusted peers", async () => {
    await start(async () => ({}), { rateLimit: 1, aggregateRateLimit: 5, trustedProxyIps: [] });
    const post = (ip: string) => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip, "x-forwarded-for": ip }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect((await post("198.51.100.30")).status).toBe(200);
    expect((await post("198.51.100.31")).status).toBe(429);

    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await start(async () => ({}), { rateLimit: 1, aggregateRateLimit: 5, trustedProxyIps: ["192.0.2.77"] });
    expect((await post("198.51.100.32")).status).toBe(200);
    expect((await post("198.51.100.33")).status).toBe(429);
  });

  it("rejects missing or malformed client IPs from a trusted proxy before running analysis", async () => {
    let calls = 0;
    await start(async () => ({}), { trustedProxyIps: ["127.0.0.1"], inventory: async () => { calls++; return {}; } });
    const post = (ip?: string) => fetch(`${baseUrl}/api/inventory`, { method: "POST", headers: { "content-type": "application/json", ...(ip === undefined ? {} : { "x-real-ip": ip }) }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    for (const ip of [undefined, "198.51.100.40, 203.0.113.40", "not-an-ip", "[2001:db8::1]:443"]) {
      const response = await post(ip);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "The trusted proxy did not provide one valid client IP address." });
    }
    expect(calls).toBe(0);
    expect(() => createApiServer(async () => ({}), { trustedProxyIps: ["0.0.0.0/0"] })).toThrow(/exact IPv4 or IPv6/);
  });

  it("loads exact trusted proxy peers from REPOCHECK_TRUSTED_PROXY_IPS", async () => {
    const prior = process.env.REPOCHECK_TRUSTED_PROXY_IPS;
    process.env.REPOCHECK_TRUSTED_PROXY_IPS = "127.0.0.1";
    try {
      await start(async () => ({}), { rateLimit: 1, aggregateRateLimit: 2 });
      const post = (ip: string) => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
      expect((await post("198.51.100.42")).status).toBe(200);
      expect((await post("198.51.100.43")).status).toBe(200);
    } finally {
      if (prior === undefined) delete process.env.REPOCHECK_TRUSTED_PROXY_IPS;
      else process.env.REPOCHECK_TRUSTED_PROXY_IPS = prior;
    }
  });

  it("keeps an aggregate emergency limit across independent proxy clients", async () => {
    await start(async () => ({}), { rateLimit: 10, aggregateRateLimit: 1, trustedProxyIps: ["127.0.0.1"] });
    const post = (ip: string) => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect((await post("198.51.100.50")).status).toBe(200);
    const limited = await post("198.51.100.51");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    expect(await limited.json()).toEqual({ error: "Too many analysis requests. Try again shortly." });
  });

  it("cleans expired client buckets and keeps identity memory bounded", async () => {
    let currentTime = 10_000;
    await start(async () => ({}), { rateLimit: 1, aggregateRateLimit: 5, rateWindowMs: 1000, maxRateLimitClients: 2, trustedProxyIps: ["127.0.0.1"], now: () => currentTime });
    const post = (ip: string) => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    expect((await post("198.51.100.60")).status).toBe(200);
    expect((await post("198.51.100.61")).status).toBe(200);
    expect((await post("198.51.100.62")).status).toBe(503);
    currentTime += 1001;
    expect((await post("198.51.100.62")).status).toBe(200);
  });

  it("bounds concurrent scans", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await start(async () => { await gate; return { score: 90 }; }, { maxConcurrent: 1 });
    const sendRequest = () => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    const first = sendRequest();
    await new Promise(resolve => setTimeout(resolve, 30));
    const second = await sendRequest();
    expect(second.status).toBe(503);
    release?.();
    expect((await first).status).toBe(200);
  });

  it("passes client disconnect cancellation into the scan and permits later requests", async () => {
    let started: (() => void) | undefined;
    const scanStarted = new Promise<void>(resolve => { started = resolve; });
    let cancellationObserved = false;
    let calls = 0;
    await start(async (_url, signal) => {
      calls++;
      if (calls > 1) return { score: 90 };
      started?.();
      await new Promise<void>(resolve => signal?.addEventListener("abort", () => { cancellationObserved = true; resolve(); }, { once: true }));
      return { score: 90 };
    }, { maxConcurrent: 1 });
    const abortController = new AbortController();
    const abandoned = fetch(`${baseUrl}/api/analyze`, { method: "POST", signal: abortController.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    await scanStarted;
    abortController.abort();
    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    for (let attempt = 0; attempt < 20 && !cancellationObserved; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(cancellationObserved).toBe(true);
    const response = await fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/next" }) });
    expect(response.status).toBe(200);
  });

  it("releases a concurrency slot after a failed scan", async () => {
    let calls = 0;
    await start(async () => {
      calls++;
      if (calls === 1) throw new Error("private local diagnostic detail");
      return { score: 90 };
    }, { maxConcurrent: 1 });
    const sendRequest = () => fetch(`${baseUrl}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositoryUrl: "https://github.com/octo/demo" }) });
    const first = await sendRequest();
    expect(first.status).toBe(500);
    expect(await first.json()).toEqual({ error: "Analysis could not be completed." });
    const second = await sendRequest();
    expect(second.status).toBe(200);
  });
});
