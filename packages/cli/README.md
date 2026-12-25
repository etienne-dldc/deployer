# @dldc/deployer-cli

Command-line client for [`@dldc/deployer`](https://github.com/etienne-dldc/deployer), the code-as-deployment engine for Docker Swarm.

It validates a deploy package tarball locally and streams it over SSH to the controller, and runs the containerized admin CLIs (`secrets` and `state`) over SSH with a separately authorized admin key:

```sh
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

The CLI has no runtime dependencies beyond Node.js and the system `ssh`.

Admin commands require an admin SSH key installed with `bootstrap-server.sh --admin-ssh-key` (or `--admin-ssh-key-file` / `DEPLOYER_ADMIN_SSH_PUBLIC_KEY`). The deploy key is restricted to `deploy`/`redeploy` and cannot run `secrets` or `state`.

Common options: `--message` (deploy/redeploy), `--host`, `--user`, `--identity`, `--port`, `--dry-run`, `--help`. Environment equivalents: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_KEY`, `DEPLOY_PORT`, `DEPLOY_MESSAGE`.

For `secrets` and `state`, key precedence is `--identity`, then `DEPLOY_ADMIN_KEY`, then `DEPLOY_KEY`, then your SSH config. `DEPLOY_ADMIN_KEY` is optional and lets admin commands use a separate key without changing deployment credentials.

`secrets set` streams stdin and never places the value in argv or `--dry-run` output. `secrets backup` without a file prints to stdout; with a local file it writes mode `0600` only after success. `secrets restore <file|->` reads a local file or stdin and streams it to the remote CLI. `--dry-run` prints the `ssh` invocation and base64url payload without connecting. Use `--help` for the command list and options.

See the [repository README](https://github.com/etienne-dldc/deployer#readme) for controller setup, bootstrap admin key instructions, and package details.
