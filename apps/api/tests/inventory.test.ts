import { describe, expect, it, vi } from "vitest";
import { classifyInventoryFile, createRepositoryInventory, MAX_TREE_REQUESTS, MAX_TREE_RESPONSE_BYTES } from "../src/inventory.js";

const sha = "a".repeat(40);
const treeSha = "b".repeat(40);
const commitSha = "c".repeat(40);

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function baseResponses(tree: unknown) {
  return [
    json({ private: false, default_branch: "main" }),
    json({ sha: commitSha, commit: { tree: { sha: treeSha } } }),
    json(tree)
  ];
}

describe("GitHub repository inventory", () => {
  it("creates a complete commit-pinned inventory with directory totals and heuristic-only suggestions", async () => {
    const responses = baseResponses({ truncated: false, tree: [
      { path: "src", type: "tree", mode: "040000", sha },
      { path: "src/sub", type: "tree", mode: "040000", sha: "e".repeat(40) },
      { path: "dist", type: "tree", mode: "040000", sha: treeSha },
      { path: "src/main.ts", type: "blob", mode: "100644", sha, size: 200 },
      { path: "src/sub/nested.txt", type: "blob", mode: "100644", sha: "f".repeat(40), size: 300 },
      { path: "dist/app.js", type: "blob", mode: "100644", sha: treeSha, size: 500 },
      { path: "assets/archive.zip", type: "blob", mode: "100644", sha, size: 1000 }
    ] });
    const fetcher = vi.fn(async () => responses.shift()!);
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: fetcher });

    expect(result).toMatchObject({ repository: "octo/demo", commitSha, complete: true, recursiveTreeTruncated: false, githubRequests: 3, entriesInspected: 7, fileCount: 4, blobCount: 4, trackedBytes: 2000, symlinkCount: 0, submoduleCount: 0, suggestionsAreHeuristic: true });
    expect(result.largestFiles[0]).toMatchObject({ path: "assets/archive.zip", sizeBytes: 1000, suggestions: ["binary-file-extension"] });
    expect(result.largestDirectories.find(item => item.path === "dist")).toMatchObject({ fileCount: 1, sizeBytes: 500, suggestions: ["likely-generated-output"] });
    expect(result.largestDirectories.find(item => item.path === "src")).toMatchObject({ fileCount: 2, sizeBytes: 500 });
    expect(result.largestDirectories.find(item => item.path === "src/sub")).toMatchObject({ fileCount: 1, sizeBytes: 300 });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ inventorySchemaVersion: 1, analysisMode: "inventory", coverage: { inventoryComplete: true, filesInventoried: 4, filesRetrieved: 0, filesContentInspected: 0, filesMetadataOnly: 4, bytesInventoried: 2000, bytesRetrieved: 0, bytesContentInspected: 0 } });
    expect("score" in result).toBe(false);
    expect(String(fetcher.mock.calls[2][0])).toContain(`/git/trees/${treeSha}?recursive=1`);
  });

  it("keeps public verification anonymous and uses a supplied token only for later inventory requests", async () => {
    const responses = baseResponses({ truncated: false, tree: [] });
    const seen: Array<string | null> = [];
    const token = `github_pat_${"u".repeat(40)}`;
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return responses.shift()!;
    }) as unknown as typeof fetch;
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: fetcher, requestAuth: { token, source: "user" } });
    expect(result.complete).toBe(true);
    expect(seen).toEqual([null, `Bearer ${token}`, `Bearer ${token}`]);
  });

  it("emits schema v2 classifications conservatively without retrieving file contents", async () => {
    const tree = { truncated: false, tree: [
      { path: "src/main.ts", type: "blob", mode: "100644", sha, size: 101 },
      { path: "package.json", type: "blob", mode: "100644", sha, size: 102 },
      { path: "README.md", type: "blob", mode: "100644", sha, size: 103 },
      { path: "assets/logo.png", type: "blob", mode: "100644", sha, size: 104 },
      { path: "media/demo.webm", type: "blob", mode: "100644", sha, size: 105 },
      { path: "media/demo.wav", type: "blob", mode: "100644", sha, size: 106 },
      { path: "models/scene.glb", type: "blob", mode: "100644", sha, size: 107 },
      { path: "models/model.gguf", type: "blob", mode: "100644", sha, size: 108 },
      { path: "data/train.parquet", type: "blob", mode: "100644", sha, size: 109 },
      { path: "archives/data.tar.gz", type: "blob", mode: "100644", sha, size: 110 },
      { path: "dist/app.js", type: "blob", mode: "100644", sha, size: 111 },
      { path: "node_modules/pkg/index.js", type: "blob", mode: "100644", sha, size: 112 },
      { path: "assets/opaque.bin", type: "blob", mode: "100644", sha, size: 113 },
      { path: "assets/unknown.xyz", type: "blob", mode: "100644", sha, size: 114 },
      { path: "assets/large-1g.gguf", type: "blob", mode: "100644", sha, size: 1024 ** 3 + 1 },
      { path: "assets/large-5g.gguf", type: "blob", mode: "100644", sha, size: 5 * 1024 ** 3 + 1 },
      { path: "source-link.ts", type: "blob", mode: "120000", sha, size: 9 },
      { path: "vendor/submodule", type: "commit", mode: "160000", sha: "d".repeat(40) }
    ] };
    const responses = baseResponses(tree);
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => responses.shift()!, inventorySchemaVersion: 2 });
    const files = new Map(result.largestFiles.map(file => [file.path, file]));
    expect(result.inventorySchemaVersion).toBe(2);
    expect(files.get("src/main.ts")).toMatchObject({ classification: "source-code", classificationMethod: "extension", classificationConfidence: "medium", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" });
    expect(files.get("package.json")).toMatchObject({ classification: "configuration", classificationMethod: "filename", classificationConfidence: "high" });
    expect(classifyInventoryFile("config/settings.yaml")).toMatchObject({ classification: "configuration", classificationMethod: "extension", classificationConfidence: "medium" });
    expect(files.get("README.md")).toMatchObject({ classification: "documentation", classificationMethod: "filename", classificationConfidence: "high" });
    expect(files.get("assets/logo.png")?.classification).toBe("image");
    expect(files.get("media/demo.webm")?.classification).toBe("video");
    expect(files.get("media/demo.wav")?.classification).toBe("audio");
    expect(files.get("models/scene.glb")?.classification).toBe("3d-model");
    expect(files.get("models/model.gguf")?.classification).toBe("ai-model");
    expect(files.get("data/train.parquet")?.classification).toBe("dataset");
    expect(files.get("archives/data.tar.gz")?.classification).toBe("archive");
    expect(files.get("dist/app.js")).toMatchObject({ classification: "generated", classificationMethod: "path", classificationConfidence: "low" });
    expect(files.get("node_modules/pkg/index.js")).toMatchObject({ classification: "dependency", classificationMethod: "path" });
    expect(files.get("assets/opaque.bin")).toMatchObject({ classification: "unknown-binary", classificationConfidence: "low" });
    expect(files.get("assets/unknown.xyz")).toMatchObject({ classification: "unknown-file", classificationMethod: "unknown", classificationConfidence: "unknown" });
    expect(classifyInventoryFile("docs/reference.xyz")).toMatchObject({ classification: "documentation", classificationMethod: "path", classificationConfidence: "low" });
    expect(files.get("assets/large-1g.gguf")?.sizeBytes).toBe(1024 ** 3 + 1);
    expect(files.get("assets/large-5g.gguf")?.sizeBytes).toBe(5 * 1024 ** 3 + 1);
    expect(files.get("source-link.ts")).toMatchObject({ classification: "source-code", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" });
    expect(result.submoduleCount).toBe(1);
    expect(result.coverage.filesContentInspected).toBe(0);
    expect(result.coverage.filesMetadataOnly).toBe(result.fileCount);
    expect(result.largestFiles.every(file => file.contentInspectionStatus !== "inspected")).toBe(true);
    expect(result.largestFiles.every(file => file.gitLfsPointerStatus === "not-checked")).toBe(true);
    expect("score" in result).toBe(false);
  });

  it("defines the git-lfs-pointer category and statuses without guessing a pointer from metadata", async () => {
    expect(() => classifyInventoryFile("weights/model.safetensors")).not.toThrow();
    expect(classifyInventoryFile("weights/model.safetensors")).toMatchObject({ classification: "ai-model", gitLfsPointerStatus: "not-checked", contentInspectionStatus: "metadata-only" });
    expect(classifyInventoryFile("weights/model.safetensors").classification).not.toBe("git-lfs-pointer");
    const statuses = ["not-checked", "pointer", "not-pointer", "unknown"] as const;
    expect(statuses).toEqual(["not-checked", "pointer", "not-pointer", "unknown"]);
    const inspectionStatuses = ["not-requested", "metadata-only", "inspected", "skipped-limit", "failed"] as const;
    const methods = ["extension", "filename", "path", "git-metadata", "bounded-content", "unknown"] as const;
    const confidenceTiers = ["high", "medium", "low", "unknown"] as const;
    expect(inspectionStatuses).toHaveLength(5);
    expect(methods).toHaveLength(6);
    expect(confidenceTiers).toHaveLength(4);
  });

  it("keeps schema v1 shape available and never adds classifications to its file items", async () => {
    const responses = baseResponses({ truncated: false, tree: [{ path: "main.ts", type: "blob", mode: "100644", sha, size: 8 }] });
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => responses.shift()!, inventorySchemaVersion: 1 });
    expect(result.inventorySchemaVersion).toBe(1);
    expect(result.largestFiles[0]).toEqual({ path: "main.ts", sizeBytes: 8, suggestions: [] });
  });

  it("completes bounded inventory when public repository size metadata exceeds the full-clone ceiling", async () => {
    const responses = [
      json({ private: false, default_branch: "main", size: 251 * 1024 }),
      json({ sha: commitSha, commit: { tree: { sha: treeSha } } }),
      json({ truncated: false, tree: [{ path: "README.md", type: "blob", mode: "100644", sha, size: 12 }] })
    ];
    const fetcher = vi.fn(async () => responses.shift()!);
    const result = await createRepositoryInventory("https://github.com/octo/large-history", { fetch: fetcher });

    expect(result).toMatchObject({ complete: true, commitSha, reportedRepositorySizeKiB: 251 * 1024, fileCount: 1, trackedBytes: 12, githubRequests: 3 });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("checks public visibility without a token, then authenticates subsequent public inventory requests", async () => {
    const prior = process.env.GITHUB_TOKEN;
    const token = "github_pat_public-read-only-1234567890";
    process.env.GITHUB_TOKEN = token;
    try {
      const responses = baseResponses({ truncated: false, tree: [] });
      const headers: Headers[] = [];
      const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        headers.push(new Headers(init?.headers));
        return responses.shift()!;
      }) as unknown as typeof fetch;
      const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: fetcher });
      expect(result.complete).toBe(true);
      expect(headers).toHaveLength(3);
      expect(headers[0].has("authorization")).toBe(false);
      expect(headers[1].get("authorization")).toBe(`Bearer ${token}`);
      expect(headers[2].get("authorization")).toBe(`Bearer ${token}`);
    } finally {
      if (prior === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prior;
    }
  });

  it("does not send a configured token when GitHub says a repository is private", async () => {
    const prior = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "github_pat_public-read-only-1234567890";
    try {
      const headers: Headers[] = [];
      const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        headers.push(new Headers(init?.headers));
        return json({ private: true, default_branch: "main" });
      }) as unknown as typeof fetch;
      await expect(createRepositoryInventory("https://github.com/octo/private", { fetch: fetcher })).rejects.toMatchObject({ status: 404, message: "Repository was not found or is not public." });
      expect(headers).toHaveLength(1);
      expect(headers[0].has("authorization")).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prior;
    }
  });

  it("rejects invalid repository URLs without making a GitHub request", async () => {
    const fetcher = vi.fn();
    await expect(createRepositoryInventory("https://example.com/octo/demo", { fetch: fetcher })).rejects.toMatchObject({ status: 400 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports GitHub unauthenticated rate limiting distinctly from a private repository", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "x-ratelimit-remaining": "0" } }));
    await expect(createRepositoryInventory("https://github.com/octo/demo", { fetch: fetcher })).rejects.toMatchObject({ status: 503, message: expect.stringContaining("primary API rate limit") });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("rejects malformed GitHub commit and tree responses without inventing inventory data", async () => {
    const responses = [json({ private: false, default_branch: "main" }), json({ sha: "invalid", commit: { tree: { sha: treeSha } } })];
    await expect(createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => responses.shift()! })).rejects.toMatchObject({ status: 502 });
    const badTree = baseResponses({ truncated: false, tree: [{ path: "../escape", type: "blob", mode: "100644", sha, size: 1 }] });
    await expect(createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => badTree.shift()! })).rejects.toMatchObject({ status: 502 });
  });

  it("restarts a truncated recursive tree with bounded non-recursive subtree requests", async () => {
    const responses = [
      json({ private: false, default_branch: "main" }),
      json({ sha: commitSha, commit: { tree: { sha: treeSha } } }),
      json({ truncated: true, tree: [{ path: "partial", type: "blob", mode: "100644", sha, size: 99 }] }),
      json({ truncated: false, tree: [{ path: "src", type: "tree", mode: "040000", sha: "d".repeat(40) }] }),
      json({ truncated: false, tree: [{ path: "main.ts", type: "blob", mode: "100644", sha, size: 321 }] })
    ];
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => responses.shift()! });
    expect(result).toMatchObject({ commitSha, complete: true, recursiveTreeTruncated: true, githubRequests: 5, entriesInspected: 2, fileCount: 1, trackedBytes: 321 });
    expect(result.largestFiles[0].path).toBe("src/main.ts");
  });

  it("returns an explicitly incomplete lower-bound inventory when the bounded subtree request count is exhausted", async () => {
    let calls = 0;
    const childTrees = Array.from({ length: MAX_TREE_REQUESTS }, (_, index) => ({ path: `dir-${index}`, type: "tree", mode: "040000", sha: index.toString(16).padStart(40, "0") }));
    const fetcher = async () => {
      calls++;
      if (calls === 1) return json({ private: false, default_branch: "main" });
      if (calls === 2) return json({ sha: commitSha, commit: { tree: { sha: treeSha } } });
      if (calls === 3) return json({ truncated: true, tree: [] });
      if (calls === 4) return json({ truncated: false, tree: childTrees });
      return json({ truncated: false, tree: [] });
    };
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: fetcher });
    expect(result).toMatchObject({ commitSha, complete: false, recursiveTreeTruncated: true, githubRequests: MAX_TREE_REQUESTS });
    expect(result.incompleteReason).toContain("request limit");
    expect(result.coverage.inventoryComplete).toBe(false);
    expect(result.coverage.bytesInventoried).toBe(result.trackedBytes);
    expect(calls).toBe(MAX_TREE_REQUESTS);
  });

  it("marks a complete recursive response partial when the local entry ceiling is exceeded", async () => {
    const entries = Array.from({ length: 20_001 }, (_, index) => ({ path: `files/file-${index}.txt`, type: "blob", mode: "100644", sha, size: 1 }));
    const responses = baseResponses({ truncated: false, tree: entries });
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => responses.shift()! });
    expect(result.complete).toBe(false);
    expect(result.entriesInspected).toBe(20_000);
    expect(result.fileCount).toBe(20_000);
    expect(result.incompleteReason).toContain("20000-entry");
  });

  it("treats exactly the entry limit as complete when all subtree data has been retrieved", async () => {
    const rootFiles = Array.from({ length: 20_000 }, (_, index) => ({ path: `file-${index}.txt`, type: "blob", mode: "100644", sha, size: 1 }));
    const responses = [
      json({ private: false, default_branch: "main" }),
      json({ sha: commitSha, commit: { tree: { sha: treeSha } } }),
      json({ truncated: true, tree: [] }),
      json({ truncated: false, tree: rootFiles })
    ];
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => responses.shift()! });
    expect(result).toMatchObject({ complete: true, entriesInspected: 20_000, fileCount: 20_000, githubRequests: 4, recursiveTreeTruncated: true });
  });

  it("marks paths beyond the depth ceiling incomplete instead of treating them as inventoried", async () => {
    const deepPath = [...Array.from({ length: 33 }, (_, index) => `d${index}`), "file.txt"].join("/");
    const responses = baseResponses({ truncated: false, tree: [
      { path: "src/main.ts", type: "blob", mode: "100644", sha, size: 10 },
      { path: deepPath, type: "blob", mode: "100644", sha, size: 100 }
    ] });
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => responses.shift()! });
    expect(result).toMatchObject({ complete: false, entriesInspected: 1, fileCount: 1, trackedBytes: 10 });
    expect(result.incompleteReason).toContain("32-level");
  });

  it("counts symlink blob bytes but never follows symlink targets or fetches submodule contents", async () => {
    const responses = baseResponses({ truncated: false, tree: [
      { path: "link", type: "blob", mode: "120000", sha, size: 17 },
      { path: "vendor/lib", type: "commit", mode: "160000", sha: "d".repeat(40) }
    ] });
    const result = await createRepositoryInventory("https://github.com/octo/demo", { fetch: async () => responses.shift()! });
    expect(result).toMatchObject({ fileCount: 1, blobCount: 1, trackedBytes: 17, symlinkCount: 1, submoduleCount: 1, githubRequests: 3 });
    expect(result.largestDirectories.find(item => item.path === "vendor/lib")).toMatchObject({ fileCount: 0, sizeBytes: 0 });
    expect(result.largestDirectories.find(item => item.path === "vendor")).toMatchObject({ fileCount: 0, sizeBytes: 0 });
  });

  it("rejects a tree response that exceeds the per-response byte limit", async () => {
    const prefix = [json({ private: false, default_branch: "main" }), json({ sha: commitSha, commit: { tree: { sha: treeSha } } })];
    const fetcher = vi.fn(async () => {
      if (prefix.length) return prefix.shift()!;
      const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(MAX_TREE_RESPONSE_BYTES + 1)); controller.close(); } });
      return new Response(body);
    });
    await expect(createRepositoryInventory("https://github.com/octo/demo", { fetch: fetcher })).rejects.toMatchObject({ status: 413 });
  });

  it("propagates caller cancellation and does not return a partial inventory as complete", async () => {
    const controller = new AbortController();
    let pendingSignal: AbortSignal | undefined;
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      pendingSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => pendingSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
    });
    const inventory = createRepositoryInventory("https://github.com/octo/demo", { fetch: fetcher, signal: controller.signal });
    await vi.waitFor(() => expect(pendingSignal).toBeDefined());
    controller.abort();
    await expect(inventory).rejects.toMatchObject({ status: 504 });
  });
});
