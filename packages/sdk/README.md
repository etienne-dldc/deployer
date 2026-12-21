# @dldc/deployer-sdk

Types-only SDK for deploy packages targeting [`@dldc/deployer`](https://github.com/etienne-dldc/deployer), the code-as-deployment engine for Docker Swarm.

Deploy code imports the SDK with `import type`, so the import is erased at build time and the deploy package needs no `node_modules`.

```ts
import type { DeployContext } from "@dldc/deployer-sdk";

export default async function deploy({ service, wait, log, equal, run }: DeployContext) {
  log.info(`deploying run ${run.id}`);
  // ...
}
```

`DeployContext` also exposes `secrets`, `image`, `registry.login(...)` for
private-registry credentials, `backup` for controller-recorded service
backup/restore metadata (`list`, `get`, `recordBackup`, `recordRestore`), and
`schedule` for declaring the next scheduled run (`current`, `setNextRun`,
`clearNextRun`). The controller persists backup metadata immediately and
commits a run's schedule declaration only when the run succeeds; it does not
perform backups/restores or trigger scheduled runs itself. See the
[repository README](https://github.com/etienne-dldc/deployer#readme) for the
deploy package contract and the full `DeployContext` API.
