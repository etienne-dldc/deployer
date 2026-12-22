/**
 * Types for deploy packages.
 *
 * This package is types-only on purpose: deploy code imports it with
 * `import type`, the imports are erased at build time, and the artifact needs
 * no `node_modules`. Everything runtime comes from the `DeployContext` the
 * runner passes to the package's default export.
 */
export type {
  BackupMetadataEntry,
  BackupSnapshot,
  BackupSnapshotInput,
  DeployBackupApi,
  DeployContext,
  DeployImageApi,
  DeployJobApi,
  DeployLogger,
  DeployNetworkApi,
  DeployRegistryApi,
  DeployScheduleApi,
  DeploySecretsApi,
  DeployServiceApi,
  DeployStateApi,
  DeployWaitApi,
  NextRunInput,
  RegistryCredentials,
  ScheduledRun,
  SecretDeclaration,
  SecretDeclarations,
  SecretSnapshot,
  SecretType,
  SecretValues,
  ServiceBackupState,
  StateEntry,
  StateValue,
} from "./context.ts";

export type {
  EnvVar,
  Graph,
  HealthCheck,
  JobRunOptions,
  JobRunResult,
  Label,
  LogLevel,
  NetworkEnsureOptions,
  RestartPolicy,
  RunInfo,
  SecretDeclarationEntry,
  SecretSnapshotWire,
  SecretValueEntry,
  ServiceConfig,
  ServiceFile,
  ServiceMount,
  ServiceNetwork,
  ServicePort,
  ServiceState,
  ServiceVersion,
  StateEntryWire,
  UpdateConfig,
  WaitServiceOptions,
} from "@dldc/deployer-api";
