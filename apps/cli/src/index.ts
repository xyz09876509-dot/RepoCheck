#!/usr/bin/env node

import { analyzeRepository, compareReports, evaluateSeverityThreshold, formatSkippedFileReasons } from "@repocheck/core";
import type { CheckCategory, CheckSeverity } from "@repocheck/core";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseCliArgs } from "./args.js";
import { exportHtmlReport } from "./export.js";

const VERSION = "0.1.0";
const terminalSafe = (value: string): string => value.replace(/[\u001B\u009B]/g, "").replace(/[\u0000-\u001F\u007F]/g, " ");

function showHelp(): void {
  console.log(`
RepoCheck v${VERSION}

Analyze your software repository health.

Usage:
  repocheck [path] [options]

Options:
  --json       Output results as JSON
  --severity   Filter text output by critical, recommended, or optional
  --category   Filter text output by project, documentation, dependencies,
               secrets, code-quality, testing, or security
  --html       Write a standalone HTML report to the selected file
  --compare    Compare the current scan to a previous RepoCheck JSON report
  --fail-on-severity  Fail on non-passing checks at this severity or higher
  --repository-url    Add the repository URL to an HTML report
  --help, -h   Show help
  --version    Show version

Examples:
  repocheck .
  repocheck ./my-project
  repocheck . --json
  repocheck . --html report.html
  repocheck . --compare previous.json --fail-on-severity recommended
`);
}

function showReport(report: Awaited<ReturnType<typeof analyzeRepository>>, filters: { severity?: CheckSeverity; category?: CheckCategory }): void {
  console.log("\n================================");
  console.log("       RepoCheck Report");
  console.log("================================\n");

  console.log(`Repository: ${terminalSafe(report.repositoryPath)}`);
  console.log(`Health Score: ${report.score}/100\n`);
  console.log(`Scan completeness: ${report.scanCompleteness}`);
  if (report.scanCompleteness === "partial") console.log("Review scan-limit warnings before treating this score as comprehensive.");
  console.log(`Coverage: ${report.coverage.filesInventoried ?? "unknown"} inventoried, ${report.coverage.filesRetrieved ?? "unknown"} retrieved, ${report.coverage.filesContentInspected ?? "unknown"} content-inspected, ${report.coverage.filesMetadataOnly ?? "unknown"} metadata-only`);
  console.log(`Coverage bytes: ${report.coverage.bytesInventoried ?? "unknown"} inventoried, ${report.coverage.bytesRetrieved ?? "unknown"} retrieved, ${report.coverage.bytesContentInspected ?? "unknown"} content-inspected`);
  for (const reason of formatSkippedFileReasons(report.coverage.filesSkippedByReason)) console.log(`Coverage skip reason: ${terminalSafe(reason)}`);
  for (const limitation of report.coverage.limitations) console.log(`Coverage limitation: ${terminalSafe(limitation.reason)} (${limitation.count ?? "unknown"} ${limitation.unit}(s); ${limitation.bytes ?? "unknown"} bytes; samples: ${limitation.samplePaths.map(terminalSafe).join(", ") || "none"})`);
  console.log(`Open-source readiness: ${report.openSourceReadiness}/100`);
  console.log(`Critical issues: ${report.criticalIssues}`);
  console.log(`Recommended improvements: ${report.recommendedImprovements}`);
  console.log(`Optional improvements: ${report.optionalImprovements}`);
  console.log(`Suspected secret patterns: ${report.suspectedSecretCount} (verified: ${report.verifiedSecretCount})`);
  console.log(`Scoring: ${report.scoring.explanation}\n`);

  console.log("--------------------------------");

  const displayedChecks = report.checks.filter(check => (!filters.severity || check.severity === filters.severity) && (!filters.category || check.category === filters.category));
  for (const check of displayedChecks) {
    const symbol =
      check.status === "pass" ? "PASS" :
      check.status === "warning" ? "WARN" :
      check.status === "skipped" ? "SKIP" : "FAIL";

    console.log(`[${symbol}] [${check.severity.toUpperCase()}] [${check.category}] ${terminalSafe(check.name)}`);
    console.log(`       Explanation: ${terminalSafe(check.message)}`);
    console.log(`       Why it matters: ${terminalSafe(check.whyItMatters)}`);
    console.log(`       Recommendation: ${terminalSafe(check.recommendation)}`);
    if (check.evidence.length) console.log(`       Evidence: ${check.evidence.map(terminalSafe).join("; ")}`);
    console.log(`       Score: ${terminalSafe(check.scoreExplanation)}`);

    console.log("");
  }

  console.log("--------------------------------");
  console.log(`Total checks: ${report.totalChecks}`);
  console.log(`Passed:       ${report.passed}`);
  console.log(`Warnings:     ${report.warnings}`);
  console.log(`Failed:       ${report.failed}`);
  console.log(`Skipped:      ${report.skipped}`);
  console.log("--------------------------------\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const parsed = parseCliArgs(args);
  if (!parsed.ok) {
    console.error(`Error: ${parsed.error}`);
    process.exitCode = 2;
    return;
  }
  const options = parsed.options;
  if (options.help) {
    showHelp();
    return;
  }
  if (options.version) {
    console.log(`RepoCheck v${VERSION}`);
    return;
  }
  try {
    const report = await analyzeRepository(options.repositoryPath);
    if (options.htmlPath) {
      await exportHtmlReport(options.htmlPath, report, { repositoryName: path.basename(path.resolve(options.repositoryPath)), repositoryUrl: options.repositoryUrl });
      if (!options.json) console.log(`HTML report written to ${terminalSafe(path.resolve(options.htmlPath))}`);
    }
    let comparison;
    if (options.comparePath) {
      let previous: unknown;
      try { previous = JSON.parse((await readFile(options.comparePath, "utf8")).replace(/^\uFEFF/, "")); }
      catch { previous = undefined; }
      comparison = compareReports(previous, report);
    }
    if (options.json) {
      console.log(JSON.stringify(comparison ? { report, comparison } : report, null, 2));
    } else {
      showReport(report, { severity: options.severity, category: options.category });
      if (comparison) {
        console.log(`Comparison: ${comparison.previousScore ?? "unavailable"} → ${comparison.currentScore ?? "unavailable"} (${comparison.scoreDifference === null ? "n/a" : comparison.scoreDifference > 0 ? `+${comparison.scoreDifference}` : comparison.scoreDifference})`);
        for (const warning of comparison.warnings) console.log(`Comparison note: ${terminalSafe(warning)}`);
        console.log(`New findings: ${comparison.newlyIntroduced.length}; resolved: ${comparison.resolved.length}; severity changes: ${comparison.severityChanged.length}`);
      }
    }
    const threshold = evaluateSeverityThreshold(report, options.failOnSeverity);
    if (!threshold.valid) throw new Error(threshold.message);
    if (threshold.shouldFail) process.exitCode = 1;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    if (options.json) {
      console.log(JSON.stringify({
        error: message
      }, null, 2));
    } else {
      console.error(`\nRepoCheck error: ${terminalSafe(message)}\n`);
    }

    process.exitCode = 2;
  }
}

main();
