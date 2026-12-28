# Usage

## Local development

From the workspace root, run `npm run dev` (or `npm.cmd run dev` in PowerShell). Open `http://127.0.0.1:5173`; the Vite development server proxies `/api` to the API on port 8787. The API accepts JSON only:

```http
POST /api/analyze
Content-Type: application/json

{"repositoryUrl":"https://github.com/owner/repository"}
```

It only retrieves public GitHub repositories and returns the schema documented in [report-schema.md](report-schema.md). It does not ask for GitHub credentials.

For a large repository, first call `POST /api/inventory` and require `complete: true`. After a person selects and reviews one or more exact repository-relative paths and explicitly confirms them, send:

```http
POST /api/analyze
Content-Type: application/json

{"repositoryUrl":"https://github.com/owner/repository","commitSha":"<40-character SHA returned by inventory>","excludedPaths":["dist","assets/archive.zip"],"exclusionsConfirmed":true}
```

The API validates each path against a fresh inventory of that exact commit. Empty `excludedPaths` is not a selective request and keeps the existing full scan path. Selective scans require a complete inventory, have the same configured content limit, and also cap retrieval to 48 unique included blobs. The API rejects unsafe paths, changed commits, oversized selections, and incomplete inventories; it never silently falls back to a full clone. A successful selective report uses schema version 4 coverage metadata and is always partial. See [report-schema.md](report-schema.md).

## CLI

```sh
node apps/cli/dist/index.js ./project
node apps/cli/dist/index.js ./project --json > report.json
node apps/cli/dist/index.js ./project --html report.html
node apps/cli/dist/index.js ./project --repository-url https://github.com/owner/project --html report.html
node apps/cli/dist/index.js ./project --compare previous-report.json
node apps/cli/dist/index.js ./project --json --fail-on-severity recommended
```

`--severity` and `--category` filter text output. JSON retains the full report. `--fail-on-severity` supports `none`, `critical`, `recommended`, and `optional`; a matching warning or failure exits nonzero. HTML export is standalone and redacts secret findings.

## Reports and comparisons

Reports include schema version, scanner version, completeness, scoring, and check records. A partial scan means some repository content was not inspected. Keep that limitation with the report when sharing it. Comparisons with different or missing scanner versions do not claim score movement or compare unmatched findings as equivalent.

The dashboard accepts a prior JSON report in its comparison panel and can export an HTML report. Do not upload reports containing sensitive local paths to public locations; API results omit the server checkout path.

## GitHub Actions

The reusable workflow example lives at `.github/workflows/repocheck-reusable.yml`. Call it from a workflow in a repository after publishing RepoCheck, and supply a full 40-character immutable RepoCheck commit SHA. Choose a failure threshold that suits the project. The example checks out both repositories, installs RepoCheck dependencies with lifecycle scripts disabled, builds only the scanner and CLI, scans the target directory, and uploads JSON and HTML artifacts. Target code is not run.

The workflow has not yet been exercised on GitHub. Review GitHub permissions, artifact retention, checkout access for private target repositories, and your organization’s action policy before adopting it.
