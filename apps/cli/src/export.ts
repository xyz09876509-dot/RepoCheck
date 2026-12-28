import { writeFile } from "node:fs/promises";
import { createHtmlReport, type HtmlReportOptions } from "@repocheck/core";

export async function exportHtmlReport(filePath: string, report: unknown, options: HtmlReportOptions = {}): Promise<void> {
  if (!filePath.trim()) throw new TypeError("An HTML output path is required.");
  const html = createHtmlReport(report, options);
  await writeFile(filePath, html, { encoding: "utf8", flag: "w" });
}
