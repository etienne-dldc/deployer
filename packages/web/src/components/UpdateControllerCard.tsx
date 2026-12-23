import { useEffect, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { Banner, Button, Card } from "@astryxdesign/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ApiError,
  describeError,
  executeMutation,
  publicGraph,
  queryKeys,
  updatesStatusQueryOptions,
} from "../api.ts";
import { styles } from "../ui.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

const UPDATE_POLL_INTERVAL_MS = 1_500;
const IDLE_POLL_INTERVAL_MS = 60_000;
// After a dropped start response, leave the controller a grace period to
// restart before concluding from a fresh `idle` status that nothing started.
const RESTART_GRACE_MS = 5_000;

export function UpdateControllerCard() {
  const queryClient = useQueryClient();
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [pendingRestartSince, setPendingRestartSince] = useState<number | null>(null);
  const pendingRestart = pendingRestartSince !== null;

  const statusQuery = useQuery({
    ...updatesStatusQueryOptions,
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      if (state === "updating" || pendingRestart || query.state.status === "error") {
        return UPDATE_POLL_INTERVAL_MS;
      }
      return IDLE_POLL_INTERVAL_MS;
    },
  });

  const status = statusQuery.data;

  useEffect(() => {
    if (pendingRestartSince === null) return;
    if (status?.state === "succeeded" || status?.state === "failed") {
      setPendingRestartSince(null);
      return;
    }
    if (
      status?.state === "idle" &&
      statusQuery.dataUpdatedAt > pendingRestartSince &&
      Date.now() - pendingRestartSince >= RESTART_GRACE_MS
    ) {
      setPendingRestartSince(null);
      setUpdateError("The update did not start. Refresh and try again.");
    }
  }, [status?.state, statusQuery.dataUpdatedAt, pendingRestartSince]);

  const startMutation = useMutation({
    mutationFn: () => executeMutation(publicGraph.updates.start()),
    onSuccess: (nextStatus) => {
      setIsConfirmOpen(false);
      setUpdateError(null);
      setPendingRestartSince(nextStatus.state === "updating" ? Date.now() : null);
      queryClient.setQueryData(queryKeys.updates, nextStatus);
      void queryClient.invalidateQueries({ queryKey: queryKeys.updates });
    },
    onError: async (error) => {
      const message = describeError(error);
      setUpdateError(message);
      // The request can fail with a connection drop if the old controller is
      // stopped before the response is delivered. Check the persisted state
      // before assuming the update failed.
      try {
        const current = await queryClient.fetchQuery(updatesStatusQueryOptions);
        queryClient.setQueryData(queryKeys.updates, current);
        if (current.state === "updating") {
          setIsConfirmOpen(false);
          setUpdateError(null);
          setPendingRestartSince(Date.now());
          return;
        }
        if (current.state === "succeeded" || current.state === "failed") {
          setIsConfirmOpen(false);
          setUpdateError(null);
          setPendingRestartSince(null);
          return;
        }
      } catch {
        if (error instanceof ApiError && error.status === null) {
          setIsConfirmOpen(false);
          setUpdateError(null);
          setPendingRestartSince(Date.now());
          return;
        }
      }
    },
  });

  const isUpdating = status?.state === "updating" || pendingRestart;
  const canUpdate =
    status !== undefined &&
    status.enabled &&
    status.updateAvailable &&
    status.latestVersion !== null &&
    !isUpdating;

  async function confirmUpdate() {
    setUpdateError(null);
    try {
      await startMutation.mutateAsync();
    } catch {
      // onError shows the failure in the confirmation dialog.
    }
  }

  return (
    <>
      <Card>
        <div {...stylex.props(styles.compactCard)}>
          <div {...stylex.props(styles.compactCardBody)}>
            <h2 {...stylex.props(styles.compactTitle)}>Controller version</h2>
            <p {...stylex.props(styles.compactText)}>
              Deployer {status === undefined ? "…" : status.currentVersion}
              {status?.latestVersion !== null &&
              status?.latestVersion !== undefined &&
              status.updateAvailable
                ? ` · ${status.latestVersion} available`
                : ""}
            </p>
            <p {...stylex.props(styles.hint)}>
              {status === undefined
                ? "Loading controller update status…"
                : !status.enabled
                  ? (status.disabledReason ?? "Self-update is unavailable.")
                  : status.updateAvailable
                    ? `A newer published release (${status.latestVersion ?? ""}) is available.`
                    : status.checkError !== null
                      ? "Update status could not be checked."
                      : "The controller is running the latest published release."}
            </p>
          </div>
          <div {...stylex.props(styles.inlineActions)}>
            {canUpdate ? (
              <Button
                label={`Update to ${status.latestVersion ?? "latest"}`}
                variant="primary"
                onClick={() => {
                  setUpdateError(null);
                  setIsConfirmOpen(true);
                }}
              />
            ) : null}
            <Button
              label="Refresh"
              variant="secondary"
              isLoading={statusQuery.isFetching && !isUpdating}
              onClick={() => void statusQuery.refetch()}
            />
          </div>
        </div>
      </Card>

      {statusQuery.isError && !isUpdating ? (
        <Banner
          status="error"
          role="alert"
          title="Could not load controller update status"
          description={describeError(statusQuery.error)}
          endContent={
            <Button label="Retry" variant="ghost" onClick={() => void statusQuery.refetch()} />
          }
        />
      ) : null}

      {status?.enabled && status.checkError !== null ? (
        <Banner
          status="warning"
          title="Could not check for updates"
          description={status.checkError}
        />
      ) : null}

      {updateError !== null && !isConfirmOpen ? (
        <Banner
          status="error"
          role="alert"
          title="Controller update did not start"
          description={updateError}
        />
      ) : null}

      {isUpdating ? (
        <Banner
          status="info"
          role="status"
          title="Updating controller…"
          description={
            statusQuery.isError
              ? "The controller is temporarily unreachable while restarting. Retrying automatically…"
              : `Pulling deployer ${status?.toVersion ?? status?.latestVersion ?? "release"} and replacing the controller container. The UI will reconnect automatically once the new controller is healthy.`
          }
        />
      ) : null}

      {status?.state === "succeeded" && !isUpdating ? (
        <Banner
          status="success"
          title={`Controller updated to ${status.toVersion ?? status.currentVersion}`}
          description={
            status.fromVersion !== null && status.fromVersion !== status.toVersion
              ? `Restarted from ${status.fromVersion} to ${status.toVersion ?? status.currentVersion}.`
              : "The controller restarted successfully and is serving the new version."
          }
        />
      ) : null}

      {status?.state === "failed" && !isUpdating ? (
        <Banner
          status="error"
          role="alert"
          title="Controller update failed"
          description={
            status.rolledBack === true
              ? `${status.error ?? "The new controller did not become healthy."} The previous controller container was restored.`
              : (status.error ?? "The controller update failed.")
          }
          endContent={
            statusQuery.isError ? undefined : (
              <Button label="Refresh" variant="ghost" onClick={() => void statusQuery.refetch()} />
            )
          }
        />
      ) : null}

      {isConfirmOpen && status?.latestVersion !== null && status?.latestVersion !== undefined ? (
        <ConfirmDialog
          title={`Update controller to ${status.latestVersion}?`}
          description={
            <span>
              The controller container will be replaced with deployer {status.latestVersion} and
              restarted briefly. This UI and the API may be unreachable for a few seconds while the
              new controller starts; the page will reconnect automatically. Deploys are blocked
              during an active update, and an update will not start while a deploy run is running.
              If the new controller does not become healthy, the previous container is restored
              automatically.
            </span>
          }
          confirmLabel={`Update to ${status.latestVersion}`}
          pendingLabel="Starting update…"
          isPending={startMutation.isPending}
          error={updateError}
          onConfirm={() => void confirmUpdate()}
          onClose={() => {
            if (!startMutation.isPending) {
              setIsConfirmOpen(false);
              setUpdateError(null);
            }
          }}
        />
      ) : null}
    </>
  );
}
