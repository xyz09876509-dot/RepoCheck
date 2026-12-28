# Contributing

Thanks for helping improve RepoCheck. The scanner in `packages/core` is the source of truth used by the CLI, API, and dashboard.

## Development setup

- Install Node.js 24 or newer and Git. Git is needed for API scans of public GitHub repositories.
- Run `npm ci`, `npm run build`, and `npm test` from the repository root.
- Run the API and dashboard locally with `npm run dev`.
- Run `npm run coverage` to generate per-workspace V8 coverage reports.

On Windows, use `npm.cmd` in PowerShell if script execution policy prevents the `npm` PowerShell shim from running.

## Changes and tests

- Put scanner behavior in `packages/core`; avoid separate findings logic in the CLI, API, or web app.
- Add a focused regression test for each behavior change. Use local fixtures and never run scripts from scanned repositories.
- Keep report fields compatible where possible. Document changes to `docs/report-schema.md`.
- Keep evidence repository-relative and redact suspected secrets from output.
- Run the full build and test suite before opening a pull request. Include the commands and results in the pull request description.
- Describe unsupported cases and uncertainty. Do not claim security guarantees or measured coverage without evidence.

## Continuous integration

The `RepoCheck CI` workflow in `.github/workflows/ci.yml` runs on pushes, pull requests, and manual dispatch. It uses Node.js 24, installs the lockfile with `npm ci`, validates the workspace dependency tree, runs unit tests and the production build, installs Chromium with the required Ubuntu browser dependencies, and runs the dashboard end-to-end suite. The reusable analysis workflow is separate and is not the project's test workflow.

Run the same checks locally from the workspace root:

```powershell
npm.cmd ci
npm.cmd ls
npm.cmd test
npm.cmd run build
npx.cmd playwright install chromium
npm.cmd run test:e2e
```

On Linux or macOS, use `npm` and `npx` instead of their `.cmd` forms. CI installs Chromium and Linux system dependencies with `npx playwright install --with-deps chromium`; on a local Linux machine, install required operating-system packages using the Playwright command if they are missing.

When a CI job fails, open the failed step and inspect its command output. Re-run that exact command locally, then add or update a focused test for a confirmed defect. Do not paste credentials, private repository contents, or unsanitized reports into an issue or pull request. A workflow definition in source does not mean GitHub-hosted CI has passed; only a completed run in the repository's Actions tab establishes that.

## Pull requests

Use the pull request template. Keep changes focused, explain user-visible behavior, and note any compatibility or deployment impact. Maintainer review is required before merging.
