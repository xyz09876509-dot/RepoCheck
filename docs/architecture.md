# Architecture

RepoCheck is an npm workspace with four parts:

- `packages/core` owns repository analysis, stable check IDs, weighted scoring, report comparison, and HTML report generation.
- `apps/cli` provides local scanning, filtering, JSON output, comparison, HTML export, and severity thresholds.
- `apps/api` validates public GitHub URLs, checks repository visibility and size, creates a bounded temporary checkout, invokes the shared scanner, and removes temporary data.
- `apps/web` is a React/Vite dashboard. During development Vite proxies `/api` to the loopback API.

The API retrieves repositories with Git using isolated configuration and restrictions on hooks, credentials, LFS smudging, and dangerous protocols. The scanner reads bounded files and avoids following repository symlinks. Neither the API nor scanner runs repository code or package installation.

## Report flow

`analyzeRepository()` in core is the single source of truth for scored scans. CLI and API return its report fields; the dashboard presents API results; HTML and comparison helpers consume the same report structure. Scored reports use additive `schemaVersion: 4` coverage metadata; older schemas 2 and 3 retain their meanings. The GitHub inventory API has a separate `inventorySchemaVersion: 1` response with no health score. `docs/report-schema.md` documents compatibility behavior.

## Limits

Traversal, text inspection, repository download, API concurrency, request size, and time are bounded. API rate and concurrency controls live in one Node.js process. Multiple processes or replicas need shared controls at a gateway. Static signals can have false positives and miss unsupported formats; results do not establish security or actual test coverage.
