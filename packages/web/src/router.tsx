import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { AppShell } from "./components/AppShell.tsx";
import { BackupsPage } from "./pages/BackupsPage.tsx";
import { DeploysPage } from "./pages/DeploysPage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { OverviewPage } from "./pages/OverviewPage.tsx";
import { SecretsPage } from "./pages/SecretsPage.tsx";
import { ServicesPage } from "./pages/ServicesPage.tsx";
import { StoragePage } from "./pages/StoragePage.tsx";

const rootRoute = createRootRoute({
  component: AppShell,
  notFoundComponent: NotFoundPage,
});

const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: OverviewPage,
});

const deploysRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/deploys",
  component: DeploysPage,
});

const deployDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/deploys/$runId",
  component: DeployDetailPage,
});

function DeployDetailPage() {
  const { runId } = deployDetailRoute.useParams();
  return <DeploysPage runId={runId} />;
}

const servicesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/services",
  component: ServicesPage,
});

const storageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/storage",
  component: StoragePage,
});

const secretsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/secrets",
  component: SecretsPage,
});

const backupsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/backups",
  component: BackupsPage,
});

const routeTree = rootRoute.addChildren([
  overviewRoute,
  deploysRoute,
  deployDetailRoute,
  servicesRoute,
  storageRoute,
  secretsRoute,
  backupsRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
