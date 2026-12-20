import type { MutationResult, QueryResult } from "@dldc/ts-api/transports/web/types";

/**
 * The public management API schema, served by the controller at `/api/graph/*`
 * through the ts-api web transport.
 *
 * Keep this file self-contained and declarations-only apart from the type-only
 * web transport markers (like `graph.ts`): ts-api parses its TypeScript source
 * at runtime and does not resolve value imports.
 */
export type PublicSecretType = "string" | "number" | "boolean" | "json";

export type PublicSecretStatus = "set" | "default" | "missing";

export interface PublicServiceSummary {
  name: string;
  image: string;
  replicas: number;
  toDelete: boolean;
}

export interface PublicServiceRemoveResult {
  name: string;
  deleted: boolean;
}

export type PublicDeployStatus = "success" | "failed";

export interface PublicDeployResult {
  runId: string;
  commit: string | null;
  status: PublicDeployStatus;
  logs: string;
}

export type PublicDeployRunKind = "apply" | "redeploy";

export type PublicDeployRunStatus = "running" | "success" | "failed";

export interface PublicDeployRunSummary {
  runId: string;
  kind: PublicDeployRunKind;
  status: PublicDeployRunStatus;
  commit: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface PublicDeployRun {
  runId: string;
  kind: PublicDeployRunKind;
  status: PublicDeployRunStatus;
  commit: string | null;
  startedAt: string;
  finishedAt: string | null;
  logs: string;
}

export interface PublicSecretVariable {
  name: string;
  description?: string;
  type: PublicSecretType;
  secret: boolean;
  required: boolean;
  generate: boolean;
  length?: number;
  status: PublicSecretStatus;
  /** Present only for non-secret declarations with a resolved value. */
  value?: string;
}

export interface PublicSecretGroup {
  name: string;
  variables: PublicSecretVariable[];
}

export interface PublicSecretsView {
  groups: PublicSecretGroup[];
  missing: string[];
  undeclared: string[];
}

/** ts-api lacks index signatures, so bulk writes use an array of entries. */
export interface PublicSecretValueInput {
  name: string;
  value: string;
}

export interface PublicSecretsRestoreResult {
  restored: {
    groups: number;
    variables: number;
  };
  view: PublicSecretsView;
}

export interface PublicGraph {
  services: {
    /** Live Swarm services sorted by name, with their persisted `toDelete` mark. */
    list: () => QueryResult<PublicServiceSummary[]>;
    /** Remove one service and drop it from the obsolete set. */
    remove: (name: string) => MutationResult<PublicServiceRemoveResult>;
  };
  deploys: {
    /** Persisted apply/redeploy run summaries, newest first. */
    list: () => QueryResult<PublicDeployRunSummary[]>;
    /** One persisted run summary and its full log output. */
    get: (runId: string) => QueryResult<PublicDeployRun>;
  };
  redeploy: {
    /** Re-apply the last stored package, same as `POST /api/redeploy`. */
    last: () => MutationResult<PublicDeployResult>;
  };
  secrets: {
    /** Declarations and statuses; secret values are never returned. */
    view: () => QueryResult<PublicSecretsView>;
    /** Set one declared value and return the updated variable view. */
    setValue: (group: string, name: string, value: string) => MutationResult<PublicSecretVariable>;
    /** Clear one stored value and return the updated variable view. */
    deleteValue: (group: string, name: string) => MutationResult<PublicSecretVariable>;
    /** Replace a value declared with `generate: true` and return the updated variable view. */
    generateValue: (group: string, name: string) => MutationResult<PublicSecretVariable>;
    /** Set several declared values atomically and return the updated group view. */
    setGroup: (
      group: string,
      values: PublicSecretValueInput[],
    ) => MutationResult<PublicSecretGroup>;
    /** Canonical pretty-printed JSON plaintext backup, ready to save to a file. */
    backup: () => QueryResult<string>;
    /** Validate and merge a plaintext JSON backup; returns the restored counts and view. */
    restore: (jsonText: string) => MutationResult<PublicSecretsRestoreResult>;
  };
}
