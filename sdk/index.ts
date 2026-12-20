/**
 * Types for deploy packages.
 *
 * This package is types-only on purpose: deploy code imports it with
 * `import type`, the imports are erased at build time, and the artifact needs
 * no `node_modules`. Everything runtime comes from the `DeployContext` the
 * runner passes to the package's default export.
 */
export type {
  DeployContext,
  DeployImageApi,
  DeployLogger,
  DeployNetworkApi,
  DeploySecretsApi,
  DeployServiceApi,
  DeployWaitApi,
  SecretDeclaration,
  SecretDeclarations,
  SecretSnapshot,
  SecretType,
  SecretValues,
} from "./context.ts";

export type {
  EnvVar,
  Graph,
  HealthCheck,
  Label,
  LogLevel,
  RestartPolicy,
  RunInfo,
  ServiceConfig,
  ServiceFile,
  ServiceMount,
  ServiceNetwork,
  ServicePort,
  ServiceState,
  ServiceVersion,
  UpdateConfig,
  WaitServiceOptions,
} from "./graph.ts";
