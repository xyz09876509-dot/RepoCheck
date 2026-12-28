import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "../src/App.js";

const repositoryUrl = "https://github.com/example/project";

function makeReport() {
  return {
    schemaVersion: 2,
    scannerVersion: "0.7.0",
    scanCompleteness: "complete",
    repository: "example/project-with-a-long-name",
    score: 88,
    openSourceReadiness: 80,
    totalChecks: 5,
    applicableChecks: 4,
    passed: 1,
    warnings: 2,
    failed: 1,
    skipped: 1,
    criticalIssues: 1,
    recommendedImprovements: 2,
    optionalImprovements: 0,
    suspectedSecretCount: 0,
    verifiedSecretCount: 0,
    scoring: { weights: { critical: 5, recommended: 2, optional: 1 }, explanation: "Weighted score from applicable checks." },
    checks: [
      { id: "license", name: "Open-source license", category: "project", severity: "critical", status: "fail", message: "No readable license file was found.", recommendation: "Add an approved license file.", whyItMatters: "A license explains reuse permissions.", evidence: [], scoreImpact: 12, scoreExplanation: "12 points lost." },
      { id: "security-policy", name: "Security policy", category: "security", severity: "recommended", status: "warning", message: "Security policy needs review.", recommendation: "Document a private reporting path.", whyItMatters: "Researchers need a safe way to report issues.", evidence: ["SECURITY.md"], scoreImpact: 4, scoreExplanation: "4 points lost." },
      { id: "tests", name: "Automated tests", category: "testing", severity: "recommended", status: "pass", message: "Test evidence was found.", recommendation: "Keep tests current.", whyItMatters: "Tests help detect regressions.", evidence: ["tests/sample.test.ts"], scoreImpact: 0, scoreExplanation: "No points lost." },
      { id: "optional-docs", name: "Optional docs", category: "documentation", severity: "optional", status: "skipped", message: "This check could not be evaluated.", recommendation: "Review if applicable.", whyItMatters: "Documentation supports users.", evidence: [], scoreImpact: 0, scoreExplanation: "Skipped checks do not affect the score." },
      { id: "readme", name: "README documentation", category: "documentation", severity: "critical", status: "pass", message: "README found.", recommendation: "Keep it accurate.", whyItMatters: "Users need project guidance.", evidence: ["README.md"], scoreImpact: 0, scoreExplanation: "No points lost." }
    ]
  };
}

function apiResponse(body: unknown, ok = true, status = ok ? 200 : 400): Response {
  return { ok, status, json: async () => body } as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function inventorySummary(complete = true) {
  return { inventorySchemaVersion: 2, repository: "example/project", commitSha: "a".repeat(40), complete, recursiveTreeTruncated: !complete, githubRequests: 4, entriesInspected: 5, fileCount: 3, blobCount: 3, trackedBytes: 1_610_612_736, symlinkCount: 1, submoduleCount: 1, largestFiles: [{ path: "models/large.gguf", sizeBytes: 1_610_612_736, suggestions: [] }], largestDirectories: [{ path: "generated", fileCount: 1, sizeBytes: 30, suggestions: ["likely-generated-output"] }], suggestionsAreHeuristic: true, ...(complete ? {} : { incompleteReason: "The bounded traversal stopped." }) };
}

function snapshotPage(entries: unknown[], options: { cursor?: string | null; complete?: boolean; snapshotId?: string } = {}) {
  const complete = options.complete ?? true;
  return { inventorySchemaVersion: 3, sourceInventorySchemaVersion: 1, snapshotId: options.snapshotId ?? "S".repeat(22), repository: "example/project", commitSha: "a".repeat(40), inventoryComplete: complete, lowerBound: !complete, lowerBoundTotals: { files: complete ? 3 : 2, trackedBytes: complete ? 1_610_612_736 : 100 }, exclusionEligible: complete, pageSize: 100, entries, nextCursor: options.cursor ?? null, createdAt: 100, expiresAt: 9999999999999 };
}

function blobEntry(path: string, classification: string, confidence: string, size = 2048) {
  return { path, type: "blob", mode: "100644", sha: "b".repeat(40), size, classification, classificationMethod: classification === "documentation" ? "filename" : "extension", classificationConfidence: confidence, contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function submitRepository(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
  await user.click(screen.getByRole("button", { name: /Analyze/ }));
}

describe("RepoCheck dashboard", () => {
  it("shows loading, submits the validated URL, and renders the returned report", async () => {
    const user = userEvent.setup();
    let resolveRequest!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>(resolve => { resolveRequest = resolve; }));
    render(<App />);

    await submitRepository(user);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/analyze", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ repositoryUrl })
    }));
    expect(screen.getByRole("status").textContent).toContain("Cloning and checking");
    expect(screen.getByRole("button", { name: /Analyzing/ }).hasAttribute("disabled")).toBe(true);
    expect((screen.getByLabelText("Repository location") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByLabelText("Repository location").closest("form")?.getAttribute("aria-busy")).toBe("true");
    await user.click(screen.getByRole("button", { name: /Analyzing/ }));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveRequest(apiResponse(makeReport()));

    expect(await screen.findByText("example/project-with-a-long-name")).toBeTruthy();
    expect(screen.getByText("88")).toBeTruthy();
    expect(screen.getByText("Total checks")).toBeTruthy();
    expect(screen.getByText("Open-source license")).toBeTruthy();
    expect(screen.queryByText(/Cloning and checking/)).toBeNull();
  });

  it("keeps the optional token masked in page memory, sends it in API headers, and clears it explicitly", async () => {
    const user = userEvent.setup();
    const token = `github_pat_${"t".repeat(40)}`;
    fetchMock.mockResolvedValueOnce(apiResponse(inventorySummary()));
    fetchMock.mockResolvedValueOnce(apiResponse(snapshotPage([], { cursor: "next" })));
    fetchMock.mockResolvedValueOnce(apiResponse(snapshotPage([])));
    const view = render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByText("GitHub API token"));
    const tokenInput = screen.getByLabelText("Personal access token") as HTMLInputElement;
    await user.type(tokenInput, token);
    expect(tokenInput.type).toBe("password");
    expect(tokenInput.value).toBe(token);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ headers: { "x-repocheck-github-token": token } });
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).not.toContain(token);
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ headers: { "x-repocheck-github-token": token } });
    await user.click(await screen.findByRole("button", { name: "Load next page" }));
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ headers: { "x-repocheck-github-token": token } });
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(tokenInput.value).toBe("");
    view.unmount();
    render(<App />);
    expect((screen.getByLabelText("Personal access token") as HTMLInputElement).value).toBe("");
  });

  it("renders schema 4 coverage counts and explicit limitation samples", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse({ ...makeReport(), schemaVersion: 4, scannerVersion: "0.8.0", analysisMode: "full", coverage: { inventoryComplete: true, filesInventoried: 12, filesRetrieved: 12, filesContentInspected: 7, filesMetadataOnly: 5, filesSkippedByReason: { "unsupported-binary-format": 3 }, bytesInventoried: 4096, bytesRetrieved: 4096, bytesContentInspected: 2048, limitations: [{ reason: "unsupported-binary-format", count: 3, unit: "file", bytes: 1024, samplePaths: ["assets/model.bin"], affectedCheckIds: [] }] } }));
    render(<App />);
    await submitRepository(user);
    expect(await screen.findByRole("heading", { name: "Scan coverage" })).toBeTruthy();
    expect(screen.getByText(/12 inventoried, 12 retrieved, 7 content-inspected, 5 metadata-only/)).toBeTruthy();
    expect(screen.getByText(/assets\/model\.bin/)).toBeTruthy();
  });

  it("treats schema 4 reports with incomplete inventory as partial even when the completeness field says complete", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse({ ...makeReport(), schemaVersion: 4, analysisMode: "full", scanCompleteness: "complete", coverage: { inventoryComplete: false, filesInventoried: 10, filesRetrieved: 10, filesContentInspected: 3, filesMetadataOnly: 7, filesSkippedByReason: { "ignored-directory-file-count-unknown": null }, bytesInventoried: 500, bytesRetrieved: 500, bytesContentInspected: 100, limitations: [{ reason: "configured-directory-exclusion", count: 1, unit: "directory", bytes: null, samplePaths: ["dist"], affectedCheckIds: ["tests"] }] } }));
    render(<App />);
    await submitRepository(user);
    expect(await screen.findByText(/Partial scan:/)).toBeTruthy();
    expect(screen.getByText(/Excluded directory contents: file count unknown/)).toBeTruthy();
  });

  it("rejects non-GitHub URLs in the browser without calling the API", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), "https://example.com/project");
    await user.click(screen.getByRole("button", { name: /Analyze/ }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("public GitHub URL");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows keyboard users to reach and submit the scan form", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse(makeReport()));
    render(<App />);
    await user.tab();
    await user.tab();
    await user.tab();
    const input = screen.getByLabelText("Repository location");
    await user.tab();
    expect(document.activeElement).toBe(input);
    await user.type(input, repositoryUrl);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Preview inventory" }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Analyze/ }));
    await user.keyboard("{Enter}");
    expect(await screen.findByText("example/project-with-a-long-name")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("previews a commit-pinned inventory with heuristic labels and does not exclude content", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse({
      repository: "example/project", commitSha: "a".repeat(40), complete: true, recursiveTreeTruncated: false, githubRequests: 3, entriesInspected: 4, fileCount: 2, blobCount: 2, trackedBytes: 1048576, symlinkCount: 0, submoduleCount: 1,
      largestFiles: [{ path: "assets/archive.zip", sizeBytes: 1048576, suggestions: ["binary-file-extension"] }],
      largestDirectories: [{ path: "dist", fileCount: 1, sizeBytes: 900000, suggestions: ["likely-generated-output"] }], suggestionsAreHeuristic: true
    }));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/inventory", expect.objectContaining({ method: "POST", body: JSON.stringify({ repositoryUrl, inventorySchemaVersion: 2 }) }));
    expect(await screen.findByText("Complete metadata inventory")).toBeTruthy();
    expect(screen.getByText("assets/archive.zip")).toBeTruthy();
    expect(screen.getByText("Possible generated output")).toBeTruthy();
    expect(screen.getByText("GitHub API requests")).toBeTruthy();
    expect(screen.getByText(/submodule contents are not fetched or counted/)).toBeTruthy();
    expect(screen.getByText(/does not download files or exclude anything/)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("displays schema v2 classification as metadata-only with an unchecked LFS status", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse({
      inventorySchemaVersion: 2, repository: "example/project", commitSha: "a".repeat(40), complete: true, recursiveTreeTruncated: false, githubRequests: 3, entriesInspected: 1, fileCount: 1, blobCount: 1, trackedBytes: 2048, symlinkCount: 0, submoduleCount: 0,
      largestFiles: [{ path: "weights/model.gguf", sizeBytes: 2048, suggestions: [], classification: "ai-model", classificationMethod: "extension", classificationConfidence: "medium", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" }],
      largestDirectories: [], suggestionsAreHeuristic: true
    }));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    expect(await screen.findByText(/Class: ai-model · medium confidence · extension evidence · metadata-only · LFS pointer not-checked/)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/api/inventory", expect.objectContaining({ body: JSON.stringify({ repositoryUrl, inventorySchemaVersion: 2 }) }));
  });

  it("opens the pinned inventory explorer, shows overview and metadata counts, searches loaded pages, and paginates by cursor", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([
        blobEntry("models/large.gguf", "ai-model", "medium", 1_610_612_736),
        blobEntry("src/main.ts", "source-code", "medium")
      ], { cursor: "opaque-next-cursor-1" })))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("zzz/README.md", "documentation", "high")], { snapshotId: "S".repeat(22) })));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await screen.findByText("Complete metadata inventory");
    await user.click(screen.getByRole("button", { name: "Open inventory explorer" }));

    expect(await screen.findByText(/Pinned commit/)).toBeTruthy();
    expect(screen.getAllByText("1.50 GiB").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Tracked blobs")).toHaveLength(2);
    expect(screen.getByText("Directories")).toBeTruthy();
    expect(screen.getByText("Symlinks")).toBeTruthy();
    expect(screen.getByText("Submodules")).toBeTruthy();
    expect(screen.getAllByText("ai-model").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("source-code").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText((_text, node) => node?.textContent === "medium: 2")).toBeTruthy();
    expect(screen.getAllByText(/LFS pointer status is not checked/).length).toBeGreaterThanOrEqual(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/inventory/snapshots", expect.objectContaining({ body: JSON.stringify({ repositoryUrl, pageSize: 50, filters: { categories: [], confidence: [] } }) }));

    await user.click(screen.getByRole("button", { name: "Load next page" }));
    expect(await screen.findByText("zzz/README.md")).toBeTruthy();
    await user.type(screen.getByLabelText("Search loaded paths"), "models/");
    expect(screen.getAllByText("models/large.gguf").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("zzz/README.md")).toBeNull();
    await user.clear(screen.getByLabelText("Search loaded paths"));
    await user.type(screen.getByLabelText("Search loaded paths"), "not-in-loaded-pages");
    expect(await screen.findByText(/No loaded entries match/)).toBeTruthy();
    await user.clear(screen.getByLabelText("Search loaded paths"));
    await user.click(screen.getAllByText("Evidence and Git metadata")[0]);
    expect(screen.getAllByText("Metadata only; file contents were not inspected.").length).toBeGreaterThanOrEqual(1);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/inventory/snapshots/page", expect.objectContaining({ body: JSON.stringify({ snapshotId: "S".repeat(22), commitSha: "a".repeat(40), cursor: "opaque-next-cursor-1" }) }));
  });

  it("keeps the exact path order supplied across pages without rebuilding a sorted inventory", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("alpha/a.ts", "source-code", "medium"), blobEntry("alpha/b.ts", "source-code", "medium")], { cursor: "ordered-page-2" })))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("beta/c.ts", "source-code", "medium"), blobEntry("beta/d.ts", "source-code", "medium")])));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    await user.click(screen.getByRole("button", { name: "Load next page" }));
    const paths = Array.from(document.querySelectorAll(".explorer-list > li .explorer-row-main code")).map(node => node.textContent);
    expect(paths).toEqual(["alpha/a.ts", "alpha/b.ts", "beta/c.ts", "beta/d.ts"]);
  });

  it("rejects a duplicate path across page boundaries and requires a safe restart", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/main.ts", "source-code", "medium")], { cursor: "duplicate-page" })))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/main.ts", "source-code", "medium")])));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    await user.click(screen.getByRole("button", { name: "Load next page" }));
    expect((await screen.findByRole("alert")).textContent).toContain("duplicate inventory path");
    expect(screen.getByRole("button", { name: "Restart inventory explorer" })).toBeTruthy();
    expect(screen.getAllByText("src/main.ts")).toHaveLength(1);
  });

  it("ignores a late filter response after switching repositories and keeps the new completeness state", async () => {
    const user = userEvent.setup();
    const oldFilter = deferred<Response>();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("old/initial.ts", "source-code", "medium")])))
      .mockReturnValueOnce(oldFilter.promise)
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("new/current.ts", "source-code", "medium")])));
    render(<App />);
    const input = screen.getByLabelText("Repository location");
    await user.type(input, repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    await user.selectOptions(screen.getByLabelText("Category filter"), "source-code");
    await user.click(screen.getByRole("button", { name: "Apply classification filters" }));
    const oldRequestOptions = fetchMock.mock.calls[2][1] as RequestInit;

    await user.clear(input);
    await user.type(input, "https://github.com/example/new-project");
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await screen.findByText("Complete metadata inventory");
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    expect(await screen.findByText("new/current.ts")).toBeTruthy();
    expect((oldRequestOptions.signal as AbortSignal).aborted).toBe(true);

    oldFilter.resolve(apiResponse(snapshotPage([blobEntry("old/late.ts", "source-code", "medium")], { complete: false })));
    await waitFor(() => expect(screen.getByText("new/current.ts")).toBeTruthy());
    expect(screen.queryByText("old/late.ts")).toBeNull();
    expect((screen.getByRole("checkbox", { name: "Exclude file models/large.gguf" }) as HTMLInputElement).disabled).toBe(false);
  });

  it("ignores a late page response after the repository is replaced by a new snapshot", async () => {
    const user = userEvent.setup();
    const latePage = deferred<Response>();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("old/a.ts", "source-code", "medium")], { cursor: "old-next" })))
      .mockReturnValueOnce(latePage.promise)
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("current/a.ts", "source-code", "medium")])));
    render(<App />);
    const input = screen.getByLabelText("Repository location");
    await user.type(input, repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    await user.click(screen.getByRole("button", { name: "Load next page" }));
    const oldPageOptions = fetchMock.mock.calls[2][1] as RequestInit;
    await user.clear(input);
    await user.type(input, "https://github.com/example/current-project");
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await screen.findByText("Complete metadata inventory");
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    expect(await screen.findByText("current/a.ts")).toBeTruthy();
    expect((oldPageOptions.signal as AbortSignal).aborted).toBe(true);

    latePage.resolve(apiResponse(snapshotPage([blobEntry("old/z-late.ts", "source-code", "medium")])));
    await latePage.promise;
    expect((oldPageOptions.signal as AbortSignal).aborted).toBe(true);
    expect(screen.queryByText("old/z-late.ts")).toBeNull();
    expect(screen.getByText("current/a.ts")).toBeTruthy();
  });

  it("does not turn request cancellation into an API error and leaves newer loading state intact", async () => {
    const user = userEvent.setup();
    const obsolete = deferred<Response>();
    const current = deferred<Response>();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockReturnValueOnce(obsolete.promise)
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockReturnValueOnce(current.promise);
    const view = render(<App />);
    const input = screen.getByLabelText("Repository location");
    await user.type(input, repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await screen.findByText("Complete metadata inventory");
    await user.click(screen.getByRole("button", { name: "Open inventory explorer" }));
    const obsoleteOptions = fetchMock.mock.calls[1][1] as RequestInit;

    await user.clear(input);
    await user.type(input, "https://github.com/example/current-project");
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await screen.findByText("Complete metadata inventory");
    await user.click(screen.getByRole("button", { name: "Open inventory explorer" }));
    expect(screen.getByRole("status").textContent).toContain("Creating a bounded inventory snapshot");
    expect((obsoleteOptions.signal as AbortSignal).aborted).toBe(true);

    obsolete.resolve(apiResponse({ error: "old request failed" }, false, 500));
    await obsolete.promise;
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Creating a bounded inventory snapshot");
    current.resolve(apiResponse(snapshotPage([blobEntry("current/ready.ts", "source-code", "medium")])));
    expect(await screen.findByText("current/ready.ts")).toBeTruthy();
    expect(screen.queryByText("Creating a bounded inventory snapshot")).toBeNull();
  });

  it("aborts an in-flight explorer request on unmount and ignores its late response", async () => {
    const user = userEvent.setup();
    const pendingSnapshot = deferred<Response>();
    fetchMock.mockResolvedValueOnce(apiResponse(inventorySummary())).mockReturnValueOnce(pendingSnapshot.promise);
    const view = render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    const requestOptions = fetchMock.mock.calls[1][1] as RequestInit;
    view.unmount();
    expect((requestOptions.signal as AbortSignal).aborted).toBe(true);

    pendingSnapshot.resolve(apiResponse(snapshotPage([blobEntry("late/after-unmount.ts", "source-code", "medium")])));
    await pendingSnapshot.promise;
    expect(screen.queryByText("late/after-unmount.ts")).toBeNull();
  });

  it("applies category and confidence filters through a new cursor-bound snapshot and marks incomplete counts as lower bounds", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/main.ts", "source-code", "medium")], { complete: false })))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/main.ts", "source-code", "medium")], { complete: false })));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    expect(await screen.findByText(/Lower-bound inventory/)).toBeTruthy();
    expect(screen.getByText("At least 2")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "Exclude file models/large.gguf" }) as HTMLInputElement).disabled).toBe(true);

    await user.selectOptions(screen.getByLabelText("Category filter"), "source-code");
    await user.selectOptions(screen.getByLabelText("Confidence filter"), "medium");
    await user.click(screen.getByRole("button", { name: "Apply classification filters" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/inventory/snapshots", expect.objectContaining({ body: JSON.stringify({ repositoryUrl, pageSize: 50, filters: { categories: ["source-code"], confidence: ["medium"] } }) }));
    expect(screen.getByText(/Lower-bound inventory/)).toBeTruthy();
  });

  it("shows empty filter results and restarts an expired snapshot instead of treating cached entries as current", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/main.ts", "source-code", "medium")], { cursor: "opaque-next-cursor-2" })))
      .mockResolvedValueOnce(apiResponse(snapshotPage([])))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/main.ts", "source-code", "medium")], { cursor: "opaque-next-cursor-3" })))
      .mockResolvedValueOnce(apiResponse({ error: "This inventory snapshot has expired. Request a new inventory." }, false, 410))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/current.ts", "source-code", "medium")])));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    await user.selectOptions(screen.getByLabelText("Category filter"), "image");
    await user.click(screen.getByRole("button", { name: "Apply classification filters" }));
    expect(await screen.findByText(/No loaded entries match/)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Category filter"), "source-code");
    await user.click(screen.getByRole("button", { name: "Apply classification filters" }));
    expect(await screen.findByText("src/main.ts")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Load next page" }));
    expect(await screen.findByText(/This snapshot expired/)).toBeTruthy();
    expect(screen.getByText("src/main.ts")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Restart inventory explorer" }));
    expect(await screen.findByText("src/current.ts")).toBeTruthy();
    expect(screen.queryByText(/Cached pages are marked stale/)).toBeNull();
  });

  it("shows inventory explorer API errors and retries the same requested repository", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(apiResponse(inventorySummary()))
      .mockResolvedValueOnce(apiResponse({ error: "The inventory service is temporarily busy." }, false, 503))
      .mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/retried.ts", "source-code", "medium")])));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await user.click(await screen.findByRole("button", { name: "Open inventory explorer" }));
    expect((await screen.findByRole("alert")).textContent).toContain("temporarily busy");
    await user.click(screen.getByRole("button", { name: "Retry explorer" }));
    expect(await screen.findByText("src/retried.ts")).toBeTruthy();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/inventory/snapshots", expect.objectContaining({ body: JSON.stringify({ repositoryUrl, pageSize: 50, filters: { categories: [], confidence: [] } }) }));
  });

  it("offers labeled explorer controls and keyboard-operable navigation at a mobile viewport", async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
    fetchMock.mockResolvedValueOnce(apiResponse(inventorySummary())).mockResolvedValueOnce(apiResponse(snapshotPage([blobEntry("src/main.ts", "source-code", "medium")])));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    const openButton = await screen.findByRole("button", { name: "Open inventory explorer" });
    openButton.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("searchbox", { name: "Search loaded paths" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Category filter" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Confidence filter" })).toBeTruthy();
    screen.getByRole("searchbox", { name: "Search loaded paths" }).focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Category filter" }));
    expect(screen.getByRole("navigation", { name: "Inventory pages" })).toBeTruthy();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  });

  it("keeps the repository URL fixed while inventory is pending", async () => {
    const user = userEvent.setup();
    let resolveRequest!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>(resolve => { resolveRequest = resolve; }));
    render(<App />);
    const input = screen.getByLabelText("Repository location") as HTMLInputElement;
    await user.type(input, repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));

    expect(input.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("Reading bounded GitHub tree metadata");
    resolveRequest(apiResponse({
      repository: "example/project", commitSha: "d".repeat(40), complete: true, recursiveTreeTruncated: false, githubRequests: 1, entriesInspected: 1, fileCount: 0, blobCount: 0, trackedBytes: 0, symlinkCount: 0, submoduleCount: 0,
      largestFiles: [], largestDirectories: [], suggestionsAreHeuristic: true
    }));
    expect(await screen.findByText("Complete metadata inventory")).toBeTruthy();
    expect(input.disabled).toBe(false);
  });

  it("requires explicit selection and confirmation before sending exclusions, then displays partial scope", async () => {
    const user = userEvent.setup();
    const commitSha = "c".repeat(40);
    fetchMock.mockResolvedValueOnce(apiResponse({
      repository: "example/project", commitSha, complete: true, recursiveTreeTruncated: false, githubRequests: 3, entriesInspected: 3, fileCount: 2, blobCount: 2, trackedBytes: 2048, symlinkCount: 0, submoduleCount: 0,
      largestFiles: [{ path: "assets/large.bin", sizeBytes: 2048, suggestions: ["binary-file-extension"] }],
      largestDirectories: [{ path: "generated", fileCount: 1, sizeBytes: 1024, suggestions: ["likely-generated-output"] }], suggestionsAreHeuristic: true
    }));
    const partial = { ...makeReport(), schemaVersion: 3, scanCompleteness: "complete", selectiveScan: { commitSha, userConfirmed: true, exclusions: [{ path: "assets/large.bin", kind: "file", excludedFileCount: 1, excludedDirectoryCount: 0 }], excludedFileCount: 1, excludedDirectoryCount: 0, uninspectedSymlinkCount: 0, affectedCheckIds: ["suspected-secrets"], limitations: ["Content omitted by explicit selection."] } };
    fetchMock.mockResolvedValueOnce(apiResponse(partial));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await screen.findByText("Complete metadata inventory");

    const fileExclusion = screen.getByRole("checkbox", { name: "Exclude file assets/large.bin" });
    const directorySuggestion = screen.getByRole("checkbox", { name: "Exclude directory generated" });
    expect((fileExclusion as HTMLInputElement).checked).toBe(false);
    expect((directorySuggestion as HTMLInputElement).checked).toBe(false);
    await user.click(fileExclusion);
    expect(screen.getByText("Review exclusions before scanning")).toBeTruthy();
    expect(screen.getByText(/Estimated tracked blob bytes excluded: 2\.0 KiB\. Estimated tracked blob bytes included: 0 B/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Analyze selected scope →" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: /I reviewed these exact paths/ }));
    await user.click(screen.getByRole("button", { name: "Analyze selected scope →" }));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/analyze", expect.objectContaining({ method: "POST", body: JSON.stringify({ repositoryUrl, commitSha, excludedPaths: ["assets/large.bin"], exclusionsConfirmed: true }) }));
    expect(await screen.findByText("Selective scan scope")).toBeTruthy();
    expect(screen.getByText("Content omitted by explicit selection.")).toBeTruthy();
    expect(screen.getByText(/Partial scan/)).toBeTruthy();
  });

  it("shows duplicate blob paths and requires confirmation again after explicitly adding a conflicting path", async () => {
    const user = userEvent.setup();
    const commitSha = "a".repeat(40);
    fetchMock.mockResolvedValueOnce(apiResponse({
      repository: "example/project", commitSha, complete: true, recursiveTreeTruncated: false, githubRequests: 2, entriesInspected: 4, fileCount: 3, blobCount: 3, trackedBytes: 5000, symlinkCount: 0, submoduleCount: 0,
      largestFiles: [{ path: "releases/copy.bin", sizeBytes: 1000, suggestions: [] }], largestDirectories: [], suggestionsAreHeuristic: true
    }));
    fetchMock.mockResolvedValueOnce(apiResponse({ error: "An excluded file shares a Git blob with included content. No file blobs were retrieved.", details: { kind: "duplicate-git-content", commitSha, conflicts: [{ sha: "b".repeat(40), sizeBytes: 200, excludedPaths: ["releases/copy.bin"], includedPaths: ["assets/copy-a.bin", "examples/copy-b.bin"] }] } }, false, 422));
    fetchMock.mockResolvedValueOnce(apiResponse(makeReport()));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    await screen.findByText("Complete metadata inventory");
    await user.click(screen.getByRole("checkbox", { name: "Exclude file releases/copy.bin" }));
    await user.click(screen.getByRole("checkbox", { name: /I reviewed these exact paths/ }));
    await user.click(screen.getByRole("button", { name: "Analyze selected scope →" }));
    expect(await screen.findByRole("heading", { name: "Duplicate Git content conflicts" })).toBeTruthy();
    expect(screen.getByText("assets/copy-a.bin")).toBeTruthy();
    expect(screen.getByText("examples/copy-b.bin")).toBeTruthy();
    expect(screen.getByText("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole("button", { name: "Exclude conflicting included path assets/copy-a.bin" }));
    expect((screen.getByRole("checkbox", { name: /I reviewed these exact paths/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("button", { name: "Analyze selected scope →" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Estimated tracked blob bytes excluded: 1\.2 KiB\. Estimated tracked blob bytes included: 3\.7 KiB/)).toBeTruthy();
    await user.click(screen.getByRole("checkbox", { name: /I reviewed these exact paths/ }));
    await user.click(screen.getByRole("button", { name: "Analyze selected scope →" }));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/analyze", expect.objectContaining({ body: JSON.stringify({ repositoryUrl, commitSha, excludedPaths: ["releases/copy.bin", "assets/copy-a.bin"], exclusionsConfirmed: true }) }));
    expect(await screen.findByText("88")).toBeTruthy();
  });

  it("keeps a completed inventory after the full checkout limit error and reuses it for the next step", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(apiResponse(inventorySummary()));
    fetchMock.mockResolvedValueOnce(apiResponse({ error: "Checked-out repository files exceed the configured 237 MiB scan limit." }, false, 413));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    expect(await screen.findByText("Complete metadata inventory")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Analyze/ }));
    const error = await screen.findByRole("alert");
    expect(error.textContent).toContain("configured 237 MiB checkout limit");
    expect(error.textContent).toContain("explicitly choose files or directories");
    expect(screen.getByText("Complete metadata inventory")).toBeTruthy();
    const reviewInventory = screen.getByRole("button", { name: "Preview inventory and choose exclusions" });
    expect(reviewInventory).toBeTruthy();
    expect(reviewInventory.classList.contains("explorer-primary")).toBe(true);
    await user.click(reviewInventory);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "example/project" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((screen.getByRole("checkbox", { name: "Exclude file models/large.gguf" }) as HTMLInputElement).checked).toBe(false);
  });

  it("offers to preview inventory after a full size rejection when no inventory exists yet", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(apiResponse({ error: "Checked-out repository files exceed the configured 237 MiB scan limit." }, false, 413));
    fetchMock.mockResolvedValueOnce(apiResponse(inventorySummary()));
    render(<App />);
    await submitRepository(user);
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Preview inventory and choose exclusions" }));
    expect(await screen.findByText("Complete metadata inventory")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("clearly marks bounded partial inventories and displays inventory errors", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(apiResponse({
      repository: "example/project", commitSha: "b".repeat(40), complete: false, recursiveTreeTruncated: true, githubRequests: 8, entriesInspected: 20, fileCount: 10, blobCount: 10, trackedBytes: 500, symlinkCount: 0, submoduleCount: 0,
      largestFiles: [], largestDirectories: [], suggestionsAreHeuristic: true, incompleteReason: "The entry limit was reached."
    }));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    expect(await screen.findByText(/Inventory is incomplete/)).toBeTruthy();
    expect(screen.getByText(/lower bounds/)).toBeTruthy();

    cleanup();
    fetchMock.mockResolvedValueOnce(apiResponse({ error: "GitHub could not be reached." }, false));
    render(<App />);
    await user.type(screen.getByLabelText("Repository location"), repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Preview inventory" }));
    expect((await screen.findByRole("alert")).textContent).toContain("GitHub could not be reached");
  });

  it("displays API failures and malformed report errors", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(apiResponse({ error: "Repository was not found or is not public." }, false));
    render(<App />);
    await submitRepository(user);
    expect((await screen.findByRole("alert")).textContent).toContain("not found or is not public");

    cleanup();
    fetchMock.mockResolvedValueOnce(apiResponse({ repository: "example/project", score: 90 }));
    render(<App />);
    await submitRepository(user);
    expect((await screen.findByRole("alert")).textContent).toContain("compatible RepoCheck report");

    cleanup();
    fetchMock.mockResolvedValueOnce(apiResponse({ schemaVersion: 3, scanCompleteness: "complete", repository: "example/project", score: 90, checks: [] }));
    render(<App />);
    await submitRepository(user);
    expect((await screen.findByRole("alert")).textContent).toContain("compatible RepoCheck report");
  });

  it("shows evidence and recommendations and filters findings by severity and category", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse(makeReport()));
    render(<App />);
    await submitRepository(user);
    await screen.findByText("example/project-with-a-long-name");

    await user.click(screen.getByText("Security policy"));
    expect(screen.getByText("Researchers need a safe way to report issues.")).toBeTruthy();
    expect(screen.getByText("Document a private reporting path.")).toBeTruthy();
    expect(screen.getByText("SECURITY.md")).toBeTruthy();

    await user.selectOptions(screen.getByLabelText("Severity"), "recommended");
    await user.selectOptions(screen.getByLabelText("Category"), "security");
    expect(screen.getByText("1 shown")).toBeTruthy();
    expect(screen.getByText("Security policy")).toBeTruthy();
    expect(screen.queryByText("Open-source license")).toBeNull();
  });

  it("displays skipped-check explanations and an empty filtered state", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse(makeReport()));
    render(<App />);
    await submitRepository(user);
    await screen.findByText("example/project-with-a-long-name");

    await user.click(screen.getByText("Optional docs"));
    expect(screen.getByText(/Skipped means this check was not applicable/)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Category"), "security");
    await user.selectOptions(screen.getByLabelText("Severity"), "optional");
    expect(screen.getByText(/No findings match these filters/)).toBeTruthy();
  });

  it("exports the displayed report as an HTML download", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse(makeReport()));
    const originalCreateObjectURL = URL.createObjectURL;
    const createObjectURL = vi.fn(() => "blob:repocheck-test");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<App />);
    await submitRepository(user);
    await screen.findByText("example/project-with-a-long-name");
    await user.click(screen.getByRole("button", { name: "Export HTML report" }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    const anchor = click.mock.contexts[0] as HTMLAnchorElement;
    expect(anchor.download).toBe("repocheck-example-project-with-a-long-name.html");
    if (originalCreateObjectURL) Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreateObjectURL });
    else Reflect.deleteProperty(URL, "createObjectURL");
  });

  it("keeps the report link and HTML export bound to the URL that was scanned", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(apiResponse(makeReport()));
    const createObjectURL = vi.fn(() => "blob:repocheck-bound-url");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<App />);
    await submitRepository(user);
    await screen.findByText("example/project-with-a-long-name");

    const input = screen.getByLabelText("Repository location");
    await user.clear(input);
    await user.type(input, "https://github.com/other/repository");
    expect(screen.getByRole("link", { name: /View on GitHub/ }).getAttribute("href")).toBe(repositoryUrl);
    await user.click(screen.getByRole("button", { name: "Export HTML report" }));

    const blob = createObjectURL.mock.calls[0][0] as Blob;
    const exportedHtml = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
    expect(exportedHtml).toContain(`href="${repositoryUrl}"`);
    expect(exportedHtml).not.toContain("https://github.com/other/repository");
  });

  it("shows compatible report comparison scores from an uploaded JSON report", async () => {
    const user = userEvent.setup();
    const current = makeReport();
    const previous = { ...current, score: 80 };
    fetchMock.mockResolvedValue(apiResponse(current));
    render(<App />);
    await submitRepository(user);
    await screen.findByText("example/project-with-a-long-name");
    const file = new File([JSON.stringify(previous)], "previous.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: async () => JSON.stringify(previous) });
    fireEvent.change(screen.getByLabelText("Choose previous JSON report"), { target: { files: [file] } });

    expect(await screen.findByText("80/100")).toBeTruthy();
    expect(screen.getByText("88/100")).toBeTruthy();
    expect(screen.getByText("+8")).toBeTruthy();
  });
});
