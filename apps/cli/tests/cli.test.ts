import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseCliArgs } from "../src/args.js";
import { exportHtmlReport } from "../src/export.js";
import { formatSkippedFileReasons } from "@repocheck/core";

describe("CLI argument validation", () => {
  it("preserves the existing path, help, version, and JSON options", () => {
    expect(parseCliArgs([".", "--json"])).toMatchObject({ ok: true, options: { repositoryPath: ".", json: true } });
    expect(parseCliArgs(["--help"]).ok).toBe(true);
    expect(parseCliArgs(["--version"]).ok).toBe(true);
  });
  it("accepts HTML, comparison, filtering, URL, and threshold options", () => {
    expect(parseCliArgs(["sample", "--html", "out.html", "--compare", "old.json", "--category", "testing", "--severity", "critical", "--repository-url", "https://github.com/a/b", "--fail-on-severity", "recommended"])).toMatchObject({ ok: true, options: { repositoryPath: "sample", htmlPath: "out.html", comparePath: "old.json", category: "testing", severity: "critical", failOnSeverity: "recommended" } });
  });
  it.each([["--html"], ["--severity", "urgent"], ["--category", "unknown"], ["--fail-on-severity", "high"], ["--unknown"], ["one", "two"]])("rejects malformed options %s", (...args) => {
    expect(parseCliArgs(args).ok).toBe(false);
  });
  it("rejects a non-HTTPS report URL", () => { expect(parseCliArgs([".", "--repository-url", "javascript:alert(1)"]).ok).toBe(false); });
});

describe("CLI coverage reasons", () => {
  it("uses the shared coverage reason labels and distinguishes metadata-only from limit failures", () => {
    expect(formatSkippedFileReasons({ "unsupported-binary-format": 2, "aggregate-text-size-limit": 1, "file-unreadable-or-disappeared": null })).toEqual([
      "Metadata-only: unsupported binary format: 2 file(s)",
      "Skipped: aggregate text-size limit: 1 file(s)",
      "Skipped: file unreadable or disappeared: unknown count"
    ]);
  });
});

describe("HTML report export", () => {
  let directory: string;
  afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });
  it("writes a standalone HTML report to the requested file", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "repocheck-html-test-"));
    const file = path.join(directory, "report.html");
    await exportHtmlReport(file, { score: 81, openSourceReadiness: 90, repository: "demo", checks: [] }, { scanDate: "2026-01-01T00:00:00Z" });
    const html = await readFile(file, "utf8");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("demo");
    expect(html).toContain("2026-01-01");
    expect(html).toContain("Repository URL not provided");
    expect(html).not.toContain("<script");
  });

  it("keeps the reusable workflow on a no-lifecycle-script install and creates downloadable artifacts", async () => {
    const workflowPath = path.resolve(process.cwd(), "../../.github/workflows/repocheck-reusable.yml");
    const workflow = await readFile(workflowPath, "utf8");
    expect(workflow).toContain("npm ci --ignore-scripts");
    expect(workflow).toContain("repocheck-report.json");
    expect(workflow).toContain("repocheck-report.html");
    expect(workflow).toContain("fail_on_severity");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1");
    expect(workflow).toContain("actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce");
  });
});
