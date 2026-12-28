import { useEffect, useMemo, useRef, useState } from "react";

type Classification = "source-code" | "configuration" | "documentation" | "image" | "video" | "audio" | "3d-model" | "ai-model" | "dataset" | "archive" | "generated" | "dependency" | "git-lfs-pointer" | "unknown-binary" | "unknown-file";
type Confidence = "high" | "medium" | "low" | "unknown";
type Entry = { path: string; type: "blob" | "tree" | "commit"; mode: string; sha: string; size?: number; classification: Classification | null; classificationMethod: "extension" | "filename" | "path" | "git-metadata" | "bounded-content" | "unknown"; classificationConfidence: Confidence; contentInspectionStatus: "not-requested" | "metadata-only" | "inspected" | "skipped-limit" | "failed"; gitLfsPointerStatus: "not-checked" | "pointer" | "not-pointer" | "unknown" };
type Page = { inventorySchemaVersion: 3; sourceInventorySchemaVersion: 1 | 2; snapshotId: string; repository: string; commitSha: string; inventoryComplete: boolean; lowerBound: boolean; lowerBoundTotals: { files: number; trackedBytes: number }; exclusionEligible: boolean; pageSize: number; entries: Entry[]; nextCursor: string | null; createdAt: number; expiresAt: number };
type Filters = { categories: Classification[]; confidence: Confidence[] };
type Summary = { commitSha: string; complete: boolean; githubRequests: number; entriesInspected: number; fileCount: number; blobCount: number; trackedBytes: number; symlinkCount: number; submoduleCount: number };

const CATEGORIES: Classification[] = ["source-code", "configuration", "documentation", "image", "video", "audio", "3d-model", "ai-model", "dataset", "archive", "generated", "dependency", "git-lfs-pointer", "unknown-binary", "unknown-file"];
const CONFIDENCE: Confidence[] = ["high", "medium", "low", "unknown"];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

async function readApiResponse(response: Response): Promise<unknown> {
  let value: unknown;
  try { value = await response.json(); }
  catch { throw new Error("The API returned an invalid inventory response."); }
  if (!response.ok) {
    const message = value && typeof value === "object" ? (value as Record<string, unknown>).error : undefined;
    const error = new Error(typeof message === "string" ? message : "The inventory request failed.");
    if (response.status === 410) error.name = "SnapshotExpiredError";
    throw error;
  }
  return value;
}

function normalizePage(value: unknown): Page {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The API response did not contain a compatible inventory page.");
  const raw = value as Record<string, unknown>;
  if (raw.inventorySchemaVersion !== 3 || typeof raw.snapshotId !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(raw.snapshotId) || typeof raw.repository !== "string" || typeof raw.commitSha !== "string" || !/^[a-f0-9]{40}$/i.test(raw.commitSha) || typeof raw.inventoryComplete !== "boolean" || typeof raw.lowerBound !== "boolean" || raw.lowerBound !== !raw.inventoryComplete || typeof raw.exclusionEligible !== "boolean" || raw.exclusionEligible !== raw.inventoryComplete || !raw.lowerBoundTotals || typeof raw.lowerBoundTotals !== "object" || !Array.isArray(raw.entries) || !Number.isSafeInteger(raw.pageSize) || (raw.pageSize as number) < 1 || (raw.pageSize as number) > 100 || raw.entries.length > (raw.pageSize as number) || !Number.isSafeInteger(raw.expiresAt) || !(raw.nextCursor === null || (typeof raw.nextCursor === "string" && raw.nextCursor.length <= 4096))) throw new Error("The API response did not contain a compatible inventory page.");
  const totals = raw.lowerBoundTotals as Record<string, unknown>;
  if (!Number.isSafeInteger(totals.files) || (totals.files as number) < 0 || !Number.isSafeInteger(totals.trackedBytes) || (totals.trackedBytes as number) < 0) throw new Error("The API response contained invalid inventory totals.");
  const entries = raw.entries.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("The API response contained an invalid inventory entry.");
    const entry = item as Record<string, unknown>;
    if (typeof entry.path !== "string" || !entry.path || entry.path.length > 4096 || !["blob", "tree", "commit"].includes(String(entry.type)) || typeof entry.mode !== "string" || typeof entry.sha !== "string" || !/^[a-f0-9]{40}$/i.test(entry.sha)) throw new Error("The API response contained an invalid inventory entry.");
    const classification = entry.classification === null ? null : CATEGORIES.find(category => category === entry.classification);
    const method = ["extension", "filename", "path", "git-metadata", "bounded-content", "unknown"].find(candidate => candidate === entry.classificationMethod);
    const confidence = CONFIDENCE.find(candidate => candidate === entry.classificationConfidence);
    const inspection = ["not-requested", "metadata-only", "inspected", "skipped-limit", "failed"].find(candidate => candidate === entry.contentInspectionStatus);
    const lfs = ["not-checked", "pointer", "not-pointer", "unknown"].find(candidate => candidate === entry.gitLfsPointerStatus);
    if ((entry.classification !== null && !classification) || !method || !confidence || !inspection || !lfs || (entry.type === "blob" && (!Number.isSafeInteger(entry.size) || (entry.size as number) < 0))) throw new Error("The API response contained invalid classification metadata.");
    return { path: entry.path, type: entry.type as Entry["type"], mode: entry.mode, sha: entry.sha, ...(typeof entry.size === "number" ? { size: entry.size } : {}), classification: classification ?? null, classificationMethod: method as Entry["classificationMethod"], classificationConfidence: confidence as Confidence, contentInspectionStatus: inspection as Entry["contentInspectionStatus"], gitLfsPointerStatus: lfs as Entry["gitLfsPointerStatus"] };
  });
  return { inventorySchemaVersion: 3, sourceInventorySchemaVersion: raw.sourceInventorySchemaVersion === 2 ? 2 : 1, snapshotId: raw.snapshotId, repository: raw.repository.slice(0, 500), commitSha: raw.commitSha, inventoryComplete: raw.inventoryComplete, lowerBound: raw.lowerBound, lowerBoundTotals: { files: totals.files as number, trackedBytes: totals.trackedBytes as number }, exclusionEligible: raw.exclusionEligible, pageSize: raw.pageSize as number, entries, nextCursor: raw.nextCursor as string | null, createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0, expiresAt: raw.expiresAt as number };
}

export function InventoryExplorer({ repositoryUrl, summary, githubToken, onCompletenessChange }: { repositoryUrl: string; summary: Summary; githubToken?: string; onCompletenessChange: (complete: boolean | null) => void }) {
  const [pages, setPages] = useState<Page[]>([]);
  const loadedEntriesRef = useRef<Entry[]>([]);
  const [entriesRevision, setEntriesRevision] = useState(0);
  const [pageIndex, setPageIndex] = useState(0);
  const [opening, setOpening] = useState(false);
  const [pageLoading, setPageLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [expired, setExpired] = useState(false);
  const [restartRequired, setRestartRequired] = useState(false);
  const [search, setSearch] = useState("");
  const [categoryDraft, setCategoryDraft] = useState<Classification | "all">("all");
  const [confidenceDraft, setConfidenceDraft] = useState<Confidence | "all">("all");
  const [activeFilters, setActiveFilters] = useState<Filters>({ categories: [], confidence: [] });
  const requestGeneration = useRef(0);
  const activeController = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const loadedPaths = useRef(new Set<string>());
  const lastLoadedPath = useRef<string | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestGeneration.current++;
      activeController.current?.abort();
      activeController.current = null;
    };
  }, [repositoryUrl]);

  function beginRequest() {
    activeController.current?.abort();
    const controller = new AbortController();
    const generation = ++requestGeneration.current;
    activeController.current = controller;
    return { controller, generation, isCurrent: () => mounted.current && requestGeneration.current === generation && !controller.signal.aborted };
  }

  function appendable(entries: Entry[], knownPaths: Set<string>, previousPath?: string): string | undefined {
    let lastPath = previousPath;
    const pagePaths = new Set<string>();
    for (const entry of entries) {
      if (knownPaths.has(entry.path) || pagePaths.has(entry.path)) return `The API returned duplicate inventory path “${entry.path}”. Restart the explorer.`;
      if (lastPath !== undefined && entry.path <= lastPath) return `The API returned out-of-order inventory path “${entry.path}”. Restart the explorer.`;
      pagePaths.add(entry.path);
      lastPath = entry.path;
    }
    return undefined;
  }

  const current = pages[pageIndex];
  const loadedEntries = loadedEntriesRef.current;
  const filteredEntries = useMemo(() => loadedEntries.filter(entry => {
    const matchesCategory = activeFilters.categories.length === 0 || (entry.classification !== null && activeFilters.categories.includes(entry.classification));
    const matchesConfidence = activeFilters.confidence.length === 0 || activeFilters.confidence.includes(entry.classificationConfidence);
    return matchesCategory && matchesConfidence && entry.path.toLowerCase().includes(search.trim().toLowerCase());
  }), [entriesRevision, activeFilters, search]);
  const { categoryCounts, confidenceCounts } = useMemo(() => {
    const categories: Partial<Record<Classification, number>> = {};
    const confidence: Record<Confidence, number> = { high: 0, medium: 0, low: 0, unknown: 0 };
    for (const entry of loadedEntries) {
      if (!entry.classification) continue;
      categories[entry.classification] = (categories[entry.classification] ?? 0) + 1;
      confidence[entry.classificationConfidence]++;
    }
    return { categoryCounts: categories, confidenceCounts: confidence };
  }, [entriesRevision]);

  async function openExplorer(filters: Filters = activeFilters) {
    const request = beginRequest();
    setOpening(true);
    setPageLoading(false);
    setError("");
    setNotice("");
    setExpired(false);
    setRestartRequired(false);
    setPages([]);
    loadedEntriesRef.current.length = 0;
    setEntriesRevision(revision => revision + 1);
    loadedPaths.current.clear();
    lastLoadedPath.current = undefined;
    setPageIndex(0);
    onCompletenessChange(null);
    try {
      const response = await fetch("/api/inventory/snapshots", { method: "POST", headers: { "content-type": "application/json", ...(githubToken ? { "x-repocheck-github-token": githubToken } : {}) }, body: JSON.stringify({ repositoryUrl, pageSize: 50, filters }), signal: request.controller.signal });
      const page = normalizePage(await readApiResponse(response));
      if (!request.isCurrent()) return;
      const invalidPaths = appendable(page.entries, loadedPaths.current);
      if (invalidPaths) throw new Error(invalidPaths);
      for (const entry of page.entries) loadedPaths.current.add(entry.path);
      lastLoadedPath.current = page.entries.at(-1)?.path;
      setPages([page]);
      loadedEntriesRef.current.push(...page.entries);
      setEntriesRevision(revision => revision + 1);
      setActiveFilters(filters);
      onCompletenessChange(page.inventoryComplete);
      if (page.commitSha.toLowerCase() !== summary.commitSha.toLowerCase()) setNotice("Repository branch changed after the summary preview. The explorer is pinned to the commit shown below; preview the summary again if you need matching totals.");
    } catch (cause) {
      if (!request.isCurrent()) return;
      if (request.controller.signal.aborted || (cause instanceof Error && cause.name === "AbortError")) return;
      const reason = cause instanceof Error ? cause.message : "Could not load the inventory explorer.";
      setError(reason);
      if (reason.includes("Restart the explorer.")) setRestartRequired(true);
      if (cause instanceof Error && cause.name === "SnapshotExpiredError") { setExpired(true); onCompletenessChange(false); }
    } finally { if (request.isCurrent()) { setOpening(false); activeController.current = null; } }
  }

  async function loadNextPage() {
    if (!current?.nextCursor || pageLoading || expired) return;
    if (pageIndex < pages.length - 1) { setPageIndex(index => index + 1); return; }
    const request = beginRequest();
    setPageLoading(true);
    setError("");
    try {
      const response = await fetch("/api/inventory/snapshots/page", { method: "POST", headers: { "content-type": "application/json", ...(githubToken ? { "x-repocheck-github-token": githubToken } : {}) }, body: JSON.stringify({ snapshotId: current.snapshotId, commitSha: current.commitSha, cursor: current.nextCursor }), signal: request.controller.signal });
      const next = normalizePage(await readApiResponse(response));
      if (!request.isCurrent()) return;
      if (next.snapshotId !== current.snapshotId || next.commitSha !== current.commitSha) throw new Error("The API returned a page from a different inventory snapshot. Restart the explorer.");
      const invalidPaths = appendable(next.entries, loadedPaths.current, lastLoadedPath.current);
      if (invalidPaths) throw new Error(invalidPaths);
      for (const entry of next.entries) loadedPaths.current.add(entry.path);
      lastLoadedPath.current = next.entries.at(-1)?.path ?? lastLoadedPath.current;
      setPages(existing => [...existing, next]);
      loadedEntriesRef.current.push(...next.entries);
      setEntriesRevision(revision => revision + 1);
      setPageIndex(index => index + 1);
      onCompletenessChange(next.inventoryComplete);
    } catch (cause) {
      if (!request.isCurrent()) return;
      if (request.controller.signal.aborted || (cause instanceof Error && cause.name === "AbortError")) return;
      const reason = cause instanceof Error ? cause.message : "Could not load the next inventory page.";
      setError(reason);
      if (reason.includes("Restart the explorer.")) setRestartRequired(true);
      if (cause instanceof Error && cause.name === "SnapshotExpiredError") { setExpired(true); onCompletenessChange(false); }
    } finally { if (request.isCurrent()) { setPageLoading(false); activeController.current = null; } }
  }

  function applyFilters() {
    const filters: Filters = { categories: categoryDraft === "all" ? [] : [categoryDraft], confidence: confidenceDraft === "all" ? [] : [confidenceDraft] };
    void openExplorer(filters);
  }

  const sameCommit = current && current.commitSha.toLowerCase() === summary.commitSha.toLowerCase();
  const summaryTotalsAreLowerBound = Boolean(current?.lowerBound || !summary.complete);
  const summaryDirectoryCount = summary.entriesInspected - summary.blobCount - summary.submoduleCount;

  return <section className="inventory-explorer" aria-labelledby="explorer-title" aria-busy={opening || pageLoading}>
    {!current && <div className="explorer-launch"><div><h3 id="explorer-title">Explore inventory entries</h3><p>Browse pinned pages with metadata-based classifications. Repository file contents are not downloaded.</p></div><button type="button" className="explorer-primary" disabled={opening} onClick={() => void openExplorer({ categories: [], confidence: [] })}>{opening ? "Opening explorer…" : "Open inventory explorer"}</button></div>}
    {opening && <p className="explorer-status" role="status">Creating a bounded inventory snapshot and loading its first page…</p>}
    {error && !current && <div className={expired ? "explorer-alert warning" : "explorer-alert"} role={expired ? "status" : "alert"}><p>{error}</p>{expired && <button type="button" onClick={() => void openExplorer({ categories: [], confidence: [] })}>Restart inventory explorer</button>}{!expired && !opening && <button type="button" onClick={() => void openExplorer({ categories: [], confidence: [] })}>Retry explorer</button>}</div>}
    {current && <>
      <div className="explorer-heading"><div><span className="section-kicker">CLASSIFIED INVENTORY</span><h3 id="explorer-title">{current.repository}</h3></div><span className={`inventory-state ${current.inventoryComplete ? "complete" : "partial"}`}>{current.inventoryComplete ? "Complete inventory" : "Incomplete lower-bound inventory"}</span></div>
      {current.lowerBound && <p className="explorer-alert warning" role="status"><strong>Lower-bound inventory:</strong> the visible entries and totals are only the entries RepoCheck could retrieve. Other repository entries may be missing. Exclusion-based selective scanning stays disabled for this inventory.</p>}
      {notice && <p className="explorer-alert warning" role="status">{notice}</p>}
      {!sameCommit && <p className="explorer-alert warning" role="status">The summary preview is pinned to a different commit. Explorer totals below come from commit <code>{current.commitSha}</code>; summary-only directory, symlink, submodule, and request counts are not combined with it.</p>}
      {expired && <p className="explorer-alert warning" role="status">This snapshot expired. Cached pages are marked stale. Restart the explorer to view a current snapshot.</p>}
      <p className="explorer-commit">Pinned commit <code>{current.commitSha}</code>. Classification is based on repository metadata; it does not verify file contents. LFS pointer status is not checked.</p>
      <div className="explorer-metrics" aria-label="Inventory overview">
        <div><strong>{current.lowerBound ? "At least " : ""}{current.lowerBoundTotals.files.toLocaleString()}</strong><span>Tracked blobs</span></div>
        <div><strong>{current.lowerBound ? "At least " : ""}{formatBytes(current.lowerBoundTotals.trackedBytes)}</strong><span>Tracked blob bytes</span></div>
        <div><strong>{sameCommit && summaryDirectoryCount >= 0 ? `${summaryTotalsAreLowerBound ? "At least " : ""}${summaryDirectoryCount.toLocaleString()}` : "—"}</strong><span>{summaryTotalsAreLowerBound ? "Known directories" : "Directories"}</span></div>
        <div><strong>{sameCommit ? `${summaryTotalsAreLowerBound ? "At least " : ""}${summary.symlinkCount.toLocaleString()}` : "—"}</strong><span>{summaryTotalsAreLowerBound ? "Known symlinks" : "Symlinks"}</span></div>
        <div><strong>{sameCommit ? `${summaryTotalsAreLowerBound ? "At least " : ""}${summary.submoduleCount.toLocaleString()}` : "—"}</strong><span>{summaryTotalsAreLowerBound ? "Known submodules" : "Submodules"}</span></div>
        <div><strong>{sameCommit ? summary.githubRequests.toLocaleString() : "—"}</strong><span>GitHub requests for summary preview</span></div>
      </div>
      <p className="explorer-note">Directories, symlinks, and submodules are separate Git tree entries. No entry is excluded automatically. Size sorting is unavailable because the API cursor is path-ordered.</p>
      <section className="classification-summary" aria-label="Classification summary">
        <div className="explorer-section-title"><h4>Classification summary</h4><span>{loadedEntries.length.toLocaleString()} entries loaded across {pages.length} page(s)</span></div>
        {CATEGORIES.some(category => categoryCounts[category]) ? <ul className="classification-counts">{CATEGORIES.filter(category => categoryCounts[category]).map(category => <li key={category}><span>{category}</span><strong>{categoryCounts[category]}</strong></li>)}</ul> : <p className="explorer-note">No classified file entries have been loaded yet.</p>}
        <div className="confidence-counts">{CONFIDENCE.map(level => <span key={level}>{level}: <strong>{confidenceCounts[level]}</strong></span>)}</div>
        <p className="explorer-note">Counts cover loaded pages only. Each file label is a metadata-based suggestion, not confirmation of actual contents. Files remain metadata-only; LFS pointer status is not checked.</p>
      </section>
      <section className="explorer-controls" aria-label="Inventory filters">
        <label htmlFor="inventory-search">Search loaded paths<input id="inventory-search" type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search path or filename" /></label>
        <label htmlFor="inventory-category">Category filter<select id="inventory-category" value={categoryDraft} onChange={event => setCategoryDraft(event.target.value as Classification | "all")}><option value="all">All categories</option>{CATEGORIES.map(category => <option key={category} value={category}>{category}</option>)}</select></label>
        <label htmlFor="inventory-confidence">Confidence filter<select id="inventory-confidence" value={confidenceDraft} onChange={event => setConfidenceDraft(event.target.value as Confidence | "all")}><option value="all">All confidence levels</option>{CONFIDENCE.map(level => <option key={level} value={level}>{level}</option>)}</select></label>
        <button type="button" className="filter-apply" disabled={opening || pageLoading} onClick={applyFilters}>Apply classification filters</button>
      </section>
      {activeFilters.categories.length > 0 || activeFilters.confidence.length > 0 ? <p className="explorer-note">Classification filters are bound to this snapshot cursor. Applying different filters starts a new snapshot and repeats the bounded Git tree inventory request.</p> : null}
      {pageLoading && <p className="explorer-status" role="status">Loading the next page…</p>}
      {error && !expired && <div className="explorer-alert" role="alert"><p>{error}</p>{restartRequired ? <button type="button" onClick={() => void openExplorer({ categories: [], confidence: [] })}>Restart inventory explorer</button> : <button type="button" disabled={pageLoading} onClick={() => void loadNextPage()}>Retry page</button>}</div>}
      {filteredEntries.length === 0 ? <p className="empty-state" role="status">{search || activeFilters.categories.length || activeFilters.confidence.length ? "No loaded entries match these search and filter settings. Load more pages or adjust the filters." : "This inventory page has no entries matching the selected filters."}</p> : <>
        <p className="explorer-result-count" aria-live="polite">Showing {filteredEntries.length.toLocaleString()} matching entries from {loadedEntries.length.toLocaleString()} loaded. Path search covers loaded pages only.</p>
        <ul className="explorer-list">{filteredEntries.map(entry => <li key={`${entry.path}:${entry.type}`}>
          <div className="explorer-row-main"><code>{entry.path}{entry.type === "tree" ? "/" : ""}</code><span className={`entry-kind ${entry.type}`}>{entry.type === "blob" ? "File" : entry.type === "tree" ? "Directory" : "Submodule"}</span><strong>{entry.type === "blob" && typeof entry.size === "number" ? formatBytes(entry.size) : "—"}</strong></div>
          <div className="explorer-badges"><span>{entry.classification ?? "Unclassified entry"}</span><span>{entry.classificationConfidence} confidence</span><span>{entry.contentInspectionStatus}</span><span>LFS: {entry.gitLfsPointerStatus}</span></div>
          <details><summary>Evidence and Git metadata</summary><dl><dt>Evidence method</dt><dd>{entry.classificationMethod}</dd><dt>Git mode</dt><dd><code>{entry.mode}</code></dd><dt>Blob/tree SHA</dt><dd><code>{entry.sha}</code></dd><dt>Content inspection</dt><dd>{entry.contentInspectionStatus === "metadata-only" ? "Metadata only; file contents were not inspected." : entry.contentInspectionStatus}</dd><dt>Git LFS pointer</dt><dd>{entry.gitLfsPointerStatus === "not-checked" ? "Not checked; no blob content was downloaded." : entry.gitLfsPointerStatus}</dd></dl></details>
        </li>)}</ul>
      </>}
      <nav className="explorer-pagination" aria-label="Inventory pages"><button type="button" disabled={pageIndex === 0 || pageLoading || expired || restartRequired} onClick={() => setPageIndex(index => Math.max(0, index - 1))}>Previous page</button><span>Loaded page {pageIndex + 1}{current.nextCursor ? " · more available" : " · end of snapshot"}</span><button type="button" disabled={!current.nextCursor || pageLoading || expired || restartRequired} onClick={() => void loadNextPage()}>{pageLoading ? "Loading…" : pageIndex < pages.length - 1 ? "Next page" : "Load next page"}</button></nav>
      {expired && <button className="explorer-primary" type="button" onClick={() => void openExplorer({ categories: [], confidence: [] })}>Restart inventory explorer</button>}
    </>}
  </section>;
}
