import type { PublicEnvironment } from "@dldc/deployer-api";
import { describe, expect, it } from "vitest";
import {
  applyEnvironmentDocument,
  DEFAULT_ENVIRONMENT,
  environmentFaviconDataUrl,
  environmentInitial,
  environmentTheme,
  environmentTitle,
} from "./environment.ts";

const production: PublicEnvironment = {
  configured: true,
  name: "Production",
  kind: "production",
  color: "red",
};

interface FakeLink {
  attributes: Map<string, string>;
  setAttribute(name: string, value: string): void;
}

function fakeDocument() {
  const links: FakeLink[] = [];
  const head = {
    append(node: FakeLink) {
      links.push(node);
    },
  };
  const doc = {
    title: "Deployer",
    head,
    querySelector(selector: string): FakeLink | null {
      return selector.includes("data-deployer-environment") ? (links[0] ?? null) : null;
    },
    createElement(): FakeLink {
      const link: FakeLink = {
        attributes: new Map<string, string>(),
        setAttribute(name, value) {
          link.attributes.set(name, value);
        },
      };
      return link;
    },
  };
  return { doc, links };
}

describe("environment branding helpers", () => {
  it("builds environment-aware document titles and falls back to Deployer", () => {
    expect(environmentTitle(production)).toBe("Production · Deployer");
    expect(environmentTitle({ ...production, name: "Prod EU", kind: "production" })).toBe(
      "Prod EU · Deployer",
    );
    expect(environmentTitle(DEFAULT_ENVIRONMENT)).toBe("Deployer");
    expect(environmentTitle({ ...production, configured: false })).toBe("Deployer");
    expect(environmentTitle({ ...production, name: "Deployer" })).toBe("Deployer");
  });

  it("maps preset colors to theme tokens and concrete favicon colors", () => {
    expect(environmentTheme("red")).toMatchObject({
      stripe: "var(--color-error)",
      badgeBackground: "var(--color-background-red)",
      badgeBorder: "var(--color-border-red)",
      badgeText: "var(--color-text-red)",
      faviconColor: "#c9303a",
    });
    expect(environmentTheme("amber").badgeBackground).toBe("var(--color-background-yellow)");
    expect(environmentTheme("blue").stripe).toBe("var(--color-info)");
    expect(environmentTheme("green").stripe).toBe("var(--color-success)");
    expect(environmentTheme("purple").badgeBackground).toBe("var(--color-background-purple)");
    expect(environmentTheme("gray").faviconColor).toBe("#6a6a6a");
  });

  it("uses custom hex colors with accessible contrast and rejects malformed values", () => {
    const dark = environmentTheme("#112233");
    expect(dark).toMatchObject({
      stripe: "#112233",
      badgeBackground: "#112233",
      badgeText: "#ffffff",
      faviconColor: "#112233",
      faviconText: "#ffffff",
    });

    const light = environmentTheme("#FEDCBA");
    expect(light.stripe).toBe("#fedcba");
    expect(light.badgeText).toBe("#111111");
    expect(light.faviconText).toBe("#111111");

    expect(environmentTheme("not-a-color")).toEqual(environmentTheme("gray"));
  });

  it("generates an SVG favicon from the environment initial and color", () => {
    const dataUrl = environmentFaviconDataUrl(production);
    expect(dataUrl.startsWith("data:image/svg+xml,")).toBe(true);
    const svg = decodeURIComponent(dataUrl.slice("data:image/svg+xml,".length));
    expect(svg).toContain('fill="#c9303a"');
    expect(svg).toContain(">P</text>");
    expect(svg).toContain('fill="#ffffff"');

    expect(environmentInitial("  acme")).toBe("A");
    expect(environmentInitial("   ")).toBe("D");
    expect(environmentInitial("<script>")).toBe("<");
    const escaped = decodeURIComponent(
      environmentFaviconDataUrl({ ...production, name: "<Prod>", color: "#000000" }).slice(
        "data:image/svg+xml,".length,
      ),
    );
    expect(escaped).toContain(">&lt;</text>");
  });

  it("updates document title and a single generated favicon link", () => {
    const { doc, links } = fakeDocument();
    const target = doc as unknown as Document;

    applyEnvironmentDocument(production, target);
    expect(doc.title).toBe("Production · Deployer");
    expect(links).toHaveLength(1);
    expect(links[0]?.attributes.get("rel")).toBe("icon");
    expect(links[0]?.attributes.get("type")).toBe("image/svg+xml");
    expect(links[0]?.attributes.get("data-deployer-environment")).toBe("true");
    expect(links[0]?.attributes.get("href")).toContain("data:image/svg+xml,");

    applyEnvironmentDocument(
      { configured: true, name: "Dev", kind: "development", color: "blue" },
      target,
    );
    expect(doc.title).toBe("Dev · Deployer");
    expect(links).toHaveLength(1);
    const updatedSvg = decodeURIComponent(
      (links[0]?.attributes.get("href") ?? "").slice("data:image/svg+xml,".length),
    );
    expect(updatedSvg).toContain('fill="#0067ce"');
    expect(updatedSvg).toContain(">D</text>");

    applyEnvironmentDocument(DEFAULT_ENVIRONMENT, target);
    expect(doc.title).toBe("Deployer");
    expect(decodeURIComponent(links[0]?.attributes.get("href") ?? "")).toContain('fill="#6a6a6a"');
  });
});
