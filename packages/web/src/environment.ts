import type { PublicEnvironment, PublicEnvironmentKind } from "@dldc/deployer-api";

export const DEFAULT_ENVIRONMENT: PublicEnvironment = {
  configured: false,
  name: "Deployer",
  kind: "custom",
  color: "gray",
};

interface PresetTheme {
  /** CSS color used for the top stripe. */
  stripe: string;
  /** Theme-aware badge tokens for light/dark mode. */
  badgeBackground: string;
  badgeBorder: string;
  badgeText: string;
  /** Concrete hex color used for the generated SVG favicon. */
  faviconColor: string;
}

const PRESET_THEMES: Record<string, PresetTheme> = {
  red: {
    stripe: "var(--color-error)",
    badgeBackground: "var(--color-background-red)",
    badgeBorder: "var(--color-border-red)",
    badgeText: "var(--color-text-red)",
    faviconColor: "#c9303a",
  },
  amber: {
    stripe: "var(--color-warning)",
    badgeBackground: "var(--color-background-yellow)",
    badgeBorder: "var(--color-border-yellow)",
    badgeText: "var(--color-text-yellow)",
    faviconColor: "#b18c00",
  },
  blue: {
    stripe: "var(--color-info)",
    badgeBackground: "var(--color-background-blue)",
    badgeBorder: "var(--color-border-blue)",
    badgeText: "var(--color-text-blue)",
    faviconColor: "#0067ce",
  },
  green: {
    stripe: "var(--color-success)",
    badgeBackground: "var(--color-background-green)",
    badgeBorder: "var(--color-border-green)",
    badgeText: "var(--color-text-green)",
    faviconColor: "#2f7d33",
  },
  gray: {
    stripe: "var(--color-text-secondary)",
    badgeBackground: "var(--color-background-muted)",
    badgeBorder: "var(--color-border-emphasized)",
    badgeText: "var(--color-text-secondary)",
    faviconColor: "#6a6a6a",
  },
  purple: {
    stripe: "var(--color-data-categorical-purple)",
    badgeBackground: "var(--color-background-purple)",
    badgeBorder: "var(--color-border-purple)",
    badgeText: "var(--color-text-purple)",
    faviconColor: "#9130a7",
  },
};

const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

export interface EnvironmentTheme {
  /** CSS color used for the top stripe. */
  stripe: string;
  badgeBackground: string;
  badgeBorder: string;
  badgeText: string;
  /** Concrete hex color used for the generated SVG favicon. */
  faviconColor: string;
  /** Text/monogram color with readable contrast on the favicon color. */
  faviconText: string;
}

export function environmentTheme(color: string): EnvironmentTheme {
  const normalized = color.trim().toLowerCase();
  const preset = PRESET_THEMES[normalized];
  if (preset !== undefined) {
    return {
      stripe: preset.stripe,
      badgeBackground: preset.badgeBackground,
      badgeBorder: preset.badgeBorder,
      badgeText: preset.badgeText,
      faviconColor: preset.faviconColor,
      faviconText: contrastText(preset.faviconColor),
    };
  }
  if (HEX_COLOR_PATTERN.test(normalized)) {
    return {
      stripe: normalized,
      badgeBackground: normalized,
      badgeBorder: normalized,
      badgeText: contrastText(normalized),
      faviconColor: normalized,
      faviconText: contrastText(normalized),
    };
  }
  return environmentTheme("gray");
}

export function environmentTitle(environment: PublicEnvironment): string {
  if (!environment.configured) return "Deployer";
  const name = environment.name.trim();
  if (name === "" || name.toLowerCase() === "deployer") return "Deployer";
  return `${name} · Deployer`;
}

export function environmentKindLabel(kind: PublicEnvironmentKind): string {
  switch (kind) {
    case "development":
      return "Development";
    case "staging":
      return "Staging";
    case "production":
      return "Production";
    case "custom":
      return "Custom";
  }
}

export function environmentInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first === undefined ? "D" : first.toLocaleUpperCase();
}

export function environmentFaviconDataUrl(environment: PublicEnvironment): string {
  const theme = environmentTheme(environment.color);
  const initial = escapeXml(environmentInitial(environment.name));
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
    `<rect width="64" height="64" rx="14" fill="${theme.faviconColor}"/>`,
    `<text x="32" y="33" text-anchor="middle" dominant-baseline="central" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="38" font-weight="700" fill="${theme.faviconText}">${initial}</text>`,
    "</svg>",
  ].join("");
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/**
 * Keep `document.title` and the generated favicon in sync with the controller
 * environment identity. Safe to call during tests and SSR without a document.
 */
export function applyEnvironmentDocument(environment: PublicEnvironment, target?: Document): void {
  if (target === undefined && typeof document === "undefined") return;
  const doc = target ?? document;
  doc.title = environmentTitle(environment);

  let link = doc.querySelector<HTMLLinkElement>('link[rel="icon"][data-deployer-environment]');
  if (link === null) {
    link = doc.createElement("link");
    link.setAttribute("rel", "icon");
    link.setAttribute("type", "image/svg+xml");
    link.setAttribute("data-deployer-environment", "true");
    doc.head.append(link);
  }
  link.setAttribute("href", environmentFaviconDataUrl(environment));
}

function contrastText(hexColor: string): string {
  const [r, g, b] = hexToRgb(hexColor);
  const luminance =
    0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);
  // Pick whichever of black (#111) or white (#fff) gives the higher contrast.
  return luminance > 0.1791 ? "#111111" : "#ffffff";
}

function hexToRgb(hexColor: string): [number, number, number] {
  const value = hexColor.slice(1);
  return [
    Number.parseInt(value.slice(0, 2), 16) / 255,
    Number.parseInt(value.slice(2, 4), 16) / 255,
    Number.parseInt(value.slice(4, 6), 16) / 255,
  ];
}

function linearChannel(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
