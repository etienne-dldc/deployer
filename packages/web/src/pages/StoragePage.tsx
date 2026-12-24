import { useState } from "react";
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
import type { PublicVolume } from "@dldc/deployer-api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  describeError,
  executeMutation,
  publicGraph,
  queryKeys,
  storageStatusQueryOptions,
  volumesListQueryOptions,
} from "../api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { LiveFeedback } from "../components/Feedback.tsx";
import { formatBytes, formatRunTimestamp, pluralize } from "../format.ts";
import { styles } from "../ui.ts";

export function StoragePage() {
  const queryClient = useQueryClient();
  const [pendingVolume, setPendingVolume] = useState<PublicVolume | null>(null);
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
                    {volume.inUse ? (
                      <span title="In use volumes cannot be deleted" aria-hidden="true">
                        —
                      </span>
                    ) : (
                      <Button
                        label="Delete volume"
                        variant="destructive"
                        size="sm"
                        onClick={() => openDeletion(volume)}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
