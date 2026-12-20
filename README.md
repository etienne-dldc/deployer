# @dldc/deployer

Headless code-as-deployment engine for Docker Swarm.

The deployable unit is not a desired-state document. It is an **npm package
whose default export is a deploy function**, executed once against the live
system inside a hardened container. Every deploy is a git commit in the
controller's history, and the package that ran is the package in that commit.

This repository contains:

| Path | What |
| --- | --- |
| `controller` | Hono controller: the HTTP apply endpoint, the deploy history, and the Docker/Swarm side. |
| `artifact` | Package format: gzip/tar parsing, contract validation, extraction. Shared by the controller and the CLI. |
| `harness` | In `controller/`: the tiny runner entry that imports a package and calls its default export with a `DeployContext`. |
| `sdk` | **Types only.** `DeployContext`, `ServiceConfig` and friends. |
| `cli` | `@dldc/deployer-cli`: validates a `.tgz` and streams it over SSH. |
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
`equal`, the run identity, `packageDir`, and asset access (`readAsset`,
`readTextAsset`, `listAssets`, resolved against the package root so bundling
never moves them).

Rules enforced by both the CLI and the controller:

- gzipped npm tarball, entries under `package/`;
- `type: "module"`, entry inside the package, `deployer.api: 2`;
- no `dependencies` unless `node_modules/` is shipped (`bundledDependencies`,
  the escape hatch for native modules);
- otherwise no unresolved bare specifiers — bundle, or import packages with
  `import type`;
- limits: 20 MiB compressed, 64 MiB decompressed, 20 000 entries.

## Development

```sh
pnpm install
pnpm check        # format, lint, type-check
pnpm test
pnpm build        # controller + harness + sdk + cli, staged in build/npm and build/cli
```

Run the controller locally:

```sh
DEPLOYER_TOKEN=dev pnpm dev
```

| Env | Default | Meaning |
| --- | --- | --- |
| `DEPLOYER_TOKEN` | required | Bearer token for `POST /api/apply`, `POST /api/redeploy`, `/api/services` and `/api/secrets` |
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `DEPLOYER_DATA_DIR` | `.deployer` | Controller root: `repo/` (history), `run/` (socket, scratch), `secrets/` (declarations and values), `services/` (controller-owned service files) and `services.json` (to-delete set) |
| `DEPLOYER_SOCKET_PATH` | `<data dir>/run/deployer.sock` | Internal socket reached by runs |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker API socket |
| `DEPLOYER_RUNNER_IMAGE` | `deployer-runner-base:dev` | Image that runs deploy packages |
| `DEPLOYER_RUN_TIMEOUT_MS` | `120000` | Wall-clock cap for one deploy run |

`DEPLOYER_DATA_DIR` must be a host path mounted at the **same** location in the
controller and in run containers: the controller hands Swarm bind mounts of
those paths, and the daemon resolves them on the host.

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
`DEPLOY_USER`, `DEPLOY_KEY`, `DEPLOY_PORT` and `DEPLOY_MESSAGE` are the
environment equivalents. The controller host and key are the only
configuration.

The controller then:

1. decompresses and validates the package (a bad artifact is a 400, nothing is
   committed);
2. extracts it into the deploy repository and commits it — the history is the
   artifact tree, so `git show` is the record;
3. runs the runner image once with the package mounted read-only at `/deploy`:
   no network, no Docker socket, read-only root, `--cap-drop ALL`, non-root,
   512 MB, 1 CPU, 120 s;
4. revokes the per-run token and returns the log.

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
4. it returns the same `{ runId, commit, status, logs }` JSON as `/api/apply`,
   committing the staged obsolete set only on success and discarding it on
   failure or timeout. A failed run still keeps its history commit.

Redeploy shares the controller's serialized apply queue, so a redeploy and an
apply cannot overlap, and the package itself resolves secrets, networks and
images as usual.

The forced-command script on the controller host must accept both remote forms:
`deploy <message>` reads the package from stdin and posts it to `/api/apply`,
while `redeploy <message>` sends no stdin and posts to `/api/redeploy`. Updating
that host script is a cutover prerequisite and is not performed by this
repository.

## Services

`ServiceConfig` maps directly onto Swarm: `image`, `replicas`, `command`
(`ContainerSpec.Args`), `env`, `ports`, `labels`, `networks`, `mounts`,
`healthcheck`, `restart`, `update`, `rollback` and `stopGracePeriodMs`.
Durations are expressed in milliseconds (`*Ms`); the controller converts them
to Swarm nanoseconds and absorbs Docker's defaults when inspecting, so `equal()`
does not report spurious differences.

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
running task without a Swarm service update, returning the live version.
Changing any other field or target, or omitting `reload`, updates the service
normally after writing the files. A stale `version` on a files-only update
fails with a version-conflict error before anything is written.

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
  declarations.json       last validated manifest, for the API and UI
  caddy.env               values with env-manager metadata comments
  librechat.env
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
  caddy/OVH_APPLICATION_KEY   OVH API application key (for DNS-01 challenge)
Set them with: PUT /api/secrets/<group>/<NAME>
```

All secrets endpoints require `authorization: Bearer $DEPLOYER_TOKEN`
(`401 {"error":"unauthorized"}` otherwise). Validation errors are `400` and
unknown groups or names are `404`, each with `{"error":"…"}`.

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/api/secrets` | Sorted groups/variables with status (`set`, `default` or `missing`), required `missing` list and `undeclared` list. `value` is returned only when `secret: false` and a value resolves. |
| `PUT` | `/api/secrets/:group/:name` | Set one value; body `{"value":"…"}`. Validates and stores the value, returns the variable view. |
| `DELETE` | `/api/secrets/:group/:name` | Clear the stored value (declaration metadata stays); returns the variable view, falling back to a default if declared. |
| `POST` | `/api/secrets/:group/:name/generate` | Replace a value with a fresh generated one; `400` unless declared with `generate: true`. |
| `PUT` | `/api/secrets/:group` | Set many values atomically; body `{"values":{"NAME":"…"}}`. Every name and value is validated before anything is written. |

## Docker

Build the controller image and the runner image:

```sh
pnpm docker:build   # ghcr.io/etienne-dldc/deployer:dev
pnpm base:build     # deployer-runner-base:dev (harness included)
```

```sh
DEPLOYER_DATA_DIR=/root/deployer-data docker run --rm \
  -p 127.0.0.1:8787:8787 \
  -e DEPLOYER_TOKEN=change-me \
  -e DEPLOYER_DATA_DIR=/root/deployer-data \
  -v /root/deployer-data:/root/deployer-data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/etienne-dldc/deployer:dev
```

`/api/apply` and `/api/redeploy` control Swarm, so they are not meant to be
public. In CI, do not publish the port: run `ssh user@host 'deploy <message>'`
with the package on stdin, or `ssh user@host 'redeploy <message>'` with no
input, and use a small remote script that dispatches those forced commands to
`POST /api/apply` and `POST /api/redeploy` on `127.0.0.1:8787`. Restrict the key
with `command="…/apply.mjs"` and `restrict` in `authorized_keys`, so it can only
deploy; the controller's token never leaves the host. Supporting the `redeploy`
form in that host script is a cutover prerequisite.

Rebuild the runner image whenever the harness changes (`pnpm base:build`).

## SDK

`@dldc/deployer-sdk` is types-only on purpose: deploy code imports it with
`import type`, the imports disappear at build time, and the artifact needs no
`node_modules`. A plain `tsc` build is therefore self-contained; a bundler works
too and produces a smaller artifact.

```sh
pnpm add -D @dldc/deployer-sdk
```

The wire contract is still the ts-api `Graph` in `sdk/graph.ts`; the harness
implements `DeployContext` on top of it inside the run container, and the
controller uses the same file as its resolver schema. The build copies it to
`dist/controller/graph.ts` for the deployed image.

## Publishing

One version, one `v*` tag, two packages, both with npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC, no
`NPM_TOKEN`, provenance attested):

| Package | Folder | Workflow |
| --- | --- | --- |
| `@dldc/deployer-sdk` | `build/npm` | `publish-sdk.yml` |
| `@dldc/deployer-cli` | `build/cli` | `publish-cli.yml` |

```sh
pnpm build && pnpm pack:sdk && pnpm pack:cli   # inspect both before tagging
git tag v0.4.0 && git push origin v0.4.0
```

The workflow finishing is not the same as the version being installable: npm can
take several minutes to serve a fresh tarball even after the version shows up.
Verify before announcing:

```sh
npm view @dldc/deployer-cli@0.4.0 dist.attestations.provenance.predicateType
npx @dldc/deployer-cli@0.4.0 --help
npm audit signatures
```

A new package needs its trusted publisher configured on npmjs.com (repository +
workflow file) and one manual first publish, like the SDK's `0.1.0`. Because the
trusted-publisher settings only exist once a package does, the first CLI release
bootstraps the name with a throwaway version:

```sh
npm login
pnpm bootstrap:cli        # publishes @dldc/deployer-cli@0.0.0
```

Then add the trusted publisher for `@dldc/deployer-cli`: GitHub Actions,
repository `etienne-dldc/deployer`, workflow `publish-cli.yml`, no environment,
with `npm publish` allowed. Do it right before tagging — an unused trusted
publisher is dropped after 48 hours — then tag as above; the tag publishes
`0.4.0` for both packages with provenance.

## Design

- [`plans/code-as-package.md`](./plans/code-as-package.md)
- [`plans/code-deployment-mvp.md`](./plans/code-deployment-mvp.md)
