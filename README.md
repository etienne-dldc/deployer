# @dldc/deployer

Headless code-as-deployment engine for Docker Swarm.

The deployable unit is not a desired-state document. It is an **npm package
whose default export is a deploy function**, executed once against the live
system inside a hardened container. Every deploy is a git commit in the
controller's history, and the package that ran is the package in that commit.

To install deployer on a fresh Linux server, see
[Install on a fresh server](#install-on-a-fresh-server). Release history is
documented in [CHANGELOG.md](./CHANGELOG.md).

This repository is a pnpm workspace monorepo:

| Path | What |
| --- | --- |
| `packages/controller` | Private `@dldc/deployer-controller`: Hono controller (HTTP apply endpoint, deploy history, Docker/Swarm side) plus the harness entry that runs deploy packages. Bundles to self-contained outputs. |
| `packages/artifact` | Private `@dldc/deployer-artifact`: package format — gzip/tar parsing, contract validation, extraction. Shared by the controller and the CLI and bundled into both. |
| `packages/api` | Private `@dldc/deployer-api`: shared TypeScript types and the two ts-api schema sources — `graph.ts` for internal runs and `public.ts` for the management API. |
| `packages/sdk` | `@dldc/deployer-sdk`: **types only.** `DeployContext`, `ServiceConfig` and friends, re-exported from `@dldc/deployer-api`. |
| `packages/cli` | `@dldc/deployer-cli`: validates a `.tgz` and streams it over SSH; `secrets`/`state` subcommands run the containerized admin CLIs over SSH. |
| `packages/web` | Private `@dldc/deployer-web`: static React management SPA (Vite + TanStack Router/Query + Astryx + StyleX) that calls the `/api/graph` ts-api standard transport. |
| `examples/hello` | A working deploy package: reconciles one whoami service on `:8081`. |
| `docker/runner-base` | The image that runs deploy packages (Node + harness only). |
| `plans/` | Architecture and design notes. |

## The package

A deploy repository builds and packs itself; the deployer never installs or
compiles anything. The artifact is the output of `npm pack`:

```
package/package.json
package/dist/deploy.js      ← entry, ESM, default export
package/assets/…            ← optional files the deploy code reads
```

```json
{
  "name": "hello-deploy",
  "version": "0.0.0",
  "type": "module",
  "main": "dist/deploy.js",
  "files": ["dist"],
  "deployer": { "api": 2 }
}
```

```ts
import type { DeployContext } from "@dldc/deployer-sdk";

export default async function deploy({ service, wait, log, equal, run }: DeployContext) {
  log.info(`deploying run ${run.id}`);

  const live = await service.inspect("hello");
  if (live === null) await service.create("hello", config);
  else if (!equal(live.config, config)) await service.update("hello", config, live.version);

  await wait.serviceConverged("hello");
}
```

`DeployContext` is the artifact's whole runtime: service calls, waits, logs,
secrets, image resolution and private-registry login, one-shot job containers
(`job`), generic namespaced JSON package state (`state`), backup/restore
metadata (`backup`), the next scheduled run (`schedule`), host storage usage
and pruning (`storage`), `equal`, the run identity, `packageDir`, and asset
access (`readAsset`, `readTextAsset`, `listAssets`, resolved against the
package root so bundling never moves them).

Rules enforced by both the CLI and the controller:

- gzipped npm tarball, entries under `package/`;
- `type: "module"`, entry inside the package, `deployer.api: 2`;
- no `dependencies` unless `node_modules/` is shipped (`bundledDependencies`,
  the escape hatch for native modules);
- otherwise no unresolved bare specifiers — bundle, or import packages with
  `import type`;
- limits: 20 MiB compressed, 64 MiB decompressed, 20 000 entries.

## Install on a fresh server

Run the bootstrap command from your own workstation; nothing needs to be
checked out or downloaded on the server. The CLI connects over SSH, checks the
host, copies only public keys to a temporary directory, streams the bundled
bootstrap payload to bash over SSH stdin, removes the temporary directory, and
prints the CI/secrets setup instructions:

```sh
npx @dldc/deployer-cli bootstrap --host <host>
```

`--host` may include the SSH login user (`root@host` or `admin@host`); by
default bootstrap connects as `root`. Use `--identity <path>` to select the
SSH private key for that root/admin login; when omitted, your SSH config/agent
is used. The root/admin login key is only used to connect and is never copied
to the server or added to `authorized_keys`.

Bootstrap prepares the host, pulls the images, and starts the controller. It
does not install Docker Engine itself: install Docker Engine and make sure the
daemon is running before bootstrapping.

### Prerequisites

- A Linux host reachable over `ssh`. The CLI checks the connection first, then
  verifies Linux, root or passwordless `sudo`, Docker Engine installed and its
  daemon running, `curl`, `sudo`, and `visudo` before copying anything. Missing
  prerequisites fail with a clear fix-it message; Docker is never installed
  automatically. If you connect as a non-root user, passwordless `sudo` is
  required and bootstrap runs the remote payload with `sudo -n bash`.
  Bootstrap initializes a Swarm manager when Swarm is inactive and refuses to
  continue on a Swarm worker node. No host Node.js runtime is needed or
  installed: the deployer CLI entrypoints (`deployer-apply`, `deployer-admin`,
  `deployer-secrets`, `deployer-state`) live inside the controller container
  image.
- `curl` on the host for bootstrap health checks.
- `sudo` and `visudo` on the host for the restricted sudoers rules used by the
  SSH forced commands. Bootstrap adds `/etc/sudoers.d/deployer-apply`, which
  allows the deploy user to run only `docker exec -i -e
  SSH_ORIGINAL_COMMAND deployer-controller deployer-apply` and `docker exec -i
  -e SSH_ORIGINAL_COMMAND deployer-controller deployer-admin` as root; the
  deploy user is not added to the `docker` group and cannot run arbitrary
  Docker commands.
- Outbound access to `ghcr.io` on the server for the images. Registry
  credentials can be configured with `docker login` before or after bootstrap
  (bootstrap mounts `/root/.docker` read-only).
- Three separate SSH key roles:
  - **Root/admin login key (local only, unchanged):** the key SSH uses to
    connect as root or a sudo-capable user (`--identity`, or SSH config/agent).
    It is never copied to the host, installed in `authorized_keys`, or printed
    in instructions.
  - **Deploy key (CI-only):** a key pair for the deployer SSH transport
    (`deployer deploy`/`deployer redeploy`). Its public key is copied to the
    host and installed with the restricted `deployer-apply` forced command.
    Only its private key and the host belong in CI; the admin key must never be
    stored in CI.
  - **Admin key (local-only):** a separate key pair for `deployer secrets` and
    `deployer state`. Its public key is copied to the host and restricted to
    the containerized `deployer-admin` forced command; its private key stays on
    your workstation and is never put in CI. The deploy and admin keys must be
    different: the deploy key cannot run `secrets` or `state`, and the admin
    key cannot run `deploy` or `redeploy`.
- Deploy and admin key paths: `--deploy-key <path>` (default
  `~/.ssh/deployer`, or `DEPLOY_KEY` when set to a key file path) and `--admin-key <path>`
  (default `~/.ssh/deployer-admin`, or `DEPLOY_ADMIN_KEY` when set). When
  running interactively in a TTY and a path is not supplied, the CLI prompts
  for it with that default; non-interactive runs use the defaults. If the
  private key does not exist, bootstrap creates an ed25519 key with
  `ssh-keygen` (`deployer-deploy` / `deployer-admin` comments) and creates its
  parent directory safely. If the private key exists but its `.pub` is
  missing, bootstrap derives the public key with `ssh-keygen -y`. Existing keys
  are never overwritten, and bootstrap rejects the same path or same public
  key for both roles.

### Bootstrap the server

Run the CLI from your workstation (interactive or non-interactive):

```sh
# interactive: prompts for key paths with ~/.ssh/deployer and
# ~/.ssh/deployer-admin defaults, then creates missing keys
npx @dldc/deployer-cli bootstrap --host <host>

# non-interactive with explicit host, root login key, and key paths
npx @dldc/deployer-cli bootstrap \
  --host root@<host> \
  --identity ~/.ssh/id_ed25519 \
  --deploy-key ~/.ssh/deployer \
  --admin-key ~/.ssh/deployer-admin
```

Bootstrap copies only the two `.pub` files (never private keys or the root
login key) into a remote temporary directory with mode `700`, streams the
bundled payload to `bash -s --` (or `sudo -n bash -s --`) with the temporary
public-key paths and configuration options, and removes the temporary
directory on both success and failure. Nothing is installed on the host besides
the controller setup described below; deployer CLI code comes from the
controller image.

Supported options and environment equivalents:

- `--host <host>` / `DEPLOY_HOST` (required, optionally `user@host`).
- `--user <user>` for the bootstrap SSH login (default `root`, or the user in
  `user@host`; `DEPLOY_USER` is only for deploy/redeploy/admin SSH commands and
  does not change bootstrap's login user); `--identity <path>`; `--port <port>` /
  `DEPLOY_PORT`.
- `--deploy-key <path>` / `DEPLOY_KEY`, `--admin-key <path>` /
  `DEPLOY_ADMIN_KEY`.
- `--controller-image <image>` / `DEPLOYER_CONTROLLER_IMAGE` and
  `--runner-image <image>` / `DEPLOYER_RUNNER_IMAGE` to pin images.
- `--deploy-user <name>` / `DEPLOYER_USER` (default `deployer`),
  `--data-dir <path>` / `DEPLOYER_DATA_DIR` (default `/root/deployer-data`),
  `--env-name <name>` / `DEPLOYER_ENV_NAME`, `--env-kind <kind>` /
  `DEPLOYER_ENV_KIND`, `--env-color <color>` / `DEPLOYER_ENV_COLOR` (optional
  UI environment identity; see [Environment branding](#environment-branding)),
  `--log-max-size <size>` / `DEPLOYER_LOG_MAX_SIZE`,
  `--log-max-files <n>` / `DEPLOYER_LOG_MAX_FILES`,
  `--storage-roots <paths>` / `DEPLOYER_STORAGE_ROOTS`,
  `--swarm-advertise-addr <addr>` / `DEPLOYER_SWARM_ADVERTISE_ADDR`, and
  `--skip-pull` / `DEPLOYER_SKIP_PULL=1`.
- `DEPLOYER_TOKEN` in the local environment sets/rotates the controller bearer
  token; it is streamed inside the payload over SSH stdin and is never placed
  in argv. Bootstrap never prints the token.

On success the CLI prints concise next steps: what to put in CI (only
`DEPLOY_HOST` and the private deploy key contents as a secret, for example a
GitHub Actions secret such as `DEPLOYER_SSH_KEY` or workflow-specific names;
write it to a file on the runner and pass `--identity <file>`, or set
`DEPLOY_KEY` to that file path — `DEPLOY_KEY` is a path, not raw key contents;
never put the admin key in CI), deploy/redeploy examples using `DEPLOY_KEY` as
a local key path, admin secrets/state examples such as:

```sh
DEPLOY_HOST=<host> DEPLOY_ADMIN_KEY=~/.ssh/deployer-admin \
  npx @dldc/deployer-cli secrets list
DEPLOY_HOST=<host> DEPLOY_ADMIN_KEY=~/.ssh/deployer-admin \
  npx @dldc/deployer-cli state backups list
```

and reminders to point DNS at the host, open SSH/HTTP/HTTPS for your reverse
proxy, run `docker login` for private registries, and push the deploy
repository.

### What bootstrap creates and starts

The bootstrap payload is idempotent and:

- verifies Docker, initializes a Swarm manager with
  `docker swarm init --task-history-limit 1` when inactive, and leaves an active
  manager alone; `DEPLOYER_SWARM_ADVERTISE_ADDR` is passed to
  `--advertise-addr`;
- creates the attachable Swarm overlay network `deployer-api` when missing, so
  Swarm services such as a reverse proxy can resolve `deployer-controller:8787`
  over the internal overlay;
- creates `$DEPLOYER_DATA_DIR` (`0700`, default `/root/deployer-data`),
  `/src/data` as the base for service bind mounts (the controller also creates
  missing bind mount source directories automatically), `/etc/deployer`, and
  `/root/.docker` (`0700`) for host registry credentials;
- creates the deploy user (default `deployer`, override with
  `DEPLOYER_USER` or `--deploy-user`) with a home directory and `/bin/bash`;
- installs validated `/etc/sudoers.d/deployer-apply` rules permitting that
  user to run only the containerized forced commands
  `docker exec -i -e SSH_ORIGINAL_COMMAND deployer-controller deployer-apply`
  and `docker exec -i -e SSH_ORIGINAL_COMMAND deployer-controller deployer-admin`
  as root (`NOPASSWD`, with `SSH_ORIGINAL_COMMAND` preserved through sudo). It
  writes a restricted
  `restrict,command="sudo -n /usr/bin/docker exec -i -e SSH_ORIGINAL_COMMAND deployer-controller deployer-apply"`
  entry for the deploy key and a restricted
  `restrict,command="sudo -n /usr/bin/docker exec -i -e SSH_ORIGINAL_COMMAND deployer-controller deployer-admin"`
  entry for the admin key. Unrelated `authorized_keys` entries are preserved;
  an existing entry for either key is updated idempotently to its restricted
  form. The deploy user is not in the `docker` group and cannot run arbitrary
  Docker commands. The controller image supplies
  `/usr/local/bin/deployer-apply`, `/usr/local/bin/deployer-admin`,
  `/usr/local/bin/deployer-secrets`, and `/usr/local/bin/deployer-state`; no
  Node.js runtime or deployer scripts are installed on the host;
- resolves the bearer token (env override `DEPLOYER_TOKEN`, existing
  `/etc/deployer/token`, or a generated random value), stores it at
  `/etc/deployer/token` (`0600`, owned by the deploy user, never printed), and
  writes `/etc/deployer/controller.env` (`0600`, root-only) for the controller
  with the token, data dir, runner image, port, host, Docker socket/config, log
  rotation, optional `DEPLOYER_ENV_NAME`/`DEPLOYER_ENV_KIND`/`DEPLOYER_ENV_COLOR`
  environment branding, and optional `DEPLOYER_STORAGE_ROOTS`; rerunning
  bootstrap preserves existing environment branding unless overridden by flags
  or environment variables;
- pulls the controller and runner-base images (unless `DEPLOYER_SKIP_PULL=1`),
  replaces the `deployer-controller` container (`--restart unless-stopped`, managed label,
  json-file log rotation), attaches it to the `deployer-api` overlay, mounting
  the Docker socket, `/root/.docker` read-only, `/etc/deployer/token` read-only,
  and `$DEPLOYER_DATA_DIR` at the same absolute path, binding only
  `127.0.0.1:8787:8787` (the controller stays loopback-only and is never
  published publicly), and waits for `/status` using `curl`. Inside the
  container the CLIs read the mounted token file and also accept the
  controller's `DEPLOYER_TOKEN` environment variable as a fallback;
- on re-run, updates the controller container and its baked-in CLI entrypoints
  in place without touching deploy history, secret values, backup metadata,
  schedule or other data under `$DEPLOYER_DATA_DIR`.

### Post-install checkpoint

Verify the controller is healthy and reachable on the host:

```sh
curl -fsS http://127.0.0.1:8787/status
# ok
sudo docker inspect --format '{{.Config.Image}}' deployer-controller
# ghcr.io/etienne-dldc/deployer:latest (or the pinned image you passed)
sudo docker inspect --format '{{.State.Status}}' deployer-controller
# running
sudo docker network inspect deployer-api --format '{{range .Containers}}{{.Name}} {{end}}'
# deployer-controller
```

Bootstrap stores the generated bearer token at `/etc/deployer/token` and the
remote payload finishes with a `Bootstrap complete` summary; the CLI then
prints the CI/secrets next steps. Configure DNS/GitHub Actions and run the
first deploy as described in
[First deploy, missing secrets, redeploy](#first-deploy-missing-secrets-redeploy).

### Install the latest version and upgrade

Bootstrap defaults to the moving `latest` tags:

- controller: `ghcr.io/etienne-dldc/deployer:latest`
- runner base: `ghcr.io/etienne-dldc/deployer-runner-base:latest`

The Docker workflow publishes `latest` from the default `main` branch and
immutable `major.minor.patch` tags from `v*` release tags (currently `0.18.0`,
so `ghcr.io/etienne-dldc/deployer:0.18.0` and
`ghcr.io/etienne-dldc/deployer-runner-base:0.18.0` are available). Bootstrap
pulls the configured images on every run unless `DEPLOYER_SKIP_PULL=1` is set,
so a fresh install with defaults pulls the current `latest` images. With
`DEPLOYER_SKIP_PULL=1`, both configured images must already exist locally;
bootstrap fails if either is missing instead of pulling.

Pin images with `--controller-image` and `--runner-image` (or the
`DEPLOYER_CONTROLLER_IMAGE` and `DEPLOYER_RUNNER_IMAGE` environment variables).
To install the exact current release instead of the moving `latest` tag:

```sh
npx @dldc/deployer-cli bootstrap --host <host> \
  --controller-image ghcr.io/etienne-dldc/deployer:0.18.0 \
  --runner-image ghcr.io/etienne-dldc/deployer-runner-base:0.18.0
```

The selected runner image is written to `/etc/deployer/controller.env` on each
run, so rerunning bootstrap without overrides returns both images to `latest`.

To upgrade:

- **Rerun CLI bootstrap (controller and runner images):**
  rerun the same `npx @dldc/deployer-cli bootstrap --host <host>` command from
  your workstation. It replaces the controller container in place, pulls the
  configured images, and preserves deploy data, tokens and SSH keys. Pass
  `--controller-image` / `--runner-image` (or the environment variables) to
  upgrade to a specific release such as `0.18.0`. Upgrading an existing host
  to admin CLI access requires an image that includes
  `/usr/local/bin/deployer-admin` and rerunning bootstrap with the admin key
  (`--admin-key` or `DEPLOY_ADMIN_KEY`), which installs the admin forced
  command and sudoers rule. Deploy-only hosts continue to work without an admin
  key, and existing restricted `authorized_keys` entries are preserved.
- **Update through the web UI (controller only):** the Overview **Controller
  version** card checks GHCR for the highest exact semver release tag and offers
  **Update to `<version>`** when the managed controller is older. Confirm it to
  let the detached helper pull `ghcr.io/etienne-dldc/deployer:<version>` and
  replace the controller with automatic rollback on failure. This requires the
  managed `deployer-controller` container installed by bootstrap and does not
  update the runner image, the separately deployed web app, or Swarm services;
  the CLI entrypoints are baked into the controller image, so they update with
  the controller. See [Controller self-update](#controller-self-update) for
  requirements, state, and manual first-rollout caveats. Rerun bootstrap to
  update the runner image.

The forced-command entrypoint (`/usr/local/bin/deployer-apply` in the controller
image) reads the token mounted at `/etc/deployer/token` inside the container
(with `DEPLOYER_TOKEN` as an env fallback), posts `deploy` archives to
`/api/apply?message=…` and `redeploy` to `/api/redeploy?message=…`, prints the
run logs to stdout, and exits non-zero unless `result.status` is `success`.
The admin forced command (`/usr/local/bin/deployer-admin`) accepts only
`secrets <base64url(JSON argv)>` or `state <base64url(JSON argv)>`, validates
the payload and dispatches to the containerized `deployer-secrets` or
`deployer-state` CLI with inherited stdio, without shell interpolation.
`deployer-secrets` reads the same token, calls the `/api/secrets*` endpoints on
`127.0.0.1:8787`, and is usually driven from your workstation with
`npx @dldc/deployer-cli secrets …` (see [Host secrets CLI](#host-secrets-cli));
`deployer-state` does the same for `/api/backups*` and `/api/schedule` (see
[Host state CLI](#host-state-cli)). The admin key is separate from the deploy
key, so the deploy key cannot run `secrets` or `state`.

### First deploy, missing secrets, redeploy

1. Prerequisites bootstrap cannot automate: point DNS records at the host, open
   SSH and HTTP/HTTPS ports for your reverse proxy, run
   `docker login <registry>` as root on the host for every private registry the
   deploy uses (bootstrap mounts `/root/.docker` read-only into the controller,
   which forwards matching auth to pulls and Swarm services), and configure
   GitHub Actions secrets/variables. CI should receive only `DEPLOY_HOST` and
   the private deploy key contents as a secret (for example a GitHub Actions
   secret such as `DEPLOYER_SSH_KEY`, or workflow-specific names); never put
   the admin key in CI. Write the secret to a file on the runner and pass
   `--identity <file>` to the CLI, or set `DEPLOY_KEY` to that file path
   (`DEPLOY_KEY` is a path to a key file, not raw private-key contents). For
   example, a deploy repo can use `DEPLOY_HOST_DEV` and `DEPLOYER_SSH_KEY_DEV`
   for one environment and `DEPLOY_HOST_PROD` and `DEPLOYER_SSH_KEY_PROD` for
   another (the private key must match the public key installed by bootstrap),
   or the generic `DEPLOY_HOST` variable and `DEPLOYER_SSH_KEY` secret.
   Workflow-specific names work as long as they are mapped to `--host` and
   `--identity` (or `DEPLOY_HOST` and `DEPLOY_KEY` pointing at the key file).
2. Push the deploy repository. CI builds/packs and calls the CLI; the controller
   commits the package and runs the isolated runner. A first deploy that
   declares secrets is expected to fail with `missing required secrets`; the
   declarations are still persisted.
3. Inspect and set missing secrets with the admin CLI over SSH (the deploy SSH
   key only permits apply/redeploy; use your separate admin key):

   ```sh
   export DEPLOY_HOST=<host>
   export DEPLOY_ADMIN_KEY=~/.ssh/deployer-admin
   npx @dldc/deployer-cli secrets list
   printf '%s\n' "$VALUE" | npx @dldc/deployer-cli secrets set app EXAMPLE_API_KEY
   npx @dldc/deployer-cli secrets generate app GENERATED
   ```

   You can also pass `--identity ~/.ssh/deployer-admin` explicitly instead of
   `DEPLOY_ADMIN_KEY`. Repeat for each `missing` entry (or restore a backup
   with `npx @dldc/deployer-cli secrets restore backup.json`); see
   [Host secrets CLI](#host-secrets-cli) and
   [Secrets backup and restore](#secrets-backup-and-restore).
4. Re-run the last stored package without rebuilding:

   ```sh
   DEPLOY_HOST=<host> npx --yes @dldc/deployer-cli@0.18.0 redeploy \
     --message "after secrets"
   ```

   Or push again / wait for the scheduled redeploy. The apply succeeds once all
   required secrets are present.

## Development

```sh
pnpm install
pnpm check        # format, lint, type-check
pnpm test
pnpm build        # sdk + controller + harness + cli + web into packages/*/dist
```

`pnpm build:sdk`, `build:controller`, `build:harness`, `build:cli` and
`build:web` build individual targets. The controller build copies both shared
schemas from `packages/api/src` to `packages/controller/dist/graph.ts` and
`packages/controller/dist/public.ts`; the web build writes the static site to
`packages/web/dist`; the harness builds to `packages/controller/dist/harness/`.

Run the controller locally:

```sh
DEPLOYER_TOKEN=dev pnpm dev
```

| Env | Default | Meaning |
| --- | --- | --- |
| `DEPLOYER_TOKEN` | required | Bearer token for `POST /api/apply`, `POST /api/redeploy`, `/api/services`, `/api/secrets`, `/api/backups` and `/api/schedule` endpoints (`/api/graph` and `/api/graph/*` are intentionally unauthenticated; see [Management web app](#management-web-app)) |
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `DEPLOYER_DATA_DIR` | `.deployer` | Controller root: `repo/` (history), `run/` (socket, scratch), `runs/` (deploy run metadata and logs), `secrets/` (declarations and values), `services/` (controller-owned service files), `services.json` (to-delete set), `backups.json` (service backup/restore metadata), `schedule.json` (next scheduled run), `state.json` (generic package state) and `update.json` (persisted controller self-update state) |
| `DEPLOYER_SOCKET_PATH` | `<data dir>/run/deployer.sock` | Internal socket reached by runs |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker API socket |
| `DEPLOYER_DOCKER_CONFIG` | `/root/.docker/config.json` | Docker CLI config JSON whose `auths` registry credentials are forwarded to image pulls and Swarm service create/update (runtime `ctx.registry.login` credentials overlay it); a missing or invalid file means no file auth |
| `DEPLOYER_RUNNER_IMAGE` | `deployer-runner-base:dev` | Image that runs deploy packages and one-shot bind-mount directory helpers; must exist on the host |
| `DEPLOYER_RUN_TIMEOUT_MS` | `600000` | Wall-clock cap for one deploy run (10 minutes) |
| `DEPLOYER_JOB_TIMEOUT_MS` | `600000` | Controller-wide cap for one `ctx.job.run` container (10 minutes) |
| `DEPLOYER_SCHEDULE_POLL_INTERVAL_MS` | `30000` | Polling cadence for due `ctx.schedule.setNextRun` declarations |
| `DEPLOYER_CONTROLLER_CONTAINER` | `deployer-controller` | Managed controller container inspected/replaced by self-update; must carry the `com.deployer.managed=true` label and host the running controller |
| `DEPLOYER_UPDATE_DISABLED` | `false` | Disable controller self-update and registry release checks (`1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`) |
| `DEPLOYER_UPDATE_CHECK_INTERVAL_MS` | `300000` | Cache lifetime for successful GitHub Container Registry release-tag checks (5 minutes) |
| `DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS` | `120000` | How long the detached update helper waits for a replacement controller to become Docker-healthy before rolling back (2 minutes) |
| `DEPLOYER_LOG_MAX_SIZE` | `10485760` (`10m`) | Default max size per Docker `json-file` log for managed Swarm services, jobs and deploy runs; plain bytes or `b`/`k`/`m`/`g` suffix (case-insensitive, base 1024) |
| `DEPLOYER_LOG_MAX_FILES` | `3` | Default number of rotated Docker `json-file` logs kept for managed services, jobs and deploy runs |
| `DEPLOYER_RUN_RETENTION_COUNT` | `100` | Minimum number of newest deploy runs always kept (must be >= 1) |
| `DEPLOYER_RUN_RETENTION_DAYS` | `30` | Runs must also be older than this many days before retention can delete them (must be >= 1) |
| `DEPLOYER_REPO_HISTORY_COUNT` | `100` | Number of newest first-parent deploy history commits preserved by compaction (must be >= 1) |
| `DEPLOYER_IMAGE_PRUNE_AGE_DAYS` | `7` | Unused images newer than this many days are never pruned (must be >= 1) |
| `DEPLOYER_MAINTENANCE_INTERVAL_MS` | `21600000` | Delay between idle disk-maintenance passes (6 hours) |
| `DEPLOYER_STORAGE_ROOTS` | `/src/data` | Comma-separated absolute host paths `ctx.storage` may measure/prune (normalized and deduped; paths must be equal to or below a root, pruning must be strictly below a root) |
| `DEPLOYER_ENV_NAME` | unset (`Deployer`) | Optional web UI environment display name (trimmed, whitespace collapsed, max 32 characters, no control characters); fallback is the capitalized kind, or `Deployer` for custom/unconfigured |
| `DEPLOYER_ENV_KIND` | unset (`custom`) | Optional environment kind: `development`, `staging`, `production`, or `custom` (case-insensitive); if omitted, a name exactly matching a kind infers it, otherwise `custom` |
| `DEPLOYER_ENV_COLOR` | unset (kind default) | Optional environment color: `red`, `amber`, `blue`, `green`, `gray`, `purple`, or `#rrggbb` (case-insensitive, normalized lowercase); omitted defaults are production `red`, staging `amber`, development `blue`, custom `gray` |

`DEPLOYER_DATA_DIR` must be a host path mounted at the **same** location in the
controller and in run containers: the controller hands Swarm bind mounts of
those paths, and the daemon resolves them on the host.

## Management web app

`packages/web` (`@dldc/deployer-web`, private) is a static React SPA (Vite,
React 19, TanStack Router, TanStack Query, Astryx and StyleX). It talks to the
controller through the typed ts-api public schema in
`packages/api/src/public.ts` (`PublicGraph`), using `@dldc/ts-api/client` plus
`execQuery`/`execMutation` from `@dldc/ts-api/transports/web/client` against a
same-origin `/api/graph` base URL by default. The controller serves that API
with the ts-api standard transport, so `GET /api/graph` exposes a discovery
document while endpoint calls keep web-transport behavior. Query endpoints are
sent as GET with JsonURL-encoded args (falling back to POST when the URL is
long); mutation endpoints are POST-only with a JSON args array. The browser
client carries no bearer token and does not store secrets or tokens in local
storage or cookies. The Overview page has a **Redeploy last package**
button that confirms first, starts the redeploy, then redirects to the new
run's detail page where its status and logs stream live. If the redeploy
cannot start (for example no deploy history), the dialog stays open and shows
the error; services, secrets, and deploy history are refreshed after the
action.

The Overview page also has a **Controller version** card backed by
`PublicGraph.updates.status/start`. It shows the running controller version,
the latest published release when newer, or a clear disabled/unavailable reason
outside the managed container. When a newer release exists, **Update to
<version>** opens a confirmation dialog explaining the brief controller
restart/API outage, blocked deploys and automatic rollback; confirming starts
the detached helper and shows progress while polling. The card tolerates the
temporary connection drop while the controller restarts, reconnects and
refreshes the reported version, and shows the persisted success, failure or
rollback outcome with a manual **Refresh** action. See
[Controller self-update](#controller-self-update).

The **Storage** page shows host disk, controller data, volume counts and safety
defaults, and lists all Docker volumes. Every volume has a read-only **Inspect**
action opening a **What's inside** modal with its unused/in-use explanation,
metadata, total size and top-level contents (loading, error, retry, empty and
truncated states included). **Delete volume** is only offered for unused volumes
and still requires the destructive confirmation dialog; in-use volumes cannot be
deleted.

The **Deploys** page shows persisted apply and redeploy runs newest first in a
day-grouped list (Today, Yesterday, or the local date) with status, kind, short
commit, start time/duration, and a live accent for active runs. Above the main
content, a compact **Next scheduled run** strip shows the persisted
`schedule.json` value with a confirm-guarded **Clear** action; when the time
arrives the controller claims the due schedule and redeploys the last stored
package. On wide screens the page is a split console: the run list stays on the
left while the focused run log panel stays on the right, with status, kind and
commit badges, metadata (run id, commit, start/finish times, next run), a log
caption and a full-height independently scrolling log viewer. Opening `/deploys`
auto-selects the first running run, else the newest run, without changing the
URL; clicking a run navigates to `/deploys/$runId`. On narrow screens
`/deploys` shows only the run list, and tapping a run drills down to
`/deploys/$runId`, which shows a back link to Runs, the focused log metadata and
a large internal-scrolling log viewer (the schedule strip and run list are
hidden there). Back navigation works through both the link and browser history,
and deep links such as the redirect after Overview's **Redeploy last package**
land directly on the focused log screen. While any run is active, the list and
focused detail poll every two seconds so status and logs update live, then stop
polling once idle; on the narrow run-list screen no full log detail is fetched
until a run is opened. The page includes loading, empty, error, and retry
states. Deploy logs are stored under `DEPLOYER_DATA_DIR/runs` and may contain
sensitive deployment output, so treat access to the page and API accordingly.

The **Backups** page lists controller-recorded per-service backup/restore
metadata (last timestamp, label, reference, metadata entries, and recording run)
from `DEPLOYER_DATA_DIR/backups.json`. Its **Record backup** / **Record restore**
dialogs let an operator assert completed, already-verified work; the controller
never performs backups or restores itself. Packages and operators can also
record completed work through `ctx.backup`, the REST endpoints or
`deployer-state`.

The **Secrets** page lists declared groups with set/generate/clear actions plus
backup/restore, and an **Undeclared stored values** section. Each undeclared
value has a confirm-guarded **Delete** action that permanently removes that
stored value through `secrets.deleteUndeclaredValue`; declared values and their
declarations cannot be removed through that action.

```sh
# terminal 1: controller on http://127.0.0.1:8787
DEPLOYER_TOKEN=dev pnpm dev
# terminal 2: Vite dev server; proxies /api to http://127.0.0.1:8787
pnpm dev:web
```

Build and optionally preview the static site:

```sh
pnpm build:web                            # writes packages/web/dist
pnpm --filter @dldc/deployer-web preview  # local preview, proxies /api
```

The controller image does not serve the SPA. Deploy `packages/web/dist` (or
the `ghcr.io/etienne-dldc/deployer-web` image built from it) behind the same
reverse proxy that authenticates the UI and forwards `/api/graph` and
`/api/graph/*` to the controller (default `http://127.0.0.1:8787`). The app
uses root-relative URLs and a client-side router, so serve `index.html` as the
fallback for unknown paths. When the reverse proxy runs in Swarm, it can reach
the controller over the internal attachable `deployer-api` overlay as
`deployer-controller:8787`; bootstrap creates that network and attaches the
controller to it, while the controller's published port stays bound to
`127.0.0.1:8787` on the host. Note that the reverse proxy must route both
`/api/graph` (standard discovery) and `/api/graph/*` (endpoint calls) to the
controller (this repo only documents the controller side; the reverse-proxy
config is managed separately). Example nginx site:

```nginx
server {
  listen 80;
  server_name deployer.example.com;
  root /srv/deployer-web;
  index index.html;

  # Terminate TLS and add your authenticating proxy / forward-auth here.
  # This route can remove services, read deploy logs, read or change secrets
  # (including plaintext backups), record backup metadata, and clear the
  # next scheduled run.
  location = /api/graph {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
  }

  location /api/graph/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
  }

  location / {
    try_files $uri /index.html;
  }
}
```

### Environment branding

The controller exposes an optional, non-secret environment identity through the
public graph query `PublicGraph.environment.get` (`configured`, `name`, `kind`,
`color`) and the web UI renders it on every page:

- a bordered badge with the environment name next to **Deployer** in the
  sticky header (truncated safely on narrow/mobile viewports);
- a 4px colored stripe at the top of the header;
- an environment-aware browser tab title (`<name> · Deployer`, for example
  `Production · Deployer`, falling back to `Deployer`); and
- a generated SVG favicon using the environment initial and color, injected as
  an inline data URL — no favicon assets or build-time configuration are
  needed. Without branding, a neutral gray `D` favicon is used.

Without any `DEPLOYER_ENV_*` variables the UI looks unchanged (no badge or
stripe, title `Deployer`, neutral favicon). Set the controller environment
variables directly, or persist them with bootstrap flags:

```sh
# Development environment (blue default)
DEPLOYER_TOKEN=dev \
DEPLOYER_ENV_NAME="Local Dev" \
DEPLOYER_ENV_KIND=development \
DEPLOYER_ENV_COLOR=blue \
pnpm dev

# Production environment (red default, custom #rrggbb accent)
DEPLOYER_TOKEN=... \
DEPLOYER_ENV_NAME="Production" \
DEPLOYER_ENV_KIND=production \
DEPLOYER_ENV_COLOR="#b3261e" \
node packages/controller/dist/main.mjs

# Persist branding via bootstrap (flags or DEPLOYER_ENV_NAME/KIND/COLOR)
npx @dldc/deployer-cli bootstrap --host <host> \
  --env-name "Prod EU" \
  --env-kind production \
  --env-color red
```

Behavior and defaults:

- `DEPLOYER_ENV_NAME`: trimmed and internal whitespace collapsed; max 32
  characters, control characters rejected. If omitted, the name is the
  capitalized kind (`Production`, `Staging`, `Development`), or `Deployer` for
  custom. Invalid values fail controller startup with an explicit error.
- `DEPLOYER_ENV_KIND`: one of `development`, `staging`, `production`, `custom`
  (case-insensitive; invalid values fail startup). If omitted, a name exactly
  matching a kind (`Production`, `Staging`, `Development`) infers that kind;
  otherwise it defaults to `custom`.
- `DEPLOYER_ENV_COLOR`: preset `red`/`amber`/`blue`/`green`/`gray`/`purple`
  (mapped to the existing Astryx light/dark theme tokens for readable badges)
  or a six-digit hex `#rrggbb` (normalized lowercase; badge/favicon text uses a
  contrast-checked black or white). Omitted color defaults: production `red`,
  staging `amber`, development `blue`, custom `gray`. Invalid values fail
  startup.
- Supplying only one variable still yields a complete identity: for example
  `DEPLOYER_ENV_COLOR=blue` uses name `Deployer`, kind `custom`, blue accent;
  `DEPLOYER_ENV_NAME=Staging` infers staging/amber; `DEPLOYER_ENV_KIND=production`
  uses name `Production`/red.
- Branding only colors the header badge/stripe and favicon; tables, logs and
  the rest of the UI keep the neutral theme and remain readable. The public API
  never exposes secrets.
- Bootstrap flags `--env-name`, `--env-kind`, `--env-color` (or the matching
  `DEPLOYER_ENV_*` local environment variables) are passed to the remote
  payload and written to `/etc/deployer/controller.env` (`0600`). Rerunning
  bootstrap without them preserves values already present in `controller.env`;
  passing them updates the stored values. The controller container receives
  them through `--env-file /etc/deployer/controller.env`.

### `/api/graph` (ts-api standard transport)

The internal deploy-run ts-api schema `Graph` lives in
`packages/api/src/graph.ts`; the public management schema `PublicGraph` lives
in `packages/api/src/public.ts` and is exported with the internal types from
the private `@dldc/deployer-api` package. The controller build copies them to
`packages/controller/dist/graph.ts` and
`packages/controller/dist/public.ts`.

The controller serves `PublicGraph` through
`@dldc/ts-api/transports/standard` with its base URL at `/api/graph`. `GET`
on `/api/graph` or `/api/graph/` returns the standard plain-JSON discovery
document (`protocolVersion: 1`, `codec: "json"`, and the extracted `api` tree
with entries, endpoint argument/return types, doc comments and top-level type
declarations). Non-`GET` discovery requests return `405` with `Allow: GET`.
Discovery is unauthenticated and `cache-control: no-store`, like every other
public graph response. The internal `Graph` is invoked over the controller's
private Unix socket JSON protocol rather than HTTP, so it has no discovery
endpoint.

The public API uses the standard transport's plain JSON codec because all
existing schema values are JSON-compatible; SuperJSON is not needed. Every
other path under `/api/graph/*` is delegated to the ts-api web transport: the
endpoint path is appended to the base URL with dots between encoded segments
(for example `/api/graph/PublicGraph.services.list`). Endpoints wrapped in
`QueryResult<T>` use `GET` with JsonURL-encoded args in the query string (or a
`POST` with the args array as JSON when the URL would be too long); endpoints
wrapped in `MutationResult<T>` are `POST`-only with the raw args array as the
JSON request body. A `GET` on a mutation is rejected with `405`. The typed web
client keeps using the web client helpers; external clients can use
`fetchDiscovery`/`createStandardClient` from
`@dldc/ts-api/transports/standard/client` against the same `/api/graph` base
URL. For example:

```sh
# Standard discovery document
curl -fsS http://127.0.0.1:8787/api/graph

# Query (GET with no args)
curl -fsS http://127.0.0.1:8787/api/graph/PublicGraph.services.list

# Mutation (POST with JSON args array)
curl -fsS -X POST http://127.0.0.1:8787/api/graph/PublicGraph.redeploy.last \
  -H 'content-type: application/json' \
  --data '[]'
```

The response is the raw JSON result (`secrets.backup` returns the canonical
pretty-printed backup text as a JSON string). Validation/client errors and
malformed args/JSON (including a redeploy with no deploy history, an invalid
run id, invalid backup metadata or an invalid schedule, invalid storage
paths/volumes) are `400 {"error":"…"}`, update conflicts (active deploy,
update already running or already up to date) and in-use volume removal are
`409 {"error":"…"}`, unknown services/secrets/runs/backup state or volumes are
`404 {"error":"…"}`, and unexpected failures are
`500 {"error":"internal server error"}`. Responses keep
`cache-control: no-store`.

| Path | Behavior |
| --- | --- |
| `services.list` | Sorted `{ name, image, replicas, toDelete }[]`, same as `GET /api/services`. |
| `services.remove(name)` | Explicit removal and obsolete-mark cleanup, same as `DELETE /api/services/:name`. |
| `deploys.list()` | Persisted `{ runId, kind, status, commit, startedAt, finishedAt, nextRun }[]` summaries, newest first. Active runs report `status: "running"`, `finishedAt: null` and `nextRun: null`; `nextRun` is the schedule declared by that run and committed when it completed, or `null`. |
| `deploys.get(runId)` | One run's summary plus its complete `logs` text. Unknown run ids return `404`; malformed run ids return `400`. |
| `redeploy.last()` | Re-apply the last stored package through the same serialized apply queue as `POST /api/redeploy`; returns the existing `{ runId, commit, status, logs }` result. A failed run is still a completed result with `status: "failed"`; no deploy history is `400 {"error":"no deploy history to redeploy"}`. |
| `redeploy.start()` | Start re-applying the last stored package and return `{ runId }` as soon as the persisted `running` run exists, so the UI can follow its logs live. No deploy history is `400 {"error":"no deploy history to redeploy"}`. |
| `secrets.view` | Same view as `GET /api/secrets`; secret values are hidden. |
| `secrets.setValue(group, name, value)` / `deleteValue` / `generateValue` | Same behavior as the matching REST secret routes. |
| `secrets.deleteUndeclaredValue(group, name)` | Permanently delete one stored value that is not declared, same as `DELETE /api/secrets/undeclared/:group/:name`. |
| `secrets.setGroup(group, [{ name, value }])` | Atomic multi-value write (an array because ts-api has no index-signature mapping). |
| `secrets.backup` | Canonical pretty-printed plaintext JSON backup text. |
| `secrets.restore(jsonText)` | Validate and merge backup text; returns `{ restored, view }`. |
| `backups.list()` | Sorted persisted per-service backup/restore metadata, same as `GET /api/backups`. |
| `backups.get(service)` | One service's `{ service, lastBackup, lastRestore }`; unknown services return `404`. |
| `backups.recordBackup(service, snapshot)` / `recordRestore` | Record completed user-owned backup/restore metadata, same as the REST `PUT` routes. |
| `schedule.get()` | The persisted `{ nextRun }` (or `{ nextRun: null }`); the controller scheduler triggers due runs automatically. |
| `schedule.clear()` | Clear the persisted next scheduled run and return `{ nextRun: null }`. |
| `updates.status()` | Current controller version, cached highest published release of the trusted controller repository, whether an update is available, availability/disabled reason, last registry check error, and persisted `idle`/`updating`/`succeeded`/`failed` state with versions, timestamps, error and `rolledBack`. |
| `updates.start()` | Validate the latest exact release tag again, refuse with `409` while a deploy/redeploy is active or an update is already running, persist `updating` and launch the detached helper on the current controller image. Returns the `updating` status; accepts no image reference. |
| `storage.status()` | Disk `{ totalBytes, usedBytes, freeBytes }` for the controller root filesystem, recursive `controllerDataBytes` under `DEPLOYER_DATA_DIR`, `volumeCount`, `unusedVolumeCount` (both from one Docker volume snapshot), and effective controller `defaults` (`logMaxSizeBytes`, `logMaxFiles`, run/repo/image retention, `storageRoots`). |
| `volumes.list()` | All Docker volumes sorted by name as `{ name, driver, createdAt, inUse, usedBy }`; references come from all containers (including stopped) and current/previous Swarm service specs, labelled `container:<name>` / `service:<name>`. Fails closed when Docker/Swarm cannot be listed. |
| `volumes.inspect(name)` | Read-only inspection of one volume: `{ name, driver, createdAt, labels, inUse, usedBy, totalBytes, entries, truncated }` with top-level entries `{ name, type, bytes, modifiedAt }` sorted by name. Mounts only that validated volume read-only in a no-network helper; never returns host paths or file contents. Unknown names return `404`, invalid names `400`; caps are 100 top-level entries, 10,000 scanned entries, depth 32 and 60s timeout, flagged by `truncated`. |
| `volumes.remove(name)` | Remove one named volume without `force`; unknown names return `404`, invalid names `400`, and volumes referenced by any container/service return `409`. Never uses force and re-checks usage on a fresh snapshot first. |

**Security warning:** `/api/graph` and `/api/graph/*` are deliberately
**unauthenticated** in the controller. Unlike `/api/apply`, `/api/redeploy`, `/api/services` and
`/api/secrets`, it does not check the bearer token because it is meant to run
behind an authenticating reverse proxy. Do not expose it directly to the
internet: it can trigger a redeploy of the last stored package (which may roll
or update live services), delete services, read persisted deploy logs (which
may contain deployment output or sensitive information and are stored under
`DEPLOYER_DATA_DIR/runs`), view/change secrets, `secrets.backup` returns
plaintext secret values, it can record backup metadata, clear the next
scheduled run, remove unused Docker volumes, inspect storage usage and read
Docker volume metadata/top-level file names and sizes, and start a validated
controller self-update that replaces the managed controller container. The mutation-only `POST`/`405` transport rules
prevent GET requests from changing state, but they are not authentication. The
existing REST endpoints keep requiring `Authorization: Bearer $DEPLOYER_TOKEN`
and are unchanged. Keep the controller on loopback/host-only access and let the
proxy enforce authentication for both the static app and `/api/graph` /
`/api/graph/*`;
continue to restrict the other `/api/*` routes to trusted callers.

## Deploying

```sh
# in the deploy repository
pnpm build
npm pack --pack-destination artifacts

npx @dldc/deployer-cli deploy artifacts/*.tgz

# or, later, re-apply the last stored package without rebuilding
npx @dldc/deployer-cli redeploy --message "hourly image refresh"
```

The CLI validates the package locally (same code as the server, same messages),
prints a summary, streams the file over SSH to the host, forwards the run log,
and exits with the remote status. `redeploy` sends no file and runs the remote
`redeploy <message>` action; its message defaults to `manual redeploy` when
neither `--message` nor `DEPLOY_MESSAGE` is set. `--message`, `--host`,
`--user`, `--identity`, `--port` and `--dry-run` are available; `DEPLOY_HOST`,
`DEPLOY_USER`, `DEPLOY_KEY` (a path to the SSH private key file, not raw key
contents), `DEPLOY_PORT` and `DEPLOY_MESSAGE` are the environment equivalents.
The controller host and key are the only configuration. To prepare a fresh host from this machine, run
`npx @dldc/deployer-cli bootstrap --host <host>`; its additional options and
environment equivalents (`DEPLOY_ADMIN_KEY`, `DEPLOYER_CONTROLLER_IMAGE`,
`DEPLOYER_RUNNER_IMAGE`, and related bootstrap settings) are documented under
[Bootstrap the server](#bootstrap-the-server).

The controller then:

1. decompresses and validates the package (a bad artifact is a 400, nothing is
   committed);
2. extracts it into the deploy repository and commits it — the history is the
   artifact tree, so `git show` is the record;
3. runs the runner image once with the package mounted read-only at `/deploy`:
   no network, no Docker socket, read-only root, `--cap-drop ALL`, non-root,
   512 MB, 1 CPU, 600 s (configurable with `DEPLOYER_RUN_TIMEOUT_MS`);
4. revokes the per-run token, persists the final run record and log under
   `$DEPLOYER_DATA_DIR/runs/`, and returns the log.

`/api/apply` builds nothing and installs nothing, so it does not need the
registry. Keep it private: bind it to `127.0.0.1` and let CI reach it over SSH
(see [deployer-sandbox](https://github.com/etienne-sandbox/deployer-sandbox),
which uses a key restricted to a single apply command).

### Redeploying

`POST /api/redeploy` requires the same `authorization: Bearer $DEPLOYER_TOKEN`
header as `/api/apply` (`401 {"error":"unauthorized"}` otherwise). It accepts no
archive body (any body is ignored) and an optional `?message=…` query. It
re-applies the last stored package at the deploy repository's `HEAD`:

1. if there is no deploy history yet, it returns `400
   {"error":"no deploy history to redeploy"}` and creates no commit;
2. otherwise it records a new history commit with the exact same package tree
   and the message (default `<name>@<version> (<runId>)` from the stored
   `package.json`, or `redeploy <short source sha>` when it is absent);
3. it extracts that tree and runs the isolated runner container exactly like an
   apply, with `ctx.run.commit` set to the new commit;
4. it persists the run history and returns the same `{ runId, commit, status,
   logs }` JSON as `/api/apply`, committing the staged obsolete set only on
   success and discarding it on failure or timeout. A failed run still keeps
   its history commit.

Redeploy shares the controller's serialized apply queue, so a redeploy and an
apply cannot overlap, and the package itself resolves secrets, networks and
images as usual.

The shipped forced-command script (`scripts/apply.mjs`) accepts both remote
forms: `deploy <message>` reads the package from stdin and posts it to
`/api/apply`, while `redeploy <message>` sends no stdin and posts to
`/api/redeploy`. It is baked into the controller image as
`/usr/local/bin/deployer-apply`; bootstrap's SSH forced command invokes it via
the restricted sudoers-backed `docker exec`, so no host Node.js or script is
needed. Existing hosts must rerun `npx @dldc/deployer-cli bootstrap --host <host>`
to switch from an old host wrapper to the containerized entrypoint.

### Deploy run history

Every apply and redeploy that gets past package/history validation is persisted
under `$DEPLOYER_DATA_DIR/runs/<runId>/` (`0700` directory, `0600` files):

```
runs/<runId>/
  meta.json   { runId, kind, status, commit, startedAt, finishedAt, nextRun }
  logs.txt    append-only complete run log
```

`kind` is `apply` or `redeploy`; `status` is `running`, `success`, or `failed`;
`startedAt`/`finishedAt` are ISO timestamps and `finishedAt` is `null` while
running. `nextRun` is the next scheduled run declared by that run and committed when the
run completes (including failed or timed-out runs), or `null`; older `meta.json`
files without `nextRun` load as `null`. Log chunks are appended in the exact order returned to the caller, and
the log is flushed to disk before `meta.json` is atomically replaced with the
final status. Run ids must be canonical UUIDs, which prevents path traversal;
unknown ids raise a typed not-found error. Invalid packages rejected before a
run starts and no-history redeploys do not create run records.

On startup the controller marks any still-`running` records from a previous
process as `failed`, preserves their existing logs, and appends an interruption
line. The same stale-record repair happens when a running record is read outside
an active process. Existing run directories are never rewritten except for
their status metadata.

A maintenance pass runs at startup and periodically while the controller is
idle (see [Disk maintenance](#disk-maintenance)). Run retention deletes a run
only when it is both beyond the newest `DEPLOYER_RUN_RETENTION_COUNT` runs and
older than `DEPLOYER_RUN_RETENTION_DAYS` (the exact age boundary is kept);
active runs are never removed and corrupt run directories are ignored.

Docker logs for managed Swarm services, `ctx.job.run` containers and deploy run
containers use the `json-file` driver with bounded rotation (`DEPLOYER_LOG_MAX_SIZE`
and `DEPLOYER_LOG_MAX_FILES`, default 10 MiB x 3 files). Deploy code can override
per-service values through `ServiceConfig.logging`. The bootstrap payload (run
by `deployer bootstrap`) also applies the same log options to the controller
container and persists both settings in `/etc/deployer/controller.env`. Logs may contain deployment output
or sensitive values; protect the data directory and `/api/graph` / `/api/graph/*` accordingly.

## Disk maintenance

A small maintenance runner runs at controller startup after recovery and then
every `DEPLOYER_MAINTENANCE_INTERVAL_MS` (default 6 hours), but only when no
apply, redeploy or controller update is in progress:

- **Deploy runs**: prunes old finished runs as described under
  [Deploy run history](#deploy-run-history).
- **Deploy repository history**: `git` history is compacted to the newest
  `DEPLOYER_REPO_HISTORY_COUNT` first-parent commits, preserving the latest
  commits' trees and messages, updating `HEAD`, leaving the worktree intact,
  expiring reflogs and running `gc`. Compaction changes commit SHAs (parents are
  rewritten) and is a no-op when history is at or below the limit; it only runs
  when no deploy/redeploy is active.
- **Unused Docker images**: old images are removed without force, preferring
  per-tag removals before ID removal. Images referenced by any container (including
  stopped ones), any Swarm service's current or previous spec, the runner image,
  the managed controller container/current controller image, or explicitly
  protected references are never removed; images newer than
  `DEPLOYER_IMAGE_PRUNE_AGE_DAYS` (default 7 days) are skipped. Failures are
  logged and collected, never fatal, and protection queries fail safe by
  removing nothing if Docker cannot be queried.

## Storage toolkit

Deploy packages can inspect and prune host storage through `ctx.storage`
(`Graph.storage` internally). Allowed host paths are configured with
`DEPLOYER_STORAGE_ROOTS` (comma-separated absolute paths, default `/src/data`);
requests outside those roots, traversal/NUL/non-normalized paths and unknown
fields are rejected with `StorageValidationError` before any Docker call.

```ts
const usage = await ctx.storage.usage({
  paths: ["/src/data/uploads"], // optional, equal to or below an allowed root
  volumes: ["pgdata"], // optional Docker volume names
});
// { disk: { totalBytes, usedBytes, freeBytes }, controllerDataBytes, paths: StoragePathUsage[], volumes: StorageVolumeUsage[] }

const pruned = await ctx.storage.prunePaths({
  path: "/src/data/uploads/tmp", // strictly below a root; never the root itself
  maxAgeDays: 7, // optional integer >= 1
  keepNewest: 3, // optional integer >= 0
  dryRun: true, // optional, default false
});
// { path, dryRun, removedCount, keptCount, reclaimedBytes, removed, truncated }

const inspected = await ctx.storage.inspectVolume("scratch");
// { name, driver, createdAt, labels, inUse, usedBy, totalBytes, entries, truncated }
// entries: { name, type: "file" | "directory" | "symlink" | "other", bytes, modifiedAt }[]
```

At least one of `maxAgeDays` or `keepNewest` is required. Pruning lists only
direct children of the validated path, sizes each recursively without following
symlink directories, sorts newest-first (mtime desc, name asc), always keeps the
newest `keepNewest` entries, and deletes remaining entries only when `maxAgeDays`
is omitted or their mtime is older than the cutoff. A missing path returns an
empty result. Removed entries are capped at 100 with `truncated: true`; the
newest-first order means dry runs report the same candidates.

`inspectVolume(name)` validates the Docker volume name first and returns `400`
for invalid names and `404` for missing ones before launching a helper. It
reports no host paths or file contents: metadata (`driver`, `createdAt`,
sorted `labels`), usage (`inUse`, sorted `usedBy`) and the volume root's direct
children sorted by name with `lstat` type, recursive apparent bytes (directories
summed without following symlinks; symlinks count their own link size) and
modification time. Inspection is bounded by hard caps: at most 100 top-level
entries, 10,000 scanned descendants, 32 directory levels and the helper's 60s
timeout (the helper is killed and removed on timeout). When an entry/scan/depth
cap or unreadable entry stops sizing early, `truncated: true` is returned and
`totalBytes`/entry sizes cover only what was scanned; a 60s helper timeout fails
the request with an error. Empty volumes return `totalBytes: 0`, `entries: []`,
`truncated: false`.

Host paths are measured by a bounded one-shot helper container from
`DEPLOYER_RUNNER_IMAGE` (User `0:0`, `NetworkMode: none`, host `/` mounted at
`/host` read-only for usage and read-write for prune, bounded json-file log
configuration via the controller logging defaults), because the controller
cannot see `/src/data` directly; the helper is always removed afterwards. Volume
inspection uses the same one-shot helper with `NetworkMode: none` and only the
validated named volume mounted read-only at `/volume:ro`; its output contains
no host paths. Disk usage uses `statfs` on the controller root;
`controllerDataBytes` sums apparent bytes under `DEPLOYER_DATA_DIR` without
following symlinks. Volume usage and removal come from one Docker snapshot;
removal is always `force: false`, rejects volumes referenced by any container
(including stopped) or current or previous Swarm service spec, and fails closed
if containers/services cannot be listed. The public management endpoints are
`storage.status`, `volumes.list`, `volumes.inspect` and `volumes.remove`
(mutations via `POST`, errors `400`/`404`/`409` as above).

## Services

`ServiceConfig` maps directly onto Swarm: `image`, `replicas`, `command`
(`ContainerSpec.Args`), `env`, `ports`, `labels`, `networks`, `mounts`,
`healthcheck`, `restart`, `update`, `rollback`, `stopGracePeriodMs` and
`logging`. Durations are expressed in milliseconds (`*Ms`); the controller
converts them to Swarm nanoseconds and absorbs Docker's defaults when inspecting,
so `equal()` does not report spurious differences. Every managed service gets a
`json-file` log driver (`TaskTemplate.LogDriver`) with the controller default
rotation; `logging.maxSizeBytes` (1024..1 GiB) and `logging.maxFiles` (1..100)
override it per service. Values matching the effective controller default are
omitted from inspected configs and compare equal to an absent `logging` field.

Direct `mounts` with `type: "bind"` are host paths and must be absolute and
normalized (for example `/src/data/app`). Before creating or updating a service,
the controller creates any missing source directories on the host by running a
one-shot helper container from the configured runner image, with no network and
the host `/` bind-mounted at `/host:rw`. The helper creates directories with
mode `0777` and chmods existing source directories to `0777`, so services
running as arbitrary non-root container UIDs can write them; this makes bind
mount directories world-writable by design. Read-only bind mounts are ensured as
well; `volume` mounts and controller-owned `files` mounts are left alone.

`files` are controller-owned config files bind-mounted read-only at each
absolute container `target`:

```
DEPLOYER_DATA_DIR/services/<name>/
  meta.json                 target -> { filename, mode? }, plus reload
  files/<hash>-<basename>   file contents (0644 unless mode is set)
```

Files are limited to 256 KiB each and 1 MiB total, must be UTF-8 text without
NUL bytes, and may set an integer `mode` up to `0o777`. Existing files are
rewritten in place (same inode) so running single-file bind mounts observe
changes; stale files are removed when the target set changes or disappears, and
removing the service removes its directory. `inspect()` and `list()` merge the
original `files` content/mode and `reload` back into the config.

When only file contents or modes change, the target set and the rest of the
config stay equal, and `reload` is present and non-empty, the update is a hot
reload: the controller rewrites the files and runs `reload` in every currently
running task without a Swarm service update, returning the live version. A
reload failure is surfaced as an update error.

When only file contents or modes change and no `reload` is declared, the
controller rewrites the files and forces a Swarm task roll by incrementing
`TaskTemplate.ForceUpdate`, so replacement tasks start and read the new files.
Changing any other field or target updates the service normally after writing
the files; if the change would not otherwise replace tasks but files changed
without a reload, the update is forced as well. If files changed with `reload`
present but the update does not roll tasks, `reload` still runs in every running
task after the update. Re-applying an unchanged config (including unchanged
files) is a no-op: no files are rewritten, no reload runs, and no task roll is
forced. A stale `version` on a files-only (or no-op) update fails with a
version-conflict error before anything is written.

### Private registries

Run `docker login <registry>` as root on the host (or place `config.json` at
`/root/.docker/config.json`, overridden by `DEPLOYER_DOCKER_CONFIG`). The
controller re-reads the file for each pull and service create/update and
forwards matching `auths` entries to Docker as `X-Registry-Auth`, so Swarm
tasks can pull private images without relying on the host's Docker config
alone. Entries may use base64 `auth`, `username`/`password` or
`identitytoken`; keys match with or without a scheme or trailing slash, and
host/path keys such as `rg.fr-par.scw.cloud/namespace-dldc-prod` match images
in that namespace. A missing or invalid config means no credentials, so public
images keep working; credentials are never logged. Bootstrap mounts
`/root/.docker` read-only into the controller.

Deploy packages can also register private-registry credentials per apply
through `ctx.registry.login(serverAddress, credentials)` instead of relying only
on host `config.json`. `credentials` takes `{ username, password }` or
`{ identityToken }`; the server address must be non-empty and at least one
credential form is required. For example, a deploy package can store a
`GHCR_TOKEN` deployer secret and resolve it with `ctx.secrets`, then register
`ghcr.io` before resolving or creating services:

```ts
import type { DeployContext } from "@dldc/deployer-sdk";

export default async function deploy(ctx: DeployContext) {
  const { values } = await ctx.secrets.ensure({
    ghcr: { GHCR_TOKEN: { description: "GitHub Container Registry token" } },
  });
  await ctx.registry.login("ghcr.io", {
    username: "your-github-username",
    password: values.ghcr.GHCR_TOKEN,
  });

  const image = await ctx.image.resolve("ghcr.io/owner/app:latest");
  // create/update services using the digest-pinned image
}
```

Runtime credentials are kept in controller memory only (never written to disk
or logged, and cleared when the controller restarts), so they must be
registered again by each apply/redeploy. They overlay the re-read Docker config
file using the same key normalization and most-specific host/path matching: a
runtime entry overrides the file entry with the same normalized key, while
file entries remain the fallback. Both `ctx.image.resolve` pulls and
`ctx.service.create`/`update` (`X-Registry-Auth`) see the same runtime
credentials. Invalid input fails without including secret values in the error
message. Never include real secret values in package source or logs.

### Deleting services

An apply never deletes a service. After reconciling its plan, the package calls
`ctx.service.setObsolete(names)` with the owned services it no longer declares.
The controller stages the last call for that run and commits it on success to
`DEPLOYER_DATA_DIR/services.json` (atomic temp-file + rename, sorted unique
names). A failed or timed-out run discards its staged set, and a successful run
that never calls `setObsolete` leaves the previous set untouched.

All services endpoints require `authorization: Bearer $DEPLOYER_TOKEN`
(`401 {"error":"unauthorized"}` otherwise):

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/api/services` | Live services sorted by name, each `{ name, image, replicas, toDelete }`; `toDelete` reflects the persisted obsolete set. |
| `DELETE` | `/api/services/:name` | Explicitly remove one service (including its controller-owned files), drop it from the obsolete set, and return `{ name, deleted: true }`. An unknown service is `404 {"error":"…"}`. Deletion is never gated on `toDelete`. |

A package mistake can mark a service for deletion, but only the explicit
`DELETE` removes it.

### Backup and restore metadata

Backing up and restoring service data remains user-owned: the controller never
runs `pg_dump`, snapshots volumes or restores data. It only persists durable
metadata about the last completed backup and restore per service so later runs,
operators and the web UI can see when it happened and what it covered. Deploy
packages call `ctx.backup.recordBackup(service, snapshot)` /
`ctx.backup.recordRestore(service, snapshot)` and can read state with
`ctx.backup.get(service)` / `ctx.backup.list()`; the same operations are
available over HTTP and the host state CLI. A snapshot input accepts:

- `at` — optional ISO-8601 timestamp; defaults to the controller's current time
  and is canonicalized to UTC;
- `label` — optional short label/location (up to 500 chars);
- `reference` — optional opaque artifact id/path (up to 500 chars);
- `metadata` — optional array of `{ name, value }` string entries (up to 50
  unique names, 128-char names, 4096-char values, sorted by name).

Service names must be Docker service names; unknown fields, invalid timestamps
and control characters are rejected with `400`. Metadata recorded through a
deploy run also gets `recordedByRunId`. **Do not put secret values in labels,
references or metadata**; they are stored in plaintext under `backups.json` and
shown in the UI and CLI. Recorded backup/restore calls persist immediately (even
if the surrounding run later fails) because they report an external side effect
that already happened. State lives in `$DEPLOYER_DATA_DIR/backups.json`
(versioned `{ "version": 1, "services": { "<name>": { "lastBackup": ..., "lastRestore": ... } } }`,
atomic temp-file + rename, mode `0600`, using the shared durable JSON file
helper); a new backup preserves `lastRestore` and vice versa. This typed facade
is separate from generic `ctx.state` and reserves the `backup`/`backups`
namespaces.

All backup endpoints require `authorization: Bearer $DEPLOYER_TOKEN`:

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/api/backups` | `{ backups: ServiceBackupState[] }` sorted by service name. |
| `GET` | `/api/backups/:service` | One service's `{ service, lastBackup, lastRestore }`; `404` when nothing is recorded. |
| `PUT` | `/api/backups/:service/backup` | Record a completed backup; body is a snapshot input (may be `{}`). |
| `PUT` | `/api/backups/:service/restore` | Record a completed restore; body is a snapshot input (may be `{}`). |

The `PublicGraph` equivalents are `backups.list`, `backups.get`,
`backups.recordBackup` and `backups.recordRestore`; the web app shows them on
its **Backups** page.

### Next scheduled run

A run can declare the next scheduled run when it finishes via
`ctx.schedule.setNextRun({ at, reason? })` (or clear it with
`ctx.schedule.clearNextRun()`) and read the persisted value with
`ctx.schedule.current()`. `at` must be a valid ISO-8601 timestamp and `reason`
is an optional short description (up to 500 chars). Declarations are staged
under the current run id and committed to `$DEPLOYER_DATA_DIR/schedule.json`
(versioned `{ "version": 1, "nextRun": ... }`, atomic temp-file + rename, mode
`0600`, using the shared durable JSON file helper) whenever the run completes;
this typed facade is separate from generic `ctx.state` and reserves the
`schedule` namespace. Failed and timed-out runs still commit an explicit
`setNextRun`/`clearNextRun` declaration, while a run that never calls either
method leaves the previous schedule untouched. The committed value includes
`declaredByRunId` and `declaredAt` and is also stored on that run's `meta.json`
as `nextRun` (and in `deploys.list`/`deploys.get`). Only one next run is
persisted; a later completed declaration replaces it.

**Automatic triggering:** the controller runs an in-process scheduler that
polls `schedule.json` every `DEPLOYER_SCHEDULE_POLL_INTERVAL_MS` (default
`30000` ms), plus once on startup. When `nextRun.at` is due (`at <= now`), the
scheduler atomically claims and clears the persisted schedule in one serialized
read-modify-write **before** triggering a redeploy, so overlapping ticks,
restarts or multiple timers cannot fire the same occurrence twice. It then
re-runs the last stored package through the same serialized apply queue and
internal `redeploy` path as `redeploy.last()`/`POST /api/redeploy` (no package
is re-sent), so scheduled and manual runs never overlap. A package can declare
the next occurrence from that run; declarations committed on failed or
timed-out runs behave as above. If there is no deploy history or the redeploy
fails, the error is logged and the claimed occurrence is **not** retried, so
there is no tight retry loop; manual action or a later package declaration is
required to schedule again. Only one controller should own a given
`DEPLOYER_DATA_DIR` (the claim is serialized within the controller process).

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/api/schedule` | `{ nextRun }`, where `nextRun` is `null` or `{ at, reason?, declaredByRunId?, declaredAt? }`. |
| `DELETE` | `/api/schedule` | Clear the persisted next run; returns `{ nextRun: null }`. |

Both require `authorization: Bearer $DEPLOYER_TOKEN`. The `PublicGraph`
equivalents are `schedule.get` and `schedule.clear`. The **Deploys** page in the
web app shows the current next run in its compact schedule strip (with a
confirm-guarded **Clear** action) and each run's declared `nextRun` in the
focused log panel metadata.

### Controller self-update

The controller can detect and install newer published releases of itself from
the fixed trusted repository `ghcr.io/etienne-dldc/deployer`. The running
version is injected at build time from the workspace root `package.json` (the
published `0.x.y` release tag), not from the stale private package version.

**Release detection and safety.** `updates.status()` asks GitHub Container
Registry for the repository's tags (token endpoint plus paginated
`/v2/etienne-dldc/deployer/tags/list`), using credentials from
`DEPLOYER_DOCKER_CONFIG`/`/root/.docker/config.json` as Basic auth when present.
Only exact `major.minor.patch` release tags are considered; branch tags
(`main`), `latest`, moving `major.minor` tags and pre-release tags are ignored.
The highest numeric semver tag wins (`0.10.0` beats `0.9.9`). Successful checks
are cached for `DEPLOYER_UPDATE_CHECK_INTERVAL_MS` (default 5 minutes), recent
failures are cached briefly, concurrent checks are deduplicated, and a failed
refresh returns the last successful version with a clear `checkError` instead
of breaking the status query. The client never supplies an image reference:
`updates.start()` forces a fresh check, refuses unless the result is a newer
validated semver, and constructs the target image itself as
`ghcr.io/etienne-dldc/deployer:<version>`.

**Requirements and limitations.**

- Self-update is only available when the controller runs as the managed Docker
  container (`deployer-controller` by default, overridable with
  `DEPLOYER_CONTROLLER_CONTAINER`) carrying the `com.deployer.managed=true`
  label (set by the deployer bootstrap payload), and the process hostname
  matches that container. Local dev, tests, a missing Docker socket, a missing
  container, or `DEPLOYER_UPDATE_DISABLED=true` reports `enabled: false` with a
  clear `disabledReason`; status and start do not fail unexpectedly.
- Bootstrap already mounts `/var/run/docker.sock`, `/root/.docker` (read-only),
  `/etc/deployer/token` (read-only) and the same host data directory path into
  the controller. The helper needs those paths and the Docker socket;
  `DEPLOYER_DATA_DIR` must remain a host path mounted at the same location so
  `update.json` is shared with the controller. Self-update preserves the old
  container's mounts (including the token file) when replacing it.
- The controller host must be able to reach `ghcr.io` for the token/tag API and
  the Docker daemon must be able to pull `ghcr.io/etienne-dldc/deployer:<tag>`.
  Public releases work anonymously; for private/rate-limited access run
  `docker login ghcr.io` on the host (or provide credentials via
  `DEPLOYER_DOCKER_CONFIG`). The helper pulls the validated target image with
  that Docker auth before touching the running controller.
- **First rollout is manual:** the helper runs `node dist/main.mjs
  update-worker` from the *current* controller image. A controller image built
  before this feature does not have that command, so the first install of a
  self-update-capable controller must still use
  `npx @dldc/deployer-cli bootstrap --host <host>` (or an equivalent manual
  container replacement). Likewise, admin CLI access requires
  an image containing `/usr/local/bin/deployer-admin` (and `deployer-secrets`,
  `deployer-state`); rerun CLI bootstrap with the admin key when upgrading an
  older host to pick up those entrypoints and the admin sudoers rule. Deploy-only
  hosts continue working without the admin key. Later updates replace the
  controller image and therefore its baked-in entrypoints, and preserve the
  container's token mount.
- Self-update only replaces the `deployer-controller` container. It does not
  update the runner image, web image or deployed Swarm services, and only one
  controller should own a given `DEPLOYER_DATA_DIR`.

**State and gating.** State is persisted atomically in
`$DEPLOYER_DATA_DIR/update.json` (version 1) with status
`idle`/`updating`/`succeeded`/`failed`, `updateId`, `fromVersion`,
`toVersion`, `startedAt`, `finishedAt`, `error` and `rolledBack`. Starting an
update refuses with `409` while a deploy/redeploy is active or queued
(`DeployRunStore.hasActive` plus the apply service's pending-operation count)
or while an update is already `updating`; an in-memory reservation prevents a
deploy from slipping in during validation/launch. While an update is in
progress, `/api/apply`, `/api/redeploy`, `redeploy.start`, scheduled redeploys
and the other redeploy entry points fail fast with
`409 {"error":"cannot deploy while a controller update is in progress;…"}`.
The controller writes `updating` before launching the helper. On startup, if
the persisted state is still `updating` and no helper container labelled
`com.deployer.update.id=<updateId>` remains, the controller reconciles it:
`succeeded` when the running version is at least `toVersion`, otherwise
`failed` with `rolledBack` when the previous version is running again. Terminal
writes from the helper are guarded by `updateId`, so a stale helper cannot
overwrite a newer attempt.

**Detached helper and replacement sequence.** `updates.start()` launches a
single helper container using the current controller image, with
`Entrypoint: ["node"]`, `Cmd: ["dist/main.mjs", "update-worker"]`,
`NetworkMode: "none"`, `AutoRemove: true`, labels
`com.deployer.update=true` / `com.deployer.update.id=<updateId>`, minimal update
env vars, and the old controller's mounts plus ensured Docker-socket, data-dir
and read-only Docker-config mounts. The helper:

1. pulls the target image with Docker auth (before stopping anything, so the
   start request usually returns first; the UI handles a dropped connection);
2. inspects the old container and builds the replacement config before
   touching it (rejecting unsupported `container:` network modes);
3. stops the old container (30 s timeout), renames it aside, disconnects its
   user-defined networks, creates the new container with the old `config`
   (user, env, command, entrypoint, working dir, labels, exposed ports,
   volumes, healthcheck, stop signal/timeout), old `hostConfig` (mounts/binds,
   port bindings, restart policy, resources, network mode) and the validated
   target image, attaches primary and extra networks preserving aliases, and
   starts it;
4. waits for Docker's healthcheck to report `healthy` up to
   `DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS` (if the image has no healthcheck it waits
   for two successful running inspections);
5. on success, removes the old container (best-effort; a cleanup failure does
   not undo a healthy replacement), writes `succeeded`, and removes the helper.

On any failure after touching the old container (create, network connect,
start, unhealthy/exited, timeout), the helper removes the new container,
renames the old container back to its original name, starts it if needed,
reconnects missing networks with original aliases, writes `failed` with
`rolledBack: true` when rollback succeeded (or an error noting rollback
failure), and removes the helper. A pull failure or pre-flight validation error
happens before the old container is touched and records `rolledBack: false`.
The helper's explicit best-effort self-removal complements `AutoRemove`.

### Generic package state

`ctx.state` is an extensibility escape hatch for small durable package state
keyed by namespace and key:

```ts
const previous = await ctx.state.get<{ cursor: string }>("sync", "cursor");
await ctx.state.set("sync", "cursor", { cursor: "next-page" });
const entries = await ctx.state.list("sync"); // [{ key, value }], sorted by key
await ctx.state.delete("sync", "cursor"); // true when it existed
```

- Namespaces isolate different packages/features; the same key in another
  namespace is independent.
- Namespace and key names must match `^[A-Za-z0-9][A-Za-z0-9._-]*$` (at most
  128 characters), which rejects empty names, whitespace and path traversal
  (`..`, `/`, `\`).
- Namespaces `backup`, `backups` and `schedule` are reserved for the typed
  `ctx.backup` / `ctx.schedule` facades and are rejected by `ctx.state`.
- Values must be plain JSON values (no `undefined`, functions, non-finite
  numbers, circular references or non-plain objects). Typed shapes are opaque
  to the controller and SDK: callers validate the value after reading it.
- Generic state writes persist immediately, even if the surrounding run later
  fails; there is no run-staged commit/rollback.

State lives in `$DEPLOYER_DATA_DIR/state.json` as versioned
`{ "version": 1, "namespaces": { "<namespace>": { "<key>": <value> } } }`,
written atomically with temp-file + rename, mode `0600`, and serialized
read-modify-write operations. A missing file means empty state; corrupt or
unsupported state is rejected. The generic state store, typed backup store and
typed schedule store share one durable JSON file helper; `ctx.backup` continues
to persist `backups.json` immediately and `ctx.schedule` continues to stage and
commit `schedule.json` when a run completes (including failed/timed-out runs
with an explicit declaration). There are no REST or PublicGraph endpoints for
generic `ctx.state`; it is internal to deploy runs.

### Host state CLI

Use the `state` subcommands of `@dldc/deployer-cli` from your workstation with
the admin SSH key installed by `deployer bootstrap` (local-only; never in CI):

```sh
export DEPLOY_HOST=<host>
export DEPLOY_ADMIN_KEY=~/.ssh/deployer-admin
npx @dldc/deployer-cli state backups list [--json]
npx @dldc/deployer-cli state backups show postgres [--json]
npx @dldc/deployer-cli state backups record-backup postgres \
  --label nightly --reference s3://backups/postgres.dump --meta tool=pg_dump
npx @dldc/deployer-cli state backups record-restore postgres \
  --reference s3://backups/postgres.dump
npx @dldc/deployer-cli state schedule show [--json]
npx @dldc/deployer-cli state schedule clear
```

Every command accepts `--host`, `--user`, `--identity`, `--port` and
`--dry-run`, with `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_KEY` (a path to the SSH
private key file) and `DEPLOY_PORT` as environment equivalents. For `secrets`
and `state`, `--identity` takes precedence, then `DEPLOY_ADMIN_KEY`, then
`DEPLOY_KEY`, then your SSH config; use the dedicated admin key, not the
deploy key. The CLI builds a restricted
`state <base64url(JSON argv)>` command, runs `ssh` with streamed
stdin/stdout/stderr, and preserves the remote exit code. `--dry-run` prints the
`ssh` invocation and the base64url payload without connecting. Run
`npx @dldc/deployer-cli state --help` for the concise command list.

The `deployer-state` CLI and `/usr/local/bin/deployer-admin` wrapper are baked
into the controller image; `deployer-admin` strictly validates the forced
command and dispatches to `/usr/local/bin/deployer-state` without shell
interpolation. Inside the container `deployer-state` reads the token mounted at
`/etc/deployer/token` (with `DEPLOYER_TOKEN` as an env fallback) and talks to
`http://127.0.0.1:8787` by default. `record-backup`/`record-restore` accept
`--at`, `--label`, `--reference` and repeatable `--meta name=value`; they send
JSON to the authenticated REST endpoints. `DEPLOYER_URL` and
`DEPLOYER_TOKEN_FILE` override the controller URL and token path, and
`DEPLOYER_TOKEN` is the fallback when the token file is unavailable. The CLI
only records metadata; it does not perform backups or restores.

If you have root SSH access to the host, `docker exec` is an optional fallback
that bypasses the admin key:

```sh
ssh root@<host> docker exec deployer-controller deployer-state backups list
```

Prefix `docker exec` with `sudo` when not root on the host.

### One-shot jobs

`ctx.job.run({ image, command, env?, networks?, mounts?, labels?, timeoutMs? })`
runs one ephemeral Docker **container** (not a Swarm service) and waits for it
to exit. It is intended for finite work such as database dumps, SQLite
snapshots, uploads or maintenance scripts, without deploying a long-lived
helper service.

- `image` is required and must be non-empty without whitespace. If the image is
  not present locally, the controller pulls it using the same registry
  credentials as `ctx.image.resolve` and Swarm service auth (host Docker config
  overlaid by `ctx.registry.login`).
- `command` is an array of arguments passed as the container CMD, keeping the
  image ENTRYPOINT (`docker run`/Compose semantics). It defaults to the image's
  own CMD when omitted.
- `env` is `[{ name, value }]` (duplicate/empty names are rejected). Values are
  passed to the container as environment variables; the controller never logs
  env values or command arguments, and errors mention only the image and exit
  code/timeout.
- `labels` is `[{ name, value }]`; names starting with `com.deployer.` are
  reserved. The controller adds `com.deployer.run` and `com.deployer.job` so
  orphan cleanup removes leftovers after a crash.
- `networks` uses the same `{ name, aliases? }` shape as a service. Names are
  validated as Docker-safe names; the container attaches to the first network
  as its `NetworkMode` and to every requested network/alias. With no networks
  the container uses Docker's default bridge (so outbound internet works, for
  example for an S3 upload); it does not join Swarm DNS unless a network is
  requested. Swarm overlay networks must be created with `attachable: true`
  (`ctx.network.ensure(name, { attachable: true })`) for standalone job
  containers to join them.
- `mounts` uses the same `{ type: "bind" | "volume", source, target, readOnly? }`
  shape as a service. Targets must be absolute and normalized. Bind sources are
  validated like service binds (absolute, normalized, no NUL) and missing host
  directories are created with the same one-shot runner-image helper (mode
  `0777`) before the job starts, so non-root job UIDs can write staging folders.
- `timeoutMs` is an optional positive integer wall-clock cap. The default
  per-job timeout is 300 000 ms (5 minutes); the effective timeout is always
  clamped to `DEPLOYER_JOB_TIMEOUT_MS` (default 600 000 ms). The deploy run
  itself has a separate `DEPLOYER_RUN_TIMEOUT_MS` (default 600 000 ms).
- stdout/stderr are streamed line-by-line into the deploy run log at `info`
  level and returned as `{ exitCode, output }`. Captured `output` is bounded to
  256 KiB with a truncation marker; the log still receives every line. A
  non-zero exit or timeout rejects with a clear error, and the container is
  always removed in `finally` (killed on timeout), whether the job succeeds,
  fails or times out. Startup orphan cleanup removes both leftover run
  containers and leftover job containers.

```ts
const result = await ctx.job.run({
  image: "rclone/rclone:1.76.1",
  command: ["sh", "-eu", "-c", "rclone copy /backup backup:my-bucket/backups"],
  env: [{ name: "RCLONE_CONFIG_BACKUP_SECRET_ACCESS_KEY", value: secret }],
  mounts: [{ type: "bind", source: "/src/data/backups", target: "/backup" }],
  timeoutMs: 120_000,
});
ctx.log.info(`job exited ${result.exitCode}`);
```

### Networks and images

`ctx.network.ensure(name, options)` checks for an exact network name (Docker's
name filter is a substring match) and creates an `overlay` network when missing,
with `Attachable: true` only when requested. It returns `true` when this call
created the network and `false` when it already existed or another caller won a
create race. Network names are validated as Docker-safe names, and services
never create networks implicitly.

`ctx.image.resolve(ref)` pulls the reference in the controller (runs have no
network) and returns its immutable `repo@sha256:…` form. Digest references are
normalized after pulling; tag and untagged references use the pulled image's
matching `RepoDigests` entry (including Docker Hub short-name normalization),
and fail with a clear error if Docker reports no repository digest for that
image.

## Secrets

Deploy packages declare the secrets they need; the controller stores values on
the host under `DEPLOYER_DATA_DIR/secrets`:

```
DEPLOYER_DATA_DIR/secrets/
  declarations.json       last validated manifest, for the API
  app.env                 values with env-manager metadata comments
  worker.env
```

The directory is `0700` and files are `0600`; writes use a temp file + rename
through one serialized store. `declarations.json` is rewritten on every
successful validation before values are resolved, so a failed apply still leaves
`GET /api/secrets` able to show what is missing. Each `<group>.env` holds the
stored values and env-manager-compatible metadata comments (`# @description`,
`# @type`, `# @secret`, `# @required`, `# @length`, `# @generate`). Default
values are never written to `.env`; values stored for a name no longer declared
are preserved in the file and reported as `undeclared`, but are never injected
into secrets.

For each declared variable, resolution uses a non-empty stored value, then
`defaultValue`, then a generated value when `generate: true` (stored immediately
so it survives the next apply), and otherwise reports the variable as missing.
Missing required secrets fail the ensure with every `group/NAME` and its
description:

```
missing required secrets (1):
  app/EXAMPLE_API_KEY   Example API key
Set them with: PUT /api/secrets/<group>/<NAME>
```

All secrets endpoints require `authorization: Bearer $DEPLOYER_TOKEN`
(`401 {"error":"unauthorized"}` otherwise). Validation errors are `400` and
unknown groups or names on the editing routes are `404`, each with
`{"error":"…"}`.

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/api/secrets` | Sorted groups/variables with status (`set`, `default` or `missing`), required `missing` list and `undeclared` list. `value` is returned only when `secret: false` and a value resolves. |
| `GET` | `/api/secrets/backup` | Versioned plaintext backup of every stored value, including undeclared values. |
| `POST` | `/api/secrets/restore` | Validate and merge a versioned backup into the store; returns `{ restored, view }`. |
| `PUT` | `/api/secrets/:group/:name` | Set one value; body `{"value":"…"}`. Validates and stores the value, returns the variable view. |
| `DELETE` | `/api/secrets/:group/:name` | Clear the stored value of a declared variable (declaration metadata stays); returns the variable view, falling back to a default if declared. |
| `DELETE` | `/api/secrets/undeclared/:group/:name` | Permanently delete one stored value that is not currently declared; returns `{"group":"…","name":"…","deleted":true}`. Declared names are rejected with `400` and missing stored values with `404`. |
| `POST` | `/api/secrets/:group/:name/generate` | Replace a value with a fresh generated one; `400` unless declared with `generate: true`. |
| `PUT` | `/api/secrets/:group` | Set many values atomically; body `{"values":{"NAME":"…"}}`. Every name and value is validated before anything is written. |

### Host secrets CLI

Use the `secrets` subcommands of `@dldc/deployer-cli` from your workstation
with the admin SSH key installed by `deployer bootstrap` (local-only; never in
CI); the deploy key is rejected for these commands:

```sh
export DEPLOY_HOST=<host>
export DEPLOY_ADMIN_KEY=~/.ssh/deployer-admin
npx @dldc/deployer-cli secrets list [--json]
printf '%s\n' "$VALUE" | npx @dldc/deployer-cli secrets set app EXAMPLE_API_KEY
npx @dldc/deployer-cli secrets generate app GENERATED
npx @dldc/deployer-cli secrets delete app EXAMPLE_API_KEY
npx @dldc/deployer-cli secrets backup [file]
npx @dldc/deployer-cli secrets restore <file|->
```

Every command accepts `--host`, `--user`, `--identity`, `--port` and
`--dry-run`, with `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_KEY` (a path to the SSH
private key file) and `DEPLOY_PORT` as environment equivalents. For `secrets`
and `state`, `--identity` takes precedence, then `DEPLOY_ADMIN_KEY`, then
`DEPLOY_KEY`, then your SSH config.
Pass `--identity ~/.ssh/deployer-admin` instead of setting
`DEPLOY_ADMIN_KEY` when you prefer flags. The CLI runs `ssh` with streamed
stdin/stdout/stderr and preserves the remote exit code; `--dry-run` shows the
ssh invocation (never secret values) without connecting. Run
`npx @dldc/deployer-cli secrets --help` for the concise command list.

The containerized `deployer-secrets` CLI and `/usr/local/bin/deployer-admin`
wrapper live in the controller image; the wrapper strictly accepts only
`secrets <base64url(JSON argv)>` or `state <base64url(JSON argv)>` and
dispatches without shell interpolation. Inside the container `deployer-secrets`
reads the bearer token mounted at `/etc/deployer/token` (with `DEPLOYER_TOKEN`
as an env fallback) and talks to `http://127.0.0.1:8787`. `set` reads the value
from stdin and strips one trailing newline or CRLF; its value is streamed over
stdin and never placed in argv or `--dry-run` output. `list` prints grouped
statuses, missing required names and undeclared stored values (`--json` prints
the raw `GET /api/secrets` response). `generate` refreshes a declaration with
`generate: true`, and `delete` clears a declared stored value so its
declaration/default remain; undeclared stored values can be permanently deleted
from the web UI or with `DELETE /api/secrets/undeclared/:group/:name`.

From your workstation, backup and restore with:

```sh
npx @dldc/deployer-cli secrets backup deployer-secrets-backup.json
npx @dldc/deployer-cli secrets restore deployer-secrets-backup.json
cat deployer-secrets-backup.json | npx @dldc/deployer-cli secrets restore -
```

`secrets backup` without a local file prints pretty-printed JSON to stdout.
With a local file it captures stdout and writes the file locally with mode
`0600` only after the remote command succeeds; on failure it leaves any
existing file untouched and forwards stderr and the exit code. `secrets
restore <file|->` reads the local file (or stdin for `-`) and streams it to the
remote `restore -`, which validates the full payload before merging it into the
store. Status messages and errors go to stderr. **Backups contain plaintext
secret values; store and transfer them as sensitive material and remove them
when done.** `GET /api/secrets` still hides `secret: true` values; plaintext is
only returned by the authenticated backup endpoint.

If you have root SSH access to the host, `docker exec` is an optional fallback
that bypasses the admin key (use `-i` whenever stdin carries data such as `set`
or `restore -`; prefix with `sudo` when not root on the host):

```sh
ssh root@<host> docker exec deployer-controller deployer-secrets list
printf '%s\n' "$VALUE" | ssh root@<host> docker exec -i deployer-controller deployer-secrets set app EXAMPLE_API_KEY
ssh root@<host> docker exec -i deployer-controller deployer-secrets restore - < deployer-secrets-backup.json
```

Inside the container `DEPLOYER_URL` overrides the controller URL,
`DEPLOYER_TOKEN_FILE` overrides the token path, and `DEPLOYER_TOKEN` is the
fallback when the token file is unavailable (for example inside the controller
container, which also receives `DEPLOYER_TOKEN` in its environment).
Container-side `deployer-secrets backup /root/backup.json` writes mode `0600`
inside the container image filesystem unless a host directory is bind-mounted
there; prefer the CLI's local backup file. Run
`docker exec deployer-controller deployer-secrets --help` for full container
usage.

### Secrets backup and restore

`GET /api/secrets/backup` returns every stored value, including values no longer
declared, as a versioned JSON document:

```json
{
  "version": 1,
  "groups": {
    "app": {
      "NUMBER": "42",
      "SECRET": "plaintext-secret"
    },
    "old": {
      "KEPT": "legacy-value"
    }
  }
}
```

**A backup contains plaintext secret values. Store and transfer it as sensitive
material (for example `chmod 600` and remove it when done).**

The controller API is also available directly, for example through a loopback
tunnel (`ssh -N -L 8787:127.0.0.1:8787 root@<host>`) with `TOKEN` set to the
contents of `/etc/deployer/token`:

```sh
TOKEN="$(ssh root@<host> sudo cat /etc/deployer/token)"
curl -fsS -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:8787/api/secrets/backup \
  -o deployer-secrets-backup.json
chmod 600 deployer-secrets-backup.json

curl -fsS -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  --data-binary @deployer-secrets-backup.json \
  http://127.0.0.1:8787/api/secrets/restore
```

Restore validates the whole backup before writing anything: `version` must be
`1`, group and variable names must be safe (no path traversal or invalid env
names), values must be strings without newlines/NUL, and values for currently
declared variables must satisfy those declarations. Invalid payloads return
`400` and leave the store unchanged. Restore is a merge serialized with applies
and other secret writes: matching stored values are overwritten, stored values
not present in the backup are preserved, and undeclared values from the backup
are restored to their `<group>.env` file and reported in `undeclared` (they are
not injected into services until declared again). The response contains a
summary and the current view:

```json
{ "restored": { "groups": 2, "variables": 3 }, "view": { "…": "current /api/secrets view" } }
```

## Docker

The `Docker` workflow publishes three images to GHCR with the same tag
conventions (`main`, `latest` on the default branch, and semver tags on `v*`):

- controller: `ghcr.io/etienne-dldc/deployer`
- runner base: `ghcr.io/etienne-dldc/deployer-runner-base`
- web app: `ghcr.io/etienne-dldc/deployer-web`

For local development, build the same images with dev tags:

```sh
pnpm docker:build     # ghcr.io/etienne-dldc/deployer:dev
pnpm base:build       # deployer-runner-base:dev (harness included)
pnpm web:docker:build # ghcr.io/etienne-dldc/deployer-web:dev
```

The web image serves the built static SPA on port 80 with `index.html` SPA
fallback (so `/deploys`, `/services`, and `/secrets` deep links work),
immutable caching for hashed `/assets`, and `no-cache` for `index.html`. It
contains no authentication
and no API proxy: put your authenticating reverse proxy in front of it and route
same-origin `/api/graph` and `/api/graph/*` to the controller (see
[Management web app](#management-web-app)). The controller stays bound to
`127.0.0.1:8787` on the host; bootstrap creates the internal attachable
`deployer-api` overlay and attaches the controller so a Swarm reverse proxy
can reach `deployer-controller:8787` without exposing the controller port
publicly.

The controller can also be run manually; remember that `DEPLOYER_DATA_DIR` must
be a host path mounted at the same absolute location and that Swarm must be
initialized:

```sh
DEPLOYER_DATA_DIR=/root/deployer-data docker run --rm \
  -p 127.0.0.1:8787:8787 \
  -e DEPLOYER_TOKEN=change-me \
  -e DEPLOYER_DATA_DIR=/root/deployer-data \
  -e DEPLOYER_RUNNER_IMAGE=deployer-runner-base:dev \
  -v /root/deployer-data:/root/deployer-data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/etienne-dldc/deployer:dev
```

`/api/apply` and `/api/redeploy` control Swarm, so they are not meant to be
public. In CI, do not publish the port: run `ssh user@host 'deploy <message>'`
with the package on stdin, or `ssh user@host 'redeploy <message>'` with no
input. The controller image's `/usr/local/bin/deployer-apply`
(`scripts/apply.mjs`) dispatches those forced commands to `POST /api/apply` and
`POST /api/redeploy` on `127.0.0.1:8787`. Admin commands use a separate key
restricted to
`restrict,command="sudo -n /usr/bin/docker exec -i -e SSH_ORIGINAL_COMMAND
deployer-controller deployer-admin"`; bootstrap installs exact
`/etc/sudoers.d/deployer-apply` rules for both container commands (preserving
`SSH_ORIGINAL_COMMAND` through sudo) after validating them with `visudo`. The
deploy key cannot run `secrets`/`state`, the admin key cannot run
`deploy`/`redeploy`, and the deploy user cannot run arbitrary Docker commands.
stdin tarballs and admin input stream through the forced command, stdout/stderr
and the exit code are preserved, and the controller's token stays inside the
host and controller container. `deployer-admin` only accepts
`secrets <base64url(JSON argv)>` or `state <base64url(JSON argv)>` with bounded
string-array payloads and dispatches to the container CLIs without shell
interpolation.

Rebuild the runner image whenever the harness changes (`pnpm base:build`).

## SDK

`@dldc/deployer-sdk` is types-only on purpose: deploy code imports it with
`import type`, the imports disappear at build time, and the artifact needs no
`node_modules`. A plain `tsc` build is therefore self-contained; a bundler works
too and produces a smaller artifact.

```sh
pnpm add -D @dldc/deployer-sdk
```

The wire contract is the ts-api `Graph` in `packages/api/src/graph.ts`,
exported by the private `@dldc/deployer-api` package and re-exported by the
SDK. The published `packages/sdk/dist/index.d.mts` stays self-contained (the
schema declarations are bundled into it, with no private workspace import).
The public management schema `PublicGraph` lives beside it in
`packages/api/src/public.ts`. The build copies both schema sources to
`packages/controller/dist/graph.ts` and
`packages/controller/dist/public.ts` for the deployed image.

## Publishing

One version, one `v*` tag, two packages, both with npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC, no
`NPM_TOKEN`, provenance attested):

| Package | Folder | Workflow |
| --- | --- | --- |
| `@dldc/deployer-sdk` | `packages/sdk` | `publish-sdk.yml` |
| `@dldc/deployer-cli` | `packages/cli` | `publish-cli.yml` |

The package manifests in `packages/sdk` and `packages/cli` are canonical and
published directly from their directories; the workflows check the `v*` tag
against each package's `version`.

```sh
pnpm build && pnpm pack:sdk && pnpm pack:cli   # tarballs in build/sdk and build/cli
git tag v0.18.0 && git push origin v0.18.0
```

The workflow finishing is not the same as the version being installable: npm can
take several minutes to serve a fresh tarball even after the version shows up.
Verify before announcing:

```sh
npm view @dldc/deployer-cli@0.18.0 dist.attestations.provenance.predicateType
npx @dldc/deployer-cli@0.18.0 --help
npm audit signatures
```

A new package needs its trusted publisher configured on npmjs.com (repository +
workflow file) and one manual first publish, like the SDK's `0.1.0`. Because the
trusted-publisher settings only exist once a package does, the first CLI release
bootstraps the name with a throwaway version:

```sh
npm login
pnpm bootstrap:cli        # builds, temporarily sets 0.0.0, and publishes @dldc/deployer-cli
```

Then add the trusted publisher for `@dldc/deployer-cli`: GitHub Actions,
repository `etienne-dldc/deployer`, workflow `publish-cli.yml`, no environment,
with `npm publish` allowed. Do it right before tagging — an unused trusted
publisher is dropped after 48 hours — then tag as above; the tag publishes
`0.18.0` for both packages with provenance.

## Design

- [`plans/code-as-package.md`](./plans/code-as-package.md)
- [`plans/code-deployment-mvp.md`](./plans/code-deployment-mvp.md)
