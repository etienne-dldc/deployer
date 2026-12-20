import { useId, useState } from "react";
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
import type { PublicServiceSummary } from "@dldc/deployer-api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  describeError,
  executeMutation,
  publicGraph,
  queryKeys,
  servicesListQueryOptions,
} from "../api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { LiveFeedback } from "../components/Feedback.tsx";
import { filterServices, pluralize } from "../format.ts";
import { styles } from "../ui.ts";

export function ServicesPage() {
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [pendingRemoval, setPendingRemoval] = useState<PublicServiceSummary | null>(null);
  const [removalError, setRemovalError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const servicesQuery = useQuery(servicesListQueryOptions);
  const removeService = useMutation({
    mutationFn: (name: string) => executeMutation(publicGraph.services.remove(name)),
    onSuccess: async (_result, name) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.services });
      setPendingRemoval(null);
      setRemovalError(null);
      setFeedback(`Removed service ${name}.`);
    },
  });

  const services = servicesQuery.data ?? [];
  const filtered = filterServices(services, query);
  const serviceCountLabel =
    services.length === 0
      ? "No services"
      : filtered.length === services.length
        ? pluralize(services.length, "service")
        : `${String(filtered.length)} of ${pluralize(services.length, "service")}`;

  function openRemoval(service: PublicServiceSummary) {
    setRemovalError(null);
    setPendingRemoval(service);
  }

  async function confirmRemoval() {
    if (pendingRemoval === null) return;
    setRemovalError(null);
    try {
      await removeService.mutateAsync(pendingRemoval.name);
    } catch (error) {
      setRemovalError(describeError(error));
    }
  }

  return (
    <>
      <div {...stylex.props(styles.pageHeader)}>
        <div {...stylex.props(styles.pageHeadingGroup)}>
          <Heading level={1}>Services</Heading>
          <Text as="p" color="secondary">
            Live Docker Swarm services known to the controller. Services marked for deletion were
            flagged by the last deploy and are removed only when you confirm.
          </Text>
        </div>
        <Button
          label="Refresh"
          variant="secondary"
          isLoading={servicesQuery.isFetching}
          onClick={() => void servicesQuery.refetch()}
        />
      </div>

      <LiveFeedback message={feedback} />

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

      <div {...stylex.props(styles.toolbar)}>
        <search {...stylex.props(styles.search)}>
          <label htmlFor={searchId} {...stylex.props(styles.label)}>
            Filter services
          </label>
          <input
            id={searchId}
            name="service-filter"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Name, image, replicas or status"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="search"
            {...stylex.props(styles.input)}
          />
        </search>
        <Text type="supporting" color="secondary">
          {serviceCountLabel}
        </Text>
      </div>

      {servicesQuery.isPending ? (
        <Card>
          <div {...stylex.props(styles.loadingState)}>
            <Spinner size="lg" label="Loading services…" />
          </div>
        </Card>
      ) : servicesQuery.data === undefined ? null : services.length === 0 ? (
        <Card>
          <EmptyState
            headingLevel={2}
            title="No services"
            description="The controller reports no Swarm services yet. Deploy a package to create some."
          />
        </Card>
      ) : filtered.length === 0 ? (
        <Card>
          <EmptyState
            headingLevel={2}
            title="No matching services"
            description={`No services match “${query.trim()}”.`}
            actions={
              <Button label="Clear filter" variant="secondary" onClick={() => setQuery("")} />
            }
          />
        </Card>
      ) : (
        <div
          className="services-table-wrapper"
          role="region"
          aria-labelledby="services-table-caption"
          tabIndex={0}
        >
          <table className="services-table">
            <caption id="services-table-caption">Live Swarm services ({serviceCountLabel})</caption>
            <thead>
              <tr>
                <th scope="col">Service</th>
                <th scope="col">Image</th>
                <th scope="col">Replicas</th>
                <th scope="col">Status</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((service) => (
                <tr key={service.name}>
                  <th scope="row">{service.name}</th>
                  <td data-label="Image" className="image-cell">
                    <code title={service.image}>{service.image}</code>
                  </td>
                  <td data-label="Replicas" className="replicas-cell">
                    {service.replicas}
                  </td>
                  <td data-label="Status">
                    {service.toDelete ? (
                      <Badge
                        variant="warning"
                        icon={<span aria-hidden="true">!</span>}
                        label="Marked for deletion"
                      />
                    ) : (
                      <Badge
                        variant="success"
                        icon={<span aria-hidden="true">✓</span>}
                        label="Active"
                      />
                    )}
                  </td>
                  <td data-label="Actions">
                    <Button
                      label="Delete service"
                      variant="destructive"
                      size="sm"
                      onClick={() => openRemoval(service)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pendingRemoval === null ? null : (
        <ConfirmDialog
          title="Delete service?"
          description={
            <span>
              Delete <strong>{pendingRemoval.name}</strong> from Docker Swarm? This also clears its
              obsolete mark and removes controller-owned files. This action cannot be undone.
            </span>
          }
          confirmLabel="Delete service"
          pendingLabel="Deleting…"
          tone="destructive"
          isPending={removeService.isPending}
          error={removalError}
          onConfirm={() => void confirmRemoval()}
          onClose={() => {
            if (!removeService.isPending) {
              setPendingRemoval(null);
              setRemovalError(null);
            }
          }}
        />
      )}
    </>
  );
}
