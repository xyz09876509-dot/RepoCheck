import type { CheckCategory, CheckSeverity } from "@repocheck/core";
import type { SeverityThreshold } from "@repocheck/core";

const severityValues: CheckSeverity[] = ["critical", "recommended", "optional"];
const categoryValues: CheckCategory[] = ["project", "documentation", "dependencies", "secrets", "code-quality", "testing", "security"];
const thresholdValues: SeverityThreshold[] = ["none", ...severityValues];

export interface CliOptions {
  repositoryPath: string;
  help: boolean;
  version: boolean;
  json: boolean;
  severity?: CheckSeverity;
  category?: CheckCategory;
  htmlPath?: string;
  repositoryUrl?: string;
  comparePath?: string;
  failOnSeverity: SeverityThreshold;
}
export type CliParseResult = { ok: true; options: CliOptions } | { ok: false; error: string };

export function parseCliArgs(args: readonly string[]): CliParseResult {
  const options: CliOptions = { repositoryPath: ".", help: args.includes("--help") || args.includes("-h"), version: args.includes("--version"), json: args.includes("--json"), failOnSeverity: "none" };
  if (options.help || options.version) return { ok: true, options };
  const positional: string[] = [];
  const valueOptions = new Set(["--severity", "--category", "--html", "--repository-url", "--compare", "--fail-on-severity"]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") continue;
    if (valueOptions.has(arg)) {
      const value = args[++index];
      if (!value || value.startsWith("--")) return { ok: false, error: `${arg} requires a value.` };
      if (arg === "--severity") {
        if (!severityValues.includes(value as CheckSeverity)) return { ok: false, error: "--severity must be critical, recommended, or optional." };
        options.severity = value as CheckSeverity;
      } else if (arg === "--category") {
        if (!categoryValues.includes(value as CheckCategory)) return { ok: false, error: "--category must name a supported finding category." };
        options.category = value as CheckCategory;
      } else if (arg === "--html") options.htmlPath = value;
      else if (arg === "--repository-url") {
        try { if (new URL(value).protocol !== "https:") throw new Error(); } catch { return { ok: false, error: "--repository-url must be a valid HTTPS URL." }; }
        options.repositoryUrl = value;
      }
      else if (arg === "--compare") options.comparePath = value;
      else {
        if (!thresholdValues.includes(value as SeverityThreshold)) return { ok: false, error: "--fail-on-severity must be none, critical, recommended, or optional." };
        options.failOnSeverity = value as SeverityThreshold;
      }
      continue;
    }
    if (arg.startsWith("-")) return { ok: false, error: `Unknown option: ${arg}` };
    positional.push(arg);
  }
  if (positional.length > 1) return { ok: false, error: "Only one repository path is supported." };
  if (positional.length) options.repositoryPath = positional[0];
  if (options.comparePath && options.repositoryPath === options.comparePath) return { ok: false, error: "The current repository path and previous report path must be different." };
  return { ok: true, options };
}
