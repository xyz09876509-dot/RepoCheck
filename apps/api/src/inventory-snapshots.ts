import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PublicApiError } from "./service.js";
import { classifyInventoryDirectory, classifyInventoryFile, MAX_INVENTORY_DEPTH, type ContentInspectionStatus, type GitLfsPointerStatus, type InventoryClassification, type InventoryClassificationMethod, type InventoryConfidence, type InventoryFileClassification, type RepositoryInventory, type TreeObject } from "./inventory.js";

const CURSOR_VERSION = 2;
const SNAPSHOT_SCHEMA_VERSION = 3;
const DEFAULT_MAX_SNAPSHOTS = 8;
const DEFAULT_MAX_ENTRIES = 20_000;
const DEFAULT_MAX_ESTIMATED_BYTES = 16 * 1024 * 1024;
const DEFAULT_TTL_MS = 5 * 60_000;
const RESERVATION_TTL_MS = 65_000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_PAGE_RESPONSE_BYTES = 1024 * 1024;
const SHA_PATTERN = /^[a-f0-9]{40}$/i;

type CursorPayload = {
  version: 2;
  snapshotId: string;
  commitSha: string;
  expiresAt: number;
  afterPath: string | null;
  pageSize: number;
  sort: "path-ascending";
  filters: InventoryClassificationFilters;
};

export interface InventoryClassificationFilters {
  categories: readonly InventoryClassification[];
  confidence: readonly InventoryConfidence[];
}

export type InventoryPageEntry = TreeObject & {
  classification: InventoryClassification | null;
  classificationMethod: InventoryClassificationMethod;
  classificationConfidence: InventoryConfidence;
  contentInspectionStatus: ContentInspectionStatus;
  gitLfsPointerStatus: GitLfsPointerStatus;
};

interface StoredSnapshot {
  id: string;
  repository: string;
  commitSha: string;
  inventoryComplete: boolean;
  inventorySchemaVersion: 3;
  sourceInventorySchemaVersion: 1 | 2;
  createdAt: number;
  expiresAt: number;
  entries: readonly TreeObject[];
  fileCount: number;
  trackedBytes: number;
  estimatedBytes: number;
}

export interface InventoryPage {
  inventorySchemaVersion: 3;
  sourceInventorySchemaVersion: 1 | 2;
  snapshotId: string;
  repository: string;
  commitSha: string;
  inventoryComplete: boolean;
  lowerBound: boolean;
  lowerBoundTotals: { files: number; trackedBytes: number };
  exclusionEligible: boolean;
  pageSize: number;
  entries: InventoryPageEntry[];
  nextCursor: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface SnapshotStoreOptions {
  maxSnapshots?: number;
  maxTotalEntries?: number;
  maxEstimatedBytes?: number;
  ttlMs?: number;
  pageSize?: number;
  maxPageSize?: number;
  maxPageResponseBytes?: number;
  cleanupIntervalMs?: number;
  now?: () => number;
}

export interface SnapshotPageOptions {
  snapshotId: unknown;
  commitSha: unknown;
  cursor?: unknown;
  pageSize?: unknown;
  sort?: unknown;
  filters?: unknown;
  signal?: AbortSignal;
}

export interface InventorySnapshotReservation {
  readonly id: string;
  readonly pageSize: number;
  readonly sort: "path-ascending";
  readonly filters: InventoryClassificationFilters;
}

interface StoredReservation {
  value: InventorySnapshotReservation;
  expiresAt: number;
}

function badCursor(): PublicApiError {
  return new PublicApiError(400, "The inventory page cursor is invalid.");
}

function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new PublicApiError(504, "Inventory page request was cancelled.");
}

function isSafePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") && value.split("/").every(part => part.length > 0 && part !== "." && part !== "..");
}

function comparePath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const CLASSIFICATIONS: readonly InventoryClassification[] = ["source-code", "configuration", "documentation", "image", "video", "audio", "3d-model", "ai-model", "dataset", "archive", "generated", "dependency", "git-lfs-pointer", "unknown-binary", "unknown-file"];
const CONFIDENCE_TIERS: readonly InventoryConfidence[] = ["high", "medium", "low", "unknown"];

function normalizeFilters(value: unknown): InventoryClassificationFilters {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PublicApiError(400, "Inventory classification filters are invalid.");
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some(key => key !== "categories" && key !== "confidence")) throw new PublicApiError(400, "Inventory classification filters are invalid.");
  const categories = raw.categories === undefined ? [] : raw.categories;
  const confidence = raw.confidence === undefined ? [] : raw.confidence;
  if (!Array.isArray(categories) || categories.length > CLASSIFICATIONS.length || categories.some(item => typeof item !== "string" || !CLASSIFICATIONS.includes(item as InventoryClassification)) || new Set(categories).size !== categories.length) throw new PublicApiError(400, "Inventory category filters are invalid.");
  if (!Array.isArray(confidence) || confidence.length > CONFIDENCE_TIERS.length || confidence.some(item => typeof item !== "string" || !CONFIDENCE_TIERS.includes(item as InventoryConfidence)) || new Set(confidence).size !== confidence.length) throw new PublicApiError(400, "Inventory confidence filters are invalid.");
  return { categories: [...categories as InventoryClassification[]].sort(comparePath), confidence: [...confidence as InventoryConfidence[]].sort(comparePath) };
}

export class InventorySnapshotStore {
  private readonly snapshots = new Map<string, StoredSnapshot>();
  private readonly reservations = new Map<string, StoredReservation>();
  private readonly key = randomBytes(32);
  private readonly now: () => number;
  private readonly maxSnapshots: number;
  private readonly maxTotalEntries: number;
  private readonly maxEstimatedBytes: number;
  private readonly ttlMs: number;
  private readonly pageSize: number;
  private readonly maxPageSize: number;
  private readonly maxPageResponseBytes: number;
  private readonly cleanupTimer: ReturnType<typeof setInterval>;
  private usedEntries = 0;
  private usedEstimatedBytes = 0;
  private closed = false;

  constructor(options: SnapshotStoreOptions = {}) {
    this.maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
    this.maxTotalEntries = options.maxTotalEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEstimatedBytes = options.maxEstimatedBytes ?? DEFAULT_MAX_ESTIMATED_BYTES;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.maxPageSize = options.maxPageSize ?? MAX_PAGE_SIZE;
    this.maxPageResponseBytes = options.maxPageResponseBytes ?? MAX_PAGE_RESPONSE_BYTES;
    this.now = options.now ?? Date.now;
    for (const [value, name] of [[this.maxSnapshots, "snapshot count"], [this.maxTotalEntries, "snapshot entry budget"], [this.maxEstimatedBytes, "snapshot byte budget"], [this.ttlMs, "snapshot lifetime"], [this.pageSize, "page size"], [this.maxPageSize, "maximum page size"], [this.maxPageResponseBytes, "page response limit"]] as const) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid inventory snapshot ${name} configuration.`);
    }
    if (this.maxSnapshots > DEFAULT_MAX_SNAPSHOTS || this.maxTotalEntries > DEFAULT_MAX_ENTRIES || this.maxEstimatedBytes > DEFAULT_MAX_ESTIMATED_BYTES || this.ttlMs > DEFAULT_TTL_MS || this.pageSize > this.maxPageSize || this.maxPageSize > MAX_PAGE_SIZE || this.maxPageResponseBytes > MAX_PAGE_RESPONSE_BYTES) throw new Error("Inventory snapshot configuration exceeds a hard safety bound.");
    this.cleanupTimer = setInterval(() => this.sweepExpired(), options.cleanupIntervalMs ?? 30_000);
    this.cleanupTimer.unref?.();
  }

  create(inventory: RepositoryInventory, signal?: AbortSignal, requestedPageSize?: unknown, requestedSort?: unknown, requestedFilters?: unknown): InventoryPage {
    const reservation = this.reserve(requestedPageSize, requestedSort, requestedFilters);
    try { return this.createReserved(inventory, reservation, signal); }
    finally { this.releaseReservation(reservation); }
  }

  reserve(requestedPageSize?: unknown, requestedSort?: unknown, requestedFilters?: unknown): InventorySnapshotReservation {
    if (this.closed) throw new PublicApiError(503, "Inventory page service is temporarily unavailable.");
    this.sweepExpired();
    const pageSize = requestedPageSize === undefined ? this.pageSize : requestedPageSize;
    if (!Number.isSafeInteger(pageSize) || (pageSize as number) < 1 || (pageSize as number) > this.maxPageSize) throw new PublicApiError(400, "Inventory page size is outside the allowed range.");
    const sort = requestedSort === undefined ? "path-ascending" : requestedSort;
    if (sort !== "path-ascending") throw new PublicApiError(400, "Only path-ascending inventory pages are currently supported.");
    const filters = normalizeFilters(requestedFilters === undefined ? {} : requestedFilters);
    if (this.snapshots.size + this.reservations.size >= this.maxSnapshots) throw new PublicApiError(503, "Inventory page service is temporarily at capacity. Try again later.");
    if (this.usedEntries >= this.maxTotalEntries || this.usedEstimatedBytes >= this.maxEstimatedBytes) throw new PublicApiError(503, "Inventory page service is temporarily at capacity. Try again later.");
    const value = Object.freeze({ id: randomBytes(16).toString("base64url"), pageSize: pageSize as number, sort: "path-ascending" as const, filters: Object.freeze({ categories: Object.freeze(filters.categories), confidence: Object.freeze(filters.confidence) }) });
    this.reservations.set(value.id, { value, expiresAt: this.now() + RESERVATION_TTL_MS });
    return value;
  }

  releaseReservation(reservation: InventorySnapshotReservation | undefined): void {
    if (!reservation) return;
    const stored = this.reservations.get(reservation.id);
    if (stored?.value === reservation) this.reservations.delete(reservation.id);
  }

  createReserved(inventory: RepositoryInventory, reservation: InventorySnapshotReservation, signal?: AbortSignal): InventoryPage {
    const storedReservation = reservation && this.reservations.get(reservation.id);
    if (!storedReservation || storedReservation.value !== reservation) throw new PublicApiError(410, "The inventory snapshot reservation expired. Request a new inventory.");

    let snapshotId: string | undefined;
    try {
      checkSignal(signal);
      if (this.closed) throw new PublicApiError(503, "Inventory page service is temporarily unavailable.");
      if (storedReservation.expiresAt <= this.now()) throw new PublicApiError(410, "The inventory snapshot reservation expired. Request a new inventory.");
      if (!inventory || typeof inventory.repository !== "string" || !inventory.repository || !inventory.treeEntries || !Array.isArray(inventory.treeEntries) || typeof inventory.commitSha !== "string" || !SHA_PATTERN.test(inventory.commitSha) || typeof inventory.complete !== "boolean" || (inventory.inventorySchemaVersion !== 1 && inventory.inventorySchemaVersion !== 2)) throw new PublicApiError(422, "A bounded pinned inventory snapshot could not be created.");
      if (inventory.treeEntries.length > DEFAULT_MAX_ENTRIES) throw new PublicApiError(413, "The inventory snapshot exceeds the existing entry limit.");

      const entries: TreeObject[] = [];
      let fileCount = 0;
      let trackedBytes = 0;
      let estimatedBytes = 0;
      for (const input of inventory.treeEntries) {
        checkSignal(signal);
        if (!input || typeof input !== "object" || !isSafePath(input.path) || input.path.split("/").length > MAX_INVENTORY_DEPTH || typeof input.sha !== "string" || !SHA_PATTERN.test(input.sha)) throw new PublicApiError(502, "The pinned inventory contains invalid tree metadata.");
        const validBlob = input.type === "blob" && typeof input.mode === "string" && ["100644", "100755", "120000"].includes(input.mode) && Number.isSafeInteger(input.size) && (input.size ?? -1) >= 0;
        const validTree = input.type === "tree" && input.mode === "040000" && input.size === undefined;
        const validCommit = input.type === "commit" && input.mode === "160000" && input.size === undefined;
        if (!validBlob && !validTree && !validCommit) throw new PublicApiError(502, "The pinned inventory contains invalid tree metadata.");
        const candidateBytes = Buffer.byteLength(JSON.stringify(input), "utf8") + 256;
        if (entries.length + 1 > this.maxTotalEntries || this.usedEntries + entries.length + 1 > this.maxTotalEntries || estimatedBytes + candidateBytes > this.maxEstimatedBytes || this.usedEstimatedBytes + estimatedBytes + candidateBytes > this.maxEstimatedBytes) throw new PublicApiError(503, "Inventory page service is temporarily at capacity. Try again later.");
        const entry: TreeObject = input.type === "blob"
          ? { path: input.path, type: "blob", mode: input.mode, sha: input.sha.toLowerCase(), size: input.size }
          : { path: input.path, type: input.type, mode: input.mode, sha: input.sha.toLowerCase() };
        entries.push(entry);
        estimatedBytes += candidateBytes;
        if (entry.type === "blob") {
          fileCount++;
          trackedBytes += entry.size!;
          if (!Number.isSafeInteger(trackedBytes)) throw new PublicApiError(413, "Inventory snapshot byte totals exceed safe accounting limits.");
        }
      }

      entries.sort((a, b) => comparePath(a.path, b.path));
      for (let index = 0; index < entries.length; index++) {
        const current = entries[index];
        if (index > 0 && entries[index - 1].path === current.path) throw new PublicApiError(502, "The pinned inventory contains duplicate tree paths.");
        const separator = current.path.lastIndexOf("/");
        if (separator >= 0) {
          const parentIndex = this.findPath(entries, current.path.slice(0, separator));
          if (parentIndex < 0 || entries[parentIndex].type !== "tree") throw new PublicApiError(502, "The pinned inventory contains inconsistent tree parent paths.");
        }
      }
      checkSignal(signal);
      if (storedReservation.expiresAt <= this.now()) throw new PublicApiError(410, "The inventory snapshot reservation expired. Request a new inventory.");
      const createdAt = this.now();
      const snapshot: StoredSnapshot = {
        id: randomBytes(16).toString("base64url"), repository: inventory.repository, commitSha: inventory.commitSha.toLowerCase(),
        inventoryComplete: inventory.complete, inventorySchemaVersion: SNAPSHOT_SCHEMA_VERSION, sourceInventorySchemaVersion: inventory.inventorySchemaVersion, createdAt, expiresAt: createdAt + this.ttlMs,
        entries, fileCount, trackedBytes, estimatedBytes
      };
      snapshotId = snapshot.id;
      this.snapshots.set(snapshot.id, snapshot);
      this.usedEntries += entries.length;
      this.usedEstimatedBytes += estimatedBytes;
      return this.pageFrom(snapshot, null, reservation.pageSize, reservation.sort, reservation.filters, signal);
    } catch (error) {
      if (snapshotId) this.delete(snapshotId);
      throw error;
    } finally {
      this.releaseReservation(reservation);
    }
  }

  page(options: SnapshotPageOptions): InventoryPage {
    checkSignal(options.signal);
    if (this.closed) throw new PublicApiError(503, "Inventory page service is temporarily unavailable.");
    this.sweepExpired();
    if (typeof options.snapshotId !== "string" || typeof options.commitSha !== "string" || !SHA_PATTERN.test(options.commitSha)) throw badCursor();
    const snapshot = this.snapshots.get(options.snapshotId);
    if (!snapshot) throw new PublicApiError(410, "This inventory snapshot has expired. Request a new inventory.");
    if (snapshot.commitSha !== options.commitSha.toLowerCase()) throw new PublicApiError(409, "The inventory page commit does not match its pinned snapshot.");
    if (typeof options.cursor !== "string" || options.cursor.length > 4096) throw badCursor();
    const cursor = this.decodeCursor(options.cursor);
    if (cursor.snapshotId !== snapshot.id || cursor.commitSha !== snapshot.commitSha || cursor.expiresAt !== snapshot.expiresAt) throw new PublicApiError(409, "The inventory cursor does not match the requested snapshot and commit.");
    if (cursor.expiresAt <= this.now() || snapshot.expiresAt <= this.now()) {
      this.delete(snapshot.id);
      throw new PublicApiError(410, "This inventory snapshot has expired. Request a new inventory.");
    }
    const requestedPageSize = options.pageSize === undefined ? cursor.pageSize : options.pageSize;
    const requestedSort = options.sort === undefined ? cursor.sort : options.sort;
    const requestedFilters = options.filters === undefined ? cursor.filters : normalizeFilters(options.filters);
    if (requestedPageSize !== cursor.pageSize || requestedSort !== cursor.sort || JSON.stringify(requestedFilters) !== JSON.stringify(cursor.filters)) throw new PublicApiError(409, "Inventory page settings do not match the signed cursor.");
    if (cursor.afterPath !== null && !isSafePath(cursor.afterPath)) throw badCursor();
    checkSignal(options.signal);
    return this.pageFrom(snapshot, cursor.afterPath, cursor.pageSize, cursor.sort, cursor.filters, options.signal);
  }

  delete(snapshotId: string): void {
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) return;
    this.snapshots.delete(snapshotId);
    this.usedEntries -= snapshot.entries.length;
    this.usedEstimatedBytes -= snapshot.estimatedBytes;
  }

  sweepExpired(): void {
    const now = this.now();
    for (const snapshot of this.snapshots.values()) if (snapshot.expiresAt <= now) this.delete(snapshot.id);
    for (const [id, reservation] of this.reservations) if (reservation.expiresAt <= now) this.reservations.delete(id);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.cleanupTimer);
    this.snapshots.clear();
    this.reservations.clear();
    this.usedEntries = 0;
    this.usedEstimatedBytes = 0;
    this.key.fill(0);
  }

  private pageFrom(snapshot: StoredSnapshot, afterPath: string | null, pageSize: number, sort: "path-ascending", filters: InventoryClassificationFilters, signal?: AbortSignal): InventoryPage {
    checkSignal(signal);
    if (snapshot.expiresAt <= this.now()) {
      this.delete(snapshot.id);
      throw new PublicApiError(410, "This inventory snapshot has expired. Request a new inventory.");
    }
    let index = afterPath === null ? 0 : this.upperBound(snapshot.entries, afterPath);
    const selected: InventoryPageEntry[] = [];
    let lastScannedPath: string | null = null;
    while (index < snapshot.entries.length && selected.length < pageSize) {
      if ((index & 127) === 0) checkSignal(signal);
      const rawEntry = snapshot.entries[index++];
      lastScannedPath = rawEntry.path;
      const classification = this.classifyEntry(rawEntry);
      if ((filters.categories.length && (!classification.classification || !filters.categories.includes(classification.classification))) || (filters.confidence.length && !filters.confidence.includes(classification.classificationConfidence))) continue;
      selected.push({ ...rawEntry, ...classification });
    }
    let nextAfterPath = lastScannedPath;
    let hasMore = false;
    if (selected.length === pageSize) {
      for (let lookahead = index; lookahead < snapshot.entries.length; lookahead++) {
        if ((lookahead & 127) === 0) checkSignal(signal);
        const candidate = this.classifyEntry(snapshot.entries[lookahead]);
        if ((!filters.categories.length || (candidate.classification !== null && filters.categories.includes(candidate.classification))) && (!filters.confidence.length || filters.confidence.includes(candidate.classificationConfidence))) {
          hasMore = true;
          nextAfterPath = lookahead === index ? lastScannedPath : snapshot.entries[lookahead - 1].path;
          break;
        }
      }
    }
    const nextCursor = hasMore && nextAfterPath ? this.encodeCursor({ version: CURSOR_VERSION, snapshotId: snapshot.id, commitSha: snapshot.commitSha, expiresAt: snapshot.expiresAt, afterPath: nextAfterPath, pageSize, sort, filters }) : null;
    const page: InventoryPage = {
      inventorySchemaVersion: SNAPSHOT_SCHEMA_VERSION, snapshotId: snapshot.id, repository: snapshot.repository, commitSha: snapshot.commitSha,
      sourceInventorySchemaVersion: snapshot.sourceInventorySchemaVersion,
      inventoryComplete: snapshot.inventoryComplete, lowerBound: !snapshot.inventoryComplete,
      lowerBoundTotals: { files: snapshot.fileCount, trackedBytes: snapshot.trackedBytes },
      exclusionEligible: snapshot.inventoryComplete, pageSize, entries: selected, nextCursor, createdAt: snapshot.createdAt, expiresAt: snapshot.expiresAt
    };
    if (Buffer.byteLength(JSON.stringify(page), "utf8") > this.maxPageResponseBytes) throw new PublicApiError(413, "The inventory page exceeds RepoCheck's safe response limit. Retry with a smaller page size.");
    checkSignal(signal);
    return page;
  }

  private classifyEntry(entry: TreeObject): Omit<InventoryPageEntry, keyof TreeObject> {
    if (entry.type === "blob") {
      if (entry.mode === "120000") return { classification: "unknown-file", classificationMethod: "git-metadata", classificationConfidence: "unknown", contentInspectionStatus: "metadata-only", gitLfsPointerStatus: "not-checked" };
      const result: InventoryFileClassification = classifyInventoryFile(entry.path, entry.mode);
      return result;
    }
    if (entry.type === "tree") {
      const result = classifyInventoryDirectory(entry.path);
      return result ?? { classification: null, classificationMethod: "git-metadata", classificationConfidence: "unknown", contentInspectionStatus: "not-requested", gitLfsPointerStatus: "not-checked" };
    }
    return { classification: null, classificationMethod: "git-metadata", classificationConfidence: "unknown", contentInspectionStatus: "not-requested", gitLfsPointerStatus: "not-checked" };
  }

  private upperBound(entries: readonly TreeObject[], path: string): number {
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (comparePath(entries[middle].path, path) <= 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private findPath(entries: readonly TreeObject[], path: string): number {
    let low = 0;
    let high = entries.length - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const comparison = comparePath(entries[middle].path, path);
      if (comparison === 0) return middle;
      if (comparison < 0) low = middle + 1;
      else high = middle - 1;
    }
    return -1;
  }

  private encodeCursor(payload: CursorPayload): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
  }

  private decodeCursor(token: string): CursorPayload {
    if (!/^[A-Za-z0-9_-]+$/.test(token)) throw badCursor();
    let bytes: Buffer;
    try { bytes = Buffer.from(token, "base64url"); } catch { throw badCursor(); }
    if (bytes.length < 29 || bytes.length > 3072 || bytes.toString("base64url") !== token) throw badCursor();
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const decoded = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
      const raw = JSON.parse(decoded) as Record<string, unknown>;
      if (raw.version !== CURSOR_VERSION || typeof raw.snapshotId !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(raw.snapshotId) || typeof raw.commitSha !== "string" || !SHA_PATTERN.test(raw.commitSha) || !Number.isSafeInteger(raw.expiresAt) || !(raw.afterPath === null || isSafePath(raw.afterPath)) || !Number.isSafeInteger(raw.pageSize) || (raw.pageSize as number) < 1 || (raw.pageSize as number) > this.maxPageSize || raw.sort !== "path-ascending") throw badCursor();
      const filters = normalizeFilters(raw.filters);
      if (JSON.stringify(filters) !== JSON.stringify(raw.filters)) throw badCursor();
      raw.filters = filters;
      return raw as unknown as CursorPayload;
    } catch {
      throw badCursor();
    }
  }
}
