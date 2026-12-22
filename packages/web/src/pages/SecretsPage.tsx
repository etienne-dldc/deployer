import { useId, useState, type ChangeEvent, type ComponentProps } from "react";
import * as stylex from "@stylexjs/stylex";
import { Banner, Button, Card, Heading, Spinner } from "@astryxdesign/core";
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
import { BackupRestoreDialog } from "../components/BackupRestoreDialog.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { ErrorNotice, LiveFeedback } from "../components/Feedback.tsx";
import { SetValueDialog } from "../components/SetValueDialog.tsx";
import {
  backupFileName,
  filterSecrets,
  parseSecretKey,
  pluralize,
  secretStatusLabel,
  secretTypeLabel,
  summarizeSecrets,
  type SecretFilter,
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
  const undeclaredTitleId = useId();
  const queryClient = useQueryClient();

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SecretFilter>("all");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [expandedVariable, setExpandedVariable] = useState<string | null>(null);
  const [backupOpen, setBackupOpen] = useState(false);
  const [backupFileError, setBackupFileError] = useState<string | null>(null);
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
  const summary = view === undefined ? null : summarizeSecrets(view);
  const effectiveFilter: SecretFilter =
    filter === "missing" && summary !== null && summary.missing === 0 ? "all" : filter;
  const filtered = view === undefined ? null : filterSecrets(view, query, effectiveFilter);
  const isFiltering = query.trim() !== "" || effectiveFilter !== "all";
  const filteredVariableCount =
    filtered === null
      ? 0
      : filtered.groups.reduce((total, group) => total + group.variables.length, 0);
  const filterOptions: Array<{ id: SecretFilter; label: string; count: number }> =
    summary === null
      ? []
      : [
          { id: "all", label: "All", count: summary.variables },
          { id: "defaults", label: "Defaults", count: summary.default },
          ...(summary.missing > 0
            ? [{ id: "missing" as const, label: "Missing", count: summary.missing }]
            : []),
        ];

  function clearFilters() {
    setQuery("");
    setFilter("all");
  }

  function toggleGroup(name: string) {
    setExpandedGroups((current) => ({ ...current, [name]: !(current[name] ?? false) }));
  }

  function toggleVariable(key: string) {
    setExpandedVariable((current) => (current === key ? null : key));
  }

  function openBackupDialog() {
    setBackupFileError(null);
    setBackupOpen(true);
  }

  function closeBackupDialog() {
    setBackupOpen(false);
    setBackupFileError(null);
  }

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

  function openDeleteUndeclared(name: string) {
    const parsed = parseSecretKey(name);
    if (parsed === null) return;
    openConfirm({ kind: "deleteUndeclared", group: parsed.group, name: parsed.name });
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
        setBackupOpen(false);
        setBackupFileError(null);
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

    setBackupFileError(null);
    setPageError(null);
    setFeedback(null);
    try {
      const text = await file.text();
      if (text.trim() === "") {
        setBackupFileError(`The selected backup file ${file.name} is empty.`);
        return;
      }
      setRestoreError(null);
      setRestoreCandidate({ fileName: file.name, text });
    } catch (error) {
      setBackupFileError(`Could not read ${file.name}: ${describeError(error)}`);
    }
  }

  async function confirmRestore() {
    const candidate = restoreCandidate;
    if (candidate === null) return;
    setRestoreError(null);
    try {
      const result = await restoreMutation.mutateAsync(candidate.text);
      setRestoreCandidate(null);
      setBackupOpen(false);
      setBackupFileError(null);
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

  const noMatches =
    filtered !== null && filtered.groups.length === 0 && filtered.undeclared.length === 0;

  return (
    <>
      <div {...stylex.props(styles.pageHeader)}>
        <div {...stylex.props(styles.pageHeadingGroup)}>
          <Heading level={1}>Secrets</Heading>
          {summary === null ? null : (
            <p {...stylex.props(styles.summaryLine)}>
              {summary.groups === 0 ? (
                <>
                  <span>{pluralize(summary.groups, "group")}</span>
                  <span aria-hidden="true">·</span>
                  <span>{pluralize(summary.variables, "variable")}</span>
                </>
              ) : (
                <>
                  <span>{pluralize(summary.groups, "group")}</span>
                  <span aria-hidden="true">·</span>
                  <span>{pluralize(summary.variables, "variable")}</span>
                  <span aria-hidden="true">·</span>
                  {summary.missing > 0 ? (
                    <span {...stylex.props(styles.summaryMissing)}>
                      <span aria-hidden="true">!</span>
                      <span>{summary.missing} missing</span>
                    </span>
                  ) : (
                    <span {...stylex.props(styles.summaryAllSet)}>
                      <span aria-hidden="true">✓</span>
                      <span>all set</span>
                    </span>
                  )}
                </>
              )}
            </p>
          )}
        </div>
        <div {...stylex.props(styles.pageHeaderActions)}>
          <Button label="Backup & restore" variant="secondary" onClick={openBackupDialog} />
          <Button
            label="Refresh"
            variant="secondary"
            isLoading={secretsQuery.isFetching}
            onClick={() => void secretsQuery.refetch()}
          />
        </div>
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
      ) : view !== undefined && filtered !== null && summary !== null ? (
        <>
          {view.missing.length > 0 ? (
            <div role="alert" {...stylex.props(styles.missingAlert)}>
              <span aria-hidden="true" {...stylex.props(styles.missingAlertIcon)}>
                !
              </span>
              <span>
                <strong>{pluralize(view.missing.length, "required secret")} missing</strong>:{" "}
                {view.missing.map((path, index) => (
                  <span key={path}>
                    {index > 0 ? ", " : null}
                    <code {...stylex.props(styles.missingAlertPath)}>{path}</code>
                  </span>
                ))}
              </span>
            </div>
          ) : null}

          {view.groups.length === 0 ? (
            <>
              <Card>
                <div {...stylex.props(styles.compactCard)}>
                  <div {...stylex.props(styles.compactCardBody)}>
                    <p {...stylex.props(styles.compactTitle)}>No secrets declared</p>
                    <p {...stylex.props(styles.compactText)}>
                      Deploy a package that declares secrets, then set or generate the values it
                      needs.
                    </p>
                  </div>
                </div>
              </Card>
              {view.undeclared.length > 0 ? (
                <Card padding={0}>
                  <div {...stylex.props(styles.directory)}>
                    <UndeclaredSection
                      names={view.undeclared}
                      titleId={undeclaredTitleId}
                      onDelete={openDeleteUndeclared}
                    />
                  </div>
                </Card>
              ) : null}
            </>
          ) : (
            <>
              <div {...stylex.props(styles.secretsToolbar)}>
                <div {...stylex.props(styles.searchField)}>
                  <svg
                    aria-hidden="true"
                    focusable="false"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    {...stylex.props(styles.searchIcon)}
                  >
                    <circle cx="7" cy="7" r="4.25" />
                    <path d="M10.2 10.2 14 14" />
                  </svg>
                  <label htmlFor={searchId} {...stylex.props(styles.srOnly)}>
                    Filter secrets
                  </label>
                  <input
                    id={searchId}
                    name="secrets-filter"
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Filter by variable, group or description…"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="search"
                    {...stylex.props(styles.searchInput)}
                  />
                </div>
                <div role="group" aria-label="Filter variables" {...stylex.props(styles.segmented)}>
                  {filterOptions.map((option) => {
                    const isActive = effectiveFilter === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        aria-pressed={isActive}
                        onClick={() => setFilter(option.id)}
                        {...stylex.props(
                          styles.segmentButton,
                          isActive && styles.segmentButtonActive,
                        )}
                      >
                        <span>{option.label}</span>{" "}
                        <span {...stylex.props(styles.segmentCount)}>{option.count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {isFiltering ? (
                <p {...stylex.props(styles.filterSummary)}>
                  Showing {filteredVariableCount} of {summary.variables} variables
                </p>
              ) : null}

              <Card padding={0}>
                <div {...stylex.props(styles.directory)}>
                  {noMatches ? (
                    <div {...stylex.props(styles.compactCard)}>
                      <div {...stylex.props(styles.compactCardBody)}>
                        <p {...stylex.props(styles.compactTitle)}>No matching variables</p>
                        <p {...stylex.props(styles.compactText)}>
                          Try a different search or clear the current filters.
                        </p>
                      </div>
                      <Button
                        label="Clear filters"
                        variant="secondary"
                        size="sm"
                        onClick={clearFilters}
                      />
                    </div>
                  ) : (
                    <>
                      {filtered.groups.length > 0 ? (
                        <>
                          <div {...stylex.props(styles.directoryTableHead)}>
                            <span>Variable</span>
                            <span>Status</span>
                            <span {...stylex.props(styles.directoryTableAction)}>Action</span>
                          </div>
                          {filtered.groups.map((group) => {
                            const isExpanded = isFiltering || expandedGroups[group.name] === true;
                            const missingCount = group.variables.filter(
                              (variable) => variable.status === "missing",
                            ).length;
                            return (
                              <SecretGroupSection
                                key={group.name}
                                group={group}
                                isExpanded={isExpanded}
                                missingCount={missingCount}
                                expandedVariable={expandedVariable}
                                onToggleGroup={() => toggleGroup(group.name)}
                                onToggleVariable={toggleVariable}
                                onSetValue={(variable) => openEditing(group.name, variable)}
                                onGenerate={(variable) =>
                                  openConfirm({ kind: "generate", group: group.name, variable })
                                }
                                onClear={(variable) =>
                                  openConfirm({ kind: "clear", group: group.name, variable })
                                }
                              />
                            );
                          })}
                        </>
                      ) : null}
                      {filtered.undeclared.length > 0 ? (
                        <UndeclaredSection
                          names={filtered.undeclared}
                          titleId={undeclaredTitleId}
                          onDelete={openDeleteUndeclared}
                        />
                      ) : null}
                    </>
                  )}
                </div>
              </Card>
            </>
          )}
        </>
      ) : null}

      {backupOpen ? (
        <BackupRestoreDialog
          error={backupFileError}
          onDownload={() => openConfirm({ kind: "backup" })}
          onRestoreFile={(event) => void handleRestoreFile(event)}
          onClose={closeBackupDialog}
        />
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

interface SecretGroupSectionProps {
  group: PublicSecretGroup;
  isExpanded: boolean;
  missingCount: number;
  expandedVariable: string | null;
  onToggleGroup: () => void;
  onToggleVariable: (key: string) => void;
  onSetValue: (variable: PublicSecretVariable) => void;
  onGenerate: (variable: PublicSecretVariable) => void;
  onClear: (variable: PublicSecretVariable) => void;
}

function SecretGroupSection({
  group,
  isExpanded,
  missingCount,
  expandedVariable,
  onToggleGroup,
  onToggleVariable,
  onSetValue,
  onGenerate,
  onClear,
}: SecretGroupSectionProps) {
  const listId = useId();
  return (
    <section aria-label={`Group ${group.name}`} {...stylex.props(styles.groupSection)}>
      <h2 {...stylex.props(styles.groupHeading)}>
        <button
          type="button"
          aria-expanded={isExpanded}
          aria-controls={listId}
          onClick={onToggleGroup}
          {...stylex.props(styles.groupHeaderButton)}
        >
          <span
            aria-hidden="true"
            {...stylex.props(styles.groupChevron, !isExpanded && styles.groupChevronCollapsed)}
          >
            ▾
          </span>
          <span {...stylex.props(styles.groupName)}>{group.name}</span>
          <span {...stylex.props(styles.groupCount)}>
            {pluralize(group.variables.length, "variable")}
          </span>
          {missingCount > 0 ? (
            <span {...stylex.props(styles.groupMissing)}>
              <span aria-hidden="true">!</span>
              <span>{missingCount} missing</span>
            </span>
          ) : null}
        </button>
      </h2>
      <div id={listId}>
        {isExpanded ? (
          <ul {...stylex.props(styles.variableList)}>
            {group.variables.map((variable) => {
              const key = `${group.name}/${variable.name}`;
              return (
                <SecretVariableRow
                  key={variable.name}
                  groupName={group.name}
                  variable={variable}
                  isExpanded={expandedVariable === key}
                  onToggle={() => onToggleVariable(key)}
                  onSetValue={() => onSetValue(variable)}
                  onGenerate={() => onGenerate(variable)}
                  onClear={() => onClear(variable)}
                />
              );
            })}
          </ul>
        ) : null}
      </div>
    </section>
  );
}

interface SecretVariableRowProps {
  groupName: string;
  variable: PublicSecretVariable;
  isExpanded: boolean;
  onToggle: () => void;
  onSetValue: () => void;
  onGenerate: () => void;
  onClear: () => void;
}

function SecretVariableRow({
  groupName,
  variable,
  isExpanded,
  onToggle,
  onSetValue,
  onGenerate,
  onClear,
}: SecretVariableRowProps) {
  const detailsId = useId();
  const quickLabel = variable.status === "set" ? "Replace" : "Set";
  const statusIcon = variable.status === "set" ? "✓" : variable.status === "default" ? "◐" : "!";
  const metaChips = [
    secretTypeLabel(variable.type),
    variable.required ? "Required" : "Optional",
    variable.secret ? "Hidden value" : "Value visible",
  ];
  if (variable.generate) {
    metaChips.push(
      variable.length === undefined ? "Generated" : `Generated · length ${String(variable.length)}`,
    );
  }

  return (
    <li {...stylex.props(styles.variableRowWrap)}>
      <div {...stylex.props(styles.variableRow, isExpanded && styles.variableRowOpen)}>
        <button
          type="button"
          aria-expanded={isExpanded}
          aria-controls={detailsId}
          onClick={onToggle}
          {...stylex.props(styles.variableMain)}
        >
          <code {...stylex.props(styles.variableName)}>{variable.name}</code>
          {variable.description !== undefined ? (
            <span {...stylex.props(styles.variableDescription)}>{variable.description}</span>
          ) : null}
        </button>
        <span
          {...stylex.props(styles.status, variable.status === "missing" && styles.statusMissing)}
        >
          <span
            aria-hidden="true"
            {...stylex.props(styles.statusIcon, variable.status === "set" && styles.statusIconSet)}
          >
            {statusIcon}
          </span>
          <span>{secretStatusLabel(variable.status)}</span>
        </span>
        <div {...stylex.props(styles.variableAction)}>
          <Button
            label={`${quickLabel} ${groupName}/${variable.name}`}
            variant="secondary"
            size="sm"
            onClick={onSetValue}
          >
            {quickLabel}
          </Button>
        </div>
      </div>
      <div id={detailsId}>
        {isExpanded ? (
          <div {...stylex.props(styles.variableDetails)}>
            {variable.description !== undefined ? (
              <p {...stylex.props(styles.detailDescription)}>{variable.description}</p>
            ) : null}
            <div {...stylex.props(styles.metaRow)}>
              {metaChips.map((chip) => (
                <span key={chip} {...stylex.props(styles.metaChip)}>
                  {chip}
                </span>
              ))}
            </div>
            {variable.secret ? (
              <p {...stylex.props(styles.hint)}>The stored value is never displayed.</p>
            ) : variable.value !== undefined ? (
              <p {...stylex.props(styles.resolvedValue)}>
                <span>Resolved value:</span>{" "}
                <code {...stylex.props(styles.resolvedValueCode)}>{variable.value}</code>
              </p>
            ) : variable.status === "missing" ? (
              <p {...stylex.props(styles.hint)}>
                No value resolved. Set a value or declare a default.
              </p>
            ) : null}
            <div {...stylex.props(styles.inlineActions)}>
              <Button
                label={`Set value for ${groupName}/${variable.name}`}
                variant="secondary"
                size="sm"
                onClick={onSetValue}
              >
                Set value
              </Button>
              {variable.generate ? (
                <Button
                  label={`Generate value for ${groupName}/${variable.name}`}
                  variant="secondary"
                  size="sm"
                  onClick={onGenerate}
                >
                  Generate
                </Button>
              ) : null}
              {variable.status === "set" ? (
                <Button
                  label={`Clear value for ${groupName}/${variable.name}`}
                  variant="destructive"
                  size="sm"
                  onClick={onClear}
                >
                  Clear value
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </li>
  );
}

interface UndeclaredSectionProps {
  names: readonly string[];
  titleId: string;
  onDelete: (name: string) => void;
}

function UndeclaredSection({ names, titleId, onDelete }: UndeclaredSectionProps) {
  return (
    <section aria-labelledby={titleId} {...stylex.props(styles.undeclaredSection)}>
      <div {...stylex.props(styles.undeclaredHeader)}>
        <h3 id={titleId} {...stylex.props(styles.undeclaredTitle)}>
          Undeclared stored values
        </h3>
        <span {...stylex.props(styles.undeclaredCount)}>{pluralize(names.length, "value")}</span>
      </div>
      <p {...stylex.props(styles.hint)}>
        These stored values are preserved in the group env files but are not part of the current
        declarations, so they are never injected into services until declared again.
      </p>
      <ul {...stylex.props(styles.undeclaredList)}>
        {names.map((name) => {
          const parsed = parseSecretKey(name);
          return (
            <li key={name} {...stylex.props(styles.undeclaredRow)}>
              <code {...stylex.props(styles.undeclaredCode)}>{name}</code>
              {parsed === null ? null : (
                <Button
                  label={`Delete undeclared stored value ${name}`}
                  variant="destructive"
                  size="sm"
                  onClick={() => onDelete(name)}
                >
                  Delete
                </Button>
              )}
            </li>
          );
        })}
      </ul>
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
