# RepoCheck

RepoCheck scans repository structure and selected text files for maintenance, documentation, dependency, testing, and security signals. It offers a React web dashboard, a Node.js API, a shared TypeScript scanner, and a CLI.

## Requirements

- Node.js 24 or newer
- Git available on `PATH` for API scans of public GitHub repositories

## Install, build, test, and run

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd test
npm.cmd run coverage
npm.cmd run dev
```

Open `http://127.0.0.1:5173`. Vite proxies `/api` requests to the API at `http://127.0.0.1:8787`. `npm.cmd run dev:api` and `npm.cmd run dev:web` start the processes separately. See [installation](docs/installation.md), [usage](docs/usage.md), and [architecture](docs/architecture.md) for platform notes and details.

The API accepts `POST /api/analyze` with `{ "repositoryUrl": "https://github.com/owner/repository" }`. It scans public GitHub repositories only, uses a temporary checkout, and does not execute repository code or install packages. The full-scan checked-out file-size limit defaults to 500 MiB and can be configured from 1 through 500 MiB with `REPOCHECK_MAX_REPOSITORY_MB`. The 500 MiB value is also the hard maximum. Values outside that integer range are rejected. Examples are `REPOCHECK_MAX_REPOSITORY_MB=100`, `REPOCHECK_MAX_REPOSITORY_MB=250`, and `REPOCHECK_MAX_REPOSITORY_MB=500`. Before cloning, GitHub's repository-size metadata is checked against a separate 500 MiB preflight ceiling. That estimate can include history and is not an exact checkout measurement. After retrieval, measured checkout file size is checked against the configured limit. It includes `.git`, binary, generated, and dependency files. `git clone --depth 1` avoids full history, but the current branch's files are still needed. Checkout traversal is separately bounded to 20,000 entries / 32 levels at the API, and the scanner then applies its 10,000-entry / 20-level default. Configurations above 250 MiB also limit the API process to two simultaneous full scans to constrain temporary-storage pressure. The local API listens on `127.0.0.1` by default. It accepts JSON only, caps request bodies at 4 KB, limits each client to 20 requests per minute, and allows at most 8 scans at once. API request limits apply within one Node.js process. Multi-process deployments need shared rate limiting and global concurrency controls at a trusted reverse proxy or gateway. `PORT` changes its port; deployment behind a reverse proxy should retain equivalent limits and must not trust spoofable forwarded client addresses.

The dashboard also offers a metadata-only inventory preview through `POST /api/inventory` with the same repository URL body. It pins the result to the resolved commit SHA and reports tracked blob sizes, largest files and directories, and path/extension-based suggestions. Inventory does not reject a public repository solely because GitHub's repository-size estimate exceeds the full-clone preflight ceiling; it remains bounded by tree response, entry, depth, request-count, timeout, and cancellation limits. Full and selective retrieval retain their own size preflights. Directory bytes sum each tracked blob beneath that path once; the same blob is naturally included in each ancestor directory’s total. Symlinks are counted as Git blobs using the stored link-target bytes, and submodule contents are not fetched or counted. The response reports GitHub request count and whether the recursive tree response was truncated, including when subtree fallback completed successfully. A complete inventory is bounded to 20,000 entries and 32 levels, with a maximum of 256 GitHub requests and 32 MiB aggregate response data (each response is capped at 8 MiB). GitHub recursive trees can be truncated, so RepoCheck restarts inventory using bounded non-recursive subtree requests. If a limit prevents completion, the response is explicitly marked incomplete and the displayed totals are lower bounds. Suggestions such as generated output or binary-like files are heuristics only. The initial public-visibility check is unauthenticated; a user token or operator fallback is used for later commit/tree requests. GitHub rate limits can still make inventories unavailable. Inventory does not automatically exclude anything.

### User-confirmed selective scans

When a full checkout exceeds its configured limit, the dashboard can use a complete inventory to offer its largest files and directories as possible exclusions. Every checkbox starts clear. The user reviews the exact selected paths and confirms them before a selective scan starts. Suggestions never trigger exclusions. Incomplete inventories cannot be used for selective scans.

Selective retrieval re-reads the tree at the inventory's exact commit SHA, requests only included Git blobs, streams each blob under the existing 100 MiB default configured content limit (hard maximum 250 MiB), and verifies its Git blob SHA-1 before scanning. Excluded blobs are never requested. It does not use sparse checkout or unrestricted fallback: a selection requiring more than 48 unique included blobs, exceeding inventory bounds, hitting GitHub's API rate limit, or failing integrity checks is rejected. To keep path interpretation consistent across Windows, Linux, and macOS, materialized paths must use portable ASCII names; case collisions, Windows device names, reserved characters, trailing dots/spaces, percent characters, and file/directory collisions are rejected. Symlinks that resolve outside the temporary snapshot or use ambiguous platform syntax are rejected; safe in-snapshot links remain uninspected by the scanner. The GitHub repository metadata preflight ceiling remains 250 MiB and may include Git history, so some repositories still cannot be scanned selectively. The API creates a temporary content snapshot rather than a Git checkout; its commit association is verified by the pinned commit tree and each included blob hash. Temporary content is removed after the request. RepoCheck does not execute repository code.

Analyzed reports now use additive `schemaVersion: 4` coverage metadata. Full and selective reports include inventory, retrieval, content-inspection and byte totals, skipped reasons, and bounded limitation samples. Selective results remain partial and include `selectiveScan.commitSha`, every confirmed exclusion, and affected check IDs. Schema 2 and 3 reports retain their prior meanings and remain supported by the dashboard, comparison, and HTML export paths. The CLI remains a local full-scan tool; remote selective retrieval is available through the dashboard/API, not the CLI scan command.

### Optional GitHub API token

Public scans work without a token. Dashboard users can enter an optional PAT in the GitHub API token setting. The dashboard keeps it in page memory and sends it to the RepoCheck API in the `x-repocheck-github-token` request header for inventory, snapshot, page, and selective-scan requests. It is not placed in request bodies or URLs and disappears when the page is refreshed or closed. The API validates it and uses it only for that request's GitHub API calls. A user token takes precedence over the operator fallback for that request. User tokens are not persisted or logged. Snapshot page reads make no GitHub requests, although the dashboard sends the header consistently.

For non-dashboard clients, the API can read `GITHUB_TOKEN` from its process environment when no user token is supplied. Both token paths send credentials only in an `Authorization` header to `https://api.github.com`; the first repository metadata request is unauthenticated and must confirm `private: false` before authenticated inventory or selective blob requests continue. Private repositories remain rejected. Neither token is passed to Git. RepoCheck uses only read-only API operations and never retries rate-limited requests automatically. In production, serve the dashboard and API over same-origin HTTPS and configure proxies and request logging to redact `x-repocheck-github-token`.

Use a fine-grained token with only read-only Metadata and Contents access for public repository data. Do not grant write permissions. RepoCheck reads GitHub's rate-limit headers and gives retry guidance for primary and secondary limits; it does not bypass or automatically retry those limits. See [GitHub's REST API rate-limit documentation](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).

To run the local API in PowerShell without putting a token in project files or command history, enter it at a masked prompt:

```powershell
$secureToken = Read-Host "Read-only GitHub token" -AsSecureString
$tokenPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    $env:GITHUB_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tokenPointer)
    npm.cmd run dev:api
}
finally {
    Remove-Item Env:GITHUB_TOKEN -ErrorAction SilentlyContinue
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tokenPointer)
    $secureToken.Dispose()
}
```

Stop the API with Ctrl+C; the `finally` block clears the environment value. Without `GITHUB_TOKEN`, non-dashboard clients use unauthenticated public API requests. Dashboard users may still provide a page-session token.

## Analysis capabilities

### Project and documentation

- Detects README, license, contribution, security policy, ignore, issue-template, CODEOWNERS, and GitHub Actions workflow evidence.
- Checks README length and non-empty line count. This is a simple completeness signal, not a content-quality assessment.
- Checks inline and reference-style relative Markdown links for missing targets and paths that escape the repository. Anchors and external links are not fetched. Generated-site root-relative URLs are reported as unverified because their site base cannot be inferred from repository files alone; code blocks are ignored.

### Dependencies

- Recognizes project manifests for npm (`package.json`), Python (`pyproject.toml`, `requirements.txt`), Rust (`Cargo.toml`), Go (`go.mod`), Maven/Gradle, and Composer.
- Dependency lockfile consistency and freshness analysis currently support npm `package-lock.json` and `npm-shrinkwrap.json` only. Freshness compares direct locked dependency versions with the npm registry's `latest` tag at scan time; a project can configure that tag to point at a prerelease.
- Other ecosystems, and Yarn or pnpm lockfile formats, are reported as unsupported/skipped for dependency freshness. RepoCheck never runs package managers or install scripts.
- npm lock consistency checks require a readable npm lockfile and direct resolved entries for declared dependencies. Freshness requests are capped at 100 direct dependencies per scan; larger dependency lists receive a warning naming the unchecked count. Monorepo packages are not installed or resolved as a package-manager workspace graph.
- A registry outage or incomplete lock evidence produces a warning or skipped check; RepoCheck does not guess a version.

### Secrets and code signals

- Secret scanning looks for selected AWS access key, GitHub token, Slack token, PEM private-key headers, and credential-like assignment patterns in supported source and `.env` files. Obvious placeholder assignments are filtered, but real-looking test fixture values can still be reported.
- Matches are suspected patterns, not verified credentials. Values are not returned. False positives and undetected secret formats are possible; a clean result is not proof that no secrets exist.
- JavaScript/TypeScript static checks report direct executable `eval(...)` calls while ignoring comments, strings, regex literals, and member calls. This is lexical static analysis, not full language parsing; unusual or invalid JavaScript syntax can still affect detection. Oversized source files are flagged at 100 KB as a review prompt. Neither finding establishes a defect or a general code-quality score.

### Testing and coverage

- Test readiness is based on test file/directory names, common test configuration names, or declared common test frameworks in `package.json`.
- Coverage readiness detects selected coverage config files and report artifacts. RepoCheck does not run tests or calculate actual coverage; artifact presence does not indicate coverage quality or freshness.

## Scoring

Each check has one severity: **Critical** (weight 5), **Recommended** (weight 2), or **Optional** (weight 1). The health score is the rounded earned applicable weight divided by total applicable weight, multiplied by 100. A pass earns full weight, a warning earns half weight, and a failure earns none. Skipped checks are excluded from both totals. The score is clamped to 0–100; if no check is applicable, it is 0. Open-source readiness uses applicable Critical checks only.

Each result includes its category, repository-relative evidence, rationale, recommendation, and point impact at the current denominator. Related observations are grouped where possible: README presence and basic completeness share one check, and security policy paths share one check. Score impact values are rounded for display, so displayed values may not sum exactly to the overall score change.

## Security and limitations

- Repository contents are treated as untrusted data. The scanner does not execute repository code or package scripts, follows no repository symlinks during traversal, and rejects Markdown paths outside the checkout. Git retrieval disables inherited Git configuration, hooks, credential helpers, and LFS smudging so checkout does not run host-configured filters or hooks on repository content.
- Text inspection is bounded to 1 MB per file and 32 MB total. Traversal defaults to 10,000 entries and 20 directory levels and has hard maxima of 25,000 entries and 32 levels. API deployments can set `REPOCHECK_MAX_ENTRIES` and `REPOCHECK_MAX_DEPTH`; values are clamped to those hard bounds. Core callers can set `AnalyzeOptions.traversalLimits`. Reports include `scanCompleteness` and explicit limit details, and affected checks report partial inspection. A partial report score only summarizes evaluated evidence and must not be read as a complete repository assessment.
- GitHub retrieval uses a shallow clone of a public repository. Temporary checkouts are removed after handled requests; abrupt process or host termination can interrupt cleanup. Users may optionally provide a PAT in the dashboard, and operators may configure the API-process `GITHUB_TOKEN` fallback described above.
- Dependency freshness uses public npm registry data and can be rate-limited or unavailable. Version comparisons cover direct dependencies with parseable three-part versions and do not establish vulnerability status.
- Repository size is checked against GitHub metadata before cloning and again after checkout. The API also limits request concurrency and per-client rate, but it is a small Node service rather than a managed distributed queue. Deployments should place it behind an appropriately configured reverse proxy and monitor resource use.
- Static scanners can miss unsupported file types, secret formats, links, ecosystem behavior, and source constructs. A RepoCheck score is a repository-maintenance signal; it is not a security certification, vulnerability scan, or guarantee.

## JSON report schema

Scored scanner reports use schema version 4. GitHub inventory responses use a distinct `inventorySchemaVersion: 1` and `analysisMode: inventory`; they have no health score. Schema 2 and 3 scored reports retain their original meanings and remain readable. The API omits the local `repositoryPath`. Consumers should tolerate unknown fields and missing optional display details. Report comparisons with different or missing scanner versions, partial reports, or unknown scopes withhold score movement. See [the report schema](docs/report-schema.md) for field definitions and compatibility behavior.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [pull request template](.github/PULL_REQUEST_TEMPLATE.md). The shared scanner in `packages/core` is the single source of truth. Tests use local fixtures and do not run scripts from scanned repositories. Static checks do not validate license text, execute a test suite, perform a complete vulnerability scan, or prove repository quality.

## Coverage

Run `npm.cmd run coverage` on Windows or `npm run coverage` on Linux/macOS. Vitest's V8 provider writes text summaries and HTML/JSON reports under each tested workspace's `coverage` directory. Coverage measures which code was exercised by the current tests; it does not show test quality, scan accuracy, or security completeness.

## License status

RepoCheck is licensed under the MIT License; see [LICENSE](LICENSE). The copyright notice is Copyright (c) 2026 Kailali.

## Security and deployment

See [SECURITY.md](SECURITY.md) for reporting guidance and [deployment notes](docs/deployment.md) for API environment variables, reverse proxy, HTTPS, process-local limits, temporary storage, and monitoring. RepoCheck is not a security certification and does not guarantee detection of every vulnerability or secret.

See the [privacy and data handling notes](docs/privacy.md) for what the local API and scanner send, process, and retain.

## CLI

```powershell
node apps/cli/dist/index.js [path] [--json]
node apps/cli/dist/index.js . --severity critical
node apps/cli/dist/index.js . --category dependencies
node apps/cli/dist/index.js . --html report.html
node apps/cli/dist/index.js . --repository-url https://github.com/owner/repo --html report.html
node apps/cli/dist/index.js . --compare previous-report.json
node apps/cli/dist/index.js . --json --html report.html --fail-on-severity recommended
```

Existing path, `--json`, help, and version commands remain supported. Text output accepts optional severity and category filters; JSON continues to return the full report. When `--compare` is provided, JSON output includes `{ report, comparison }`. `--html` writes a standalone, print-friendly HTML file; it has inline CSS and no JavaScript dependency. Secret-category content is reduced to safe scanner text and redacted evidence.

## Comparing reports

Checks use their stable scanner `id` values as finding identifiers. The CLI accepts a prior RepoCheck JSON report with `--compare previous-report.json`. In the web app, scan a repository and choose a previous JSON report in the comparison panel. Comparisons show score movement, new and resolved findings, severity/status changes, and groups by category and severity. Missing or incompatible report fields produce comparison notes instead of fabricated changes.

## HTML export

Use `node apps/cli/dist/index.js path --html report.html` to write an HTML report. Add `--repository-url https://github.com/owner/repo` to include an HTTPS repository link. The web dashboard has an **Export HTML report** button. Text fields are HTML-escaped, unsafe URLs are omitted, and secret-category evidence is restricted to redacted line references. HTML output does not include external scripts.

## GitHub Actions

`.github/workflows/repocheck-reusable.yml` is a reusable workflow example. Call it from a repository workflow and provide `repocheck_repository` and a full 40-character commit SHA in `repocheck_ref` for the RepoCheck source. The GitHub-maintained checkout, setup-node, and upload-artifact actions are also pinned to full release commit SHAs. The workflow checks out the target and RepoCheck into separate directories, installs dependencies with npm lifecycle scripts disabled, directly compiles only the shared scanner and CLI, scans without executing target code, and uploads JSON and HTML artifacts. `fail_on_severity` accepts `none`, `critical`, `recommended`, or `optional`; a run fails on non-passing findings at that severity or higher. Set `target_repository` and `target_ref` when scanning a repository/ref other than the caller's current repository commit.

Example caller:

```yaml
name: Repository health
on: [push, pull_request]
jobs:
  repocheck:
    uses: OWNER/REPOCHECK/.github/workflows/repocheck-reusable.yml@v1
    with:
      repocheck_repository: OWNER/REPOCHECK
      repocheck_ref: YOUR_40_CHARACTER_REPOCHECK_COMMIT_SHA
      fail_on_severity: recommended
```

Replace `OWNER/REPOCHECK` and the commit placeholder with the public RepoCheck repository and an immutable 40-character commit SHA. The workflow refuses tags and branches for RepoCheck source. GitHub artifact availability follows the caller repository's Actions settings.
