import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildPublicCloneArguments, configuredRepositoryLimitBytes, configuredSelectiveRepositoryLimitBytes, createGitEnvironment, getTreeSize, parseGitHubUrl, scanGitHubRepository, PublicApiError, HARD_MAX_REPOSITORY_LIMIT_MB, MAX_REPOSITORY_BYTES } from "../src/service.js";

describe("GitHub URL validation", () => {
  it("accepts canonical public repository URLs", () => {
    expect(parseGitHubUrl("https://github.com/octo-org/demo.git")).toEqual({ owner: "octo-org", name: "demo" });
    expect(parseGitHubUrl("https://github.com/octo/demo/")).toEqual({ owner: "octo", name: "demo" });
  });
  it.each([
    "not a url", "http://github.com/octo/demo", "https://github.com.evil.test/octo/demo",
    "https://github.com/octo", "https://github.com/octo/demo/issues", "https://github.com/octo/demo?x=1",
    "https://user@github.com/octo/demo", "https://github.com:444/octo/demo", "https://example.com/octo/demo",
    "https://github.com/octo%2Fother/demo", "https://github.com/octo/demo%2f..%2fprivate"
  ])("rejects unsupported URL %s", value => {
    expect(() => parseGitHubUrl(value)).toThrow(PublicApiError);
  });
});

describe("repository analysis service", () => {
  let tempRoot: string;
  afterEach(async () => { if (tempRoot) await rm(tempRoot, { recursive: true, force: true }); });
  async function setup() { tempRoot = await mkdtemp(path.join(os.tmpdir(), "repocheck-api-test-")); return tempRoot; }

  it("uses a 500 MiB full-scan default and accepts explicit integer configuration through 500 MiB", () => {
    expect(MAX_REPOSITORY_BYTES).toBe(500 * 1024 * 1024);
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    delete process.env.REPOCHECK_MAX_REPOSITORY_MB;
    try { expect(configuredRepositoryLimitBytes()).toBe(500 * 1024 * 1024); }
    finally { if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB; else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit; }
    for (const megabytes of [1, 100, 250, 500]) expect(configuredRepositoryLimitBytes(String(megabytes))).toBe(megabytes * 1024 * 1024);
  });

  it("continues honoring an explicit 100 MiB environment setting", () => {
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "100";
    try { expect(configuredRepositoryLimitBytes()).toBe(100 * 1024 * 1024); }
    finally { if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB; else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit; }
  });

  it("keeps the selective aggregate default at 100 MiB and its 250 MiB hard cap", () => {
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    delete process.env.REPOCHECK_MAX_REPOSITORY_MB;
    try { expect(configuredSelectiveRepositoryLimitBytes()).toBe(100 * 1024 * 1024); }
    finally { if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB; else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit; }
    expect(configuredSelectiveRepositoryLimitBytes("100")).toBe(100 * 1024 * 1024);
    expect(configuredSelectiveRepositoryLimitBytes("250")).toBe(250 * 1024 * 1024);
    expect(configuredSelectiveRepositoryLimitBytes("500")).toBe(250 * 1024 * 1024);
  });

  it.each(["501", "0", "-1", "1.5", "1e2", "NaN", "Infinity", "", " 10 "]) ("rejects invalid repository size configuration %s", value => {
    expect(() => configuredRepositoryLimitBytes(value)).toThrow(expect.objectContaining({ status: 500, message: "REPOCHECK_MAX_REPOSITORY_MB must be a whole number from 1 through 500." }));
  });

  it("honors cancellation while measuring a repository tree", async () => {
    const directory = await setup();
    const aborter = new AbortController();
    aborter.abort();
    await expect(getTreeSize(directory, MAX_REPOSITORY_BYTES, aborter.signal)).rejects.toMatchObject({ status: 504 });
  });

  it("accepts checkout sizes below and exactly at the configured limit and rejects above it with cleanup", async () => {
    const root = await setup();
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "1";
    const limit = 1024 * 1024;
    const scan = (bytes: number) => scanGitHubRepository("https://github.com/octo/demo", {
      tempRoot: root,
      preflight: async () => undefined,
      retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); await writeFile(path.join(destination, "payload.bin"), Buffer.alloc(bytes)); },
      scan: async () => ({ repositoryPath: "internal", score: 100 } as never)
    });
    try {
      await expect(scan(limit - 1)).resolves.toMatchObject({ repository: "octo/demo" });
      await expect(scan(limit)).resolves.toMatchObject({ repository: "octo/demo" });
      await expect(scan(limit + 1)).rejects.toMatchObject({ status: 413, message: "Checked-out repository files exceed the configured 1 MiB scan limit." });
      expect(await readdir(root)).toEqual([]);
    } finally {
      if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB;
      else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit;
    }
  });

  it("allows history-heavy metadata below the hard ceiling when the shallow checkout is within its cap", async () => {
    const root = await setup();
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ private: false, size: 150 * 1024 }), { status: 200 }));
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "1";
    try {
      const result = await scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); },
        measureCheckoutBytes: async () => 1024,
        scan: async () => ({ repositoryPath: "internal", score: 100 } as never)
      });
      expect(result.repository).toBe("octo/demo");
      expect(await readdir(root)).toEqual([]);
    } finally {
      fetchMock.mockRestore();
      if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB;
      else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit;
    }
  });

  it("accepts metadata at the 500 MiB full-scan preflight ceiling while measuring checkout bytes independently", async () => {
    const root = await setup();
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ private: false, size: 500 * 1024 }), { status: 200 }));
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "500";
    try {
      const result = await scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); },
        measureCheckoutBytes: async () => 1024,
        scan: async () => ({ repositoryPath: "internal", score: 100 } as never)
      });
      expect(result.repository).toBe("octo/demo");
      expect(await readdir(root)).toEqual([]);
    } finally {
      fetchMock.mockRestore();
      if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB; else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit;
    }
  });

  it("accepts a GitHub metadata estimate below the configured full-scan limit", async () => {
    const root = await setup();
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ private: false, size: 400 * 1024 }), { status: 200 }));
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "500";
    try {
      const result = await scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); },
        measureCheckoutBytes: async () => 1024,
        scan: async () => ({ repositoryPath: "internal", score: 100 } as never)
      });
      expect(result.repository).toBe("octo/demo");
    } finally {
      fetchMock.mockRestore();
      if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB; else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit;
    }
  });

  it("does not treat a metadata estimate above the configured limit as actual checkout size", async () => {
    const root = await setup();
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ private: false, size: 300 * 1024 }), { status: 200 }));
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "250";
    try {
      const result = await scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); },
        measureCheckoutBytes: async () => 1024,
        scan: async () => ({ repositoryPath: "internal", score: 100 } as never)
      });
      expect(result.repository).toBe("octo/demo");
    } finally {
      fetchMock.mockRestore();
      if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB; else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit;
    }
  });

  it("rejects GitHub metadata above the hard preflight ceiling before retrieval and cleans up", async () => {
    const root = await setup();
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    const fetchMock = vi.spyOn(globalThis, "fetch");
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "1";
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ private: false, size: HARD_MAX_REPOSITORY_LIMIT_MB * 1024 + 1 }), { status: 200 }));
    let retrieved = false;
    try {
      await expect(scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        retrieve: async () => { retrieved = true; }
      })).rejects.toMatchObject({ status: 413, message: `GitHub reports repository size above RepoCheck's ${HARD_MAX_REPOSITORY_LIMIT_MB} MiB preflight ceiling. Its size estimate may include Git history.` });
      expect(retrieved).toBe(false);
      expect(await readdir(root)).toEqual([]);
    } finally {
      fetchMock.mockRestore();
      if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB;
      else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit;
    }
  });

  it("cancels an active retrieval and removes its temporary checkout", async () => {
    const root = await setup();
    const caller = new AbortController();
    let retrievalStarted!: () => void;
    const started = new Promise<void>(resolve => { retrievalStarted = resolve; });
    const scanPromise = scanGitHubRepository("https://github.com/octo/demo", {
      tempRoot: root,
      preflight: async () => undefined,
      retrieve: async (_repo, destination, signal) => {
        await (await import("node:fs/promises")).mkdir(destination);
        retrievalStarted();
        await new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("retrieval aborted")), { once: true }));
      },
      signal: caller.signal
    });
    await started;
    caller.abort();
    await expect(scanPromise).rejects.toMatchObject({ status: 504 });
    expect(await readdir(root)).toEqual([]);
  });

  it("caps simultaneous scans when configured above 250 MiB and releases slots after completion", async () => {
    const root = await setup();
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "500";
    let entered = 0;
    let markEntered!: () => void;
    const bothEntered = new Promise<void>(resolve => { markEntered = resolve; });
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    const scanWhileHeld = () => scanGitHubRepository("https://github.com/octo/demo", {
      tempRoot: root,
      preflight: async () => { if (++entered === 2) markEntered(); await gate; },
      retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); },
      measureCheckoutBytes: async () => 1,
      scan: async () => ({ repositoryPath: "internal", score: 100 } as never)
    });
    try {
      const first = scanWhileHeld();
      const second = scanWhileHeld();
      await bothEntered;
      await expect(scanGitHubRepository("https://github.com/octo/demo", { preflight: async () => undefined })).rejects.toMatchObject({ status: 503, message: "Large repository scan capacity is busy. Try again shortly." });
      releaseGate();
      await expect(Promise.all([first, second])).resolves.toHaveLength(2);
      await expect(scanGitHubRepository("https://github.com/octo/demo", { tempRoot: root, preflight: async () => undefined, retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); }, measureCheckoutBytes: async () => 1, scan: async () => ({ repositoryPath: "internal", score: 100 } as never) })).resolves.toMatchObject({ repository: "octo/demo" });
    } finally {
      releaseGate();
      if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB; else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit;
    }
  });

  it("releases large-scan capacity after cancellation and failed retrieval", async () => {
    const root = await setup();
    const previousLimit = process.env.REPOCHECK_MAX_REPOSITORY_MB;
    process.env.REPOCHECK_MAX_REPOSITORY_MB = "500";
    const caller = new AbortController();
    let preflightStarted!: () => void;
    const started = new Promise<void>(resolve => { preflightStarted = resolve; });
    try {
      const cancelled = scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        signal: caller.signal,
        preflight: async (_repo, signal) => {
          preflightStarted();
          await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        }
      });
      await started;
      caller.abort();
      await expect(cancelled).rejects.toMatchObject({ status: 504 });
      await expect(scanGitHubRepository("https://github.com/octo/demo", { tempRoot: root, preflight: async () => undefined, retrieve: async () => { throw new Error("retrieval failed"); } })).rejects.toMatchObject({ status: 502 });
      await expect(scanGitHubRepository("https://github.com/octo/demo", { tempRoot: root, preflight: async () => undefined, retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); }, measureCheckoutBytes: async () => 1, scan: async () => ({ repositoryPath: "internal", score: 100 } as never) })).resolves.toMatchObject({ repository: "octo/demo" });
    } finally {
      if (previousLimit === undefined) delete process.env.REPOCHECK_MAX_REPOSITORY_MB; else process.env.REPOCHECK_MAX_REPOSITORY_MB = previousLimit;
    }
  });

  it("keeps shallow single-branch clone arguments and excludes tags", () => {
    const args = buildPublicCloneArguments({ owner: "octo", name: "demo" }, "temporary checkout");
    expect(args).toContain("--depth");
    expect(args[args.indexOf("--depth") + 1]).toBe("1");
    expect(args).toContain("--single-branch");
    expect(args).toContain("--no-tags");
    expect(args.slice(-3)).toEqual(["--", "https://github.com/octo/demo.git", "temporary checkout"]);
    expect(args).toContain("credential.helper=");
    expect(args).toContain("filter.lfs.smudge=");
  });

  it("returns scanner results for a successfully retrieved repository", async () => {
    const root = await setup();
    const report = { score: 75, openSourceReadiness: 100, totalChecks: 4, applicableChecks: 4, passed: 3, warnings: 0, failed: 1, skipped: 0, criticalIssues: 0, recommendedImprovements: 1, optionalImprovements: 0, scoring: { weights: { critical: 5, recommended: 2, optional: 1 }, explanation: "weighted" }, checks: [] };
    const result = await scanGitHubRepository("https://github.com/octo/demo", {
      tempRoot: root, preflight: async () => undefined,
      retrieve: async (_repo, destination) => { const fs = await import("node:fs/promises"); await fs.mkdir(destination); },
      scan: async () => ({ ...report, repositoryPath: "internal-path" })
    });
    expect(result).toMatchObject({ repository: "octo/demo", ...report });
    expect(result).not.toHaveProperty("repositoryPath");
    expect(await readdir(root)).toEqual([]);
  });

  it("uses an absolute empty global Git config in the temporary directory and cleans it up", async () => {
    const root = await setup();
    let observedConfigPath = "";
    const result = await scanGitHubRepository("https://github.com/octo/demo", {
      tempRoot: root,
      preflight: async () => undefined,
      retrieve: async (_repo, destination, _signal, configPath) => {
        observedConfigPath = configPath;
        expect(path.isAbsolute(configPath)).toBe(true);
        expect(path.dirname(configPath)).toBe(path.dirname(destination));
        expect(await readFile(configPath, "utf8")).toBe("");
        await (await import("node:fs/promises")).mkdir(destination);
      },
      scan: async () => ({ repositoryPath: "internal", score: 100 } as never)
    });
    expect(result.repository).toBe("octo/demo");
    expect(observedConfigPath).toContain("gitconfig");
    expect(await readdir(root)).toEqual([]);
  });

  it("passes the absolute config path and retains Git safety settings on Windows paths with spaces", () => {
    const prior = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "github_pat_must-not-reach-git-1234567890";
    const configPath = process.platform === "win32"
      ? path.win32.resolve("C:\\Users\\test user\\RepoCheck temp\\gitconfig")
      : path.resolve(os.tmpdir(), "RepoCheck temp with spaces", "gitconfig");
    const environment = createGitEnvironment(configPath);
    if (prior === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prior;
    expect(path.isAbsolute(environment.GIT_CONFIG_GLOBAL ?? "")).toBe(true);
    expect(environment.GIT_CONFIG_GLOBAL).toBe(configPath);
    expect(environment.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(environment.GIT_TERMINAL_PROMPT).toBe("0");
    expect(environment.GIT_LFS_SKIP_SMUDGE).toBe("1");
    expect(environment.GITHUB_TOKEN).toBeUndefined();
  });

  it("does not authenticate the public preflight request used before the unchanged Git clone path", async () => {
    const prior = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "github_pat_public-read-only-1234567890";
    const root = await setup();
    const apiHeaders: Headers[] = [];
    try {
      const result = await scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        githubFetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          apiHeaders.push(new Headers(init?.headers));
          return new Response(JSON.stringify({ private: false, size: 10 }), { status: 200 });
        }) as typeof fetch,
        retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); },
        measureCheckoutBytes: async () => 0,
        scan: async () => ({ repositoryPath: "internal", score: 100 } as never)
      });
      expect(result.repository).toBe("octo/demo");
      expect(apiHeaders).toHaveLength(1);
      expect(apiHeaders[0].has("authorization")).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prior;
    }
  });

  it("reports unavailable repositories and cleans temporary files", async () => {
    const root = await setup();
    await expect(scanGitHubRepository("https://github.com/octo/missing", {
      tempRoot: root, preflight: async () => undefined,
      retrieve: async () => { throw new PublicApiError(404, "Repository could not be retrieved. Check that it is public and available."); }
    })).rejects.toMatchObject({ status: 404 });
    expect(await readdir(root)).toEqual([]);
  });

  it("reports temporary cleanup failure without exposing its path", async () => {
    const root = await setup();
    let temporaryPath = "";
    await expect(scanGitHubRepository("https://github.com/octo/demo", {
      tempRoot: root,
      preflight: async () => undefined,
      retrieve: async (_repo, destination) => { temporaryPath = path.dirname(destination); await (await import("node:fs/promises")).mkdir(destination); },
      scan: async () => ({ repositoryPath: "internal", score: 100 } as never),
      removeTemp: async () => { throw new Error(`cannot remove ${temporaryPath}`); }
    })).rejects.toMatchObject({ status: 500, message: "Temporary scan data could not be safely removed." });
    expect(temporaryPath).not.toBe("");
    expect(await readdir(root)).toContain(path.basename(temporaryPath));
  });

  it("rejects private or unavailable GitHub repositories", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
    try { await expect(scanGitHubRepository("https://github.com/octo/missing")).rejects.toMatchObject({ status: 404 }); }
    finally { fetchMock.mockRestore(); }
  });

  it("rejects a private repository returned by GitHub metadata", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ private: true, size: 10 }), { status: 200 }));
    try { await expect(scanGitHubRepository("https://github.com/octo/private")).rejects.toMatchObject({ status: 404 }); }
    finally { fetchMock.mockRestore(); }
  });

  it("bounds GitHub repository metadata while streaming before creating a checkout", async () => {
    const root = await setup();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ private: false, size: 1, description: "x".repeat(300 * 1024) }), { status: 200 }));
    let retrieved = false;
    try {
      await expect(scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        retrieve: async () => { retrieved = true; }
      })).rejects.toMatchObject({ status: 502, message: "GitHub returned an oversized repository metadata response." });
      expect(retrieved).toBe(false);
      expect(await readdir(root)).toEqual([]);
    } finally { fetchMock.mockRestore(); }
  });

  it("passes bounded traversal environment settings to the shared scanner", async () => {
    const root = await setup();
    const previousEntries = process.env.REPOCHECK_MAX_ENTRIES;
    const previousDepth = process.env.REPOCHECK_MAX_DEPTH;
    process.env.REPOCHECK_MAX_ENTRIES = "6000";
    process.env.REPOCHECK_MAX_DEPTH = "15";
    let observedLimits: unknown;
    try {
      await scanGitHubRepository("https://github.com/octo/demo", {
        tempRoot: root,
        preflight: async () => undefined,
        retrieve: async (_repo, destination) => { await (await import("node:fs/promises")).mkdir(destination); },
        scan: async (_repositoryPath, options) => { observedLimits = options?.traversalLimits; return { repositoryPath: "internal", score: 100 } as never; }
      });
    } finally {
      if (previousEntries === undefined) delete process.env.REPOCHECK_MAX_ENTRIES; else process.env.REPOCHECK_MAX_ENTRIES = previousEntries;
      if (previousDepth === undefined) delete process.env.REPOCHECK_MAX_DEPTH; else process.env.REPOCHECK_MAX_DEPTH = previousDepth;
    }
    expect(observedLimits).toEqual({ maxEntries: 6000, maxDepth: 15 });
  });
});
