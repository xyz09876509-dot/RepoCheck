# RepoCheck JSON report schema

RepoCheck emits two result shapes. A scanner report is a scored analysis; a GitHub inventory response is metadata-only and has no score.

## Scored reports (schema version 4)

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | `4` | Current scored-report schema. |
| `analysisMode` | `full` or `selective` | Local/API full scan, or API scan of a user-confirmed included scope. |
| `coverage` | object | Counts and byte totals described below. |
| `scannerVersion` | string | Scanner release that produced the findings. |
| `scanCompleteness` | `complete` or `partial` | Whether traversal, relevant content inspection, configured directory exclusions, symlinks, or selective omissions prevented full supported-scope evaluation. |
| `repositoryPath` | string (local only) | Local scan root. The API removes this field. |
| `score`, `openSourceReadiness` | integer, 0–100 | Weighted health score and critical-check readiness. |
| `totalChecks`, `applicableChecks`, `passed`, `warnings`, `failed`, `skipped` | non-negative integers | Check totals. |
| `criticalIssues`, `recommendedImprovements`, `optionalImprovements` | non-negative integers | Non-passing checks grouped by severity. |
| `suspectedSecretCount`, `verifiedSecretCount` | non-negative integers | Pattern matches and confirmed matches. The scanner reports zero verified matches. |
| `scoring` | object | Severity weights and score formula. |
| `checks` | array | Stable finding records. |
| `selectiveScan` | optional object | Commit, user confirmation, exclusions, affected checks, and retrieval limitations for selective mode. |

`coverage` contains:

- `inventoryComplete`: whether the available repository inventory was complete. In a local scan this describes the bounded filesystem traversal; in a selective scan it describes the pinned GitHub Tree inventory.
- `filesInventoried`, `filesRetrieved`, `filesContentInspected`, and `filesMetadataOnly`: file counts. A value can be `null` when it cannot be established. Inventory-only reports have retrieved and content-inspected counts of zero.
- `filesSkippedByReason`: reason-to-count map. `null` means the exact number of files is unknown. Reasons for retrieved files distinguish metadata-only content from text-size and read failures. `user-confirmed-exclusion` describes files that were inventoried but not retrieved; it is outside the retrieved-file count. Unknown counts for excluded or unreadable directories cannot be added to known file totals.
- `bytesInventoried`, `bytesRetrieved`, and `bytesContentInspected`: byte totals, or `null` when unknown. Incomplete inventory counts and byte totals are lower bounds and must be labeled incomplete.
- `limitations`: bounded records with `reason`, nullable `count`, `unit`, nullable `bytes`, up to ten `samplePaths`, and up to thirty `affectedCheckIds`.

The scanner excludes `.git` metadata, `node_modules`, `dist`, `build`, and `vendor` directories from traversal. `.git` metadata is recorded but does not by itself make a tracked-working-tree scan partial. The other configured directory exclusions, traversal limits, symlinks, unreadable directories, and text inspection limits are reported. Text limits remain 1,000,000 bytes per file and 32,000,000 bytes aggregate. A text file over either limit is not content-inspected. `file-unreadable-or-disappeared` identifies a file observed during traversal that was missing, changed type, or could not be read later; its byte total is `null` unless a separate inventory has a reliable size. Common binary formats are metadata-only; RepoCheck does not decode images, video, audio, model weights, archives, or datasets. Their byte totals use local stat data or pinned selective inventory sizes and are `null` when unavailable. Evidence lists are capped; a list is not an exhaustive file inventory. When the per-file secret-pattern cap is reached, the limitation count is unknown and the report is marked partial, while the file remains content-inspected. Content-inspected counts identify files that the shared scanner actually read as text, not binary-format validation.

`scanCompleteness: partial` does not change existing scoring rules; it says the score summarizes evidence from an incomplete supported scope. Comparisons with partial or unknown completeness withhold score movement and finding changes. Inventory-only responses have no `score` and are rejected by scored comparison/export functions.

## Inventory response (`inventorySchemaVersion: 1`)

Inventory responses have `analysisMode: inventory`, a pinned `commitSha`, `complete`, request and tree counts, tracked blob bytes, largest-file/directory summaries, and the same coverage shape. Inventory requests do not fetch repository blob contents: `filesRetrieved`, `filesContentInspected`, `bytesRetrieved`, and `bytesContentInspected` are zero. If inventory is incomplete, counts and bytes are lower bounds. Symlinks are represented by their Git link-target blob; submodule contents are not fetched. Heuristic labels are suggestions, not exclusions. Inventory output deliberately has no health score.

An omitted `inventorySchemaVersion` on `POST /api/inventory` continues to return v1. V2 is requested with `{"repositoryUrl":"https://github.com/owner/repo","inventorySchemaVersion":2}` and adds `classification`, `classificationMethod`, `classificationConfidence`, `contentInspectionStatus`, and `gitLfsPointerStatus` to the bounded largest-file summary. It does not classify a complete file list. V2 classifications use metadata only; extensions are never high-confidence evidence, and inventory does not claim content inspection. LFS pointer status remains `not-checked`; no LFS blob or payload is retrieved. Scored report schema v4 is unchanged.

## Pinned inventory snapshot pages (`inventorySchemaVersion: 3`)

The API snapshot endpoint is opt-in and separate from `/api/inventory` v1/v2. `POST /api/inventory/snapshots` accepts a repository URL, optional `pageSize` (1–100), and optional `filters: { categories?: InventoryClassification[], confidence?: InventoryConfidence[] }`. It runs the existing bounded metadata inventory once, pins a process-local snapshot to its exact commit, and returns only the first path-ascending page. Category and confidence filters are validated against the inventory classification enums and combined with AND semantics; values within each filter are alternatives. The encrypted cursor binds normalized filters, sort, page size, snapshot ID, commit, and expiry. Subsequent page reads do not contact GitHub or fetch blob contents.

Each page entry includes classification, classification method, confidence, content inspection status, and Git LFS pointer status. Blob classifications come only from path, filename, extension, and Git mode metadata and are marked `metadata-only`; a filename does not establish file contents. Dependency and generated directory hints may classify directory entries; ordinary trees and submodule commits have `classification: null` and `not-requested` inspection status. Symlink blobs are reported as unknown metadata-only entries rather than classifying their target text. LFS pointer status remains `not-checked`: pagination makes no per-blob requests, and LFS payloads are never retrieved. Distinct paths sharing a blob SHA remain distinct entries. Incomplete inventory pages remain lower-bound results and are not eligible for exclusions.

Stable classification values are `source-code`, `configuration`, `documentation`, `image`, `video`, `audio`, `3d-model`, `ai-model`, `dataset`, `archive`, `generated`, `dependency`, `git-lfs-pointer`, `unknown-binary`, and `unknown-file`. Evidence methods are `extension`, `filename`, `path`, `git-metadata`, `bounded-content`, and `unknown`; current snapshot classification uses metadata methods only, so `bounded-content` is reserved and not emitted. Confidence values are `high`, `medium`, `low`, and `unknown`. Inspection states are `not-requested`, `metadata-only`, `inspected`, `skipped-limit`, and `failed`; all snapshot blob results currently use `metadata-only`. LFS states are `not-checked`, `pointer`, `not-pointer`, and `unknown`; the snapshot API currently emits only `not-checked` because it does not retrieve even small blobs.

Snapshot limits remain eight snapshots, 20,000 retained tree entries, an estimated 16 MiB metadata budget, five-minute expiration, 50 default/100 maximum returned entries, and a 1 MiB serialized response ceiling. Filters are evaluated against the already bounded sorted snapshot; a filtered page can scan beyond its returned count to find matches, but performs no network or content I/O. Snapshot metadata budget is an estimate rather than a JavaScript heap guarantee. Schema v1/v2 inventory endpoints and scored report schema v4 are unchanged; the snapshot page contract continues to identify its own snapshot schema version.

Each `createApiServer()` instance owns an independent snapshot store and AES-256-GCM key. Instances in the same process do not share snapshots, and separate processes do not share them either. Sticky routing alone cannot make a snapshot available across distinct server instances; requests must reach the specific instance that created it. Closing or restarting that instance invalidates its snapshots and cursors. Sharing across instances would require a future bounded shared-store architecture.

Snapshots expire after five minutes. In-flight snapshot reservations expire after 65 seconds, just beyond the existing 60-second inventory timeout. Defaults cap storage at eight snapshots/reservations, 20,000 retained entries, and an estimated 16 MiB of retained metadata. The byte figure is an estimate, not an exact JavaScript heap limit; temporary allocations during inventory construction are not fully represented by it. Pages are capped at 100 entries and 1 MiB serialized; the default page size is 50. Capacity exhaustion is explicit. Incomplete snapshots can expose known entries but set `lowerBound: true` and `exclusionEligible: false`.

## Legacy schemas 2 and 3

Schema 2 remains the prior regular scanner report shape. Schema 3 remains the prior selective-scan shape with `selectiveScan` and is always treated as partial or unknown if completeness cannot be validated. Their meanings are not retroactively changed. Consumers may load those reports without coverage data; they must not infer exact file coverage from absent fields.

Each check has stable `id`, `name`, `category`, `severity` (`critical`, `recommended`, `optional`), `status` (`pass`, `warning`, `fail`, `skipped`), `message`, `recommendation`, `whyItMatters`, `evidence`, `scoreImpact`, and `scoreExplanation`. Evidence paths are repository-relative. Suspected secret values are redacted.

JSON consumers should ignore unknown fields and tolerate absent legacy fields. HTML exports escape untrusted values and redact suspected secret patterns. A report score is a maintenance signal, not a security guarantee.
