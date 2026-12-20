import { useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { Banner, Button, Card, Heading, Text } from "@astryxdesign/core";
import type { PublicServiceSummary } from "@dldc/deployer-api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  describeError,
  executeMutation,
  publicGraph,
  queryKeys,
  secretsViewQueryOptions,
  servicesListQueryOptions,
} from "../api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { LiveFeedback } from "../components/Feedback.tsx";
import { describeRedeployResult, pluralize, summarizeSecrets } from "../format.ts";
import { styles } from "../ui.ts";

const linkClass = stylex.props(styles.link).className;

export function OverviewPage() {
  const queryClient = useQueryClient();
  const [feedback, setFeedback] = useState<string | null>(null);
  const [isRedeployOpen, setIsRedeployOpen] = useState(false);
  const [redeployError, setRedeployError] = useState<string | null>(null);

  const servicesQuery = useQuery(servicesListQueryOptions);
  const secretsQuery = useQuery(secretsViewQueryOptions);

  async function refreshAfterRedeploy() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.services }),
      queryClient.invalidateQueries({ queryKey: queryKeys.secrets }),
      queryClient.invalidateQueries({ queryKey: queryKeys.deploys }),
    ]);
  }

  const redeployMutation = useMutation({
    mutationFn: async () => {
      const result = await executeMutation(publicGraph.redeploy.last());
      if (result.status === "failed") {
        throw new Error(describeRedeployResult(result));
      }
      return result;
    },
    onSuccess: async (result) => {
      await refreshAfterRedeploy();
      setIsRedeployOpen(false);
      setRedeployError(null);
      setFeedback(describeRedeployResult(result));
    },
    onError: async (error) => {
      await refreshAfterRedeploy();
      setRedeployError(describeError(error));
    },
  });

  const services = servicesQuery.data;
  const secretsView = secretsQuery.data;
  const servicesSummary = services === undefined ? null : summarizeServices(services);
  const secretsSummary = secretsView === undefined ? null : summarizeSecrets(secretsView);
  const isRefreshing = servicesQuery.isFetching || secretsQuery.isFetching;

  function refresh() {
    void servicesQuery.refetch();
    void secretsQuery.refetch();
  }

  function openRedeploy() {
    setFeedback(null);
    setRedeployError(null);
    setIsRedeployOpen(true);
  }

  async function confirmRedeploy() {
    setFeedback(null);
    setRedeployError(null);
    try {
      await redeployMutation.mutateAsync();
    } catch {
      // `onError` displays the failure in the confirmation dialog.
    }
  }

  return (
    <>
      <div {...stylex.props(styles.pageHeader)}>
        <div {...stylex.props(styles.pageHeadingGroup)}>
          <Heading level={1}>Overview</Heading>
          <Text as="p" color="secondary">
            A quick view of live Swarm services and declared secrets. Use the navigation to inspect
            or change either area.
          </Text>
        </div>
        <div {...stylex.props(styles.inlineActions)}>
          <Button label="Refresh" variant="secondary" isLoading={isRefreshing} onClick={refresh} />
          <Button label="Redeploy last package" variant="primary" onClick={openRedeploy} />
        </div>
      </div>

      <LiveFeedback message={feedback} />

      <div {...stylex.props(styles.cardGrid)}>
        <Card>
          <div {...stylex.props(styles.summaryCard)} aria-busy={servicesQuery.isPending}>
            <h2 {...stylex.props(styles.summaryLabel)}>Services</h2>
            <p {...stylex.props(styles.summaryValue)}>
              {servicesSummary === null ? "—" : String(servicesSummary.total)}
            </p>
            <p {...stylex.props(styles.summaryHint)}>
              {servicesQuery.isPending
                ? "Loading services…"
                : servicesQuery.isError
                  ? "Services could not be loaded."
                  : servicesSummary !== null && servicesSummary.toDelete > 0
                    ? `${pluralize(servicesSummary.toDelete, "service")} marked for deletion`
                    : "No services marked for deletion"}
            </p>
          </div>
        </Card>

        <Card>
          <div {...stylex.props(styles.summaryCard)} aria-busy={servicesQuery.isPending}>
            <h2 {...stylex.props(styles.summaryLabel)}>Delete marked</h2>
            <p {...stylex.props(styles.summaryValue)}>
              {servicesSummary === null ? "—" : String(servicesSummary.toDelete)}
            </p>
            <p {...stylex.props(styles.summaryHint)}>
              Services explicitly flagged by the last deploy for review.
            </p>
          </div>
        </Card>

        <Card>
          <div {...stylex.props(styles.summaryCard)} aria-busy={secretsQuery.isPending}>
            <h2 {...stylex.props(styles.summaryLabel)}>Missing required secrets</h2>
            <p {...stylex.props(styles.summaryValue)}>
              {secretsSummary === null ? "—" : String(secretsSummary.requiredMissing)}
            </p>
            <p {...stylex.props(styles.summaryHint)}>
              {secretsQuery.isPending
                ? "Loading secrets…"
                : secretsQuery.isError
                  ? "Secrets could not be loaded."
                  : secretsSummary !== null && secretsSummary.requiredMissing > 0
                    ? "Deploys requiring these values will fail until they are set."
                    : "All required declared secrets are resolved"}
            </p>
          </div>
        </Card>

        <Card>
          <div {...stylex.props(styles.summaryCard)} aria-busy={secretsQuery.isPending}>
            <h2 {...stylex.props(styles.summaryLabel)}>Declared variables</h2>
            <p {...stylex.props(styles.summaryValue)}>
              {secretsSummary === null ? "—" : String(secretsSummary.variables)}
            </p>
            <p {...stylex.props(styles.summaryHint)}>
              {secretsSummary === null
                ? "Loading declarations…"
                : `${pluralize(secretsSummary.groups, "group")} · ${pluralize(
                    secretsSummary.undeclared,
                    "undeclared value",
                  )}`}
            </p>
          </div>
        </Card>
      </div>

      <div {...stylex.props(styles.alertStack)}>
        {servicesQuery.isError ? (
          <Banner
            status="error"
            role="alert"
            title="Could not load services"
            description={describeError(servicesQuery.error)}
            endContent={
              <Button label="Retry" variant="ghost" onClick={() => void servicesQuery.refetch()} />
            }
          />
        ) : null}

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

        {secretsView !== undefined && secretsView.missing.length > 0 ? (
          <Banner
            status="error"
            title={`${pluralize(secretsView.missing.length, "required secret")} missing`}
            description={`Unresolved: ${secretsView.missing.join(", ")}`}
            endContent={
              <Link to="/secrets" className={linkClass}>
                Review secrets
              </Link>
            }
          />
        ) : null}

        {services !== undefined && servicesSummary !== null && servicesSummary.toDelete > 0 ? (
          <Banner
            status="warning"
            title={`${pluralize(servicesSummary.toDelete, "service")} marked for deletion`}
            description={`Flagged: ${servicesSummary.toDeleteNames.join(", ")}`}
            endContent={
              <Link to="/services" className={linkClass}>
                Review services
              </Link>
            }
          />
        ) : null}

        {secretsView !== undefined && secretsView.undeclared.length > 0 ? (
          <Banner
            status="info"
            title={pluralize(secretsView.undeclared.length, "undeclared stored value")}
            description={`${secretsView.undeclared.join(
              ", ",
            )} — preserved in storage but never injected into services until declared again.`}
            endContent={
              <Link to="/secrets" className={linkClass}>
                Review secrets
              </Link>
            }
          />
        ) : null}

        {servicesQuery.isSuccess &&
        secretsQuery.isSuccess &&
        secretsView !== undefined &&
        secretsView.missing.length === 0 &&
        servicesSummary !== null &&
        servicesSummary.toDelete === 0 &&
        secretsView.undeclared.length === 0 ? (
          <Card variant="muted">
            <Text as="p" color="secondary">
              Everything looks clear: no services are marked for deletion and no required secrets
              are missing.
            </Text>
          </Card>
        ) : null}
      </div>

      {isRedeployOpen ? (
        <ConfirmDialog
          title="Redeploy last package?"
          description={
            <span>
              Re-apply the last stored package? This runs the same redeploy as the CLI and may roll
              or update live Swarm services. It can take up to the controller run timeout.
            </span>
          }
          confirmLabel="Redeploy last package"
          pendingLabel="Redeploying…"
          isPending={redeployMutation.isPending}
          error={redeployError}
          onConfirm={() => void confirmRedeploy()}
          onClose={() => {
            if (!redeployMutation.isPending) {
              setIsRedeployOpen(false);
              setRedeployError(null);
            }
          }}
        />
      ) : null}
    </>
  );
}

function summarizeServices(services: readonly PublicServiceSummary[]) {
  const toDeleteNames = services
    .filter((service) => service.toDelete)
    .map((service) => service.name);
  return { total: services.length, toDelete: toDeleteNames.length, toDeleteNames };
}
