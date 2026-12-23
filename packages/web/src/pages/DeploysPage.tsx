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
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  deployRunQueryOptions,
  deploysListQueryOptions,
  describeError,
  executeMutation,
  publicGraph,
  queryKeys,
  scheduleQueryOptions,
} from "../api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { DeployRunStatusBadge } from "../components/DeployRunStatusBadge.tsx";
import { LiveFeedback } from "../components/Feedback.tsx";
import {
  deployRunKindLabel,
  formatRunTimestamp,
  pluralize,
  shortCommit,
  summarizeNextRun,
} from "../format.ts";
import { styles } from "../ui.ts";

const POLL_INTERVAL_MS = 2_000;

export function DeploysPage({ runId: routeRunId }: { runId?: string } = {}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [isClearScheduleOpen, setIsClearScheduleOpen] = useState(false);
  const [clearScheduleError, setClearScheduleError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const deploysQuery = useQuery({
    ...deploysListQueryOptions,
    refetchInterval: (query) =>
      query.state.data?.some((run) => run.status === "running") ? POLL_INTERVAL_MS : false,
  });
  const scheduleQuery = useQuery(scheduleQueryOptions);
  const nextRun = scheduleQuery.data?.nextRun ?? null;
  const clearScheduleMutation = useMutation({
    mutationFn: () => executeMutation(publicGraph.schedule.clear()),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.schedule });
      setIsClearScheduleOpen(false);
      setClearScheduleError(null);
      setFeedback("Cleared the next scheduled run.");
    },
    onError: (error) => {
      setClearScheduleError(describeError(error));
    },
  });
  const runs = deploysQuery.data ?? [];
  const hasRunning = runs.some((run) => run.status === "running");
  const selectedRunId =
    routeRunId ?? runs.find((run) => run.status === "running")?.runId ?? runs[0]?.runId ?? null;
  const selectedSummary = runs.find((run) => run.runId === selectedRunId) ?? null;

  const detailQuery = useQuery({
    ...deployRunQueryOptions(selectedRunId ?? ""),
    enabled: selectedRunId !== null,
    refetchInterval: (query) =>
      query.state.data?.status === "running" || hasRunning ? POLL_INTERVAL_MS : false,
  });
  const selectedRun = detailQuery.data;
  const detailSummary = selectedRun ?? selectedSummary;
  const isSelectedRunning =
    detailSummary?.status === "running" || selectedSummary?.status === "running";
  const isPolling = hasRunning || selectedRun?.status === "running";

  function refresh() {
    void deploysQuery.refetch();
    void scheduleQuery.refetch();
    if (selectedRunId !== null) {
      void detailQuery.refetch();
    }
  }

  return (
    <>
      <div {...stylex.props(styles.pageHeader)}>
        <div {...stylex.props(styles.pageHeadingGroup)}>
          <Heading level={1}>Deploys</Heading>
          <Text as="p" color="secondary">
            Past apply and redeploy runs stored by the controller. Select a run to read its full
            logs; active runs refresh live. Logs may contain sensitive deployment output.
          </Text>
        </div>
        <Button
          label="Refresh"
          variant="secondary"
          isLoading={deploysQuery.isFetching && !isPolling}
          onClick={refresh}
        />
      </div>

      <LiveFeedback message={feedback} />

      {scheduleQuery.isError ? (
        <Banner
          status="error"
          role="alert"
          title="Could not load the next scheduled run"
          description={describeError(scheduleQuery.error)}
          endContent={
            <Button label="Retry" variant="ghost" onClick={() => void scheduleQuery.refetch()} />
          }
        />
      ) : null}

      <Card>
        <div {...stylex.props(styles.groupHeader)}>
          <div {...stylex.props(styles.pageHeadingGroup)}>
            <Heading level={2}>Next scheduled run</Heading>
            <Text as="p" color="secondary">
              Declared by a run when it finishes. When due, the controller claims this schedule and
              redeploys the last stored package automatically.
            </Text>
          </div>
          {nextRun === null ? null : (
            <Button
              label="Clear scheduled run"
              variant="secondary"
              size="sm"
              onClick={() => {
                setClearScheduleError(null);
                setIsClearScheduleOpen(true);
              }}
            />
          )}
        </div>
        {scheduleQuery.isPending ? (
          <Text type="supporting" color="secondary">
            Loading schedule…
          </Text>
        ) : nextRun === null ? (
          <Text as="p" color="secondary">
            No next scheduled run is declared.
          </Text>
        ) : (
          <div {...stylex.props(styles.snapshotCell)}>
            <time dateTime={nextRun.at}>{formatRunTimestamp(nextRun.at)}</time>
            <Text type="supporting" color="secondary">
              {summarizeNextRun(nextRun)}
            </Text>
          </div>
        )}
      </Card>

      {deploysQuery.isError ? (
        <Banner
          status="error"
          role="alert"
          title="Could not load deploy runs"
          description={describeError(deploysQuery.error)}
          endContent={
            <Button label="Retry" variant="ghost" onClick={() => void deploysQuery.refetch()} />
          }
        />
      ) : null}

      {deploysQuery.isPending ? (
        <Card>
          <div {...stylex.props(styles.loadingState)}>
            <Spinner size="lg" label="Loading deploy runs…" />
          </div>
        </Card>
      ) : deploysQuery.data === undefined ? null : runs.length === 0 ? (
        <Card>
          <EmptyState
            headingLevel={2}
            title="No deploy runs yet"
            description="Apply a package or redeploy the last one; completed and active runs will appear here with their logs."
          />
        </Card>
      ) : (
        <>
          <div
            className="services-table-wrapper"
            role="region"
            aria-labelledby="deploys-table-caption"
            tabIndex={0}
          >
            <table className="services-table">
              <caption id="deploys-table-caption">
                Deploy runs ({pluralize(runs.length, "run")})
              </caption>
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">Status</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Commit</th>
                  <th scope="col">Started</th>
                  <th scope="col">Finished</th>
                  <th scope="col">Next run</th>
                  <th scope="col">Logs</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => {
                  const isSelected = run.runId === selectedRunId;
                  return (
                    <tr key={run.runId} className={isSelected ? "deploy-row-selected" : undefined}>
                      <th scope="row">
                        <code title={run.runId}>{run.runId.slice(0, 8)}</code>
                      </th>
                      <td data-label="Status">
                        <DeployRunStatusBadge status={run.status} />
                      </td>
                      <td data-label="Kind">
                        <Badge variant="neutral" label={deployRunKindLabel(run.kind)} />
                      </td>
                      <td data-label="Commit" className="image-cell">
                        {run.commit === null ? (
                          <span>—</span>
                        ) : (
                          <code title={run.commit}>{shortCommit(run.commit)}</code>
                        )}
                      </td>
                      <td data-label="Started">
                        <time dateTime={run.startedAt}>{formatRunTimestamp(run.startedAt)}</time>
                      </td>
                      <td data-label="Finished">
                        {run.finishedAt === null ? (
                          <span>In progress</span>
                        ) : (
                          <time dateTime={run.finishedAt}>
                            {formatRunTimestamp(run.finishedAt)}
                          </time>
                        )}
                      </td>
                      <td data-label="Next run">
                        {run.nextRun === null ? (
                          <span>—</span>
                        ) : (
                          <time dateTime={run.nextRun.at}>
                            {formatRunTimestamp(run.nextRun.at)}
                          </time>
                        )}
                      </td>
                      <td data-label="Logs">
                        <Button
                          label={isSelected ? "Viewing logs" : "View logs"}
                          variant={isSelected ? "primary" : "secondary"}
                          size="sm"
                          aria-pressed={isSelected}
                          onClick={() =>
                            void navigate({
                              to: "/deploys/$runId",
                              params: { runId: run.runId },
                            })
                          }
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {detailSummary === null ? null : (
            <section aria-labelledby="deploy-detail-title">
              <Card>
                <div {...stylex.props(styles.deployDetail)}>
                  <div {...stylex.props(styles.groupHeader)}>
                    <div {...stylex.props(styles.pageHeadingGroup)}>
                      <Heading level={2} id="deploy-detail-title">
                        Run logs
                      </Heading>
                      <Text as="p" color="secondary">
                        Full persisted output for the selected deploy run. Logs may contain
                        sensitive deployment output.
                      </Text>
                    </div>
                    <div {...stylex.props(styles.badgeGroup)}>
                      <DeployRunStatusBadge status={detailSummary.status} />
                      <Badge variant="neutral" label={deployRunKindLabel(detailSummary.kind)} />
                    </div>
                  </div>

                  <dl {...stylex.props(styles.deployMetaGrid)}>
                    <div {...stylex.props(styles.deployMetaItem)}>
                      <dt {...stylex.props(styles.summaryLabel)}>Run</dt>
                      <dd {...stylex.props(styles.deployMetaValue)}>
                        <code>{detailSummary.runId}</code>
                      </dd>
                    </div>
                    <div {...stylex.props(styles.deployMetaItem)}>
                      <dt {...stylex.props(styles.summaryLabel)}>Commit</dt>
                      <dd {...stylex.props(styles.deployMetaValue)}>
                        {detailSummary.commit === null ? (
                          "—"
                        ) : (
                          <code title={detailSummary.commit}>{detailSummary.commit}</code>
                        )}
                      </dd>
                    </div>
                    <div {...stylex.props(styles.deployMetaItem)}>
                      <dt {...stylex.props(styles.summaryLabel)}>Started</dt>
                      <dd {...stylex.props(styles.deployMetaValue)}>
                        <time dateTime={detailSummary.startedAt}>
                          {formatRunTimestamp(detailSummary.startedAt)}
                        </time>
                      </dd>
                    </div>
                    <div {...stylex.props(styles.deployMetaItem)}>
                      <dt {...stylex.props(styles.summaryLabel)}>Finished</dt>
                      <dd {...stylex.props(styles.deployMetaValue)}>
                        {detailSummary.finishedAt === null ? (
                          "In progress"
                        ) : (
                          <time dateTime={detailSummary.finishedAt}>
                            {formatRunTimestamp(detailSummary.finishedAt)}
                          </time>
                        )}
                      </dd>
                    </div>
                    <div {...stylex.props(styles.deployMetaItem)}>
                      <dt {...stylex.props(styles.summaryLabel)}>Next run</dt>
                      <dd {...stylex.props(styles.deployMetaValue)}>
                        {detailSummary.nextRun === null ? (
                          "—"
                        ) : (
                          <>
                            <time dateTime={detailSummary.nextRun.at}>
                              {formatRunTimestamp(detailSummary.nextRun.at)}
                            </time>
                            <span>{summarizeNextRun(detailSummary.nextRun)}</span>
                          </>
                        )}
                      </dd>
                    </div>
                  </dl>

                  {detailQuery.isError ? (
                    <Banner
                      status="error"
                      role="alert"
                      title="Could not load run logs"
                      description={describeError(detailQuery.error)}
                      endContent={
                        <Button
                          label="Retry"
                          variant="ghost"
                          onClick={() => void detailQuery.refetch()}
                        />
                      }
                    />
                  ) : null}

                  {detailQuery.isPending ? (
                    <div {...stylex.props(styles.loadingState)}>
                      <Spinner size="lg" label="Loading run logs…" />
                    </div>
                  ) : selectedRun === undefined ? null : (
                    <>
                      <div {...stylex.props(styles.deployLogHeader)}>
                        <p {...stylex.props(styles.hint)}>
                          {isSelectedRunning
                            ? "Live updates every 2 seconds while this run is in progress."
                            : "This run has finished. The full log is stored on the controller."}
                        </p>
                        <Text type="supporting" color="secondary">
                          {selectedRun.logs === ""
                            ? "No log output"
                            : `${selectedRun.logs.length.toLocaleString()} characters`}
                        </Text>
                      </div>
                      <pre
                        className="deploy-log-viewer"
                        tabIndex={0}
                        aria-label={`Full logs for run ${selectedRun.runId}`}
                        aria-busy={isSelectedRunning && detailQuery.isFetching}
                      >
                        {selectedRun.logs === "" ? "No log output yet.\n" : selectedRun.logs}
                      </pre>
                    </>
                  )}
                </div>
              </Card>
            </section>
          )}
        </>
      )}

      {isClearScheduleOpen ? (
        <ConfirmDialog
          title="Clear the next scheduled run?"
          description={
            <span>
              Remove the persisted next scheduled run so the controller will not trigger it when
              due? Package runs can declare a new one on their next completion.
            </span>
          }
          confirmLabel="Clear scheduled run"
          pendingLabel="Clearing…"
          isPending={clearScheduleMutation.isPending}
          error={clearScheduleError}
          onConfirm={() => clearScheduleMutation.mutate()}
          onClose={() => {
            if (!clearScheduleMutation.isPending) {
              setIsClearScheduleOpen(false);
              setClearScheduleError(null);
            }
          }}
        />
      ) : null}
    </>
  );
}
