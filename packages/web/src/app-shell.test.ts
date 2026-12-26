import { readFileSync } from "node:fs";
import type { PublicEnvironment } from "@dldc/deployer-api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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
    }): T => select({ location: { pathname: "/" } }),
  };
});

vi.mock("./ui.ts", () => ({
  styles: new Proxy({}, { get: () => ({}) }),
}));

const { AppShell } = await import("./components/AppShell.tsx");

function renderShell(environment?: PublicEnvironment): string {
  const client = new QueryClient();
  if (environment !== undefined) {
    client.setQueryData(["environment"], environment);
  }
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(AppShell)),
  );
}

describe("AppShell mobile navigation", () => {
  it("starts closed on narrow viewports", () => {
    const markup = renderShell();

    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('aria-controls="app-primary-nav"');
    expect(markup).toContain('aria-label="Open navigation menu"');
    expect(markup).toContain('id="app-primary-nav"');
    expect(markup).toMatch(/<nav[^>]*\bhidden=""/);
  });

  it("keeps the hidden nav rule stronger than StyleX display rules", () => {
    const css = readFileSync(new URL("./app.css", import.meta.url), "utf8");

    expect(css).toMatch(/\.app-nav\[hidden\]\s*\{[^}]*display:\s*none\s*!important;/s);
  });

  it("renders no environment badge or stripe when unconfigured", () => {
    const markup = renderShell();

    expect(markup).not.toContain("data-environment-badge");
    expect(markup).not.toContain("data-environment-stripe");
  });

  it("renders the environment badge and colored stripe when configured", () => {
    const markup = renderShell({
      configured: true,
      name: "Prod EU",
      kind: "production",
      color: "red",
    });

    expect(markup).toContain('data-environment-badge="production"');
    expect(markup).toContain('title="Environment: Prod EU (Production)"');
    expect(markup).toContain(">Prod EU</span>");
    expect(markup).toContain('data-environment-stripe="production"');
    expect(markup).toContain("background-color:var(--color-error)");
    expect(markup).toContain("background-color:var(--color-background-red)");
  });

  it("uses a custom hex color for the stripe and contrast text for the badge", () => {
    const markup = renderShell({
      configured: true,
      name: "Acme",
      kind: "custom",
      color: "#112233",
    });

    expect(markup).toContain('data-environment-badge="custom"');
    expect(markup).toContain(">Acme</span>");
    expect(markup).toContain("background-color:#112233");
    expect(markup).toContain("color:#ffffff");
  });
});
