import { useEffect, useId, useRef, useState } from "react";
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
import type { PublicVolume, PublicVolumeInspection } from "@dldc/deployer-api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  describeError,
  executeMutation,
  publicGraph,
  queryKeys,
  storageStatusQueryOptions,
  volumeInspectionQueryOptions,
  volumesListQueryOptions,
} from "../api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { LiveFeedback } from "../components/Feedback.tsx";
import {
  formatBytes,
  formatRunTimestamp,
  pluralize,
  volumeEntryTypeLabel,
  volumeInspectionLimitNote,
  volumeSafetyNote,
} from "../format.ts";
import { styles } from "../ui.ts";

const inspectStyles = stylex.create({
  stack: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-3)",
    minInlineSize: 0,
  },
  volumeName: {
    fontFamily: "var(--font-family-code)",
    fontSize: "var(--text-code-size)",
    fontWeight: 600,
    overflowWrap: "anywhere",
  },
  noteInfo: {
    margin: 0,
    paddingBlock: "var(--spacing-2)",
    paddingInline: "var(--spacing-3)",
    borderRadius: "var(--radius-element)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--color-border-emphasized)",
    backgroundColor: "var(--color-background-muted)",
    color: "var(--color-text-primary)",
    fontSize: "var(--font-size-sm)",
    lineHeight: 1.45,
  },
  metaList: {
    display: "grid",
    gridTemplateColumns: "max-content minmax(0, 1fr)",
    gap: "0.35rem var(--spacing-3)",
    margin: 0,
    fontSize: "var(--font-size-sm)",
    lineHeight: 1.45,
  },
  metaLabel: {
    margin: 0,
    color: "var(--color-text-secondary)",
    fontWeight: 600,
  },
  metaValue: {
    margin: 0,
    minInlineSize: 0,
    overflowWrap: "anywhere",
  },
  chips: {
    display: "flex",
    flexWrap: "wrap",
    gap: "0.25rem",
    listStyle: "none",
    margin: 0,
    padding: 0,
    minInlineSize: 0,
  },
  chip: {
    display: "inline-flex",
    maxInlineSize: "100%",
    paddingBlock: "0.1rem",
    paddingInline: "0.4rem",
    borderRadius: "var(--radius-inner)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--color-border)",
    backgroundColor: "var(--color-background-muted)",
    color: "var(--color-text-primary)",
    fontFamily: "var(--font-family-code)",
    fontSize: "var(--font-size-xs)",
    lineHeight: 1.4,
    overflowWrap: "anywhere",
  },
  section: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-2)",
    minInlineSize: 0,
  },
  sectionTitle: {
    margin: 0,
    fontSize: "var(--font-size-sm)",
    fontWeight: 700,
  },
  entries: {
    maxBlockSize: "min(40vh, 16rem)",
    overflowY: "auto",
    overscrollBehavior: "contain",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--color-border)",
    borderRadius: "var(--radius-element)",
    backgroundColor: "var(--color-background-muted)",
  },
  entriesList: {
    listStyle: "none",
    margin: 0,
    padding: 0,
  },
  entryRow: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    alignItems: "center",
    columnGap: "var(--spacing-3)",
    paddingBlock: "0.45rem",
    paddingInline: "var(--spacing-2)",
    borderBlockEnd: "1px solid var(--color-border)",
    ":last-child": {
      borderBlockEnd: 0,
    },
  },
  entryMain: {
    display: "flex",
    flexDirection: "column",
    gap: "0.1rem",
    minInlineSize: 0,
  },
  entryName: {
    fontFamily: "var(--font-family-code)",
    fontSize: "var(--font-size-sm)",
    fontWeight: 600,
    overflowWrap: "anywhere",
  },
  entryMeta: {
    color: "var(--color-text-secondary)",
    fontSize: "var(--font-size-xs)",
    lineHeight: 1.4,
  },
  entrySize: {
    fontSize: "var(--font-size-sm)",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  errorActions: {
    display: "flex",
    flexWrap: "wrap",
    gap: "var(--spacing-2)",
  },
});

export interface VolumeInspectBodyProps {
  volume: PublicVolume;
  inspection: PublicVolumeInspection | undefined;
  isPending: boolean;
  error: string | null;
  onRetry: () => void;
}

/** Render the inspect dialog states; exported for SSR tests without network. */
export function VolumeInspectBody({
  volume,
  inspection,
  isPending,
  error,
  onRetry,
}: VolumeInspectBodyProps) {
  if (error !== null) {
    return (
      <div {...stylex.props(inspectStyles.stack)}>
        <p role="alert" {...stylex.props(styles.errorText)}>
          <span aria-hidden="true">! </span>
          {error}
        </p>
        <div {...stylex.props(inspectStyles.errorActions)}>
          <Button label="Retry" variant="secondary" size="sm" onClick={onRetry} />
        </div>
      </div>
    );
  }

  if (isPending || inspection === undefined) {
    return (
      <div {...stylex.props(styles.loadingState)}>
        <Spinner size="lg" label="Inspecting volume contents…" />
      </div>
    );
  }

  return (
    <div {...stylex.props(inspectStyles.stack)}>
      <div {...stylex.props(styles.dialogText, inspectStyles.noteInfo)}>
        {volumeSafetyNote(inspection)}
      </div>

      <dl {...stylex.props(inspectStyles.metaList)}>
        <dt {...stylex.props(inspectStyles.metaLabel)}>Driver</dt>
        <dd {...stylex.props(inspectStyles.metaValue)}>{inspection.driver || "—"}</dd>
        <dt {...stylex.props(inspectStyles.metaLabel)}>Created</dt>
        <dd {...stylex.props(inspectStyles.metaValue)}>
          {inspection.createdAt === null ? (
            "—"
          ) : (
            <time dateTime={inspection.createdAt}>{formatRunTimestamp(inspection.createdAt)}</time>
          )}
        </dd>
        <dt {...stylex.props(inspectStyles.metaLabel)}>Status</dt>
        <dd {...stylex.props(inspectStyles.metaValue)}>
          {inspection.inUse ? (
            <Badge variant="warning" icon={<span aria-hidden="true">!</span>} label="In use" />
          ) : (
            <Badge variant="neutral" label="Unused" />
          )}
        </dd>
        <dt {...stylex.props(inspectStyles.metaLabel)}>Used by</dt>
        <dd {...stylex.props(inspectStyles.metaValue)}>
          {inspection.usedBy.length === 0 ? (
            "—"
          ) : (
            <ul {...stylex.props(inspectStyles.chips)}>
              {inspection.usedBy.map((entry, index) => (
                <li key={`${entry}-${String(index)}`}>
                  <code {...stylex.props(inspectStyles.chip)}>{entry}</code>
                </li>
              ))}
            </ul>
          )}
        </dd>
        <dt {...stylex.props(inspectStyles.metaLabel)}>Labels</dt>
        <dd {...stylex.props(inspectStyles.metaValue)}>
          {inspection.labels.length === 0 ? (
            "None"
          ) : (
            <ul {...stylex.props(inspectStyles.chips)}>
              {inspection.labels.map((label) => (
                <li key={label.name}>
                  <code {...stylex.props(inspectStyles.chip)}>
                    {label.name}={label.value}
                  </code>
                </li>
              ))}
            </ul>
          )}
        </dd>
        <dt {...stylex.props(inspectStyles.metaLabel)}>Total size</dt>
        <dd {...stylex.props(inspectStyles.metaValue)}>
          {formatBytes(inspection.totalBytes)}
          {inspection.truncated ? " (partial)" : ""}
        </dd>
      </dl>

      <section
        aria-labelledby={`volume-contents-${volume.name}`}
        {...stylex.props(inspectStyles.section)}
      >
        <h3 id={`volume-contents-${volume.name}`} {...stylex.props(inspectStyles.sectionTitle)}>
          Top-level contents
        </h3>
        {inspection.truncated ? (
          <div {...stylex.props(styles.dialogWarning)}>
            <strong>Inspection limited</strong>
            <span>{volumeInspectionLimitNote()}</span>
          </div>
        ) : null}
        {inspection.entries.length === 0 ? (
          <p {...stylex.props(styles.dialogText)}>This volume is empty.</p>
        ) : (
          <div {...stylex.props(inspectStyles.entries)}>
            <ul {...stylex.props(inspectStyles.entriesList)}>
              {inspection.entries.map((entry) => (
                <li key={entry.name} {...stylex.props(inspectStyles.entryRow)}>
                  <span {...stylex.props(inspectStyles.entryMain)}>
                    <span {...stylex.props(inspectStyles.entryName)}>{entry.name}</span>
                    <span {...stylex.props(inspectStyles.entryMeta)}>
                      {volumeEntryTypeLabel(entry.type)}
                      {entry.modifiedAt === null
                        ? ""
                        : ` · modified ${formatRunTimestamp(entry.modifiedAt)}`}
                    </span>
                  </span>
                  <span {...stylex.props(inspectStyles.entrySize)}>{formatBytes(entry.bytes)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}

interface VolumeInspectDialogProps {
  volume: PublicVolume;
  onClose: () => void;
}

function VolumeInspectDialog({ volume, onClose }: VolumeInspectDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const inspectionQuery = useQuery(volumeInspectionQueryOptions(volume.name));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onClose={onClose}
    >
      <div {...stylex.props(styles.dialogBody)}>
        <div {...stylex.props(inspectStyles.stack)}>
          <h2 id={titleId} {...stylex.props(styles.dialogTitle)}>
            What&apos;s inside
          </h2>
          <p id={descriptionId} {...stylex.props(styles.dialogText)}>
            Read-only inspection of{" "}
            <code {...stylex.props(inspectStyles.volumeName)}>{volume.name}</code>. Nothing in the
            volume is modified.
          </p>
        </div>
        <VolumeInspectBody
          volume={volume}
          inspection={inspectionQuery.data}
          isPending={inspectionQuery.isPending}
          error={inspectionQuery.isError ? describeError(inspectionQuery.error) : null}
          onRetry={() => void inspectionQuery.refetch()}
        />
        <div {...stylex.props(styles.dialogActions)}>
          <button type="button" autoFocus onClick={onClose} {...stylex.props(styles.dialogButton)}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}

export function StoragePage() {
  const queryClient = useQueryClient();
  const [pendingVolume, setPendingVolume] = useState<PublicVolume | null>(null);
  const [inspectedVolume, setInspectedVolume] = useState<PublicVolume | null>(null);
  const [deletionError, setDeletionError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const statusQuery = useQuery(storageStatusQueryOptions);
  const volumesQuery = useQuery(volumesListQueryOptions);
  const status = statusQuery.data;
  const volumes = volumesQuery.data ?? [];

  const removeVolume = useMutation({
    mutationFn: (name: string) => executeMutation(publicGraph.volumes.remove(name)),
    onSuccess: async (_result, name) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.volumes }),
        queryClient.invalidateQueries({ queryKey: queryKeys.storage }),
      ]);
      setPendingVolume(null);
      setDeletionError(null);
      setFeedback(`Deleted volume ${name}.`);
    },
  });

  function refresh() {
    void statusQuery.refetch();
    void volumesQuery.refetch();
  }

  function openDeletion(volume: PublicVolume) {
    setDeletionError(null);
    setPendingVolume(volume);
  }

  async function confirmDeletion() {
    if (pendingVolume === null) return;
    setDeletionError(null);
    try {
      await removeVolume.mutateAsync(pendingVolume.name);
    } catch (error) {
      setDeletionError(describeError(error));
    }
  }

  const isRefreshing = statusQuery.isFetching || volumesQuery.isFetching;
  const disk = status?.disk;
  const diskPercent =
    disk !== undefined && disk.totalBytes > 0
      ? Math.round(Math.min(100, Math.max(0, (disk.usedBytes / disk.totalBytes) * 100)))
      : 0;

  return (
    <>
      <div {...stylex.props(styles.pageHeader)}>
        <div {...stylex.props(styles.pageHeadingGroup)}>
          <Heading level={1}>Storage</Heading>
          <Text as="p" color="secondary">
            Host disk usage, controller data usage, Docker volumes, and the disk-safety defaults
            applied by the controller. Inspect and remove unused Docker volumes here.
          </Text>
        </div>
        <Button label="Refresh" variant="secondary" isLoading={isRefreshing} onClick={refresh} />
      </div>

      <LiveFeedback message={feedback} />

      {statusQuery.isError ? (
        <Banner
          status="error"
          role="alert"
          title="Could not load storage status"
          description={describeError(statusQuery.error)}
          endContent={
            <Button label="Retry" variant="ghost" onClick={() => void statusQuery.refetch()} />
          }
        />
      ) : null}

      {statusQuery.isPending ? (
        <Card>
          <div {...stylex.props(styles.loadingState)}>
            <Spinner size="lg" label="Loading storage status…" />
          </div>
        </Card>
      ) : status === undefined ? null : (
        <div {...stylex.props(styles.cardGrid)}>
          <Card>
            <div {...stylex.props(styles.summaryCard)}>
              <h2 {...stylex.props(styles.summaryLabel)}>Host disk usage</h2>
              <p {...stylex.props(styles.summaryValue)}>{`${String(diskPercent)}%`}</p>
              <p {...stylex.props(styles.summaryHint)}>
                {`${formatBytes(status.disk.usedBytes)} used of ${formatBytes(
                  status.disk.totalBytes,
                )} · ${formatBytes(status.disk.freeBytes)} free`}
              </p>
            </div>
          </Card>

          <Card>
            <div {...stylex.props(styles.summaryCard)}>
              <h2 {...stylex.props(styles.summaryLabel)}>Controller data</h2>
              <p {...stylex.props(styles.summaryValue)}>
                {formatBytes(status.controllerDataBytes)}
              </p>
              <p {...stylex.props(styles.summaryHint)}>
                Controller-managed data stored on the host.
              </p>
            </div>
          </Card>

          <Card>
            <div {...stylex.props(styles.summaryCard)}>
              <h2 {...stylex.props(styles.summaryLabel)}>Docker volumes</h2>
              <p {...stylex.props(styles.summaryValue)}>{String(status.volumeCount)}</p>
              <p {...stylex.props(styles.summaryHint)}>
                {status.unusedVolumeCount === 0
                  ? "No unused volumes"
                  : pluralize(status.unusedVolumeCount, "unused volume")}
              </p>
            </div>
          </Card>

          <Card>
            <div {...stylex.props(styles.summaryCard)}>
              <h2 {...stylex.props(styles.summaryLabel)}>Safety defaults</h2>
              <p {...stylex.props(styles.summaryValue)}>
                {formatBytes(status.defaults.logMaxSizeBytes)}
              </p>
              <div {...stylex.props(styles.summaryDetails)}>
                <p {...stylex.props(styles.summaryHint)}>
                  {`Docker log rotation: ${formatBytes(
                    status.defaults.logMaxSizeBytes,
                  )} × ${String(status.defaults.logMaxFiles)} files per container`}
                </p>
                <p {...stylex.props(styles.summaryHint)}>
                  {`Deploy runs kept: ${pluralize(
                    status.defaults.runRetentionCount,
                    "run",
                  )} or ${pluralize(status.defaults.runRetentionDays, "day")}`}
                </p>
                <p {...stylex.props(styles.summaryHint)}>
                  {`Git history: ${pluralize(status.defaults.repoHistoryCount, "commit")}`}
                </p>
                <p {...stylex.props(styles.summaryHint)}>
                  {`Prune unused images after ${pluralize(
                    status.defaults.imagePruneAgeDays,
                    "day",
                  )}`}
                </p>
                <p {...stylex.props(styles.summaryHint)}>
                  {`Allowed storage roots: ${
                    status.defaults.storageRoots.length === 0
                      ? "—"
                      : status.defaults.storageRoots.join(", ")
                  }`}
                </p>
              </div>
            </div>
          </Card>
        </div>
      )}

      <div {...stylex.props(styles.toolbar)}>
        <Heading level={2}>Docker volumes</Heading>
        <Text type="supporting" color="secondary">
          {volumesQuery.data === undefined
            ? "Loading volumes…"
            : pluralize(volumes.length, "volume")}
        </Text>
      </div>

      {volumesQuery.isError ? (
        <Banner
          status="error"
          role="alert"
          title="Could not load Docker volumes"
          description={describeError(volumesQuery.error)}
          endContent={
            <Button label="Retry" variant="ghost" onClick={() => void volumesQuery.refetch()} />
          }
        />
      ) : null}

      {volumesQuery.isPending ? (
        <Card>
          <div {...stylex.props(styles.loadingState)}>
            <Spinner size="lg" label="Loading Docker volumes…" />
          </div>
        </Card>
      ) : volumesQuery.data === undefined ? null : volumes.length === 0 ? (
        <Card>
          <EmptyState
            headingLevel={2}
            title="No Docker volumes"
            description="The controller reports no Docker volumes yet. Volumes created by deploys appear here."
          />
        </Card>
      ) : (
        <div
          className="services-table-wrapper"
          role="region"
          aria-labelledby="storage-volumes-table-caption"
          tabIndex={0}
        >
          <table className="services-table">
            <caption id="storage-volumes-table-caption">
              Docker volumes ({pluralize(volumes.length, "volume")})
            </caption>
            <thead>
              <tr>
                <th scope="col">Volume</th>
                <th scope="col">Driver</th>
                <th scope="col">Created</th>
                <th scope="col">Status</th>
                <th scope="col">Used by</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {volumes.map((volume) => (
                <tr key={volume.name}>
                  <th scope="row">
                    <span {...stylex.props(styles.volumeName)}>{volume.name}</span>
                  </th>
                  <td data-label="Driver">{volume.driver}</td>
                  <td data-label="Created">
                    {volume.createdAt === null ? (
                      "—"
                    ) : (
                      <time dateTime={volume.createdAt}>
                        {formatRunTimestamp(volume.createdAt)}
                      </time>
                    )}
                  </td>
                  <td data-label="Status">
                    {volume.inUse ? (
                      <Badge
                        variant="warning"
                        icon={<span aria-hidden="true">!</span>}
                        label="In use"
                      />
                    ) : (
                      <Badge variant="neutral" label="Unused" />
                    )}
                  </td>
                  <td data-label="Used by">
                    {volume.usedBy.length === 0 ? (
                      "—"
                    ) : (
                      <ul {...stylex.props(styles.volumeUsers)}>
                        {volume.usedBy.map((entry, index) => (
                          <li key={`${entry}-${String(index)}`}>
                            <code {...stylex.props(styles.volumeUserChip)}>{entry}</code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td data-label="Actions">
                    <div {...stylex.props(styles.inlineActions)}>
                      <Button
                        label="Inspect"
                        variant="secondary"
                        size="sm"
                        onClick={() => setInspectedVolume(volume)}
                      />
                      {volume.inUse ? null : (
                        <Button
                          label="Delete volume"
                          variant="destructive"
                          size="sm"
                          onClick={() => openDeletion(volume)}
                        />
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {inspectedVolume === null ? null : (
        <VolumeInspectDialog volume={inspectedVolume} onClose={() => setInspectedVolume(null)} />
      )}

      {pendingVolume === null ? null : (
        <ConfirmDialog
          title="Delete volume?"
          description={
            <span>
              Delete Docker volume <strong>{pendingVolume.name}</strong>? This permanently erases
              all data stored in it and cannot be undone. Only delete it when you are certain no
              service needs the data.
            </span>
          }
          confirmLabel="Delete volume"
          pendingLabel="Deleting…"
          tone="destructive"
          isPending={removeVolume.isPending}
          error={deletionError}
          onConfirm={() => void confirmDeletion()}
          onClose={() => {
            if (!removeVolume.isPending) {
              setPendingVolume(null);
              setDeletionError(null);
            }
          }}
        />
      )}
    </>
  );
}
