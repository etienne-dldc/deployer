import type { PublicDeployRunSummary } from "@dldc/deployer-api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { formatRunExactTimestamp } from "../format.ts";

vi.mock("@tanstack/react-router", async () => {
  const { createElement: h } = await import("react");
  return {
    Link: ({
      to,
      children,
      className,
      onClick,
    }: {
      to: string;
      children?: unknown;
      className?: string;
      onClick?: () => void;
    }) => h("a", { href: to, className, onClick }, children as never),
    Outlet: () => null,
    useRouterState: <T>({
      select,
    }: {
      select: (state: { location: { pathname: string } }) => T;
    }): T => select({ location: { pathname: "/deploys" } }),
  };
});

vi.mock("../ui.ts", () => ({
  styles: new Proxy({}, { get: () => ({}) }),
}));

const { DeploysPage } = await import("./DeploysPage.tsx");

const startedAt = "2026-03-10T15:25:00.000Z";
const runs: PublicDeployRunSummary[] = [
  {
    runId: "run-1",
    kind: "apply",
    status: "success",
    commit: "abcdef1234567890",
    startedAt,
    finishedAt: "2026-03-10T15:26:00.000Z",
    nextRun: null,
  },
];

function renderDeploys(now: string): string {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  try {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["deploys"], runs);
    client.setQueryData(["schedule"], { nextRun: null });
    return renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(DeploysPage)),
    );
  } finally {
    vi.useRealTimers();
  }
}

describe("DeploysPage run timestamps", () => {
  it("shows relative time in the run list and the exact timestamp on hover", () => {
    const markup = renderDeploys("2026-03-10T15:30:00.000Z");
    const exact = formatRunExactTimestamp(startedAt);

    expect(markup).toContain("5 minutes ago");
    expect(markup).toContain(`dateTime="${startedAt}"`);
    expect(markup).toContain(`title="${exact}"`);
    expect(markup).toContain(`(${exact})`);
    expect(markup).toContain("Today");
  });
});
