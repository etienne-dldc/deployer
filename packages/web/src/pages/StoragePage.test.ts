import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PublicVolume, PublicVolumeInspection } from "@dldc/deployer-api";

vi.mock("@stylexjs/stylex", () => ({
  create: (styles: unknown) => styles,
  props: () => ({}),
}));

vi.mock("../ui.ts", () => ({
  styles: new Proxy({}, { get: () => ({}) }),
}));

const { StoragePage, VolumeInspectBody } = await import("./StoragePage.tsx");

const unusedVolume: PublicVolume = {
  name: "scratch",
  driver: "local",
  createdAt: null,
  inUse: false,
  usedBy: [],
};

const inUseVolume: PublicVolume = {
  name: "pgdata",
  driver: "local",
  createdAt: "2026-01-01T00:00:00Z",
  inUse: true,
  usedBy: ["container:postgres"],
};

const inspection: PublicVolumeInspection = {
  name: "scratch",
  driver: "local",
  createdAt: "2026-01-01T00:00:00Z",
  labels: [
    { name: "app", value: "demo" },
    { name: "tier", value: "cache" },
  ],
  inUse: false,
  usedBy: [],
  totalBytes: 1536,
  entries: [
    { name: "data.txt", type: "file", bytes: 1024, modifiedAt: "2026-01-02T00:00:00.000Z" },
    { name: "empty", type: "directory", bytes: 0, modifiedAt: null },
    { name: "link", type: "symlink", bytes: 512, modifiedAt: null },
  ],
  truncated: false,
};

describe("StoragePage volume inspection UI", () => {
  it("renders Inspect for all volumes and keeps delete for unused volumes only", () => {
    const client = new QueryClient();
    client.setQueryData(["storage"], {
      disk: { totalBytes: 1000, usedBytes: 400, freeBytes: 500 },
      controllerDataBytes: 10,
      volumeCount: 2,
      unusedVolumeCount: 1,
      defaults: {
        logMaxSizeBytes: 2048,
        logMaxFiles: 2,
        runRetentionCount: 10,
        runRetentionDays: 14,
        repoHistoryCount: 20,
        imagePruneAgeDays: 5,
        storageRoots: ["/src/data"],
      },
    });
    client.setQueryData(["volumes"], [unusedVolume, inUseVolume]);

    const markup = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(StoragePage)),
    );
    expect(markup.match(/>Inspect</g)).toHaveLength(2);
    expect(markup.match(/>Delete volume</g)).toHaveLength(1);
    expect(markup).toContain("pgdata");
    expect(markup).toContain("scratch");
  });

  it("shows loading, error, empty and populated inspection states", () => {
    const loading = renderToStaticMarkup(
      createElement(VolumeInspectBody, {
        volume: unusedVolume,
        inspection: undefined,
        isPending: true,
        error: null,
        onRetry: () => undefined,
      }),
    );
    expect(loading).toMatch(/Inspecting volume contents/);

    const failed = renderToStaticMarkup(
      createElement(VolumeInspectBody, {
        volume: unusedVolume,
        inspection: undefined,
        isPending: false,
        error: "inspection failed",
        onRetry: () => undefined,
      }),
    );
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("inspection failed");
    expect(failed).toContain("Retry");

    const empty = renderToStaticMarkup(
      createElement(VolumeInspectBody, {
        volume: unusedVolume,
        inspection: { ...inspection, entries: [], totalBytes: 0 },
        isPending: false,
        error: null,
        onRetry: () => undefined,
      }),
    );
    expect(empty).toContain("This volume is empty.");

    const populated = renderToStaticMarkup(
      createElement(VolumeInspectBody, {
        volume: unusedVolume,
        inspection: { ...inspection, truncated: true },
        isPending: false,
        error: null,
        onRetry: () => undefined,
      }),
    );
    expect(populated).toMatch(/unused/i);
    expect(populated).toContain("local");
    expect(populated).toContain("app=demo");
    expect(populated).toContain("data.txt");
    expect(populated).toContain("File");
    expect(populated).toContain("Dir");
    expect(populated).toContain("Symlink");
    expect(populated).toContain("1.5 KiB");
    expect(populated).toContain("Inspection limited");
    expect(populated).toContain("(partial)");

    const inUse = renderToStaticMarkup(
      createElement(VolumeInspectBody, {
        volume: inUseVolume,
        inspection: {
          ...inspection,
          name: "pgdata",
          inUse: true,
          usedBy: ["container:postgres"],
        },
        isPending: false,
        error: null,
        onRetry: () => undefined,
      }),
    );
    expect(inUse).toMatch(/in use by container:postgres/i);
    expect(inUse).toMatch(/Delete is disabled/i);
  });
});
