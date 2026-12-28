import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { affectedChecksForExcludedPaths, analyzeRepository, calculateScore, normalizeTraversalLimits } from "../src/index.js";

describe("RepoCheck scanning engine", () => {
  let repositoryPath: string;

  beforeEach(async () => {
    repositoryPath = await mkdtemp(
      path.join(tmpdir(), "repocheck-test-")
    );
  });

  afterEach(async () => {
    await rm(repositoryPath, {
      recursive: true,
      force: true
    });
  });

  it("should detect missing repository files", async () => {
    const report = await analyzeRepository(repositoryPath);

    expect(report.schemaVersion).toBe(4);
    expect(report.scanCompleteness).toBe("complete");
    expect(report.totalChecks).toBe(18);
    expect(report.passed).toBe(0);
    expect(report.failed).toBe(10);
    expect(report.skipped).toBe(8);
    expect(report.applicableChecks).toBe(10);
    expect(report.score).toBe(0);
  });

  it("should give a complete repository a score of 100", async () => {
    const files = [
      "README.md",
      "LICENSE",
      "CONTRIBUTING.md",
      "SECURITY.md",
      ".gitignore",
      "package.json",
      "CODEOWNERS",
      "src/example.test.ts"
    ];

    for (const file of files) {
      const fullPath = path.join(repositoryPath, file);

      await mkdir(path.dirname(fullPath), {
        recursive: true
      });

      await writeFile(fullPath, file === "README.md" ? "# Demo\n\nA useful project description with setup instructions and usage details.\n\n## Usage\nRun the project.\n" : file === "package.json" ? JSON.stringify({ name: "fixture" }) : "Test content");
    }

    await mkdir(path.join(repositoryPath, ".github"), { recursive: true });
    await writeFile(path.join(repositoryPath, ".github", "dependabot.yml"), "version: 2\n");
    await mkdir(path.join(repositoryPath, "coverage"), { recursive: true });
    await writeFile(path.join(repositoryPath, "coverage", "lcov.info"), "TN:\n");

    await mkdir(
      path.join(repositoryPath, ".github", "workflows"),
      { recursive: true }
    );
    await writeFile(path.join(repositoryPath, ".github", "workflows", "ci.yml"), "name: CI\n");

    await mkdir(
      path.join(repositoryPath, ".github", "ISSUE_TEMPLATE"),
      { recursive: true }
    );

    const report = await analyzeRepository(repositoryPath);

    expect(report.totalChecks).toBe(18);
    expect(report.passed).toBe(16);
    expect(report.checks.filter(check => check.status === "fail").map(check => check.id)).toEqual([]);
    expect(report.score).toBe(100);
  });

  it("should reject a nonexistent repository directory", async () => {
    const missingPath = path.join(
      repositoryPath,
      "does-not-exist"
    );

    await expect(
      analyzeRepository(missingPath)
    ).rejects.toThrow("Repository directory not found");
  });

  it("weights critical checks more than recommended and optional checks", () => {
    const result = calculateScore([
      { severity: "critical", status: "pass" },
      { severity: "recommended", status: "fail" },
      { severity: "optional", status: "fail" }
    ]);

    expect(result.score).toBe(63);
    expect(result.openSourceReadiness).toBe(100);
    expect(result.criticalIssues).toBe(0);
    expect(result.recommendedImprovements).toBe(1);
    expect(result.optionalImprovements).toBe(1);
  });

  it("excludes skipped checks from both score totals without rewarding them", () => {
    const result = calculateScore([
      { severity: "critical", status: "fail" },
      { severity: "recommended", status: "skipped" }
    ]);

    expect(result.score).toBe(0);
    expect(result.openSourceReadiness).toBe(0);
    expect(result.applicableChecks).toBe(1);
    expect(result.skipped).toBe(1);
  });

  it("awards half weight to warnings and keeps every score bounded", () => {
    const result = calculateScore([
      { severity: "critical", status: "warning" },
      { severity: "optional", status: "pass" }
    ]);
    expect(result.score).toBe(58);
    expect(result.openSourceReadiness).toBe(50);
    expect(result.criticalIssues).toBe(1);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(100);
  });

  it("marks project configuration not applicable for documentation-only repositories", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "Project notes");
    const report = await analyzeRepository(repositoryPath);
    const manifest = report.checks.find(check => check.id === "manifest");
    expect(manifest?.status).toBe("skipped");
    expect(manifest?.severity).toBe("critical");
    expect(report.skipped).toBe(7);
  });

  it("detects broken relative Markdown links and reports repository-relative evidence", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "# Demo\n\nA repository with enough text to pass the short README check.\n\n[Guide](docs/missing.md)\n");
    const report = await analyzeRepository(repositoryPath);
    const links = report.checks.find(check => check.id === "markdown-links");
    expect(links?.status).toBe("fail");
    expect(links?.evidence).toContain("README.md:5 docs/missing.md");
  });

  it("rejects Markdown links that escape the repository and ignores external URLs", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "# Demo\n\n[Outside](../../outside.md) and [website](https://example.test/docs).\n");
    const report = await analyzeRepository(repositoryPath);
    const links = report.checks.find(check => check.id === "markdown-links");
    expect(links?.status).toBe("fail");
    expect(links?.evidence.some(item => item.includes("escapes repository"))).toBe(true);
    expect(links?.evidence.some(item => item.includes("example.test"))).toBe(false);
  });

  it("does not follow a Markdown target symlink outside the repository", async () => {
    const outsidePath = path.join(path.dirname(repositoryPath), `${path.basename(repositoryPath)}-outside.md`);
    await writeFile(outsidePath, "private content\n");
    try {
      await symlink(outsidePath, path.join(repositoryPath, "outside.md"), "file");
    } catch (error) {
      await rm(outsidePath, { force: true });
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    await writeFile(path.join(repositoryPath, "README.md"), "[outside](outside.md)\n");
    try {
      const report = await analyzeRepository(repositoryPath);
      const links = report.checks.find(check => check.id === "markdown-links");
      expect(links?.status).toBe("fail");
      expect(links?.evidence).toContain("README.md:1 unsafe symlink target");
    } finally { await rm(outsidePath, { force: true }); }
  });

  it("handles anchors, URL-encoded paths, reference links, and generated-site root URLs", async () => {
    await mkdir(path.join(repositoryPath, "docs", "assets"), { recursive: true });
    await writeFile(path.join(repositoryPath, "docs", "assets", "my guide.md"), "# Guide\n");
    await writeFile(path.join(repositoryPath, "docs", "assets", "guide(1).md"), "# Guide with parentheses\n");
    await writeFile(path.join(repositoryPath, "docs", "server-options.md"), "# Server options\n");
    await writeFile(path.join(repositoryPath, "docs", "guide.md"), [
      "[anchor](#part)",
      "[encoded](assets/my%20guide.md#part)",
      "[generated route](./server-options)",
      "[generated HTML route](assets/my%20guide.html#top)",
      "[parentheses](assets/guide(1).md)",
      "[reference][guide]",
      "[collapsed][]",
      "[root route](/team)",
      "[encoded root route](%2Fteam)",
      "Footnote reference[^note].",
      "`[inline code](missing-inline.md)`",
      "```md",
      "[fenced example](missing-fenced.md)",
      "```",
      "[guide]: <assets/my%20guide.md> \"Guide title\"",
      "[collapsed]: assets/my%20guide.md",
      "[^note]: Footnote text, not a file target."
    ].join("\n"));
    const report = await analyzeRepository(repositoryPath);
    const links = report.checks.find(check => check.id === "markdown-links");
    expect(links?.status).toBe("warning");
    expect(links?.message).toContain("2 site-root link(s) were not resolved");
    expect(links?.evidence).toContain("docs/guide.md:8 site-root URL not resolved locally: /team");
    expect(links?.evidence).toContain("docs/guide.md:9 site-root URL not resolved locally: /team");
    expect(links?.evidence.some(item => item.includes("missing-inline") || item.includes("missing-fenced"))).toBe(false);
    expect(report.scanCompleteness).toBe("complete");
  });

  it("reports broken reference-style links rather than silently ignoring them", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "[broken][missing]\n");
    const report = await analyzeRepository(repositoryPath);
    const links = report.checks.find(check => check.id === "markdown-links");
    expect(links?.status).toBe("fail");
    expect(links?.evidence).toContain("README.md:1 undefined Markdown reference: missing");
  });

  it("marks checks partial when a configured bounded traversal limit is reached", async () => {
    const nested = path.join(repositoryPath, "one", "two", "three", "four");
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, "sample.ts"), "const value = 1;\n");
    const report = await analyzeRepository(repositoryPath, { traversalLimits: { maxEntries: 1_000, maxDepth: 2 } });
    expect(report.scanCompleteness).toBe("partial");
    expect(report.checks.find(check => check.id === "scan-limits")?.message).toContain("maxDepth=2 in one/two/three");
    expect(report.checks.find(check => check.id === "markdown-links")?.status).toBe("warning");
    expect(report.checks.find(check => check.id === "dynamic-eval")?.status).toBe("warning");
    expect(report.checks.find(check => check.id === "oversized-source")?.status).toBe("warning");
  });

  it("keeps confirmed broken links failed while reporting that link inspection was partial", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "[missing](missing.md)\n");
    await mkdir(path.join(repositoryPath, "one", "two", "three"), { recursive: true });
    const report = await analyzeRepository(repositoryPath, { traversalLimits: { maxEntries: 1_000, maxDepth: 2 } });
    const links = report.checks.find(check => check.id === "markdown-links");
    expect(report.scanCompleteness).toBe("partial");
    expect(links?.status).toBe("fail");
    expect(links?.message).toContain("1 confirmed broken");
    expect(links?.message).toContain("Inspection was partial");
  });

  it("clamps configured traversal limits to hard safety bounds", async () => {
    expect(normalizeTraversalLimits({ maxEntries: 1_000_000, maxDepth: 1_000 })).toEqual({ maxEntries: 25_000, maxDepth: 32 });
    expect(normalizeTraversalLimits({ maxEntries: 1, maxDepth: 0 })).toEqual({ maxEntries: 100, maxDepth: 1 });
  });

  it("reports suspected credential patterns without returning the complete value", async () => {
    const secret = `github_pat_${Array.from({ length: 32 }, (_, index) => "aB3dE5fG7hJ9kL2m"[index % 16]).join("")}`;
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "config.ts"), `const token = "${secret}";\n`);
    const report = await analyzeRepository(repositoryPath);
    const finding = report.checks.find(check => check.id === "suspected-secrets");
    expect(finding?.status).toBe("warning");
    expect(finding?.message).toContain("not verified");
    expect(report.suspectedSecretCount).toBeGreaterThan(0);
    expect(report.verifiedSecretCount).toBe(0);
    expect(JSON.stringify(finding)).not.toContain(secret);
    expect(finding?.evidence[0]).toContain("value redacted");
  });

  it("detects private-key headers and real credential assignments while ignoring placeholders", async () => {
    const apiSecret = "actual_value_9d8e7f6a5b4c3d2e1f";
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "config.ts"), [
      `const api_key = "${apiSecret}";`,
      "const password = 'changeme1234567890';",
      "const client_secret = 'YOUR_CLIENT_SECRET_HERE_123456';",
      "// password = 'this-is-only-a-documentation-example-value';",
      `const key = '${"-----BEGIN PRIVATE " + "KEY-----"}';`
    ].join("\n"));
    const report = await analyzeRepository(repositoryPath);
    const finding = report.checks.find(check => check.id === "suspected-secrets");
    expect(finding?.status).toBe("warning");
    expect(finding?.evidence).toContain("src/config.ts:1 suspected Credential-like assignment; value redacted");
    expect(finding?.evidence).toContain("src/config.ts:5 suspected Private key material; value redacted");
    expect(finding?.evidence.some(item => item.includes(":2 suspected") || item.includes(":3 suspected"))).toBe(false);
    expect(JSON.stringify(report)).not.toContain(apiSecret);
  });

  it("detects supported AWS, GitHub, and Slack token patterns without returning values", async () => {
    const sequence = (length: number) => Array.from({ length }, (_, index) => "aB3dE5fG7hJ9kL2m"[index % 16]).join("");
    const secrets = [`AKIA${sequence(16).toUpperCase()}`, `ghp_${sequence(32)}`, `xoxb-${sequence(28)}`];
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "tokens.ts"), secrets.map((secret, index) => `const value${index} = "${secret}";`).join("\n"));
    const report = await analyzeRepository(repositoryPath);
    expect(report.suspectedSecretCount).toBe(3);
    const serialized = JSON.stringify(report);
    for (const secret of secrets) expect(serialized).not.toContain(secret);
  });

  it("ignores the documented AWS example access key", async () => {
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "example.ts"), 'const exampleKey = "AKIAIOSFODNN7EXAMPLE";\n');
    const report = await analyzeRepository(repositoryPath);
    expect(report.suspectedSecretCount).toBe(0);
  });

  it("compares locked npm dependencies against injected registry versions", async () => {
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ name: "fixture", dependencies: { alpha: "^1.0.0" } }));
    await writeFile(path.join(repositoryPath, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/alpha": { version: "1.0.0" } } }));
    const report = await analyzeRepository(repositoryPath, { npmLatestVersion: async () => "2.0.0" });
    const freshness = report.checks.find(check => check.id === "dependency-freshness");
    expect(freshness?.status).toBe("fail");
    expect(freshness?.evidence).toContain("alpha: locked 1.0.0, registry latest 2.0.0");
  });

  it("detects missing npm lockfiles and skips unsupported ecosystem freshness", async () => {
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ dependencies: { alpha: "^1.0.0" } }));
    let report = await analyzeRepository(repositoryPath, { npmLatestVersion: async () => "1.0.0" });
    expect(report.checks.find(check => check.id === "dependency-lockfile")?.status).toBe("fail");
    expect(report.checks.find(check => check.id === "dependency-freshness")?.status).toBe("skipped");
    await rm(path.join(repositoryPath, "package.json"));
    await writeFile(path.join(repositoryPath, "requirements.txt"), "requests==2.0.0\n");
    report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "manifest")?.status).toBe("pass");
    expect(report.checks.find(check => check.id === "dependency-freshness")?.status).toBe("skipped");
  });

  it.each([
    ["JavaScript", "package.json", JSON.stringify({ name: "fixture", dependencies: {} })],
    ["TypeScript", "tsconfig.json", "{}"],
    ["Python", "pyproject.toml", "[project]\nname='fixture'\n"],
    ["Rust", "Cargo.toml", "[package]\nname='fixture'\nversion='0.1.0'\n"],
    ["Java", "pom.xml", "<project></project>"],
    ["Go", "go.mod", "module fixture\n"]
  ])("recognizes %s configuration without executing it", async (_ecosystem, file, contents) => {
    await writeFile(path.join(repositoryPath, file), contents);
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "manifest")?.status).toBe("pass");
    expect(report.checks.find(check => check.id === "dependency-freshness")?.status).toBe("skipped");
  });

  it("treats an empty repository as having no applicable project manifest", async () => {
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "manifest")?.status).toBe("skipped");
    expect(report.checks.find(check => check.id === "dependency-lockfile")?.status).toBe("skipped");
    expect(report.checks.find(check => check.id === "dependency-freshness")?.status).toBe("skipped");
  });

  it("recognizes a JavaScript monorepo root without resolving workspace packages", async () => {
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ name: "workspace", private: true, workspaces: ["packages/*"] }));
    await mkdir(path.join(repositoryPath, "packages", "one"), { recursive: true });
    await writeFile(path.join(repositoryPath, "packages", "one", "package.json"), JSON.stringify({ name: "one", dependencies: { alpha: "^1.0.0" } }));
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "manifest")?.status).toBe("pass");
    expect(report.checks.find(check => check.id === "dependency-freshness")?.status).toBe("skipped");
    expect(report.checks.find(check => check.id === "dependency-freshness")?.message).toContain("no supported npm dependency lockfile");
  });

  it.each(["pnpm-lock.yaml", "yarn.lock"])("marks unsupported %s lockfile formats skipped", async lockfile => {
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ dependencies: { alpha: "^1.0.0" } }));
    await writeFile(path.join(repositoryPath, lockfile), "# lockfile fixture\n");
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "dependency-lockfile")?.status).toBe("skipped");
    expect(report.checks.find(check => check.id === "dependency-lockfile")?.message).toContain("does not parse that lockfile format");
    expect(report.checks.find(check => check.id === "dependency-freshness")?.status).toBe("skipped");
  });

  it("fails npm lockfile readiness when a declared dependency has no resolved entry", async () => {
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ dependencies: { alpha: "^1.0.0", beta: "^1.0.0" } }));
    await writeFile(path.join(repositoryPath, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/alpha": { version: "1.0.0" } } }));
    const report = await analyzeRepository(repositoryPath);
    const lock = report.checks.find(check => check.id === "dependency-lockfile");
    expect(lock?.status).toBe("fail");
    expect(lock?.evidence).toContain("beta: no direct lock entry");
  });

  it("does not pass dependency freshness when there are more than 100 dependencies", async () => {
    const dependencies = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`pkg-${index}`, "^1.0.0"]));
    const packages = Object.fromEntries(Object.keys(dependencies).map(name => [`node_modules/${name}`, { version: "1.0.0" }]));
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ dependencies }));
    await writeFile(path.join(repositoryPath, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } }));
    const report = await analyzeRepository(repositoryPath, { npmLatestVersion: async () => "1.0.0" });
    const freshness = report.checks.find(check => check.id === "dependency-freshness");
    expect(freshness?.status).toBe("warning");
    expect(freshness?.message).toContain("first 100 of 101");
  });

  it("warns when npm registry version evidence is unavailable", async () => {
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ dependencies: { alpha: "^1.0.0" } }));
    await writeFile(path.join(repositoryPath, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/alpha": { version: "1.0.0" } } }));
    const report = await analyzeRepository(repositoryPath, { npmLatestVersion: async () => undefined });
    const freshness = report.checks.find(check => check.id === "dependency-freshness");
    expect(freshness?.status).toBe("warning");
    expect(freshness?.message).toContain("Could not compare");
  });

  it("detects coverage artifacts without claiming measured coverage", async () => {
    await mkdir(path.join(repositoryPath, "coverage"), { recursive: true });
    await writeFile(path.join(repositoryPath, "coverage", "lcov.info"), "TN:\n");
    const report = await analyzeRepository(repositoryPath);
    const coverage = report.checks.find(check => check.id === "coverage-readiness");
    expect(coverage?.status).toBe("pass");
    expect(coverage?.message).toContain("does not establish current measured coverage");
  });

  it("detects Dependabot, workflow evidence, and JavaScript dynamic evaluation", async () => {
    await mkdir(path.join(repositoryPath, ".github", "workflows"), { recursive: true });
    await writeFile(path.join(repositoryPath, ".github", "dependabot.yml"), "version: 2\n");
    await writeFile(path.join(repositoryPath, ".github", "workflows", "ci.yml"), "name: CI\n");
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "app.ts"), "eval(input);\n");
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "dependabot")?.status).toBe("pass");
    expect(report.checks.find(check => check.id === "ci")?.evidence).toContain(".github/workflows/ci.yml");
    expect(report.checks.find(check => check.id === "dynamic-eval")?.status).toBe("warning");
  });

  it("ignores eval text inside comments, strings, and regex fixtures", async () => {
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "fixture.test.ts"), [
      "// eval(commentInput);",
      "/* eval(blockCommentInput); */",
      "const sample = 'eval(stringInput)';",
      "const another = \"eval(alsoString)\";",
      "const pattern = /eval\\(regexInput\\)/;",
      "const fixture = `source says eval(templateText)`;",
      "const fixtureSource = 'eval(fixtureInput);'; // fixture text only",
      "object.eval(memberCall);"
    ].join("\n"));
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "dynamic-eval")?.status).toBe("pass");
  });

  it("detects executable eval in a template interpolation", async () => {
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "template.ts"), "const result = `value: ${eval(input)}`;\n");
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "dynamic-eval")?.evidence).toContain("src/template.ts:1 contains a direct dynamic evaluation call");
  });

  it("reports oversized source files as a size observation rather than a quality verdict", async () => {
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "large.ts"), "x".repeat(100_001));
    const report = await analyzeRepository(repositoryPath);
    const finding = report.checks.find(check => check.id === "oversized-source");
    expect(finding?.status).toBe("warning");
    expect(finding?.whyItMatters).toContain("does not establish code quality");
  });

  it("reports when secret scanning is limited by the per-file text cap", async () => {
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "large.ts"), "x".repeat(1_000_001));
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "suspected-secrets")?.status).toBe("warning");
    expect(report.checks.find(check => check.id === "scan-limits")?.status).toBe("warning");
  });

  it("emits coverage schema version 4 and marks affected checks partial for confirmed exclusions", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "# Project\n\nA short project description.\n");
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ dependencies: { alpha: "^1.0.0" } }));
    await writeFile(path.join(repositoryPath, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/alpha": { version: "1.0.0" } } }));
    const full = await analyzeRepository(repositoryPath, { npmLatestVersion: async () => "1.0.0" });
    expect(full.schemaVersion).toBe(4);
    expect(full.analysisMode).toBe("full");
    expect(full.coverage).toMatchObject({ inventoryComplete: true, filesInventoried: 3, filesRetrieved: 3, filesContentInspected: expect.any(Number), bytesInventoried: expect.any(Number) });
    expect(full.scanCompleteness).toBe("complete");

    const affectedCheckIds = affectedChecksForExcludedPaths(["README.md", "src/index.ts"]);
    const partial = await analyzeRepository(repositoryPath, { npmLatestVersion: async () => "1.0.0", selectiveScan: {
      commitSha: "a".repeat(40), userConfirmed: true,
      exclusions: [{ path: "README.md", kind: "file", excludedFileCount: 1, excludedDirectoryCount: 0 }, { path: "src/index.ts", kind: "file", excludedFileCount: 1, excludedDirectoryCount: 0 }],
      excludedFileCount: 2, excludedDirectoryCount: 0, uninspectedSymlinkCount: 0, affectedCheckIds, limitations: []
    } });
    expect(partial.schemaVersion).toBe(4);
    expect(partial.analysisMode).toBe("selective");
    expect(partial.scanCompleteness).toBe("partial");
    expect(partial.selectiveScan?.commitSha).toBe("a".repeat(40));
    expect(partial.checks.find(check => check.id === "readme")?.status).toBe("warning");
    expect(partial.checks.find(check => check.id === "manifest")?.status).toBe("pass");
    expect(partial.checks.find(check => check.id === "license")?.status).toBe("fail");
    expect(partial.checks.find(check => check.id === "scan-exclusions")?.status).toBe("warning");
    expect(partial.checks.find(check => check.id === "scan-exclusions")?.evidence).toContain("README.md (file; 1 file(s), 0 directory(s))");
  });

  it("records configured skipped directories, symlinks, oversized text and metadata-only binary files", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "# Coverage\n\nA report coverage fixture for this scanner.\n");
    await writeFile(path.join(repositoryPath, "large.ts"), "x".repeat(1_000_001));
    await writeFile(path.join(repositoryPath, "asset.bin"), Buffer.from([0, 1, 2, 3, 255]));
    for (const directory of ["node_modules", "dist", "build", "vendor", ".git"]) {
      await mkdir(path.join(repositoryPath, directory, "nested"), { recursive: true });
      await writeFile(path.join(repositoryPath, directory, "nested", "ignored.js"), "eval('ignored')");
    }
    let symlinkCreated = true;
    try { await symlink(path.join(repositoryPath, "README.md"), path.join(repositoryPath, "readme-link")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM" || (error as NodeJS.ErrnoException).code === "EACCES") symlinkCreated = false; else throw error; }
    const report = await analyzeRepository(repositoryPath);
    expect(report.scanCompleteness).toBe("partial");
    expect(report.coverage.filesSkippedByReason).toMatchObject({ "individual-text-size-limit": 1, "ignored-directory-file-count-unknown": null });
    if (symlinkCreated) expect(report.coverage.filesSkippedByReason.symlink).toBe(1);
    expect(report.coverage.limitations).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: "configured-directory-exclusion", count: 4, samplePaths: expect.arrayContaining(["node_modules", "dist", "build", "vendor"]) }),
      expect.objectContaining({ reason: "git-metadata-excluded", samplePaths: [".git"] }),
      expect.objectContaining({ reason: "individual-text-size-limit", count: 1, samplePaths: ["large.ts"] })
    ]));
    if (symlinkCreated) expect(report.coverage.limitations).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "symlink-not-followed", samplePaths: ["readme-link"] })]));
    expect(report.coverage.filesMetadataOnly).toBeGreaterThan(0);
    expect(report.coverage.filesContentInspected).toBeLessThan(report.coverage.filesInventoried!);
    expect(report.coverage.filesSkippedByReason["unsupported-binary-format"]).toBe(1);
    expect(report.coverage.limitations.find(item => item.reason === "unsupported-binary-format")?.bytes).toBe(5);
  });

  it("reports selective inventory and retrieval coverage separately", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "# Coverage\n\nA report coverage fixture for this scanner.\n");
    const report = await analyzeRepository(repositoryPath, { coverageInput: { inventoryComplete: true, filesInventoried: 2, bytesInventoried: 120, filesRetrieved: 1, bytesRetrieved: 100, filesSkippedByReason: { "user-confirmed-exclusion": 1 }, limitations: [{ reason: "user-confirmed-exclusion", count: 1, unit: "file", bytes: 20, samplePaths: ["large.bin"], affectedCheckIds: ["suspected-secrets"] }] }, selectiveScan: { commitSha: "a".repeat(40), userConfirmed: true, exclusions: [{ path: "large.bin", kind: "file", excludedFileCount: 1, excludedDirectoryCount: 0 }], excludedFileCount: 1, excludedDirectoryCount: 0, uninspectedSymlinkCount: 0, affectedCheckIds: ["suspected-secrets"], limitations: [] } });
    expect(report.coverage).toMatchObject({ filesInventoried: 2, filesRetrieved: 1, bytesInventoried: 120, bytesRetrieved: 100, filesSkippedByReason: { "user-confirmed-exclusion": 1 } });
    expect(report.coverage.limitations[0].samplePaths).toEqual(["large.bin"]);
  });

  it("records aggregate text-size and bounded secret-evidence limitations", async () => {
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    for (let index = 0; index < 33; index++) await writeFile(path.join(repositoryPath, "src", `file-${String(index).padStart(2, "0")}.ts`), "x".repeat(1_000_000));
    await writeFile(path.join(repositoryPath, "src", "a-credentials.ts"), Array.from({ length: 105 }, (_, index) => `const API_KEY = "realistic_secret_value_${index}_abcdefgh";`).join("\n"));
    const report = await analyzeRepository(repositoryPath);
    expect(report.coverage.filesSkippedByReason["aggregate-text-size-limit"]).toBeGreaterThan(0);
    expect(report.coverage.limitations).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: "aggregate-text-size-limit", unit: "file" }),
      expect.objectContaining({ reason: "evidence-cap", count: null, samplePaths: expect.arrayContaining(["src/a-credentials.ts"]) })
    ]));
    expect(report.scanCompleteness).toBe("partial");
  });

  it("counts Markdown evidence omitted by the smaller root-relative evidence cap", async () => {
    const links = Array.from({ length: 25 }, (_, index) => `- [item ${index}](/generated/item-${index}.html)`).join("\n");
    await writeFile(path.join(repositoryPath, "README.md"), `# Links\n\n${links}\n`);
    const report = await analyzeRepository(repositoryPath);
    expect(report.checks.find(check => check.id === "markdown-links")?.evidence).toHaveLength(20);
    expect(report.coverage.limitations).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "evidence-cap", count: 5, affectedCheckIds: ["markdown-links"] })]));
  });

  it("records a file that disappears or becomes unreadable after traversal with unknown bytes", async () => {
    await writeFile(path.join(repositoryPath, "README.md"), "# File race\n\nA readable README for this test.\n");
    await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ dependencies: { alpha: "^1.0.0" } }));
    await writeFile(path.join(repositoryPath, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/alpha": { version: "1.0.0" } } }));
    await mkdir(path.join(repositoryPath, "src"), { recursive: true });
    await writeFile(path.join(repositoryPath, "src", "gone.ts"), "export const gone = true;\n");
    await writeFile(path.join(repositoryPath, "src", "blocked.ts"), "export const blocked = true;\n");
    let altered = false;
    const report = await analyzeRepository(repositoryPath, { npmLatestVersion: async () => {
      if (!altered) {
        altered = true;
        await rm(path.join(repositoryPath, "src", "gone.ts"), { force: true });
        await rm(path.join(repositoryPath, "src", "blocked.ts"), { force: true });
        await mkdir(path.join(repositoryPath, "src", "blocked.ts"));
      }
      return "1.0.0";
    } });
    expect(report.coverage.filesSkippedByReason["file-unreadable-or-disappeared"]).toBe(2);
    expect(report.coverage.limitations).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "file-unreadable-or-disappeared", count: 2, bytes: null, samplePaths: expect.arrayContaining(["src/gone.ts", "src/blocked.ts"]) })]));
    expect(report.scanCompleteness).toBe("partial");
    expect(report.checks.find(check => check.id === "dynamic-eval")?.status).toBe("warning");
  });

  it("reports unknown binary bytes as null when the inventory cannot establish a size", async () => {
    await writeFile(path.join(repositoryPath, "weights.gguf"), Buffer.from([1, 2, 3]));
    const report = await analyzeRepository(repositoryPath, { coverageInput: { inventoryComplete: true, filesInventoried: 1, bytesInventoried: null, filesRetrieved: 1, bytesRetrieved: null, fileSizesByPath: { "weights.gguf": null } } });
    expect(report.coverage.bytesInventoried).toBeNull();
    expect(report.coverage.limitations).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "unsupported-binary-format", count: 1, bytes: null })]));
  });
});
