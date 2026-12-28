import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const repositoryUrl = "https://github.com/example/project";

function inventorySummary() {
  return {
    inventorySchemaVersion: 2,
    repository: "example/project",
    commitSha: "a".repeat(40),
    complete: true,
    recursiveTreeTruncated: false,
    githubRequests: 2,
    entriesInspected: 4,
    fileCount: 3,
    blobCount: 3,
    trackedBytes: 2_100_000,
    symlinkCount: 0,
    submoduleCount: 0,
    largestFiles: [{ path: "assets/weights.gguf", sizeBytes: 2_000_000, suggestions: [] }],
    largestDirectories: [{ path: "assets", fileCount: 1, sizeBytes: 2_000_000, suggestions: [] }],
    suggestionsAreHeuristic: true
  };
}

function snapshotPage(entries: unknown[], cursor: string | null = null) {
  return {
    inventorySchemaVersion: 3,
    sourceInventorySchemaVersion: 2,
    snapshotId: "S".repeat(22),
    repository: "example/project",
    commitSha: "a".repeat(40),
    inventoryComplete: true,
    lowerBound: false,
    lowerBoundTotals: { files: 3, trackedBytes: 2_100_000 },
    exclusionEligible: true,
    pageSize: 50,
    entries,
    nextCursor: cursor,
    createdAt: Date.now(),
    expiresAt: Date.now() + 300_000
  };
}

function blob(path: string, classification: string, confidence: string) {
  return {
    path,
    type: "blob",
    mode: "100644",
    sha: "b".repeat(40),
    size: 128,
    classification,
    classificationMethod: "extension",
    classificationConfidence: confidence,
    contentInspectionStatus: "metadata-only",
    gitLfsPointerStatus: "not-checked"
  };
}

async function expectNoAxeViolations(page: import("@playwright/test").Page) {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const violations = results.violations.map(violation => ({
    id: violation.id,
    impact: violation.impact,
    help: violation.help,
    nodes: violation.nodes.map(node => ({ target: node.target, summary: node.failureSummary?.match(/Element has insufficient color contrast[^\n]*/)?.[0] ?? node.failureSummary }))
  }));
  expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
}

test("dashboard loads and repository controls are usable", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/RepoCheck/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByLabel("Repository location")).toBeEditable();
  await expect(page.getByRole("button", { name: "Preview inventory" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Analyze/ })).toBeVisible();
});

test("landing redesign keeps scan actions visible and adapts feature cards to the viewport", async ({ page }) => {
  await page.goto("/");
  const input = page.getByLabel("Repository location");
  await input.fill(repositoryUrl);
  await expect(page.getByRole("button", { name: "Preview inventory" })).toBeEnabled();
  await expect(page.getByRole("button", { name: /^Analyze/ })).toBeEnabled();
  await expect(page.getByRole("heading", { name: "A clearer picture of your repository." })).toBeVisible();
  const cards = page.locator(".feature-card");
  await expect(cards).toHaveCount(4);
  await expect(cards.first()).toBeVisible();
  const columnCount = await page.locator(".feature-grid").evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length);
  const expectedColumns = page.viewportSize()!.width <= 700 ? 1 : page.viewportSize()!.width <= 980 ? 2 : 4;
  expect(columnCount).toBe(expectedColumns);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test("invalid repository URL shows an accessible error without an API request", async ({ page }) => {
  let apiRequests = 0;
  await page.route("**/api/**", async route => {
    apiRequests++;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "unexpected API request" }) });
  });
  await page.goto("/");
  await page.getByLabel("Repository location").fill("https://example.com/project");
  await page.getByRole("button", { name: /^Analyze/ }).click();
  await expect(page.getByRole("alert")).toContainText("public GitHub URL");
  expect(apiRequests).toBe(0);
});

test("inventory explorer loads pages, searches loaded paths, filters, and expands metadata", async ({ page }) => {
  await page.route("**/api/inventory", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(inventorySummary()) }));
  await page.route("**/api/inventory/snapshots", async route => {
    const request = route.request().postDataJSON();
    const isFiltered = request.filters.categories.includes("source-code");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(snapshotPage(isFiltered ? [blob("src/main.ts", "source-code", "high")] : [blob("assets/weights.gguf", "ai-model", "medium")], isFiltered ? null : "page-2"))
    });
  });
  await page.route("**/api/inventory/snapshots/page", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(snapshotPage([blob("src/main.ts", "source-code", "high")]))
  }));

  await page.goto("/");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByRole("button", { name: "Preview inventory" }).click();
  await expect(page.getByText("Complete metadata inventory")).toBeVisible();
  await page.getByRole("button", { name: "Open inventory explorer" }).click();
  await expect(page.getByText("Pinned commit")).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Search loaded paths" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Category filter" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Confidence filter" })).toBeVisible();
  await expect(page.getByText("assets/weights.gguf").last()).toBeVisible();

  await page.getByRole("button", { name: "Load next page" }).click();
  await expect(page.getByText("src/main.ts")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search loaded paths" }).fill("weights");
  await expect(page.getByText("assets/weights.gguf").last()).toBeVisible();
  await expect(page.getByText("src/main.ts")).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search loaded paths" }).fill("");

  await page.getByRole("combobox", { name: "Category filter" }).selectOption("source-code");
  await page.getByRole("combobox", { name: "Confidence filter" }).selectOption("high");
  await page.getByRole("button", { name: "Apply classification filters" }).click();
  await expect(page.getByText("src/main.ts")).toBeVisible();
  await page.getByText("Evidence and Git metadata").click();
  await expect(page.getByText("Metadata only; file contents were not inspected.")).toBeVisible();
  await expect(page.getByText("Not checked; no blob content was downloaded.")).toBeVisible();
});

test("long paths do not create horizontal page overflow", async ({ page }) => {
  const longName = `assets/${"long-file-name-".repeat(16)}weights.gguf`;
  await page.route("**/api/inventory", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...inventorySummary(), repository: `example/${"project-name-".repeat(7)}repository`, largestFiles: [{ path: longName, sizeBytes: 128, suggestions: [] }] }) }));
  await page.route("**/api/inventory/snapshots", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotPage([blob(longName, "ai-model", "medium")])) }));
  await page.goto("/");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByRole("button", { name: "Preview inventory" }).click();
  await page.getByRole("button", { name: "Open inventory explorer" }).click();
  await expect(page.getByText(longName).last()).toBeVisible();
  const trustLine = await page.locator(".trust-line").boundingBox();
  const inventoryPanel = await page.locator(".inventory-panel").boundingBox();
  expect(trustLine).not.toBeNull();
  expect(inventoryPanel).not.toBeNull();
  expect(trustLine!.y + trustLine!.height).toBeLessThanOrEqual(inventoryPanel!.y);
  const widths = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(widths.document, JSON.stringify(widths)).toBeLessThanOrEqual(widths.viewport);
  expect(widths.body, JSON.stringify(widths)).toBeLessThanOrEqual(widths.viewport);
});

test("Chromium can use the local API and receives RepoCheck validation errors", async ({ request }) => {
  const response = await request.post("http://127.0.0.1:8787/api/analyze", { data: { repositoryUrl: "https://example.com/project" } });
  expect(response.status()).toBe(400);
  await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("GitHub") });
});

test("large full-scan rejection preserves inventory and continues only after explicit selective confirmation", async ({ page }) => {
  let inventoryRequests = 0;
  let analyzeRequests = 0;
  let selectiveBody: unknown;
  await page.route("**/api/inventory", route => {
    inventoryRequests++;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(inventorySummary()) });
  });
  await page.route("**/api/analyze", async route => {
    analyzeRequests++;
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (body.exclusionsConfirmed === true) selectiveBody = body;
    if (body.exclusionsConfirmed !== true) {
      await route.fulfill({ status: 413, contentType: "application/json", body: JSON.stringify({ error: "Checked-out repository files exceed the configured 237 MiB scan limit." }) });
      return;
    }
    const commitSha = String(body.commitSha);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      schemaVersion: 3,
      repository: "example/project",
      score: 72,
      checks: [],
      selectiveScan: {
        commitSha,
        userConfirmed: true,
        exclusions: [{ path: "assets/weights.gguf", kind: "file", excludedFileCount: 1, excludedDirectoryCount: 0 }],
        excludedFileCount: 1,
        excludedDirectoryCount: 0,
        uninspectedSymlinkCount: 0,
        affectedCheckIds: ["dependency-health"],
        limitations: ["Content omitted by explicit selection."]
      }
    }) });
  });
  await page.goto("/");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByRole("button", { name: "Preview inventory" }).click();
  await expect(page.getByText("Complete metadata inventory")).toBeVisible();
  await page.getByRole("button", { name: /^Analyze/ }).click();
  await expect(page.getByRole("heading", { name: "Repository exceeds the full-scan limit" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("configured 237 MiB checkout limit");
  await expect(page.getByText("Complete metadata inventory")).toBeVisible();
  const reviewInventory = page.getByRole("button", { name: "Preview inventory and choose exclusions" });
  await expect(reviewInventory).toBeVisible();
  await expect(reviewInventory).toHaveClass(/explorer-primary/);
  await reviewInventory.click();
  await expect(page.locator("#inventory-title")).toBeFocused();
  expect(inventoryRequests).toBe(1);

  const exclusion = page.getByRole("checkbox", { name: "Exclude file assets/weights.gguf" });
  await expect(exclusion).not.toBeChecked();
  await expect(page.getByText(/Estimated tracked blob bytes excluded/)).toHaveCount(0);
  await exclusion.check();
  await expect(page.getByText(/Estimated tracked blob bytes excluded/)).toContainText("do not guarantee the eventual checkout size");
  await expect(page.getByRole("button", { name: "Analyze selected scope →" })).toBeDisabled();
  await page.getByRole("checkbox", { name: /I reviewed these exact paths/ }).check();
  await page.getByRole("button", { name: "Analyze selected scope →" }).click();
  await expect(page.getByRole("heading", { name: "Selective scan scope" })).toBeVisible();
  await expect(page.getByText(/Partial scan/)).toBeVisible();
  expect(analyzeRequests).toBe(2);
  expect(selectiveBody).toEqual({ repositoryUrl, commitSha: "a".repeat(40), excludedPaths: ["assets/weights.gguf"], exclusionsConfirmed: true });
});

test("report finding names retain readable contrast on the report surface", async ({ page }) => {
  await page.route("**/api/analyze", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    schemaVersion: 2,
    repository: "example/project",
    score: 80,
    openSourceReadiness: 90,
    totalChecks: 1,
    applicableChecks: 1,
    passed: 0,
    warnings: 1,
    failed: 0,
    skipped: 0,
    criticalIssues: 0,
    recommendedImprovements: 1,
    optionalImprovements: 0,
    suspectedSecretCount: 0,
    verifiedSecretCount: 0,
    scanCompleteness: "complete",
    scoring: { weights: { critical: 5, recommended: 2, optional: 1 }, explanation: "Weighted scoring" },
    checks: [{ id: "readme", name: "README documentation", category: "documentation", severity: "critical", status: "warning", message: "README requires improvement.", recommendation: "Add setup and usage details.", whyItMatters: "Helps users understand the project.", evidence: [], scoreImpact: 5, scoreExplanation: "Critical warning." }]
  }) }));
  await page.goto("/");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByRole("button", { name: /^Analyze/ }).click();
  const findingName = page.locator(".check-title strong", { hasText: "README documentation" });
  await expect(findingName).toBeVisible();
  await expect(findingName).toHaveCSS("color", "rgb(38, 51, 74)");
});

test("duplicate blob diagnostics let users explicitly add all conflicting paths and reconfirm", async ({ page }) => {
  let analyzeRequests = 0;
  let finalBody: unknown;
  await page.route("**/api/inventory", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(inventorySummary()) }));
  await page.route("**/api/analyze", async route => {
    analyzeRequests++;
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (analyzeRequests === 1) {
      await route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "An excluded file shares a Git blob with included content. No file blobs were retrieved.", details: { kind: "duplicate-git-content", commitSha: "a".repeat(40), conflicts: [{ sha: "b".repeat(40), sizeBytes: 100, excludedPaths: ["assets/weights.gguf"], includedPaths: ["docs/weights-copy.bin", "examples/weights-copy.bin"] }] } }) });
      return;
    }
    finalBody = body;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ schemaVersion: 3, repository: "example/project", score: 80, checks: [], selectiveScan: { commitSha: "a".repeat(40), userConfirmed: true, exclusions: [], excludedFileCount: 3, excludedDirectoryCount: 0, uninspectedSymlinkCount: 0, affectedCheckIds: [], limitations: ["Explicit exclusions"] } }) });
  });
  await page.goto("/");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByRole("button", { name: "Preview inventory" }).click();
  await expect(page.getByText("Complete metadata inventory")).toBeVisible();
  await page.getByRole("checkbox", { name: "Exclude file assets/weights.gguf" }).check();
  await page.getByRole("checkbox", { name: /I reviewed these exact paths/ }).check();
  await page.getByRole("button", { name: "Analyze selected scope →" }).click();
  await expect(page.getByRole("heading", { name: "Duplicate Git content conflicts" })).toBeVisible();
  await expect(page.getByText("docs/weights-copy.bin")).toBeVisible();
  await expect(page.getByText("examples/weights-copy.bin")).toBeVisible();
  await page.getByRole("button", { name: "Exclude conflicting included path docs/weights-copy.bin" }).click();
  await page.getByRole("button", { name: "Exclude conflicting included path examples/weights-copy.bin" }).click();
  await expect(page.getByRole("button", { name: "Analyze selected scope →" })).toBeDisabled();
  await expect(page.getByText(/Estimated tracked blob bytes excluded/)).toContainText("1.9 MiB");
  await page.getByRole("checkbox", { name: /I reviewed these exact paths/ }).check();
  await page.getByRole("button", { name: "Analyze selected scope →" }).click();
  await expect(page.getByRole("heading", { name: "Selective scan scope" })).toBeVisible();
  expect(finalBody).toEqual({ repositoryUrl, commitSha: "a".repeat(40), excludedPaths: ["assets/weights.gguf", "docs/weights-copy.bin", "examples/weights-copy.bin"], exclusionsConfirmed: true });
});

test("optional GitHub token stays page-session only and is absent after reload", async ({ page }) => {
  const token = `github_pat_${"e".repeat(40)}`;
  const seenHeaders: string[] = [];
  await page.route("**/api/inventory", async route => {
    seenHeaders.push(route.request().headers()["x-repocheck-github-token"] ?? "");
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(inventorySummary()) });
  });
  await page.goto("/");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByText("GitHub API token").click();
  const input = page.getByLabel("Personal access token");
  await input.fill(token);
  await expect(input).toHaveAttribute("type", "password");
  expect(await page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }))).toEqual({ local: [], session: [] });
  expect(await page.context().cookies()).toEqual([]);
  await page.getByRole("button", { name: "Preview inventory" }).click();
  await expect(page.getByText("Complete metadata inventory")).toBeVisible();
  expect(seenHeaders).toEqual([token]);
  await page.reload();
  await expect(page.getByLabel("Personal access token")).toHaveValue("");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByRole("button", { name: "Preview inventory" }).click();
  await expect(page.getByText("Complete metadata inventory")).toBeVisible();
  expect(seenHeaders).toEqual([token, ""]);
});

test("accessibility: initial dashboard meets automated WCAG 2.2 AA rules", async ({ page }) => {
  await page.goto("/");
  await expectNoAxeViolations(page);
});

test("accessibility: invalid repository URL error is labeled and meets automated WCAG 2.2 AA rules", async ({ page }) => {
  await page.goto("/");
  const repositoryInput = page.getByLabel("Repository location");
  await repositoryInput.fill("https://example.com/project");
  await page.getByRole("button", { name: /^Analyze/ }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(repositoryInput).toHaveAttribute("aria-invalid", "true");
  await expect(repositoryInput).toHaveAttribute("aria-describedby", /repository-error/);
  await expectNoAxeViolations(page);
});

test("accessibility: inventory explorer meets automated WCAG 2.2 AA rules", async ({ page }) => {
  await page.route("**/api/inventory", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(inventorySummary()) }));
  await page.route("**/api/inventory/snapshots", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotPage([blob("src/main.ts", "source-code", "high")])) }));
  await page.goto("/");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByRole("button", { name: "Preview inventory" }).click();
  await page.getByRole("button", { name: "Open inventory explorer" }).click();
  await expect(page.getByRole("navigation", { name: "Inventory pages" })).toBeVisible();
  await expectNoAxeViolations(page);
});

test("accessibility: explorer search, filters, and expanded metadata meet automated WCAG 2.2 AA rules", async ({ page }) => {
  await page.route("**/api/inventory", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(inventorySummary()) }));
  await page.route("**/api/inventory/snapshots", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotPage([blob("src/main.ts", "source-code", "high")])) }));
  await page.goto("/");
  await page.getByLabel("Repository location").fill(repositoryUrl);
  await page.getByRole("button", { name: "Preview inventory" }).click();
  await page.getByRole("button", { name: "Open inventory explorer" }).click();
  await page.getByRole("searchbox", { name: "Search loaded paths" }).fill("main");
  await page.getByRole("combobox", { name: "Category filter" }).selectOption("source-code");
  await page.getByRole("combobox", { name: "Confidence filter" }).selectOption("high");
  await page.getByRole("button", { name: "Apply classification filters" }).click();
  const disclosure = page.locator(".explorer-list details").first();
  await disclosure.locator("summary").click();
  await expect(disclosure).toHaveAttribute("open", "");
  await expectNoAxeViolations(page);
});

test("keyboard: controls and disclosure are operable with visible focus", async ({ page }) => {
  await page.route("**/api/inventory", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(inventorySummary()) }));
  await page.route("**/api/inventory/snapshots", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotPage([blob("src/main.ts", "source-code", "high")])) }));
  await page.goto("/");

  await page.keyboard.press("Tab");
  const brand = page.getByRole("navigation").getByRole("link", { name: /RepoCheck/ });
  await expect(brand).toBeFocused();
  expect(await brand.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe("none");

  const repositoryInput = page.getByLabel("Repository location");
  for (let index = 0; index < 12 && !(await repositoryInput.evaluate(element => element === document.activeElement)); index++) await page.keyboard.press("Tab");
  await expect(repositoryInput).toBeFocused();
  const inputFocusBorder = await page.locator(".scan-input").evaluate(element => getComputedStyle(element).borderColor);
  expect(inputFocusBorder).toBe("rgb(97, 163, 255)");
  await repositoryInput.fill(repositoryUrl);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Preview inventory" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Complete metadata inventory")).toBeVisible();

  const open = page.getByRole("button", { name: "Open inventory explorer" });
  for (let index = 0; index < 20 && !(await open.evaluate(element => element === document.activeElement)); index++) await page.keyboard.press("Tab");
  await expect(open).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.getByRole("searchbox", { name: "Search loaded paths" })).toBeVisible();
  const summary = page.locator(".explorer-list details summary").first();
  for (let index = 0; index < 20 && !(await summary.evaluate(element => element === document.activeElement)); index++) await page.keyboard.press("Tab");
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".explorer-list details").first()).toHaveAttribute("open", "");
});
