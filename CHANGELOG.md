# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

<!--
Add user-visible changes here while work is unreleased, under Added, Changed,
Deprecated, Removed, Fixed, or Security. On release, move those entries into a
new dated `## [x.y.z] - YYYY-MM-DD` section above, newest first, and leave this
empty Unreleased section in place for future work.
-->

## [0.18.0] - 2026-12-30

### Added

- `ctx.storage.usage()` now returns `controllerDataBytes`, and the SDK's
  `StorageUsage` type exposes it as a required number, matching the controller
  storage status API.

## [0.17.2] - 2026-12-30

### Fixed

- Services declaring a healthcheck are no longer reported as updated and
  redeployed on every deploy. The controller now writes and reads Docker
  Swarm's canonical `Healthcheck` field name when converting service specs.

## [0.17.1] - 2026-12-28

### Changed

- The web UI deploy run list now displays relative start times (for example
  "just now", "5 minutes ago", or "3 days ago") instead of clock time. Hovering
  a timestamp shows the exact local date and time including the time zone, and
  the exact timestamp is also available to assistive technology.

## [0.17.0] - 2026-12-27

### Changed

- Upgraded `@dldc/ts-api` from `5.0.0` to `5.1.0` across the API, controller,
  SDK, and web packages.
- Migrated the public `PublicGraph` HTTP API to the ts-api standard transport:
  `GET /api/graph` (and `/api/graph/`) now serves the plain-JSON discovery
  document (`protocolVersion: 1`, `codec: "json"`, and the extracted API tree),
  non-`GET` discovery requests return `405` with `Allow: GET`, and existing
  endpoint calls keep web-transport behavior. Reverse-proxy examples and docs
  now route both `/api/graph` and `/api/graph/*`.

## [0.16.0] - 2026-12-26

### Added

- Optional environment identity branding for the management web app, configured
  with `DEPLOYER_ENV_NAME`, `DEPLOYER_ENV_KIND` (`development`, `staging`,
  `production`, or `custom`), and `DEPLOYER_ENV_COLOR` (preset names or
  `#rrggbb`), with validation, defaults, and graceful unconfigured behavior.
- Public graph query `PublicGraph.environment.get` exposing the non-secret
  environment identity (`configured`, `name`, `kind`, `color`) to the web UI.
- Environment header badge, colored top stripe, environment-aware document
  title (`<name> · Deployer`), and generated SVG favicon using the environment
  initial and color without extra image assets.
- Bootstrap `--env-name`, `--env-kind`, and `--env-color` options (or
  `DEPLOYER_ENV_NAME` / `DEPLOYER_ENV_KIND` / `DEPLOYER_ENV_COLOR`) persisted in
  `/etc/deployer/controller.env`; reruns preserve existing values unless
  overridden.
- Repository `CHANGELOG.md` and `AGENT.md` contributor guidance, including the
  rule to update the changelog for every change.

### Changed

- Existing Astryx light/dark theme tokens are reused for preset badge colors,
  while custom hex colors are contrast-checked for badge/favicon text; tables,
  logs, and the rest of the UI remain neutral.
- README and CLI README now document environment branding, bootstrap options,
  and the `0.16.0` release.

## [0.15.1] - 2026-12-26

### Fixed

- Removed the controller's stale bind-source directory cache so missing bind
  mount source directories are recreated when needed, including before Swarm
  service updates without a reload.

## [0.15.0] - 2026-12-26

### Added

- CLI-driven `deployer bootstrap --host <host>` command that prepares a fresh
  Linux host over SSH, manages distinct deploy and admin SSH keys, checks
  prerequisites, streams the bundled bootstrap payload, and prints CI/admin
  next steps.
- Bootstrapped controller setup with Docker Swarm initialization, restricted
  sudoers forced commands, bearer token handling, `/etc/deployer/controller.env`
  persistence, image pulls, and the attachable `deployer-api` overlay network.
- Bootstrap configuration options and environment equivalents for images, SSH
  users/keys, data directory, log rotation, storage roots, Swarm advertise
  address, and skipping image pulls.
