import { useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { Banner, Button, Card, EmptyState, Heading, Spinner, Text } from "@astryxdesign/core";
import type { PublicBackupSnapshot, PublicBackupSnapshotInput } from "@dldc/deployer-api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  backupsListQueryOptions,
  describeError,
  executeMutation,
  publicGraph,
  queryKeys,
} from "../api.ts";
import { LiveFeedback } from "../components/Feedback.tsx";
import { RecordSnapshotDialog } from "../components/RecordSnapshotDialog.tsx";
import { formatRunTimestamp, pluralize } from "../format.ts";
import { styles } from "../ui.ts";

export function BackupsPage() {
  const queryClient = useQueryClient();
  const [dialogKind, setDialogKind] = useState<"backup" | "restore" | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const backupsQuery = useQuery(backupsListQueryOptions);
  const backups = backupsQuery.data ?? [];

  const recordMutation = useMutation({
    mutationFn: (input: {
      kind: "backup" | "restore";
      service: string;
      snapshot: PublicBackupSnapshotInput;
    }) =>
      input.kind === "backup"
        ? executeMutation(publicGraph.backups.recordBackup(input.service, input.snapshot))
        : executeMutation(publicGraph.backups.recordRestore(input.service, input.snapshot)),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.backups });
    },
  });

  async function recordSnapshot(
    kind: "backup" | "restore",
    service: string,
    snapshot: PublicBackupSnapshotInput,
  ) {
    await recordMutation.mutateAsync({ kind, service, snapshot });
    setDialogKind(null);
    setFeedback(`Recorded a ${kind} for ${service}.`);
  }

  return (
    <>
      <div {...stylex.props(styles.pageHeader)}>
        <div {...stylex.props(styles.pageHeadingGroup)}>
          <Heading level={1}>Backups</Heading>
          <Text as="p" color="secondary">
            Controller-recorded metadata for user-owned service backups and restores. Perform and
            verify the actual backup work in deploy code or operator tooling; the controller only
            stores when it happened and what it covered.
          </Text>
        </div>
        <div {...stylex.props(styles.buttonRow)}>
          <Button
            label="Record backup"
            variant="primary"
            size="sm"
            onClick={() => {
              setFeedback(null);
              setDialogKind("backup");
            }}
          />
          <Button
            label="Record restore"
            variant="secondary"
            size="sm"
            onClick={() => {
              setFeedback(null);
              setDialogKind("restore");
            }}
          />
          <Button
            label="Refresh"
            variant="secondary"
            size="sm"
            isLoading={backupsQuery.isFetching}
            onClick={() => void backupsQuery.refetch()}
          />
        </div>
      </div>

      <LiveFeedback message={feedback} />

      {backupsQuery.isError ? (
        <Banner
          status="error"
          role="alert"
          title="Could not load backup state"
          description={describeError(backupsQuery.error)}
          endContent={
            <Button label="Retry" variant="ghost" onClick={() => void backupsQuery.refetch()} />
          }
        />
      ) : null}

      {backupsQuery.isPending ? (
        <Card>
          <div {...stylex.props(styles.loadingState)}>
            <Spinner size="lg" label="Loading backup state…" />
          </div>
        </Card>
      ) : backupsQuery.data === undefined ? null : backups.length === 0 ? (
        <Card>
          <EmptyState
            headingLevel={2}
            title="No backup state recorded"
            description="Deploy packages and operators can record backup and restore metadata for each service. Recorded state appears here."
          />
        </Card>
      ) : (
        <div
          className="services-table-wrapper"
          role="region"
          aria-labelledby="backups-table-caption"
          tabIndex={0}
        >
          <table className="services-table">
            <caption id="backups-table-caption">
              Service backup state ({pluralize(backups.length, "service")})
            </caption>
            <thead>
              <tr>
                <th scope="col">Service</th>
                <th scope="col">Last backup</th>
                <th scope="col">Last restore</th>
              </tr>
            </thead>
            <tbody>
              {backups.map((state) => (
                <tr key={state.service}>
                  <th scope="row">{state.service}</th>
                  <td data-label="Last backup">
                    <SnapshotDetails snapshot={state.lastBackup} />
                  </td>
                  <td data-label="Last restore">
                    <SnapshotDetails snapshot={state.lastRestore} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {dialogKind === null ? null : (
        <RecordSnapshotDialog
          kind={dialogKind}
          onSave={(service, snapshot) => recordSnapshot(dialogKind, service, snapshot)}
          onClose={() => {
            if (!recordMutation.isPending) setDialogKind(null);
          }}
        />
      )}
    </>
  );
}

function SnapshotDetails({ snapshot }: { snapshot: PublicBackupSnapshot | null }) {
  if (snapshot === null) {
    return <span>—</span>;
  }

  const details = summarizeSnapshot(snapshot);
  return (
    <div {...stylex.props(styles.snapshotCell)}>
      <time dateTime={snapshot.at}>{formatRunTimestamp(snapshot.at)}</time>
      {details === "" ? null : (
        <Text type="supporting" color="secondary">
          {details}
        </Text>
      )}
    </div>
  );
}

export function summarizeSnapshot(snapshot: PublicBackupSnapshot): string {
  const parts: string[] = [];
  if (snapshot.label !== undefined) parts.push(snapshot.label);
  if (snapshot.reference !== undefined) parts.push(snapshot.reference);
  for (const entry of snapshot.metadata) {
    parts.push(`${entry.name}=${entry.value}`);
  }
  if (snapshot.recordedByRunId !== undefined) {
    parts.push(`recorded by run ${snapshot.recordedByRunId.slice(0, 8)}`);
  }
  return parts.join(" · ");
}
