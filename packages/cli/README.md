# @dldc/deployer-cli

Command-line client for [`@dldc/deployer`](https://github.com/etienne-dldc/deployer), the code-as-deployment engine for Docker Swarm.

It bootstraps a fresh Linux server from your workstation over SSH, validates a deploy package tarball locally and streams it over SSH to the controller, and runs the containerized admin CLIs (`secrets` and `state`) over SSH with a separately authorized admin key:

```sh
npx @dldc/deployer-cli bootstrap --host <host>
npx @dldc/deployer-cli deploy artifacts/*.tgz
npx @dldc/deployer-cli redeploy --message "hourly image refresh"

npx @dldc/deployer-cli secrets list --json --identity ~/.ssh/deployer-admin
printf '%s\n' "$VALUE" | npx @dldc/deployer-cli secrets set app EXAMPLE_API_KEY
npx @dldc/deployer-cli secrets backup backup.json
npx @dldc/deployer-cli secrets restore backup.json
npx @dldc/deployer-cli state backups list
npx @dldc/deployer-cli state backups record-backup postgres --label nightly
npx @dldc/deployer-cli state schedule show
```

The CLI has no runtime dependencies beyond Node.js, the system `ssh`, and (for first-time key creation/derivation in `bootstrap`) `ssh-keygen`. The server bootstrap payload is bundled in the published CLI package and streamed over SSH stdin; it is not installed on the host.

## Bootstrap

`deployer bootstrap --host <host>` prepares a fresh Linux host from your machine:

1. Resolves or prompts for the deploy and admin SSH key paths (the root/admin SSH login key is never copied or installed).
2. Creates missing key pairs with `ssh-keygen` (ed25519, comments `deployer-deploy` / `deployer-admin`) and derives a missing `.pub` from an existing private key with `ssh-keygen -y`; existing keys are never overwritten.
3. Tests the SSH connection, then checks the server prerequisites before copying anything: Linux, root or passwordless `sudo`, Docker Engine installed and its daemon running, `curl`, `sudo`, and `visudo`.
4. Copies only the two `.pub` files to a remote temporary directory (`0700`), streams the bootstrap payload to `bash -s --` (or `sudo -n bash -s --` for a non-root login with passwordless sudo), and always removes the temporary directory afterward.
5. Prints concise CI and secrets setup instructions. CI gets only the private deploy key and host; the admin private key stays local.

Three key roles are kept separate:

- **Root/admin login key:** `--identity <path>` (or SSH config/agent) connects for bootstrap; it is untouched, not copied, and not added to `authorized_keys`.
- **Deploy key (CI-only):** `--deploy-key <path>` (default `~/.ssh/deployer`, or `DEPLOY_KEY` as a key file path). Its public key is installed with the restricted `deployer-apply` forced command (deploy/redeploy only). Put the host and the private deploy key contents in CI as a secret (for example `DEPLOYER_SSH_KEY`); write it to a file on the runner and pass `--identity <file>`, or set `DEPLOY_KEY` to that file path. `DEPLOY_KEY` is a path, not raw key contents.
- **Admin key (local-only):** `--admin-key <path>` (default `~/.ssh/deployer-admin`, or `DEPLOY_ADMIN_KEY`). Its public key is installed with the restricted `deployer-admin` forced command (`secrets`/`state` only). Never put this private key in CI. Deploy and admin paths/public keys must differ.

When running interactively in a TTY and a key path is not supplied by a flag or environment variable, bootstrap prompts for it with the default. Non-interactive runs use the defaults.

Supported bootstrap options and environment equivalents:

| Option | Environment | Meaning |
| --- | --- | --- |
| `--host <host>` | `DEPLOY_HOST` | Required SSH host, optionally `user@host` |
| `--user <user>` | — | Bootstrap SSH login user (default `root`, or the `user@` part of the host); `DEPLOY_USER` only applies to deploy/redeploy/admin commands |
| `--identity <path>` | — | SSH private key for the root/admin login; omitted uses SSH config/agent |
| `--port <port>` | `DEPLOY_PORT` | SSH port (default `22`) |
| `--deploy-key <path>` | `DEPLOY_KEY` | Deploy key path (default `~/.ssh/deployer`) |
| `--admin-key <path>` | `DEPLOY_ADMIN_KEY` | Admin key path (default `~/.ssh/deployer-admin`) |
| `--controller-image <image>` | `DEPLOYER_CONTROLLER_IMAGE` | Controller image (default `ghcr.io/etienne-dldc/deployer:latest`) |
| `--runner-image <image>` | `DEPLOYER_RUNNER_IMAGE` | Runner image (default `ghcr.io/etienne-dldc/deployer-runner-base:latest`) |
| `--deploy-user <name>` | `DEPLOYER_USER` | Deploy SSH user created on the server (default `deployer`) |
| `--data-dir <path>` | `DEPLOYER_DATA_DIR` | Controller data directory (default `/root/deployer-data`) |
| `--env-name <name>` | `DEPLOYER_ENV_NAME` | Web UI environment name (up to 32 chars; persisted in `/etc/deployer/controller.env`) |
| `--env-kind <kind>` | `DEPLOYER_ENV_KIND` | Environment kind: `development`, `staging`, `production`, or `custom` |
| `--env-color <color>` | `DEPLOYER_ENV_COLOR` | Environment color: `red`, `amber`, `blue`, `green`, `gray`, `purple`, or `#rrggbb` |
| `--log-max-size <size>` | `DEPLOYER_LOG_MAX_SIZE` | Controller `json-file` log max size (default `10m`) |
| `--log-max-files <n>` | `DEPLOYER_LOG_MAX_FILES` | Controller `json-file` rotated files (default `3`) |
| `--storage-roots <paths>` | `DEPLOYER_STORAGE_ROOTS` | Comma-separated allowed `ctx.storage` host roots |
| `--swarm-advertise-addr <addr>` | `DEPLOYER_SWARM_ADVERTISE_ADDR` | Passed to `docker swarm init --advertise-addr` |
| `--skip-pull` | `DEPLOYER_SKIP_PULL=1` | Use already-local images instead of pulling |

`DEPLOYER_TOKEN` in the local environment sets or rotates the controller bearer token; it is streamed inside the payload over SSH stdin and is never placed in argv or printed. Re-run the same `deployer bootstrap --host <host>` command to upgrade the controller/runner images while preserving data, tokens, and SSH keys. Environment branding passed with `--env-name`/`--env-kind`/`--env-color` (or `DEPLOYER_ENV_NAME`/`DEPLOYER_ENV_KIND`/`DEPLOYER_ENV_COLOR`) is validated locally and by the payload and persisted in `/etc/deployer/controller.env`; rerunning without those options preserves the stored values, while passing them updates them. Without branding the web UI stays neutral (title `Deployer`, no badge or stripe).

Example non-interactive bootstrap with pinned images:

```sh
npx @dldc/deployer-cli bootstrap \
  --host root@<host> \
  --identity ~/.ssh/id_ed25519 \
  --deploy-key ~/.ssh/deployer \
  --admin-key ~/.ssh/deployer-admin \
  --controller-image ghcr.io/etienne-dldc/deployer:0.18.0 \
  --runner-image ghcr.io/etienne-dldc/deployer-runner-base:0.18.0 \
  --env-name "Prod EU" \
  --env-kind production \
  --env-color red
```

## Deploy and admin commands

Admin commands require an admin SSH key installed by `npx @dldc/deployer-cli bootstrap --host <host> --admin-key <path>` (or `DEPLOY_ADMIN_KEY`). The deploy key is restricted to `deploy`/`redeploy` and cannot run `secrets` or `state`; the admin key cannot run `deploy` or `redeploy`.

Common options: `--message` (deploy/redeploy), `--host`, `--user`, `--identity`, `--port`, `--dry-run`, `--help`. Environment equivalents for deploy/redeploy/admin: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_KEY` (path to the SSH private key file, not raw key contents), `DEPLOY_PORT`, `DEPLOY_MESSAGE`. `DEPLOY_USER` does not change the bootstrap SSH login user.

For `secrets` and `state`, key precedence is `--identity`, then `DEPLOY_ADMIN_KEY`, then `DEPLOY_KEY` (a key file path), then your SSH config. `DEPLOY_ADMIN_KEY` is optional and lets admin commands use a separate key without changing deployment credentials.

`secrets set` streams stdin and never places the value in argv or `--dry-run` output. `secrets backup` without a file prints to stdout; with a local file it writes mode `0600` only after success. `secrets restore <file|->` reads a local file or stdin and streams it to the remote CLI. `--dry-run` prints the `ssh` invocation and base64url payload without connecting. Use `--help` for the command list and options.

See the [repository README](https://github.com/etienne-dldc/deployer#readme) for controller setup, bootstrap details, and package details.
