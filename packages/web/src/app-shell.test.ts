import { readFileSync } from "node:fs";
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

describe("AppShell mobile navigation", () => {
  it("starts closed on narrow viewports", () => {
    const markup = renderToStaticMarkup(createElement(AppShell));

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
});
