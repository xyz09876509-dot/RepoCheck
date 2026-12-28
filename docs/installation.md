# Installation and development

RepoCheck is currently distributed as a source workspace. There is no published npm package or hosted dashboard/API endpoint.

## Requirements

- Node.js 24 or later
- npm (included with Node.js)
- Git on `PATH` for API scans that retrieve public GitHub repositories

The CLI can scan a local directory without Git. The web dashboard calls the local API, which uses Git for public repository retrieval.

## Windows PowerShell

```powershell
git clone <repository-url>
cd RepoCheck
npm.cmd ci
npm.cmd run build
npm.cmd test
npm.cmd run dev
```

Use `npm.cmd` when PowerShell blocks `npm.ps1` under the current execution policy. The development servers bind to loopback: Vite at `http://127.0.0.1:5173` and API at `http://127.0.0.1:8787`. Full repository scans use a 500 MiB checkout limit by default. The API operator can set `REPOCHECK_MAX_REPOSITORY_MB` to a whole number from 1 through 500 before starting it.

## Linux and macOS

The project uses Node.js, npm, Git, and Node APIs intended to be cross-platform, but this workspace has only been exercised on Windows so far. Linux and macOS support should be considered unverified until their CI/build and live API checks pass.

```sh
git clone <repository-url>
cd RepoCheck
npm ci
npm run build
npm test
npm run dev
```

## CLI

Build first, then run the workspace CLI:

```sh
node apps/cli/dist/index.js --help
node apps/cli/dist/index.js ./path/to/repository
node apps/cli/dist/index.js ./path/to/repository --json
```

See [usage](usage.md) for JSON, HTML export, comparison, and thresholds.

## Troubleshooting

- If `npm` is blocked in PowerShell, use `npm.cmd` or adjust the local execution policy according to your organization’s policy.
- If development reports that ports 5173 or 8787 are in use, stop the existing RepoCheck process or choose a free Vite port. The API port can be set with `PORT`.
- If a public GitHub scan cannot retrieve a repository, verify that Git is installed and on `PATH`, the URL is a canonical public `https://github.com/owner/repository` URL, and GitHub is reachable.
- Dependency freshness checks can be unavailable when the public npm registry is unreachable or rate-limits requests.
- Do not place credentials in report URLs, issue reports, terminal transcripts, or repository fixtures.
