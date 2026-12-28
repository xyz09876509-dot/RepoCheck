import { describe, expect, it } from "vitest";
import { InventorySnapshotStore, type InventoryPage } from "../src/inventory-snapshots.js";
import type { RepositoryInventory, TreeObject } from "../src/inventory.js";

const commitSha = "c".repeat(40);
const blobSha = "a".repeat(40);

function entry(path: string, type: TreeObject["type"] = "blob", size = 7, sha = blobSha): TreeObject {
  if (type === "blob") return { path, type, mode: "100644", sha, size };
  if (type === "tree") return { path, type, mode: "040000", sha };
  return { path, type, mode: "160000", sha };
}

function inventory(entries: TreeObject[], complete = true, version: 1 | 2 = 1): RepositoryInventory {
  const files = entries.filter(item => item.type === "blob");
  const trackedBytes = files.reduce((sum, item) => sum + (item.size ?? 0), 0);
  return {
    inventorySchemaVersion: version, analysisMode: "inventory",
    coverage: { inventoryComplete: complete, filesInventoried: files.length, filesRetrieved: 0, filesContentInspected: 0, filesMetadataOnly: files.length, filesSkippedByReason: {}, bytesInventoried: trackedBytes, bytesRetrieved: 0, bytesContentInspected: 0, limitations: [] },
    repository: "octo/demo", commitSha, reportedRepositorySizeKiB: 1, complete, recursiveTreeTruncated: !complete, githubRequests: 3,
    entriesInspected: entries.length, fileCount: files.length, blobCount: files.length, trackedBytes,
    symlinkCount: files.filter(item => item.mode === "120000").length, submoduleCount: entries.filter(item => item.type === "commit").length,
    largestFiles: [], largestDirectories: [], suggestionsAreHeuristic: true, treeEntries: entries
  };
}

function page(store: InventorySnapshotStore, first: InventoryPage, cursor = first.nextCursor, overrides: Record<string, unknown> = {}) {
  if (!cursor) throw new Error("Expected a next cursor");
  return store.page({ snapshotId: first.snapshotId, commitSha: first.commitSha, cursor, ...overrides });
}

describe("bounded inventory snapshots", () => {
  it("creates a commit-pinned snapshot and returns bounded metadata pages without collapsing shared blob SHAs", () => {
    const store = new InventorySnapshotStore({ pageSize: 2, cleanupIntervalMs: 60_000 });
    try {
      const result = store.create(inventory([entry("z.ts"), entry("a.ts"), entry("m.ts")], true, 2));
      const next = page(store, result);
      expect(result).toMatchObject({ inventorySchemaVersion: 3, sourceInventorySchemaVersion: 2, repository: "octo/demo", commitSha, inventoryComplete: true, lowerBound: false, exclusionEligible: true, pageSize: 2 });
      expect(result.entries.map(item => item.path)).toEqual(["a.ts", "m.ts"]);
      expect(result.entries.map(item => item.classification)).toEqual(["source-code", "source-code"]);
      expect(result.entries.every(item => item.contentInspectionStatus === "metadata-only" && item.gitLfsPointerStatus === "not-checked")).toBe(true);
      expect(next.entries.map(item => item.path)).toEqual(["z.ts"]);
      expect(next.nextCursor).toBeNull();
      expect([...result.entries, ...next.entries].map(item => item.sha)).toEqual([blobSha, blobSha, blobSha]);
    } finally { store.close(); }
  });

  it("classifies files beyond the old top-20 summary from metadata only, including large blobs", () => {
    const store = new InventorySnapshotStore({ pageSize: 10, cleanupIntervalMs: 60_000 });
    try {
      const entries = [entry("src", "tree"), ...Array.from({ length: 25 }, (_, index) => entry(`src/file-${String(index).padStart(2, "0")}.ts`, "blob", 10)), entry("weights", "tree")];
      entries.push(entry("weights/model.gguf", "blob", 6 * 1024 * 1024 * 1024));
      entries.push(entry("README.md", "blob", 20));
      const first = store.create(inventory(entries));
      const pages = [first];
      while (pages.at(-1)?.nextCursor) pages.push(page(store, pages.at(-1)!));
      const all = pages.flatMap(item => item.entries);
      expect(all).toHaveLength(29);
      expect(all.find(item => item.path === "src/file-24.ts")).toMatchObject({ classification: "source-code", classificationMethod: "extension", classificationConfidence: "medium", contentInspectionStatus: "metadata-only" });
      expect(all.find(item => item.path === "weights/model.gguf")).toMatchObject({ classification: "ai-model", classificationConfidence: "medium", contentInspectionStatus: "metadata-only", size: 6 * 1024 * 1024 * 1024 });
      expect(all.find(item => item.path === "README.md")?.classification).toBe("documentation");
    } finally { store.close(); }
  });

  it("applies validated category and confidence filters with stable cursor-bound paging", () => {
    const store = new InventorySnapshotStore({ pageSize: 1, cleanupIntervalMs: 60_000 });
    try {
      const first = store.create(inventory([
        entry("a.ts"), entry("b.js"), entry("c.unknown"), entry("docs/guide.md"),
        entry("docs", "tree"), entry("vendor", "tree"), entry("vendor/lib.bin"), entry("dist", "tree"), entry("dist/out.js")
      ]), undefined, undefined, undefined, { categories: ["source-code", "generated"], confidence: ["medium", "low"] });
      expect(first.entries).toMatchObject([{ path: "a.ts", classification: "source-code", classificationConfidence: "medium" }]);
      const second = page(store, first);
      expect(second.entries).toMatchObject([{ path: "b.js", classification: "source-code", classificationConfidence: "medium" }]);
      const third = page(store, second);
      expect(third.entries).toMatchObject([{ path: "dist", classification: "generated", classificationConfidence: "low", contentInspectionStatus: "not-requested" }]);
      expect(third.nextCursor).toBeTruthy();
      const fourth = page(store, third);
      expect(fourth.entries).toMatchObject([{ path: "dist/out.js", classification: "generated", classificationConfidence: "low" }]);
      expect(fourth.nextCursor).toBeNull();
      expect(() => page(store, first, first.nextCursor, { filters: { categories: ["image"] } })).toThrow("settings do not match");
      expect(() => page(store, first, first.nextCursor, { pageSize: 2 })).toThrow("settings do not match");
    } finally { store.close(); }
  });

  it("preserves a one-pass filtered result across cursor pages for varied filters", () => {
    const store = new InventorySnapshotStore({ pageSize: 3, cleanupIntervalMs: 60_000 });
    try {
      const entries = [entry("src", "tree"), entry("docs", "tree"), entry("dist", "tree"), entry("vendor", "tree")];
      for (let index = 0; index < 37; index++) {
        const categoryPath = index % 4 === 0 ? "src" : index % 4 === 1 ? "docs" : index % 4 === 2 ? "dist" : "vendor";
        const extension = categoryPath === "src" ? "ts" : categoryPath === "docs" ? "md" : "js";
        entries.push(entry(`${categoryPath}/file-${String(index).padStart(2, "0")}.${extension}`, "blob", index));
      }
      const filters = { categories: ["source-code", "generated"] as const, confidence: ["medium", "low"] as const };
      const first = store.create(inventory(entries), undefined, undefined, undefined, filters);
      const expected = ["dist", ...entries.filter(item => item.type === "blob" && (/\.ts$|\.js$/.test(item.path)) && !item.path.startsWith("vendor/")).map(item => item.path)].sort();
      const actual = [...first.entries.map(item => item.path)];
      let current = first;
      while (current.nextCursor) {
        current = page(store, current);
        actual.push(...current.entries.map(item => item.path));
      }
      expect(actual).toEqual(expected);
      expect(new Set(actual).size).toBe(actual.length);
    } finally { store.close(); }
  });

  it("rejects malformed classification filters and represents symlinks and submodules without content claims", () => {
    const store = new InventorySnapshotStore({ cleanupIntervalMs: 60_000 });
    try {
      expect(() => store.reserve(undefined, undefined, { categories: ["not-a-category"] })).toThrow("category filters are invalid");
      expect(() => store.reserve(undefined, undefined, { confidence: ["high", "high"] })).toThrow("confidence filters are invalid");
      const first = store.create(inventory([
        { path: "link.ts", type: "blob", mode: "120000", sha: blobSha, size: 12 },
        entry("vendor", "tree"), entry("vendor/lib", "commit", 0, "d".repeat(40)), entry("mystery.xyz")
      ]));
      expect(first.entries.find(item => item.path === "link.ts")).toMatchObject({ classification: "unknown-file", classificationMethod: "git-metadata", classificationConfidence: "unknown", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" });
      expect(first.entries.find(item => item.path === "vendor")).toMatchObject({ type: "tree", classification: "dependency", contentInspectionStatus: "not-requested" });
      expect(first.entries.find(item => item.path === "vendor/lib")).toMatchObject({ type: "commit", classification: null, classificationMethod: "git-metadata", contentInspectionStatus: "not-requested" });
      expect(first.entries.find(item => item.path === "mystery.xyz")).toMatchObject({ classification: "unknown-file", classificationMethod: "unknown", classificationConfidence: "unknown" });
    } finally { store.close(); }
  });

  it.each([1_000, 10_000])("pages through %s entries without duplicates or omissions", count => {
    const store = new InventorySnapshotStore({ pageSize: 100, cleanupIntervalMs: 60_000 });
    try {
      const entries = Array.from({ length: count }, (_, index) => entry(`file-${String(index).padStart(5, "0")}.ts`, "blob", index));
      const first = store.create(inventory(entries));
      const collected = [...first.entries];
      let current = first;
      while (current.nextCursor) {
        current = page(store, current);
        collected.push(...current.entries);
      }
      expect(collected).toHaveLength(count);
      expect(new Set(collected.map(item => item.path)).size).toBe(count);
      expect(collected.map(item => item.path)).toEqual([...collected.map(item => item.path)].sort());
      expect(collected[0].path).toBe("file-00000.ts");
      expect(collected.at(-1)?.path).toBe(`file-${String(count - 1).padStart(5, "0")}.ts`);
    } finally { store.close(); }
  });

  it("accepts the existing maximum inventory entry count without returning the entire list", () => {
    const store = new InventorySnapshotStore({ pageSize: 100, cleanupIntervalMs: 60_000 });
    try {
      const first = store.create(inventory(Array.from({ length: 20_000 }, (_, index) => entry(`file-${String(index).padStart(5, "0")}`))));
      expect(first.entries).toHaveLength(100);
      expect(first.nextCursor).toBeTruthy();
    } finally { store.close(); }
  });

  it("marks incomplete snapshot totals as lower bounds and disables exclusion eligibility", () => {
    const store = new InventorySnapshotStore({ pageSize: 1, cleanupIntervalMs: 60_000 });
    try {
      const first = store.create(inventory([entry("known.ts"), entry("known-dir", "tree")], false));
      const next = page(store, first);
      expect(first).toMatchObject({ inventoryComplete: false, lowerBound: true, lowerBoundTotals: { files: 1, trackedBytes: 7 }, exclusionEligible: false });
      expect(next).toMatchObject({ inventoryComplete: false, lowerBound: true, exclusionEligible: false });
    } finally { store.close(); }
  });

  it("rejects duplicate paths and unsafe paths while retaining distinct paths with duplicate blob SHAs", () => {
    const store = new InventorySnapshotStore({ cleanupIntervalMs: 60_000 });
    try {
      expect(() => store.create(inventory([entry("same.ts"), entry("same.ts")]))).toThrow("duplicate tree paths");
      expect(() => store.create(inventory([entry("../escape.ts")]))).toThrow("invalid tree metadata");
      const first = store.create(inventory([entry("a.ts"), entry("b.ts")]));
      expect(first.entries.map(item => item.path)).toEqual(["a.ts", "b.ts"]);
      expect(first.entries[0].sha).toBe(first.entries[1].sha);
    } finally { store.close(); }
  });

  it("rejects tampered, malformed, expired, mismatched-commit, and mismatched-snapshot cursors", () => {
    let now = 1000;
    const store = new InventorySnapshotStore({ pageSize: 1, ttlMs: 100, now: () => now, cleanupIntervalMs: 60_000 });
    try {
      const first = store.create(inventory([entry("a.ts"), entry("b.ts")]));
      const cursor = first.nextCursor!;
      const tampered = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
      expect(() => page(store, first, tampered)).toThrow("cursor is invalid");
      expect(() => store.page({ snapshotId: first.snapshotId, commitSha: "d".repeat(40), cursor })).toThrow("does not match its pinned snapshot");
      expect(() => store.page({ snapshotId: "another-snapshot-id", commitSha, cursor })).toThrow("snapshot has expired");
      const second = store.create(inventory([entry("x.ts"), entry("y.ts")]));
      expect(() => store.page({ snapshotId: second.snapshotId, commitSha, cursor })).toThrow("does not match the requested snapshot and commit");
      now = 1100;
      expect(() => page(store, first)).toThrow("snapshot has expired");
      expect(() => page(store, second)).toThrow("snapshot has expired");
    } finally { store.close(); }
  });

  it("reclaims expired snapshots and rejects capacity exhaustion clearly", () => {
    let now = 10;
    const store = new InventorySnapshotStore({ maxSnapshots: 1, maxTotalEntries: 2, maxEstimatedBytes: 10_000, ttlMs: 50, now: () => now, cleanupIntervalMs: 60_000 });
    try {
      store.create(inventory([entry("a.ts"), entry("b.ts")]));
      expect(() => store.create(inventory([entry("c.ts")]))).toThrow("temporarily at capacity");
      now = 60;
      const fresh = store.create(inventory([entry("c.ts")]));
      expect(fresh.entries.map(item => item.path)).toEqual(["c.ts"]);
      expect(() => store.create(inventory([entry("d.ts"), entry("e.ts"), entry("f.ts")]))).toThrow("temporarily at capacity");
    } finally { store.close(); }
  });

  it("enforces page size and response byte bounds and binds paging settings to the cursor", () => {
    const store = new InventorySnapshotStore({ pageSize: 2, maxPageSize: 3, maxPageResponseBytes: 20_000, cleanupIntervalMs: 60_000 });
    try {
      expect(() => store.create(inventory([entry("a.ts")]), undefined, 4)).toThrow("outside the allowed range");
      const first = store.create(inventory([entry("a.ts"), entry("b.ts"), entry("c.ts")]));
      expect(() => page(store, first, first.nextCursor, { pageSize: 3 })).toThrow("settings do not match");
      expect(() => page(store, first, first.nextCursor, { sort: "size-descending" })).toThrow("settings do not match");
      expect(() => page(store, first, first.nextCursor, { filters: { categories: ["source-code"] } })).toThrow("settings do not match");
    } finally { store.close(); }
    const tinyResponse = new InventorySnapshotStore({ pageSize: 1, maxPageResponseBytes: 100, cleanupIntervalMs: 60_000 });
    try { expect(() => tinyResponse.create(inventory([entry("long-file-name.ts")]))).toThrow("safe response limit"); }
    finally { tinyResponse.close(); }
  });

  it("rejects cancellation and clears state on normal close", () => {
    const store = new InventorySnapshotStore({ pageSize: 1, cleanupIntervalMs: 60_000 });
    const controller = new AbortController();
    controller.abort();
    expect(() => store.create(inventory([entry("a.ts")]), controller.signal)).toThrow("cancelled");
    const first = store.create(inventory([entry("a.ts"), entry("b.ts")]));
    store.close();
    expect(() => page(store, first)).toThrow("temporarily unavailable");
  });

  it("handles concurrent reads of the same cursor without changing page boundaries", async () => {
    const store = new InventorySnapshotStore({ pageSize: 1, cleanupIntervalMs: 60_000 });
    try {
      const first = store.create(inventory([entry("a.ts"), entry("b.ts"), entry("c.ts")]));
      const results = await Promise.all([page(store, first), page(store, first), page(store, first)]);
      expect(results.map(result => result.entries.map(item => item.path))).toEqual([["b.ts"], ["b.ts"], ["b.ts"]]);
      expect(results.every(result => result.nextCursor !== null)).toBe(true);
      const following = results.map(result => page(store, first, result.nextCursor));
      expect(following.map(result => result.entries.map(item => item.path))).toEqual([["c.ts"], ["c.ts"], ["c.ts"]]);
    } finally { store.close(); }
  });

  it("represents symlinks as blobs and submodules as separate commit entries", () => {
    const store = new InventorySnapshotStore({ pageSize: 10, cleanupIntervalMs: 60_000 });
    try {
      const first = store.create(inventory([{ path: "link.ts", type: "blob", mode: "120000", sha: blobSha, size: 12 }, entry("vendor", "tree"), entry("vendor/lib", "commit", 0, "d".repeat(40))]));
      expect(first.entries.find(item => item.path === "link.ts")?.mode).toBe("120000");
      expect(first.entries.find(item => item.path === "vendor/lib")).toMatchObject({ type: "commit", mode: "160000" });
    } finally { store.close(); }
  });

  it("counts concurrent reservations against the eight-snapshot cap and releases them", async () => {
    const store = new InventorySnapshotStore({ cleanupIntervalMs: 60_000 });
    try {
      const outcomes = await Promise.allSettled(Array.from({ length: 9 }, () => Promise.resolve().then(() => store.reserve())));
      expect(outcomes.filter(item => item.status === "fulfilled")).toHaveLength(8);
      expect(outcomes.filter(item => item.status === "rejected")).toHaveLength(1);
      for (const outcome of outcomes) if (outcome.status === "fulfilled") store.releaseReservation(outcome.value);
      expect(() => store.reserve()).not.toThrow();
    } finally { store.close(); }
  });

  it("expires abandoned reservations so they cannot occupy capacity permanently", () => {
    let now = 100;
    const store = new InventorySnapshotStore({ maxSnapshots: 1, now: () => now, cleanupIntervalMs: 60_000 });
    try {
      store.reserve();
      now += 65_001;
      store.sweepExpired();
      const replacement = store.reserve();
      store.releaseReservation(replacement);
    } finally { store.close(); }
  });

  it("accounts entries before retaining them and releases failed reservations without inserting a snapshot", () => {
    const store = new InventorySnapshotStore({ maxSnapshots: 1, maxTotalEntries: 2, maxEstimatedBytes: 500, cleanupIntervalMs: 60_000 });
    try {
      const reservation = store.reserve();
      const tooLarge = inventory([entry("a".repeat(300)), entry("b.ts")]);
      expect(() => store.createReserved(tooLarge, reservation)).toThrow("temporarily at capacity");
      const next = store.create(inventory([entry("small.ts")]));
      expect(next.entries.map(item => item.path)).toEqual(["small.ts"]);
    } finally { store.close(); }
  });

  it("rejects missing tree parents, blob-as-parent, tree/blob conflicts, and duplicate paths", () => {
    const store = new InventorySnapshotStore({ cleanupIntervalMs: 60_000 });
    try {
      expect(() => store.create(inventory([entry("missing/child.ts")]))).toThrow("inconsistent tree parent");
      expect(() => store.create(inventory([entry("parent.ts"), entry("parent.ts/child.ts")]))).toThrow("inconsistent tree parent");
      expect(() => store.create(inventory([entry("same"), entry("same", "tree")]))).toThrow("duplicate tree paths");
      expect(() => store.create(inventory([entry("dir", "tree"), entry("dir/child.ts")]))).not.toThrow();
    } finally { store.close(); }
  });

  it("releases a reservation after cancellation and timeout-shaped failures", () => {
    const store = new InventorySnapshotStore({ maxSnapshots: 1, cleanupIntervalMs: 60_000 });
    try {
      const cancelledReservation = store.reserve();
      const controller = new AbortController();
      controller.abort();
      expect(() => store.createReserved(inventory([entry("a.ts")]), cancelledReservation, controller.signal)).toThrow("cancelled");
      const timeoutReservation = store.reserve();
      expect(() => store.createReserved(inventory([entry("a.ts")]), timeoutReservation, AbortSignal.abort())).toThrow("cancelled");
      const fresh = store.reserve();
      store.releaseReservation(fresh);
    } finally { store.close(); }
  });
});
