import { useId, useRef, useState, type ChangeEvent, type ComponentProps } from "react";
import * as stylex from "@stylexjs/stylex";
import {
  Badge,
  Banner,
  Button,
  Card,
  EmptyState,
  Heading,
  Spinner,
  Text,
} from "@astryxdesign/core";
import type { PublicSecretGroup, PublicSecretVariable } from "@dldc/deployer-api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  describeError,
  executeMutation,
  executeQuery,
  publicGraph,
  queryKeys,
  secretsViewQueryOptions,
} from "../api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { ErrorNotice, LiveFeedback } from "../components/Feedback.tsx";
import { SecretStatusBadge } from "../components/SecretStatusBadge.tsx";
import { SetValueDialog } from "../components/SetValueDialog.tsx";
import {
  backupFileName,
  filterSecrets,
  parseSecretKey,
  pluralize,
  secretTypeLabel,
  summarizeSecrets,
} from "../format.ts";
import { styles } from "../ui.ts";

type ConfirmAction =
  | { kind: "backup" }
  | { kind: "clear"; group: string; variable: PublicSecretVariable }
  | { kind: "deleteUndeclared"; group: string; name: string }
  | { kind: "generate"; group: string; variable: PublicSecretVariable };

interface EditingState {
  group: string;
  variable: PublicSecretVariable;
}

interface RestoreCandidate {
  fileName: string;
  text: string;
}

export function SecretsPage() {
  const searchId = useId();
  const restoreInputId = useId();
  const restoreHelpId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();

  const [query, setQuery] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [restoreCandidate, setRestoreCandidate] = useState<RestoreCandidate | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const secretsQuery = useQuery(secretsViewQueryOptions);

  const invalidateSecrets = () => queryClient.invalidateQueries({ queryKey: queryKeys.secrets });

  const setValueMutation = useMutation({
    mutationFn: (input: { group: string; name: string; value: string }) =>
      executeMutation(publicGraph.secrets.setValue(input.group, input.name, input.value)),
    onSuccess: async () => {
      await invalidateSecrets();
    },
  });

  const deleteValueMutation = useMutation({
    mutationFn: (input: { group: string; name: string }) =>
      executeMutation(publicGraph.secrets.deleteValue(input.group, input.name)),
    onSuccess: async () => {
      await invalidateSecrets();
    },
  });

  const deleteUndeclaredMutation = useMutation({
    mutationFn: (input: { group: string; name: string }) =>
      executeMutation(publicGraph.secrets.deleteUndeclaredValue(input.group, input.name)),
    onSuccess: async () => {
      await invalidateSecrets();
    },
  });

  const generateValueMutation = useMutation({
    mutationFn: (input: { group: string; name: string }) =>
      executeMutation(publicGraph.secrets.generateValue(input.group, input.name)),
    onSuccess: async () => {
      await invalidateSecrets();
    },
  });

  const backupMutation = useMutation({
    mutationFn: () => executeQuery(publicGraph.secrets.backup()),
  });

  const restoreMutation = useMutation({
    mutationFn: (jsonText: string) => executeMutation(publicGraph.secrets.restore(jsonText)),
    onSuccess: async () => {
      await invalidateSecrets();
    },
  });

  const isConfirmPending =
    confirmAction?.kind === "backup"
      ? backupMutation.isPending
      : confirmAction?.kind === "clear"
        ? deleteValueMutation.isPending
        : confirmAction?.kind === "deleteUndeclared"
          ? deleteUndeclaredMutation.isPending
          : confirmAction?.kind === "generate"
            ? generateValueMutation.isPending
            : false;

  const view = secretsQuery.data;
  const filtered = view === undefined ? null : filterSecrets(view, query);
  const summary = view === undefined ? null : summarizeSecrets(view);

  function openConfirm(action: ConfirmAction) {
    setConfirmError(null);
    setFeedback(null);
    setPageError(null);
    setConfirmAction(action);
  }

  function openEditing(group: string, variable: PublicSecretVariable) {
    setFeedback(null);
    setPageError(null);
    setEditing({ group, variable });
  }

  async function saveValue(value: string) {
    const target = editing;
    if (target === null) return;
    await setValueMutation.mutateAsync({
      group: target.group,
      name: target.variable.name,
      value,
    });
    setEditing(null);
    setFeedback(`Saved a new value for ${target.group}/${target.variable.name}.`);
    setPageError(null);
  }

  async function confirmActionNow() {
    const action = confirmAction;
    if (action === null) return;
    setConfirmError(null);
    try {
      if (action.kind === "backup") {
        const text = await backupMutation.mutateAsync();
        downloadTextFile(text, backupFileName());
        setConfirmAction(null);
        setFeedback(
          "Backup downloaded. Store the plaintext file securely and delete it when done.",
        );
      } else if (action.kind === "clear") {
        await deleteValueMutation.mutateAsync({
          group: action.group,
          name: action.variable.name,
        });
        setConfirmAction(null);
        setFeedback(`Cleared the stored value for ${action.group}/${action.variable.name}.`);
      } else if (action.kind === "deleteUndeclared") {
        await deleteUndeclaredMutation.mutateAsync({
          group: action.group,
          name: action.name,
        });
        setConfirmAction(null);
        setFeedback(`Deleted undeclared stored value ${action.group}/${action.name}.`);
      } else {
        await generateValueMutation.mutateAsync({
          group: action.group,
          name: action.variable.name,
        });
        setConfirmAction(null);
        setFeedback(`Generated a new value for ${action.group}/${action.variable.name}.`);
      }
      setPageError(null);
    } catch (error) {
      setConfirmError(describeError(error));
    }
  }

  async function handleRestoreFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (file === undefined) return;

    setPageError(null);
    setFeedback(null);
    try {
      const text = await file.text();
      if (text.trim() === "") {
        setPageError(`The selected backup file ${file.name} is empty.`);
        return;
      }
      setRestoreError(null);
      setRestoreCandidate({ fileName: file.name, text });
    } catch (error) {
      setPageError(`Could not read ${file.name}: ${describeError(error)}`);
    }
  }

  async function confirmRestore() {
    const candidate = restoreCandidate;
    if (candidate === null) return;
    setRestoreError(null);
    try {
      const result = await restoreMutation.mutateAsync(candidate.text);
      setRestoreCandidate(null);
      setFeedback(
        `Restored ${pluralize(result.restored.groups, "group")} and ${pluralize(
          result.restored.variables,
          "variable",
        )}.`,
      );
      setPageError(null);
    } catch (error) {
      setRestoreError(describeError(error));
    }
  }

  function resetFileInput() {
    if (fileInputRef.current !== null) {
      fileInputRef.current.value = "";
    }
  }

  return (
    <>
      <div {...stylex.props(styles.pageHeader)}>
        <div {...stylex.props(styles.pageHeadingGroup)}>
          <Heading level={1}>Secrets</Heading>
          <Text as="p" color="secondary">
            Declared secret groups and their status. Values declared as secret are never displayed;
            set or replace them here without prefilling the form.
          </Text>
        </div>
        <Button
          label="Refresh"
          variant="secondary"
          isLoading={secretsQuery.isFetching}
          onClick={() => void secretsQuery.refetch()}
        />
      </div>

      <LiveFeedback message={feedback} />
      <ErrorNotice message={pageError} />

      {secretsQuery.isError ? (
        <Banner
          status="error"
          role="alert"
          title="Could not load secrets"
          description={describeError(secretsQuery.error)}
          endContent={
            <Button label="Retry" variant="ghost" onClick={() => void secretsQuery.refetch()} />
          }
        />
      ) : null}

      {secretsQuery.isPending ? (
        <Card>
          <div {...stylex.props(styles.loadingState)}>
            <Spinner size="lg" label="Loading secrets…" />
          </div>
        </Card>
      ) : view !== undefined && filtered !== null ? (
        <>
          {view.missing.length > 0 ? (
            <Banner
              status="error"
              title={`${pluralize(view.missing.length, "required secret")} missing`}
              description={`Set values for: ${view.missing.join(", ")}`}
            />
          ) : null}

          <div {...stylex.props(styles.toolbar)}>
            <search {...stylex.props(styles.search)}>
              <label htmlFor={searchId} {...stylex.props(styles.label)}>
                Filter secrets
              </label>
              <input
                id={searchId}
                name="secrets-filter"
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Group, variable, description, type or status"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="search"
                {...stylex.props(styles.input)}
              />
            </search>
            {summary === null ? null : (
              <Text type="supporting" color="secondary">
                {pluralize(summary.groups, "group")} · {pluralize(summary.variables, "variable")}
              </Text>
            )}
          </div>

          {filtered.groups.length === 0 && filtered.undeclared.length === 0 ? (
            <Card>
              {view.groups.length === 0 && view.undeclared.length === 0 ? (
                <EmptyState
                  headingLevel={2}
                  title="No secrets declared"
                  description="Deploy a package that declares secrets, then set or generate the values it needs."
                />
              ) : (
                <EmptyState
                  headingLevel={2}
                  title="No matching secrets"
                  description={`No groups, variables or undeclared values match “${query.trim()}”.`}
                  actions={
                    <Button label="Clear filter" variant="secondary" onClick={() => setQuery("")} />
                  }
                />
              )}
            </Card>
          ) : (
            <div {...stylex.props(styles.secretGroupList)}>
              {filtered.groups.map((group) => (
                <SecretGroupCard
                  key={group.name}
                  group={group}
                  onSetValue={(variable) => openEditing(group.name, variable)}
                  onGenerate={(variable) =>
                    openConfirm({ kind: "generate", group: group.name, variable })
                  }
                  onClear={(variable) =>
                    openConfirm({ kind: "clear", group: group.name, variable })
                  }
                />
              ))}

              {filtered.undeclared.length > 0 ? (
                <section aria-labelledby="undeclared-title">
                  <Card>
                    <div {...stylex.props(styles.groupHeader)}>
                      <div {...stylex.props(styles.groupTitle)}>
                        <Heading level={2} id="undeclared-title">
                          Undeclared stored values
                        </Heading>
                        <Badge
                          variant="warning"
                          label={pluralize(filtered.undeclared.length, "value")}
                        />
                      </div>
                    </div>
                    <p {...stylex.props(styles.hint)}>
                      These stored values are preserved in the group env files but are not part of
                      the current declarations, so they are never injected into services until
                      declared again.
                    </p>
                    <ul {...stylex.props(styles.variableList)}>
                      {filtered.undeclared.map((name) => {
                        const parsed = parseSecretKey(name);
                        return (
                          <li key={name} {...stylex.props(styles.variableItem)}>
                            <div {...stylex.props(styles.variableHeader)}>
                              <code {...stylex.props(styles.code)}>{name}</code>
                              {parsed === null ? null : (
                                <Button
                                  label={`Delete undeclared stored value ${name}`}
                                  variant="destructive"
                                  size="sm"
                                  onClick={() =>
                                    openConfirm({
                                      kind: "deleteUndeclared",
                                      group: parsed.group,
                                      name: parsed.name,
                                    })
                                  }
                                >
                                  Delete
                                </Button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </Card>
                </section>
              ) : null}
            </div>
          )}

          <section aria-labelledby="backup-title">
            <Card>
              <div {...stylex.props(styles.backupSection)}>
                <div {...stylex.props(styles.pageHeadingGroup)}>
                  <Heading level={2} id="backup-title">
                    Backup and restore
                  </Heading>
                  <Text as="p" color="secondary">
                    Export every stored value or restore a version 1 backup. Restore validates the
                    full payload before writing anything.
                  </Text>
                </div>

                <Banner
                  status="warning"
                  title="Backups contain plaintext secrets"
                  description="Store and transfer backup files as sensitive material (for example chmod 600) and remove them when done."
                />

                <div {...stylex.props(styles.backupColumns)}>
                  <div {...stylex.props(styles.backupPane)}>
                    <Heading level={3}>Download backup</Heading>
                    <p {...stylex.props(styles.hint)}>
                      Includes every stored value, including undeclared values, as pretty-printed
                      JSON compatible with the host secrets CLI.
                    </p>
                    <div>
                      <Button
                        label="Download backup"
                        variant="secondary"
                        onClick={() => openConfirm({ kind: "backup" })}
                      />
                    </div>
                  </div>

                  <div {...stylex.props(styles.backupPane)}>
                    <Heading level={3}>Restore from backup</Heading>
                    <p {...stylex.props(styles.hint)}>
                      Select a JSON backup. Matching stored values are overwritten, values not in
                      the file are preserved, and undeclared values are restored but kept out of
                      services.
                    </p>
                    <div {...stylex.props(styles.field)}>
                      <label htmlFor={restoreInputId} {...stylex.props(styles.label)}>
                        Backup file
                      </label>
                      <input
                        ref={fileInputRef}
                        id={restoreInputId}
                        name="restore-file"
                        type="file"
                        accept=".json,application/json"
                        aria-describedby={restoreHelpId}
                        onChange={(event) => void handleRestoreFile(event)}
                        {...stylex.props(styles.fileInput)}
                      />
                      <p id={restoreHelpId} {...stylex.props(styles.hint)}>
                        The file is read locally and sent only to the controller for validation and
                        merge.
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </Card>
          </section>
        </>
      ) : null}

      {confirmAction === null ? null : (
        <ConfirmDialog
          {...confirmDialogCopy(confirmAction)}
          isPending={isConfirmPending}
          error={confirmError}
          onConfirm={() => void confirmActionNow()}
          onClose={() => {
            if (!isConfirmPending) {
              setConfirmAction(null);
              setConfirmError(null);
            }
          }}
        />
      )}

      {restoreCandidate === null ? null : (
        <ConfirmDialog
          title="Restore secrets backup?"
          description={
            <span>
              Restore from <strong>{restoreCandidate.fileName}</strong>? Matching stored values are
              overwritten, values not in the backup are preserved, and undeclared values are
              restored without being injected until declared again.
            </span>
          }
          confirmLabel="Restore backup"
          pendingLabel="Restoring…"
          tone="destructive"
          isPending={restoreMutation.isPending}
          error={restoreError}
          onConfirm={() => void confirmRestore()}
          onClose={() => {
            if (!restoreMutation.isPending) {
              setRestoreCandidate(null);
              setRestoreError(null);
              resetFileInput();
            }
          }}
        />
      )}

      {editing === null ? null : (
        <SetValueDialog
          group={editing.group}
          variable={editing.variable}
          onSave={saveValue}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

interface SecretGroupCardProps {
  group: PublicSecretGroup;
  onSetValue: (variable: PublicSecretVariable) => void;
  onGenerate: (variable: PublicSecretVariable) => void;
  onClear: (variable: PublicSecretVariable) => void;
}

function SecretGroupCard({ group, onSetValue, onGenerate, onClear }: SecretGroupCardProps) {
  const headingId = `secret-group-${group.name}`;
  return (
    <section aria-labelledby={headingId}>
      <Card>
        <div {...stylex.props(styles.groupHeader)}>
          <div {...stylex.props(styles.groupTitle)}>
            <Heading level={2} id={headingId}>
              {group.name}
            </Heading>
            <Badge variant="neutral" label={pluralize(group.variables.length, "variable")} />
          </div>
        </div>

        <ul {...stylex.props(styles.variableList)}>
          {group.variables.map((variable) => (
            <li key={variable.name} {...stylex.props(styles.variableItem)}>
              <div {...stylex.props(styles.variableHeader)}>
                <div {...stylex.props(styles.variableTitleGroup)}>
                  <h3
                    id={`secret-variable-${group.name}-${variable.name}`}
                    {...stylex.props(styles.variableName)}
                  >
                    {variable.name}
                  </h3>
                  {variable.description !== undefined ? (
                    <p {...stylex.props(styles.variableDescription)}>{variable.description}</p>
                  ) : null}
                </div>
                <div {...stylex.props(styles.variableMeta)}>
                  <SecretStatusBadge status={variable.status} />
                  <Badge variant="neutral" label={secretTypeLabel(variable.type)} />
                  <Badge
                    variant={variable.secret ? "info" : "neutral"}
                    label={variable.secret ? "Secret · value hidden" : "Value visible"}
                  />
                  <Badge
                    variant={variable.required ? "error" : "neutral"}
                    label={variable.required ? "Required" : "Optional"}
                  />
                  {variable.generate ? (
                    <Badge
                      variant="purple"
                      label={
                        variable.length === undefined
                          ? "Generated"
                          : `Generated · length ${String(variable.length)}`
                      }
                    />
                  ) : null}
                </div>
              </div>

              {variable.secret ? (
                <p {...stylex.props(styles.hint)}>The stored value is never displayed.</p>
              ) : variable.value !== undefined ? (
                <p {...stylex.props(styles.variableValue)}>
                  <span>Resolved value:</span>{" "}
                  <code {...stylex.props(styles.variableValueCode)}>{variable.value}</code>
                </p>
              ) : variable.status === "missing" ? (
                <p {...stylex.props(styles.hint)}>
                  No value resolved. Set a value or declare a default.
                </p>
              ) : null}

              <div {...stylex.props(styles.inlineActions)}>
                <Button
                  label="Set value"
                  variant="secondary"
                  size="sm"
                  onClick={() => onSetValue(variable)}
                />
                {variable.generate ? (
                  <Button
                    label="Generate"
                    variant="secondary"
                    size="sm"
                    onClick={() => onGenerate(variable)}
                  />
                ) : null}
                {variable.status === "set" ? (
                  <Button
                    label="Clear value"
                    variant="destructive"
                    size="sm"
                    onClick={() => onClear(variable)}
                  />
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </section>
  );
}

function confirmDialogCopy(
  action: ConfirmAction,
): Pick<
  ComponentProps<typeof ConfirmDialog>,
  "title" | "description" | "confirmLabel" | "pendingLabel" | "tone"
> {
  if (action.kind === "backup") {
    return {
      title: "Download plaintext backup?",
      description:
        "This backup contains plaintext values for every stored secret, including undeclared ones. Store and transfer the file as sensitive material and delete it when it is no longer needed.",
      confirmLabel: "Download backup",
      pendingLabel: "Preparing…",
      tone: "primary",
    };
  }
  if (action.kind === "clear") {
    return {
      title: `Clear ${action.group}/${action.variable.name}?`,
      description:
        "This removes the stored value while keeping the declaration metadata. The variable will fall back to its default or become missing.",
      confirmLabel: "Clear value",
      pendingLabel: "Clearing…",
      tone: "destructive",
    };
  }
  if (action.kind === "deleteUndeclared") {
    return {
      title: `Delete undeclared value ${action.group}/${action.name}?`,
      description:
        "This permanently removes the undeclared stored value from its group env file. Declared secrets and other stored values are unaffected.",
      confirmLabel: "Delete value",
      pendingLabel: "Deleting…",
      tone: "destructive",
    };
  }
  return {
    title: `Generate a new value for ${action.group}/${action.variable.name}?`,
    description:
      "This replaces any stored value with a freshly generated one. The new value is not displayed here when the variable is secret.",
    confirmLabel: "Generate value",
    pendingLabel: "Generating…",
    tone: "primary",
  };
}

function downloadTextFile(text: string, fileName: string) {
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  globalThis.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1_000);
}
