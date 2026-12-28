import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scanGitHubRepositorySelective, MAX_SELECTIVE_BLOB_REQUESTS } from "../src/selective.js";
import { HARD_MAX_SELECTIVE_REPOSITORY_METADATA_MB, PublicApiError } from "../src/service.js";
import type { RepositoryInventory, TreeObject } from "../src/inventory.js";
import type { AnalyzeOptions, RepositoryReport } from "@repocheck/core";
import { compareReports } from "@repocheck/core/reports";

const commitSha = "a".repeat(40);
const originalGitHubToken = process.env.GITHUB_TOKEN;
const blobSha = (value: string) => createHash("sha1").update(`blob ${Buffer.byteLength(value)}\0`).update(value).digest("hex");

function treeEntry(filePath: string, contents: string, mode = "100644"): TreeObject {
  return { path: filePath, type: "blob", mode, sha: blobSha(contents), size: Buffer.byteLength(contents) };
}

function inventory(entries: TreeObject[], overrides: Partial<RepositoryInventory> = {}): RepositoryInventory {
  const fileCount = entries.filter(entry => entry.type === "blob").length;
  const trackedBytes = entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  return { inventorySchemaVersion: 1, analysisMode: "inventory", coverage: { inventoryComplete: true, filesInventoried: fileCount, filesRetrieved: 0, filesContentInspected: 0, filesMetadataOnly: fileCount, filesSkippedByReason: { "inventory-only-no-content-retrieval": fileCount }, bytesInventoried: trackedBytes, bytesRetrieved: 0, bytesContentInspected: 0, limitations: [] }, repository: "octo/demo", commitSha, reportedRepositorySizeKiB: 10, complete: true, recursiveTreeTruncated: false, githubRequests: 3, entriesInspected: entries.length, fileCount, blobCount: fileCount, trackedBytes, symlinkCount: 0, submoduleCount: 0, largestFiles: [], largestDirectories: [], suggestionsAreHeuristic: true, treeEntries: entries, ...overrides };
}

function blobFetcher(contents: Map<string, string>, requested: string[]) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const sha = url.split("/").at(-1)!;
    requested.push(sha);
    const value = contents.get(sha);
    return value === undefined ? new Response("missing", { status: 404 }) : new Response(value, { status: 200 });
  }) as unknown as typeof fetch;
}

describe("selective repository scanning", () => {
  let tempRoot: string | undefined;
  afterEach(async () => { if (tempRoot) await rm(tempRoot, { recursive: true, force: true }); tempRoot = undefined; delete process.env.REPOCHECK_MAX_REPOSITORY_MB; if (originalGitHubToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = originalGitHubToken; });
  async function makeRoot() { tempRoot = await mkdtemp(path.join(os.tmpdir(), "repocheck-selective-test-")); return tempRoot; }

  it("retrieves only included blobs for an explicitly confirmed file exclusion and emits a partial report", async () => {
    const source = "export const safe = true;\n";
    const secret = "API_KEY=example-fixture-value\n";
    const entries: TreeObject[] = [{ path: "src", type: "tree", mode: "040000", sha: "b".repeat(40) }, treeEntry("src/index.ts", source), treeEntry(".env", secret)];
    const contents = new Map([[blobSha(source), source], [blobSha(secret), secret]]);
    const requested: string[] = [];
    const fetch = blobFetcher(contents, requested);
    const root = await makeRoot();
    const scan = vi.fn(async (directory: string, options?: AnalyzeOptions) => {
      expect(await readFile(path.join(directory, "src/index.ts"), "utf8")).toBe(source);
      await expect(readFile(path.join(directory, ".env"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const check = { id: "suspected-secrets", name: "Secrets", category: "secrets", severity: "recommended", status: "pass", message: "No suspected patterns.", recommendation: "Review.", whyItMatters: "Matters.", evidence: [], scoreImpact: 0, scoreExplanation: "No loss." };
      return { schemaVersion: 3, repositoryPath: directory, scannerVersion: "test", scanCompleteness: "partial", score: 100, openSourceReadiness: 100, totalChecks: 1, applicableChecks: 1, passed: 0, warnings: 1, failed: 0, skipped: 0, criticalIssues: 0, recommendedImprovements: 1, optionalImprovements: 0, suspectedSecretCount: 0, verifiedSecretCount: 0, scoring: { weights: { critical: 5, recommended: 2, optional: 1 }, explanation: "partial" }, checks: [{ ...check, status: "warning", message: "Partial; excluded paths may contain evidence." }], selectiveScan: options?.selectiveScan } as unknown as RepositoryReport;
    });
    const result = await scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, [".env"], true, { tempRoot: root, inventory: async () => inventory(entries), fetch, scan });
    expect(requested).toEqual([blobSha(source)]);
    expect(result.scanCompleteness).toBe("partial");
    expect(result.selectiveScan?.exclusions).toEqual([{ path: ".env", kind: "file", excludedFileCount: 1, excludedDirectoryCount: 0 }]);
    expect(scan.mock.calls[0]?.[1]?.coverageInput).toMatchObject({ filesInventoried: 2, filesRetrieved: 1, inventoryComplete: true, filesSkippedByReason: { "user-confirmed-exclusion": 1 } });
    expect(scan).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual([]);
  });

  it("uses the request-scoped user token for selected blob retrieval only", async () => {
    const included = "retained";
    const excluded = "omitted";
    const entries = [treeEntry("keep.txt", included), treeEntry("omit.txt", excluded)];
    const token = `github_pat_${"u".repeat(40)}`;
    const authSeen: string[] = [];
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      authSeen.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(included, { status: 200 });
    }) as unknown as typeof fetch;
    await scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, {
      tempRoot: await makeRoot(),
      inventory: async (_input, options) => {
        expect(options?.requestAuth?.token).toBe(token);
        return inventory(entries);
      },
      fetch,
      requestAuth: { token, source: "user" },
      scan: async directory => {
        expect(await readFile(path.join(directory, "keep.txt"), "utf8")).toBe(included);
        return { repositoryPath: directory, score: 1 } as never;
      }
    });
    expect(authSeen).toEqual([`Bearer ${token}`]);
  });

  it("reports selective binary byte totals from the pinned inventory blob sizes", async () => {
    const binary = "\u0001\u0002\u0003\u0004\u0005";
    const entries = [{ path: "assets", type: "tree" as const, mode: "040000", sha: "b".repeat(40) }, treeEntry("assets/model.bin", binary), treeEntry("omit.txt", "excluded")];
    const result = await scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, {
      tempRoot: await makeRoot(), inventory: async () => inventory(entries), fetch: blobFetcher(new Map([[blobSha(binary), binary]]), [])
    });
    expect(result.coverage.limitations).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "unsupported-binary-format", count: 1, bytes: Buffer.byteLength(binary), samplePaths: ["assets/model.bin"] })]));
  });

  it("pins an approved assets and examples directory exclusion, fetches no excluded blobs, and withholds partial comparison changes", async () => {
    const included = "export const kept = true;\n";
    const asset = "binary fixture";
    const example = "eval(exampleInput);\n";
    const entries: TreeObject[] = [
      { path: "assets", type: "tree", mode: "040000", sha: "b".repeat(40) },
      treeEntry("assets/image.bin", asset),
      { path: "examples", type: "tree", mode: "040000", sha: "c".repeat(40) },
      treeEntry("examples/demo.ts", example),
      { path: "src", type: "tree", mode: "040000", sha: "d".repeat(40) },
      treeEntry("src/index.ts", included)
    ];
    const requested: string[] = [];
    const inventoryLookup = vi.fn(async (_url: unknown, options?: { commitSha?: string; includeTreeEntries?: boolean }) => {
      expect(options?.commitSha).toBe(commitSha);
      expect(options?.includeTreeEntries).toBe(true);
      return inventory(entries);
    });
    const result = await scanGitHubRepositorySelective("https://github.com/Tencent-Hunyuan/HY-World-2.0", commitSha, ["assets", "examples"], true, {
      tempRoot: await makeRoot(),
      inventory: inventoryLookup as unknown as typeof inventoryLookup,
      fetch: blobFetcher(new Map([[blobSha(asset), asset], [blobSha(example), example], [blobSha(included), included]]), requested)
    });

    expect(inventoryLookup).toHaveBeenCalledOnce();
    expect(requested).toEqual([blobSha(included)]);
    expect(result.scanCompleteness).toBe("partial");
    expect(result.selectiveScan).toMatchObject({
      commitSha,
      userConfirmed: true,
      exclusions: [
        { path: "assets", kind: "directory", excludedFileCount: 1, excludedDirectoryCount: 1 },
        { path: "examples", kind: "directory", excludedFileCount: 1, excludedDirectoryCount: 1 }
      ],
      excludedFileCount: 2,
      excludedDirectoryCount: 2
    });
    expect(result.selectiveScan?.affectedCheckIds).toEqual(expect.arrayContaining(["markdown-links", "suspected-secrets", "oversized-source", "dynamic-eval"]));
    for (const id of result.selectiveScan?.affectedCheckIds ?? []) {
      const check = result.checks.find(item => item.id === id);
      if (check && (check.status === "pass" || check.status === "fail")) expect(check.status).toBe("warning");
    }
    expect(result.checks.find(item => item.id === "scan-exclusions")?.status).toBe("warning");

    const previous = { ...result, schemaVersion: 2, scanCompleteness: "complete" as const, selectiveScan: undefined };
    const comparison = compareReports(previous, result);
    expect(comparison.scoreDifference).toBeNull();
    expect(comparison.newlyIntroduced).toEqual([]);
    expect(comparison.resolved).toEqual([]);
    expect(comparison.warnings.some(warning => warning.includes("partial or has unknown completeness"))).toBe(true);
  });

  it("uses the configured token only on the GitHub blob API request and omits it from the report", async () => {
    const token = "github_pat_selective-read-1234567890";
    process.env.GITHUB_TOKEN = token;
    const content = "included";
    const entries = [treeEntry("keep.txt", content), treeEntry("omit.txt", "omitted")];
    let authorization: string | null = null;
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      authorization = new Headers(init?.headers).get("authorization");
      return new Response(content, { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const result = await scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, {
      tempRoot: await makeRoot(), inventory: async () => inventory(entries), fetch,
      scan: async (_directory, options) => ({ selectiveScan: options?.selectiveScan, repositoryPath: "hidden" } as RepositoryReport)
    });
    expect(authorization).toBe(`Bearer ${token}`);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("deduplicates overlapping directory and nested file counts while recording both explicit selections", async () => {
    const contents = "x";
    const entries: TreeObject[] = [{ path: "src", type: "tree", mode: "040000", sha: "b".repeat(40) }, treeEntry("src/a.ts", contents), { path: "src/nested", type: "tree", mode: "040000", sha: "c".repeat(40) }, treeEntry("src/nested/b.ts", contents)];
    const result = await scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["src", "src/a.ts"], true, {
      tempRoot: await makeRoot(), inventory: async () => inventory(entries), fetch: blobFetcher(new Map([[blobSha(contents), contents]]), []),
      scan: async (_directory, options) => ({ selectiveScan: options?.selectiveScan, repositoryPath: "hidden" } as RepositoryReport)
    });
    expect(result.selectiveScan?.exclusions).toHaveLength(2);
    expect(result.selectiveScan?.excludedFileCount).toBe(2);
    expect(result.selectiveScan?.excludedDirectoryCount).toBe(2);
  });

  it("does not fetch submodule contents and reports the skipped submodule reference", async () => {
    const entries: TreeObject[] = [
      { path: "vendor", type: "tree", mode: "040000", sha: "c".repeat(40) },
      { path: "vendor/lib", type: "commit", mode: "160000", sha: "b".repeat(40) },
      treeEntry("keep.ts", "keep"), treeEntry("omit.txt", "omit")
    ];
    const requested: string[] = [];
    const result = await scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, {
      tempRoot: await makeRoot(), inventory: async () => inventory(entries), fetch: blobFetcher(new Map([[blobSha("keep"), "keep"]]), requested),
      scan: async (_directory, options) => ({ selectiveScan: options?.selectiveScan, repositoryPath: "hidden" } as RepositoryReport)
    });
    expect(requested).toEqual([blobSha("keep")]);
    expect(result.selectiveScan?.limitations.some(item => item.includes("submodule reference(s) were not fetched"))).toBe(true);
  });

  it("rejects included symlinks that point outside the temporary snapshot", async () => {
    const entries = [treeEntry("escape-link", "../outside", "120000"), treeEntry("omit.txt", "omit")];
    const root = await makeRoot();
    const requested: string[] = [];
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, {
      tempRoot: root, inventory: async () => inventory(entries), fetch: blobFetcher(new Map([[blobSha("../outside"), "../outside"]]), requested)
    })).rejects.toMatchObject({ status: 422 });
    expect(requested).toEqual([blobSha("../outside")]);
    expect(await readdir(root)).toEqual([]);
  });

  it.each(["../outside", "src/../../outside", "/absolute", "C:/absolute", "src\\file.ts", "src/%2e%2e/file", "src//file", "src/./file", "src/"])
  ("rejects unsafe exclusion path %s before retrieval", async value => {
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, [value], true, { inventory: async () => inventory([]), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["C:/absolute", "C:drive-relative", "//server/share", "dir/é.txt", "dir/file.", "dir/CON.txt"])
  ("rejects cross-platform ambiguous exclusion paths before inventory lookup: %s", async exclusion => {
    const lookup = vi.fn(async () => inventory([]));
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, [exclusion], true, { inventory: lookup })).rejects.toMatchObject({ status: 400 });
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(["CON.txt", "LPT1", "file.", "file ", "a\\b", "percent%name", "café.txt", "cafe\u0301.txt", ".git/config"])
  ("rejects ambiguous cross-platform materialization path %s before fetching it", async filePath => {
    const entries = [treeEntry(filePath, "content"), treeEntry("omit.txt", "omit")];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, { inventory: async () => inventory(entries), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({ status: 422 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects case-insensitive file collisions before retrieval", async () => {
    const entries: TreeObject[] = [{ path: "src", type: "tree", mode: "040000", sha: "d".repeat(40) }, treeEntry("src/A.ts", "a"), treeEntry("src/a.ts", "b"), treeEntry("omit.txt", "omit")];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, { inventory: async () => inventory(entries), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({ status: 422 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails closed when an excluded path shares a Git blob with included content", async () => {
    const entries = [treeEntry("excluded-copy.txt", "identical"), treeEntry("included-copy.txt", "identical")];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["excluded-copy.txt"], true, { inventory: async () => inventory(entries), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({
      status: 422,
      details: { kind: "duplicate-git-content", commitSha, conflicts: [{ sha: blobSha("identical"), sizeBytes: Buffer.byteLength("identical"), excludedPaths: ["excluded-copy.txt"], includedPaths: ["included-copy.txt"] }] }
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports every included and excluded path for each duplicate blob before any retrieval", async () => {
    const repeated = "same bytes";
    const entries: TreeObject[] = [
      { path: "releases", type: "tree", mode: "040000", sha: "d".repeat(40) },
      { path: "releases/a.bin", ...treeEntry("releases/a.bin", repeated) },
      { path: "releases/nested", type: "tree", mode: "040000", sha: "e".repeat(40) },
      { path: "releases/nested/b.bin", ...treeEntry("releases/nested/b.bin", repeated) },
      { path: "shared", type: "tree", mode: "040000", sha: "f".repeat(40) },
      { path: "shared/c.bin", ...treeEntry("shared/c.bin", repeated) },
      { path: "shared/d.bin", ...treeEntry("shared/d.bin", repeated) },
      treeEntry("keep.txt", "different")
    ];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["releases", "releases/a.bin"], true, { inventory: async () => inventory(entries), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({
      status: 422,
      details: { kind: "duplicate-git-content", conflicts: [{ sha: blobSha(repeated), sizeBytes: Buffer.byteLength(repeated), excludedPaths: ["releases/a.bin", "releases/nested/b.bin"], includedPaths: ["shared/c.bin", "shared/d.bin"] }] }
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a file-versus-directory collision in pinned tree metadata", async () => {
    const entries = [treeEntry("src", "file"), treeEntry("src/child.ts", "child"), treeEntry("omit.txt", "omit")];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, { inventory: async () => inventory(entries), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({ status: 422 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a complete inventory with a missing parent tree entry", async () => {
    const entries = [treeEntry("orphan/child.ts", "child"), treeEntry("omit.txt", "omit")];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, { inventory: async () => inventory(entries), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({ status: 422 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires user confirmation, a present inventory path, and a matching complete pinned inventory", async () => {
    const entries = [treeEntry("large.bin", "x")];
    const base = { tempRoot: await makeRoot(), inventory: async () => inventory(entries), fetch: blobFetcher(new Map(), []) };
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["large.bin"], false, base)).rejects.toMatchObject({ status: 400 });
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["missing"], true, base)).rejects.toMatchObject({ status: 400 });
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", "c".repeat(40), ["large.bin"], true, base)).rejects.toMatchObject({ status: 409 });
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["large.bin"], true, { ...base, inventory: async () => inventory(entries, { complete: false }) })).rejects.toMatchObject({ status: 413 });
  });

  it("retains the selective retrieval metadata ceiling even though metadata-only inventory is allowed", async () => {
    const entries = [treeEntry("small.txt", "safe")];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["small.txt"], true, {
      inventory: async () => inventory(entries, { reportedRepositorySizeKiB: HARD_MAX_SELECTIVE_REPOSITORY_METADATA_MB * 1024 + 1 }),
      fetch: fetch as unknown as typeof fetch
    })).rejects.toMatchObject({ status: 413, message: expect.stringContaining("preflight ceiling") });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an unsupported repository URL before any GitHub request", async () => {
    await expect(scanGitHubRepositorySelective("https://github.com.evil.test/octo/demo", commitSha, ["file.txt"], true)).rejects.toMatchObject({ status: 400 });
  });

  it("fails before retrieving blobs when selected content exceeds the configured size limit", async () => {
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "1";
    const value = "x".repeat(1024 * 1024 + 1);
    const entries = [treeEntry("large.bin", value)];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["small.txt"], true, { inventory: async () => inventory([treeEntry("small.txt", "s"), ...entries]), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({ status: 413 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps selective included content capped at 250 MiB when full scans are configured for 500 MiB", async () => {
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "500";
    const entries: TreeObject[] = [treeEntry("omit.txt", "omit"), { path: "large.bin", type: "blob", mode: "100644", sha: "d".repeat(40), size: 250 * 1024 * 1024 + 1 }];
    const fetch = vi.fn();
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, { inventory: async () => inventory(entries), fetch: fetch as unknown as typeof fetch })).rejects.toMatchObject({ status: 413, message: expect.stringContaining("configured 250 MiB scan limit") });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts selected content exactly at the configured size limit", async () => {
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "1";
    const value = "x".repeat(1024 * 1024);
    const entries = [treeEntry("keep.bin", value), treeEntry("omit.txt", "omit")];
    const report = { repositoryPath: "hidden" } as RepositoryReport;
    const result = await scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["omit.txt"], true, {
      tempRoot: await makeRoot(), inventory: async () => inventory(entries), fetch: blobFetcher(new Map([[blobSha(value), value]]), []), scan: async () => report
    });
    expect(result.repository).toBe("octo/demo");
    expect(result.repositoryPath).toBeUndefined();
  });

  it("rejects blob hash mismatches and removes temporary data after retrieval failures", async () => {
    const root = await makeRoot();
    const contents = "expected";
    const entries = [treeEntry("source.ts", contents), treeEntry("README.md", "readme")];
    const removeTemp = vi.fn(async (directory: string) => rm(directory, { recursive: true, force: true }));
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["absent.txt"], true, { tempRoot: root, inventory: async () => inventory(entries), removeTemp })).rejects.toMatchObject({ status: 400 });
    expect(removeTemp).not.toHaveBeenCalled();
    const fetch = vi.fn(async () => new Response("tampered", { status: 200 })) as unknown as typeof fetch;
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["README.md"], true, { tempRoot: root, inventory: async () => inventory(entries), fetch, removeTemp })).rejects.toMatchObject({ status: 502 });
    expect(removeTemp).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual([]);
  });

  it("cancels an in-flight blob request and cleans the temporary snapshot", async () => {
    const root = await makeRoot();
    const contents = "selected";
    const entries = [treeEntry("keep.ts", contents), treeEntry("exclude.ts", "excluded")];
    const aborter = new AbortController();
    const removeTemp = vi.fn(async (directory: string) => rm(directory, { recursive: true, force: true }));
    const fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      setTimeout(() => aborter.abort(), 5);
    })) as unknown as typeof globalThis.fetch;
    await expect(scanGitHubRepositorySelective("https://github.com/octo/demo", commitSha, ["exclude.ts"], true, { tempRoot: root, inventory: async () => inventory(entries), fetch, signal: aborter.signal, removeTemp })).rejects.toMatchObject({ status: 504 });
    expect(removeTemp).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual([]);
  });

  it("keeps the selective blob request budget bounded", () => expect(MAX_SELECTIVE_BLOB_REQUESTS).toBe(48));
});
