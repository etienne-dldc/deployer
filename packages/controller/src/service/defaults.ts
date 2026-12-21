import type { HealthCheck, RestartPolicy, UpdateConfig } from "@dldc/deployer-sdk";

/** Docker uses nanoseconds for durations in Swarm specs. */
export const NS_PER_MS = 1_000_000;

export const DOCKER_DEFAULT_UPDATE: Readonly<Required<UpdateConfig>> = {
  parallelism: 1,
  delayMs: 5_000,
  order: "stop-first",
  failureAction: "pause",
  monitorMs: 5_000,
  maxFailureRatio: 0,
};

export const DOCKER_DEFAULT_RESTART_CONDITION: RestartPolicy["condition"] = "any";
export const DOCKER_DEFAULT_RESTART_DELAY_MS = 5_000;
export const DOCKER_DEFAULT_STOP_GRACE_PERIOD_MS = 10_000;

export function msToNs(ms: number): number {
  return ms * NS_PER_MS;
}

export function nsToMs(ns: number): number {
  return ns / NS_PER_MS;
}

/**
 * Canonicalize a restart policy against Docker's defaults.
 *
 * Docker reports a 5s delay even when no delay was configured (including for
 * explicit non-default conditions), so that default is equivalent to absent.
 * Optional zero fields are also equivalent to absent fields. A policy of
 * `condition: "any"` with no remaining non-default settings is what Docker
 * reports for a service without a restart policy, so it canonicalizes to
 * `undefined`.
 */
export function canonicalRestartPolicy(
  policy: RestartPolicy | undefined,
): RestartPolicy | undefined {
  if (policy === undefined) return undefined;

  const condition = policy.condition;
  const delayMs = restartDelay(policy.delayMs);
  const maxAttempts = nonzero(policy.maxAttempts);
  const windowMs = nonzero(policy.windowMs);

  if (
    condition === DOCKER_DEFAULT_RESTART_CONDITION &&
    delayMs === undefined &&
    maxAttempts === undefined &&
    windowMs === undefined
  ) {
    return undefined;
  }

  return {
    condition,
    ...(delayMs === undefined ? {} : { delayMs }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(windowMs === undefined ? {} : { windowMs }),
  };
}

/**
 * Canonicalize an update or rollback config against Docker's defaults.
 *
 * Docker fills the default fields when a config is present; both the declared
 * config and an inspected spec canonicalize to the same non-default subset.
 */
export function canonicalUpdateConfig(config: UpdateConfig | undefined): UpdateConfig | undefined {
  if (config === undefined) return undefined;

  const normalized: UpdateConfig = {};
  if (
    config.parallelism !== undefined &&
    config.parallelism !== DOCKER_DEFAULT_UPDATE.parallelism
  ) {
    normalized.parallelism = config.parallelism;
  }
  if (config.delayMs !== undefined && config.delayMs !== DOCKER_DEFAULT_UPDATE.delayMs) {
    normalized.delayMs = config.delayMs;
  }
  if (config.order !== undefined && config.order !== DOCKER_DEFAULT_UPDATE.order) {
    normalized.order = config.order;
  }
  if (
    config.failureAction !== undefined &&
    config.failureAction !== DOCKER_DEFAULT_UPDATE.failureAction
  ) {
    normalized.failureAction = config.failureAction;
  }
  if (config.monitorMs !== undefined && config.monitorMs !== DOCKER_DEFAULT_UPDATE.monitorMs) {
    normalized.monitorMs = config.monitorMs;
  }
  if (
    config.maxFailureRatio !== undefined &&
    config.maxFailureRatio !== DOCKER_DEFAULT_UPDATE.maxFailureRatio
  ) {
    normalized.maxFailureRatio = config.maxFailureRatio;
  }

  return Object.keys(normalized).length === 0 ? undefined : normalized;
}

export function canonicalStopGracePeriodMs(ms: number | undefined): number | undefined {
  if (ms === undefined || ms === DOCKER_DEFAULT_STOP_GRACE_PERIOD_MS) return undefined;
  return ms;
}

/**
 * Normalize optional healthcheck fields: Docker reports absent values as zero,
 * and zero is not a meaningful interval/retry override in our config.
 */
export function canonicalHealthCheck(hc: HealthCheck | undefined): HealthCheck | undefined {
  if (hc === undefined) return undefined;

  const intervalMs = nonzero(hc.intervalMs);
  const timeoutMs = nonzero(hc.timeoutMs);
  const retries = nonzero(hc.retries);
  const startPeriodMs = nonzero(hc.startPeriodMs);

  return {
    test: [...hc.test],
    ...(intervalMs === undefined ? {} : { intervalMs }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(retries === undefined ? {} : { retries }),
    ...(startPeriodMs === undefined ? {} : { startPeriodMs }),
  };
}

function restartDelay(value: number | undefined): number | undefined {
  return value === undefined || value === 0 || value === DOCKER_DEFAULT_RESTART_DELAY_MS
    ? undefined
    : value;
}

function nonzero(value: number | undefined): number | undefined {
  return value === undefined || value === 0 ? undefined : value;
}
