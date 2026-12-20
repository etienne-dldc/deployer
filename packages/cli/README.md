# @dldc/deployer-cli

Command-line client for [`@dldc/deployer`](https://github.com/etienne-dldc/deployer), the code-as-deployment engine for Docker Swarm.

It validates a deploy package tarball locally and streams it over SSH to the controller:

```sh
npx @dldc/deployer-cli deploy artifacts/*.tgz
npx @dldc/deployer-cli redeploy --message "hourly image refresh"
```

The CLI has no runtime dependencies beyond Node.js and the system `ssh`.

Options: `--message`, `--host`, `--user`, `--identity`, `--port`, `--dry-run`, `--help`. Environment equivalents: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_KEY`, `DEPLOY_PORT`, `DEPLOY_MESSAGE`.

See the [repository README](https://github.com/etienne-dldc/deployer#readme) for controller setup and package details.
