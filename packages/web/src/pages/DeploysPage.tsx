import { useEffect, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import type { PublicDeployRunSummary } from "@dldc/deployer-api";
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
import { Link } from "@tanstack/react-router";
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
  deployRunStatusLabel,
  formatRunDayLabel,
  formatRunDuration,
  formatRunExactTimestamp,
  formatRunRelativeTime,
  formatRunTimestamp,
  pluralize,
  runDayKey,
  shortCommit,
  summarizeNextRun,
} from "../format.ts";
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from "../useMediaQuery.ts";
import { styles } from "../ui.ts";

const POLL_INTERVAL_MS = 2_000;
const RELATIVE_TIME_REFRESH_MS = 30_000;

function useRelativeTimeNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const intervalId = window.setInterval(() => {
      setNow(new Date());
    }, RELATIVE_TIME_REFRESH_MS);
    return () => {
      window.clearInterval(intervalId);
    };
  }, []);
  return now;
}

interface RunDayGroup {
  key: string;
  label: string;
  runs: PublicDeployRunSummary[];
}

function groupRunsByDay(runs: readonly PublicDeployRunSummary[], now: Date): RunDayGroup[] {
  const groups: RunDayGroup[] = [];
  for (const run of runs) {
    const key = runDayKey(run.startedAt);
    const current = groups[groups.length - 1];
    if (current !== undefined && current.key === key) {
      current.runs.push(run);
      continue;
    }
    groups.push({
      key,
      label: formatRunDayLabel(run.startedAt, now),
      runs: [run],
    });
  }
  return groups;
}

function RunStatusMark({ status }: { status: PublicDeployRunSummary["status"] }) {
  return (
    <span
      {...stylex.props(
        styles.runStatusMark,
        status === "success"
          ? styles.runStatusSuccess
          : status === "failed"
            ? styles.runStatusFailed
            : styles.runStatusRunning,
      )}
    >
      {status === "running" ? (
        <span
          aria-hidden="true"
          className="deploy-run-pulse"
          {...stylex.props(styles.runPulseDot)}
        />
      ) : (
        <span aria-hidden="true">{status === "success" ? "✓" : "✕"}</span>
      )}
      <span {...stylex.props(styles.srOnly)}>{deployRunStatusLabel(status)}</span>
    </span>
  );
}

function LivePill() {
  return (
    <span {...stylex.props(styles.livePill)}>
      <span aria-hidden="true" className="deploy-run-pulse" {...stylex.props(styles.livePillDot)} />
      Live · 2s
    </span>
  );
}

export function DeploysPage({ runId: routeRunId }: { runId?: string } = {}) {
  const queryClient = useQueryClient();
  const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
  const now = useRelativeTimeNow();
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
  const nextRunSummary = nextRun === null ? "" : summarizeNextRun(nextRun);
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
  const runningCount = runs.filter((run) => run.status === "running").length;
  const defaultSelectedRunId =
    runs.find((run) => run.status === "running")?.runId ?? runs[0]?.runId ?? null;
  const selectedRunId = routeRunId ?? (isDesktop ? defaultSelectedRunId : null);
  const selectedSummary =
    selectedRunId === null ? null : (runs.find((run) => run.runId === selectedRunId) ?? null);

  const detailQuery = useQuery({
    ...deployRunQueryOptions(selectedRunId ?? ""),
    enabled: selectedRunId !== null,
    refetchInterval: (query) =>
      query.state.data?.status === "running" || hasRunning ? POLL_INTERVAL_MS : false,
  });
  const selectedRun = detailQuery.data;
  const detailSummary = selectedRun ?? selectedSummary;
  const isDetailRunning =
    detailSummary?.status === "running" || selectedSummary?.status === "running";
  const isPolling = hasRunning || selectedRun?.status === "running";
  const isMobileDetail = routeRunId !== undefined && !isDesktop;

  function refresh() {
    void deploysQuery.refetch();
    void scheduleQuery.refetch();
    if (selectedRunId !== null) {
      void detailQuery.refetch();
    }
  }

  function renderRunListPanel() {
    const groups = groupRunsByDay(runs, now);
    return (
      <section
        aria-labelledby="deploy-runs-title"
        {...stylex.props(styles.deployPanel, styles.deployListPanel)}
      >
        <div {...stylex.props(styles.runListHeader)}>
          <h2 id="deploy-runs-title" {...stylex.props(styles.panelTitle)}>
            Runs
          </h2>
          <p {...stylex.props(styles.runListSummary)}>
            {pluralize(runs.length, "run")}
            {runningCount > 0 ? ` · ${String(runningCount)} running` : ""}
          </p>
        </div>
        <div {...stylex.props(styles.runListScroll)}>
          {groups.map((group, groupIndex) => {
            const headingId = `deploy-run-day-${String(groupIndex)}`;
            return (
              <section
                key={group.key}
                aria-labelledby={headingId}
                {...stylex.props(styles.runDayGroup)}
              >
                <h3 id={headingId} {...stylex.props(styles.runDayHeading)}>
                  {group.label}
                </h3>
                <ul {...stylex.props(styles.runList)}>
                  {group.runs.map((run) => {
                    const isSelected = run.runId === selectedRunId;
                    const isRunning = run.status === "running";
                    const duration = formatRunDuration(run.startedAt, run.finishedAt);
                    const exactTimestamp = formatRunExactTimestamp(run.startedAt);
                    return (
                      <li key={run.runId}>
                        <Link
                          to="/deploys/$runId"
                          params={{ runId: run.runId }}
                          aria-current={isSelected ? "true" : undefined}
                          {...stylex.props(
                            styles.runRow,
                            isRunning && styles.runRowRunning,
                            isSelected && styles.runRowSelected,
                          )}
                        >
                          <RunStatusMark status={run.status} />
                          <span {...stylex.props(styles.runRowMain)}>
                            <span {...stylex.props(styles.runRowTitle)}>
                              <span>{deployRunKindLabel(run.kind)}</span>
                              <code
                                title={run.commit ?? undefined}
                                {...stylex.props(styles.runRowCommit)}
                              >
                                {shortCommit(run.commit)}
                              </code>
                            </span>
                            <span {...stylex.props(styles.runRowSub)}>
                              <time dateTime={run.startedAt} title={exactTimestamp}>
                                {formatRunRelativeTime(run.startedAt, now)}
                                <span {...stylex.props(styles.srOnly)}>
                                  {` (${exactTimestamp})`}
                                </span>
                              </time>
                              {duration !== null ? (
                                <span>· {duration}</span>
                              ) : isRunning ? (
                                <span>· in progress</span>
                              ) : null}
                            </span>
                          </span>
                          <span aria-hidden="true" {...stylex.props(styles.runChevron)}>
                            ›
                          </span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      </section>
    );
  }

  function renderRunListWithState() {
    if (deploysQuery.isPending) {
      return (
        <section
          aria-labelledby="deploy-runs-title"
          {...stylex.props(styles.deployPanel, styles.deployListPanel)}
        >
          <div {...stylex.props(styles.runListHeader)}>
            <h2 id="deploy-runs-title" {...stylex.props(styles.panelTitle)}>
              Runs
            </h2>
          </div>
          <div {...stylex.props(styles.loadingState)}>
            <Spinner size="lg" label="Loading deploy runs…" />
          </div>
        </section>
      );
    }
    if (deploysQuery.data === undefined) {
      return (
        <section
          aria-labelledby="deploy-runs-title"
          {...stylex.props(styles.deployPanel, styles.deployListPanel)}
        >
          <div {...stylex.props(styles.runListHeader)}>
            <h2 id="deploy-runs-title" {...stylex.props(styles.panelTitle)}>
              Runs
            </h2>
          </div>
          <div {...stylex.props(styles.loadingState)}>
            <Text as="p" color="secondary">
              Run list unavailable.
            </Text>
          </div>
        </section>
      );
    }
    if (runs.length === 0) {
      return (
        <section
          aria-labelledby="deploy-runs-title"
          {...stylex.props(styles.deployPanel, styles.deployListPanel)}
        >
          <div {...stylex.props(styles.runListHeader)}>
            <h2 id="deploy-runs-title" {...stylex.props(styles.panelTitle)}>
              Runs
            </h2>
          </div>
          <div {...stylex.props(styles.loadingState)}>
            <Text as="p" color="secondary">
              No deploy runs yet.
            </Text>
          </div>
        </section>
      );
    }
    return renderRunListPanel();
  }

  function renderDetailPanel() {
    const backNav = (
      <div {...stylex.props(styles.mobileDetailNav)}>
        <Link to="/deploys" {...stylex.props(styles.backLink)}>
          <span aria-hidden="true">←</span> Runs
        </Link>
        {isDetailRunning ? <LivePill /> : null}
      </div>
    );

    if (detailSummary === null) {
      return (
        <section
          aria-labelledby="deploy-detail-title"
          {...stylex.props(styles.deployPanel, styles.deployDetailPanel)}
        >
          <h2 id="deploy-detail-title" {...stylex.props(styles.srOnly)}>
            Run logs
          </h2>
          <div {...stylex.props(styles.deployDetailHeader)}>
            {backNav}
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
            ) : detailQuery.isPending ? (
              <div {...stylex.props(styles.loadingState)}>
                <Spinner size="lg" label="Loading run logs…" />
              </div>
            ) : (
              <Text as="p" color="secondary">
                No details are available for this run.
              </Text>
            )}
          </div>
        </section>
      );
    }

    return (
      <section
        aria-labelledby="deploy-detail-title"
        {...stylex.props(styles.deployPanel, styles.deployDetailPanel)}
      >
        <h2 id="deploy-detail-title" {...stylex.props(styles.srOnly)}>
          Run logs
        </h2>
        <div {...stylex.props(styles.deployDetailHeader)}>
          {backNav}
          <div {...stylex.props(styles.detailTopRow)}>
            <div {...stylex.props(styles.badgeGroup)}>
              <DeployRunStatusBadge status={detailSummary.status} />
              <Badge variant="neutral" label={deployRunKindLabel(detailSummary.kind)} />
              <Badge variant="neutral" label={<code>{shortCommit(detailSummary.commit)}</code>} />
            </div>
            <span {...stylex.props(styles.desktopLive)}>
              {isDetailRunning ? <LivePill /> : null}
            </span>
          </div>

          <dl {...stylex.props(styles.deployMetaGrid)}>
            <div {...stylex.props(styles.deployMetaItem)}>
              <dt {...stylex.props(styles.deployMetaLabel)}>Run id</dt>
              <dd {...stylex.props(styles.deployMetaValue)}>
                <code>{detailSummary.runId}</code>
              </dd>
            </div>
            <div {...stylex.props(styles.deployMetaItem)}>
              <dt {...stylex.props(styles.deployMetaLabel)}>Commit</dt>
              <dd {...stylex.props(styles.deployMetaValue)}>
                {detailSummary.commit === null ? (
                  "—"
                ) : (
                  <code title={detailSummary.commit}>{detailSummary.commit}</code>
                )}
              </dd>
            </div>
            <div {...stylex.props(styles.deployMetaItem)}>
              <dt {...stylex.props(styles.deployMetaLabel)}>Started</dt>
              <dd {...stylex.props(styles.deployMetaValue)}>
                <time dateTime={detailSummary.startedAt}>
                  {formatRunTimestamp(detailSummary.startedAt)}
                </time>
              </dd>
            </div>
            <div {...stylex.props(styles.deployMetaItem)}>
              <dt {...stylex.props(styles.deployMetaLabel)}>Finished</dt>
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
              <dt {...stylex.props(styles.deployMetaLabel)}>Next run</dt>
              <dd {...stylex.props(styles.deployMetaValue)}>
                {detailSummary.nextRun === null ? (
                  "—"
                ) : (
                  <span {...stylex.props(styles.deployMetaValueStack)}>
                    <time dateTime={detailSummary.nextRun.at}>
                      {formatRunTimestamp(detailSummary.nextRun.at)}
                    </time>
                    {summarizeNextRun(detailSummary.nextRun) === "" ? null : (
                      <span>{summarizeNextRun(detailSummary.nextRun)}</span>
                    )}
                  </span>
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
                <Button label="Retry" variant="ghost" onClick={() => void detailQuery.refetch()} />
              }
            />
          ) : null}
        </div>

        <div {...stylex.props(styles.deployLogSection)}>
          {detailQuery.isPending ? (
            <div {...stylex.props(styles.loadingState)}>
              <Spinner size="lg" label="Loading run logs…" />
            </div>
          ) : selectedRun === undefined ? (
            detailQuery.isError ? null : (
              <Text as="p" color="secondary">
                No run logs are available.
              </Text>
            )
          ) : (
            <>
              <div {...stylex.props(styles.deployLogHeader)}>
                <p {...stylex.props(styles.deployLogCaption)}>
                  {isDetailRunning
                    ? "Live · full persisted log updating every 2 seconds · logs may contain sensitive deployment output."
                    : "Full persisted log · logs may contain sensitive deployment output."}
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
                aria-busy={isDetailRunning && detailQuery.isFetching}
              >
                {selectedRun.logs === "" ? "No log output yet.\n" : selectedRun.logs}
              </pre>
            </>
          )}
        </div>
      </section>
    );
  }

  const loadingCard = (
    <Card>
      <div {...stylex.props(styles.loadingState)}>
        <Spinner size="lg" label="Loading deploy runs…" />
      </div>
    </Card>
  );
  const emptyCard = (
    <Card>
      <EmptyState
        headingLevel={2}
        title="No deploy runs yet"
        description="Apply a package or redeploy the last one; completed and active runs will appear here with their logs."
      />
    </Card>
  );

  function renderListContent() {
    if (deploysQuery.isPending) return loadingCard;
    if (deploysQuery.data === undefined) return null;
    if (runs.length === 0) return emptyCard;
    return renderRunListPanel();
  }

  function renderDesktopContent() {
    if (routeRunId === undefined) {
      if (deploysQuery.isPending) return loadingCard;
      if (deploysQuery.data === undefined) return null;
      if (runs.length === 0) return emptyCard;
    }
    return (
      <div {...stylex.props(styles.deploySplit)}>
        {renderRunListWithState()}
        {renderDetailPanel()}
      </div>
    );
  }

  return (
    <>
      <div
        {...stylex.props(styles.deploysPage, routeRunId !== undefined && styles.deploysPageDetail)}
      >
        <div {...stylex.props(styles.pageHeader, routeRunId !== undefined && styles.hideOnMobile)}>
          <div {...stylex.props(styles.pageHeadingGroup)}>
            <Heading level={1}>Deploys</Heading>
            <Text as="p" color="secondary">
              Persisted apply and redeploy runs with live logs. Logs may contain sensitive
              deployment output.
            </Text>
          </div>
          <Button
            label="Refresh"
            variant="secondary"
            isLoading={deploysQuery.isFetching && !isPolling}
            onClick={refresh}
          />
        </div>

        <div {...stylex.props(styles.alertStack, routeRunId !== undefined && styles.hideOnMobile)}>
          <LiveFeedback message={feedback} />
        </div>

        {scheduleQuery.isError ? (
          <div
            {...stylex.props(styles.alertStack, routeRunId !== undefined && styles.hideOnMobile)}
          >
            <Banner
              status="error"
              role="alert"
              title="Could not load the next scheduled run"
              description={describeError(scheduleQuery.error)}
              endContent={
                <Button
                  label="Retry"
                  variant="ghost"
                  onClick={() => void scheduleQuery.refetch()}
                />
              }
            />
          </div>
        ) : null}

        <div
          role="region"
          aria-label="Next scheduled run"
          {...stylex.props(styles.scheduleStrip, routeRunId !== undefined && styles.hideOnMobile)}
        >
          <span aria-hidden="true" {...stylex.props(styles.scheduleIcon)}>
            <svg
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="5" width="18" height="16" rx="2" />
              <path d="M16 3v4M8 3v4M3 10h18" />
              <path d="M12 14v2l1.5 1" />
            </svg>
          </span>
          <div {...stylex.props(styles.scheduleStripMain)}>
            <span {...stylex.props(styles.scheduleStripLabel)}>Next scheduled run</span>
            {scheduleQuery.isPending ? (
              <span {...stylex.props(styles.scheduleStripMeta)}>Loading schedule…</span>
            ) : nextRun === null ? (
              <span {...stylex.props(styles.scheduleStripMeta)}>
                No next scheduled run is declared.
              </span>
            ) : (
              <>
                <time dateTime={nextRun.at} {...stylex.props(styles.scheduleStripValue)}>
                  {formatRunTimestamp(nextRun.at)}
                </time>
                {nextRunSummary === "" ? null : (
                  <span {...stylex.props(styles.scheduleStripMeta)}>{nextRunSummary}</span>
                )}
              </>
            )}
          </div>
          {nextRun === null ? null : (
            <div {...stylex.props(styles.scheduleStripAction)}>
              <Button
                label="Clear scheduled run"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setClearScheduleError(null);
                  setIsClearScheduleOpen(true);
                }}
              >
                Clear
              </Button>
            </div>
          )}
        </div>

        {deploysQuery.isError ? (
          <div
            {...stylex.props(styles.alertStack, routeRunId !== undefined && styles.hideOnMobile)}
          >
            <Banner
              status="error"
              role="alert"
              title="Could not load deploy runs"
              description={describeError(deploysQuery.error)}
              endContent={
                <Button label="Retry" variant="ghost" onClick={() => void deploysQuery.refetch()} />
              }
            />
          </div>
        ) : null}

        {isDesktop
          ? renderDesktopContent()
          : isMobileDetail
            ? renderDetailPanel()
            : renderListContent()}
      </div>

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
