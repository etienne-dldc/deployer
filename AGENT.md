# Agent Guide

## Repository

- pnpm workspace monorepo for `@dldc/deployer` (Docker Swarm code-as-deployment
  controller, CLI, SDK, web UI, and deploy package harness).
- Published packages live in `packages/cli` and `packages/sdk`. Internal
  packages (`packages/controller`, `packages/api`, `packages/artifact`,
  `packages/web`) keep their existing private versions and are not bumped on
  release.
- Keep edits inside this repository unless a task explicitly requires another
  location.

## Changelog rule

- **Every change must update `CHANGELOG.md`.**
- For unreleased work, add concise, user-visible entries under `## [Unreleased]`
  using Keep a Changelog categories (`Added`, `Changed`, `Deprecated`,
  `Removed`, `Fixed`, `Security`).
- For a release, move the Unreleased entries into a new dated section
  `## [x.y.z] - YYYY-MM-DD` above older releases, newest first, and leave an
  empty `## [Unreleased]` section for future work.
- Describe behavior and user impact, not internal churn; do not invent entries.

## Development checks

- Run before committing:
  - `pnpm check`
  - `pnpm test`
  - `pnpm build`
  - `bash -n packages/cli/src/bootstrap-server.sh` when the bootstrap payload
    changes
  - `git diff --check`
- Keep TypeScript strict, ESM, and existing StyleX/React Query/ts-api patterns.
- The bootstrap payload is bundled into the CLI by `pnpm copy:cli-payload`; keep
  `packages/cli/src/bootstrap-server.sh` and its tests source of truth.

## Release conventions

- Bump versions consistently in `package.json`, `packages/cli/package.json`,
  and `packages/sdk/package.json`.
- Update hard-coded release version references in `README.md` and
  `packages/cli/README.md` that point at the previous release.
- Commit the release with a descriptive message ending in `release x.y.z`, then
  create and push an annotated `vx.y.z` tag alongside `main`.
- Tags trigger npm trusted publishing for the CLI/SDK and GHCR image builds for
  controller, runner-base, and web. Wait for all workflows, verify workflow
  success, npm provenance/tarball contents, and GHCR manifests before reporting
  completion.
- Do not manually bump private package versions or edit unrelated external
  repositories.
