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
private-registry credentials, `state` for generic namespaced JSON package state
(`get`, `list`, `set`, `delete`), `backup` for controller-recorded service
backup/restore metadata (`list`, `get`, `recordBackup`, `recordRestore`), and
`schedule` for declaring the next scheduled run (`current`, `setNextRun`,
`clearNextRun`).

`ctx.state` keys entries by namespace and key. Namespaces must match
`^[A-Za-z0-9][A-Za-z0-9._-]*$` (at most 128 chars), are isolated from each
other, and cannot be named `backup`, `backups` or `schedule` because those are
reserved for the typed facades. Values are opaque JSON: the controller does not
validate their shape, so packages should validate typed values after reading.
Generic state writes persist immediately, even if the run later fails.

The controller persists backup metadata immediately and commits a run's
schedule declaration when the run completes, including failed or timed-out
runs (a run that never calls either schedule method leaves the previous
schedule untouched); it does not perform backups/restores or trigger scheduled
runs itself. The typed `backup` and
`schedule` facades live in their existing `backups.json` and `schedule.json`
files (sharing the controller's durable JSON file helper) rather than in
generic state, so their reserved namespaces prevent collisions. See the
[repository README](https://github.com/etienne-dldc/deployer#readme) for the
deploy package contract and the full `DeployContext` API.
