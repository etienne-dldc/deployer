import type Docker from "dockerode";
import type { StorageVolumeUsage } from "@dldc/deployer-sdk";
import { compareText } from "../secrets/view.ts";
import { VolumeInUseError, VolumeNotFoundError } from "./errors.ts";
import { validateVolumeName } from "./host-paths.ts";

export interface VolumeRecord {
  name: string;
  exists: boolean;
  driver: string;
  createdAt: string | null;
  inUse: boolean;
  usedBy: string[];
}

export interface VolumeInspectionMetadata {
  name: string;
  driver: string;
  createdAt: string | null;
  labels: Array<{ name: string; value: string }>;
  inUse: boolean;
  usedBy: string[];
}

export interface VolumeManager {
  /** All Docker volumes sorted by name, with in-use references. */
  listVolumes(): Promise<VolumeRecord[]>;
  /** Usage details for named volumes from one shared Docker snapshot. */
  volumeUsage(names: readonly string[]): Promise<StorageVolumeUsage[]>;
  /** Metadata and usage for one volume; missing volumes throw VolumeNotFoundError. */
  inspectVolume(name: string): Promise<VolumeInspectionMetadata>;
  /** Remove one unused volume without force. */
  removeVolume(name: string): Promise<{ name: string; deleted: boolean }>;
}

interface RawVolume {
  Name?: string;
  Driver?: string;
  CreatedAt?: string | null;
}

interface RawVolumeInspect {
  Labels?: Record<string, unknown> | null;
}

interface RawContainer {
  Id?: string;
  Names?: string[];
  Mounts?: Array<{ Type?: string; Name?: string; Source?: string }>;
}

interface RawMount {
  Type?: string;
  Source?: string;
  Name?: string;
}

interface RawServiceSpec {
  Name?: string;
  TaskTemplate?: {
    ContainerSpec?: {
      Mounts?: RawMount[];
    };
  };
}

interface RawService {
  ID?: string;
  Spec?: RawServiceSpec;
  PreviousSpec?: RawServiceSpec;
}

interface VolumeSnapshot {
  volumes: VolumeRecord[];
  byName: Map<string, VolumeRecord>;
}

export function createVolumeManager(docker: Docker): VolumeManager {
  async function snapshot(): Promise<VolumeSnapshot> {
    // Listing containers and services is part of the snapshot: a failure must
    // fail closed so the UI never mislabels a referenced volume as unused.
    const [listedVolumes, containers, services] = await Promise.all([
      docker.listVolumes() as unknown as Promise<{ Volumes?: RawVolume[] } | undefined>,
      docker.listContainers({ all: true }) as unknown as Promise<RawContainer[]>,
      docker.listServices() as unknown as Promise<RawService[]>,
    ]);

    const usedByVolume = new Map<string, Set<string>>();
    const addReference = (volumeName: string, reference: string): void => {
      if (volumeName === "" || reference === "") return;
      let set = usedByVolume.get(volumeName);
      if (set === undefined) {
        set = new Set<string>();
        usedByVolume.set(volumeName, set);
      }
      set.add(reference);
    };

    for (const container of containers ?? []) {
      const containerName = containerDisplayName(container);
      for (const mount of container.Mounts ?? []) {
        if (mount.Type !== "volume" || typeof mount.Name !== "string" || mount.Name === "") {
          continue;
        }
        addReference(mount.Name, `container:${containerName}`);
      }
    }

    for (const service of services ?? []) {
      for (const spec of [service.Spec, service.PreviousSpec]) {
        if (spec === undefined) continue;
        const serviceName =
          typeof spec.Name === "string" && spec.Name !== ""
            ? spec.Name
            : serviceDisplayName(service);
        for (const mount of spec.TaskTemplate?.ContainerSpec?.Mounts ?? []) {
          if (mount.Type !== "volume" || typeof mount.Source !== "string" || mount.Source === "") {
            continue;
          }
          addReference(mount.Source, `service:${serviceName}`);
        }
      }
    }

    const volumes: VolumeRecord[] = [];
    for (const volume of listedVolumes?.Volumes ?? []) {
      if (typeof volume.Name !== "string" || volume.Name === "") continue;
      const usedBy = [...(usedByVolume.get(volume.Name) ?? new Set<string>())].sort(compareText);
      volumes.push({
        name: volume.Name,
        exists: true,
        driver: typeof volume.Driver === "string" && volume.Driver !== "" ? volume.Driver : "",
        createdAt:
          typeof volume.CreatedAt === "string" && volume.CreatedAt !== "" ? volume.CreatedAt : null,
        inUse: usedBy.length > 0,
        usedBy,
      });
    }
    volumes.sort((a, b) => compareText(a.name, b.name));

    const byName = new Map<string, VolumeRecord>();
    for (const volume of volumes) byName.set(volume.name, volume);
    return { volumes, byName };
  }

  return {
    async listVolumes() {
      return (await snapshot()).volumes;
    },

    async volumeUsage(names) {
      const unique: string[] = [];
      for (const name of names) {
        const validated = validateVolumeName(name);
        if (!unique.includes(validated)) unique.push(validated);
      }
      if (unique.length === 0) return [];

      const { byName } = await snapshot();
      return unique.map((name): StorageVolumeUsage => {
        const found = byName.get(name);
        if (found === undefined) {
          return {
            name,
            exists: false,
            driver: null,
            createdAt: null,
            inUse: false,
            usedBy: [],
          };
        }
        return {
          name,
          exists: true,
          driver: found.driver,
          createdAt: found.createdAt,
          inUse: found.inUse,
          usedBy: [...found.usedBy],
        };
      });
    },

    async inspectVolume(name) {
      const validated = validateVolumeName(name);
      const { byName } = await snapshot();
      const existing = byName.get(validated);
      if (existing === undefined) {
        throw new VolumeNotFoundError(validated);
      }

      let raw: RawVolumeInspect;
      try {
        raw = (await docker.getVolume(validated).inspect()) as unknown as RawVolumeInspect;
      } catch (error) {
        if (isNotFound(error)) {
          throw new VolumeNotFoundError(validated);
        }
        throw error;
      }
      const labels: Array<{ name: string; value: string }> = [];
      for (const [labelName, labelValue] of Object.entries(raw?.Labels ?? {})) {
        if (typeof labelValue !== "string") continue;
        labels.push({ name: labelName, value: labelValue });
      }
      labels.sort((a, b) => compareText(a.name, b.name));

      return {
        name: validated,
        driver: existing.driver,
        createdAt: existing.createdAt,
        labels,
        inUse: existing.inUse,
        usedBy: [...existing.usedBy],
      };
    },

    async removeVolume(name) {
      const validated = validateVolumeName(name);
      const { byName } = await snapshot();
      const existing = byName.get(validated);
      if (existing === undefined) {
        throw new VolumeNotFoundError(validated);
      }
      if (existing.inUse) {
        throw new VolumeInUseError(validated, existing.usedBy);
      }

      try {
        await docker.getVolume(validated).remove({ force: false });
      } catch (error) {
        if (isNotFound(error)) {
          throw new VolumeNotFoundError(validated);
        }
        if (isConflict(error)) {
          throw new VolumeInUseError(validated);
        }
        throw error;
      }
      return { name: validated, deleted: true };
    },
  };
}

function containerDisplayName(container: RawContainer): string {
  const first = container.Names?.[0];
  if (typeof first === "string" && first !== "") {
    return first.startsWith("/") ? first.slice(1) : first;
  }
  if (typeof container.Id === "string" && container.Id !== "") {
    return container.Id.slice(0, 12);
  }
  return "unknown";
}

function serviceDisplayName(service: RawService): string {
  const current = service.Spec?.Name;
  const previous = service.PreviousSpec?.Name;
  if (typeof current === "string" && current !== "") return current;
  if (typeof previous === "string" && previous !== "") return previous;
  if (typeof service.ID === "string" && service.ID !== "") return service.ID.slice(0, 12);
  return "unknown";
}

function dockerErrorDetails(error: unknown): {
  statusCode: number | undefined;
  message: string;
} {
  if (typeof error !== "object" || error === null) {
    return { statusCode: undefined, message: String(error) };
  }
  const value = error as {
    statusCode?: unknown;
    json?: { message?: unknown };
    reason?: unknown;
    message?: unknown;
  };
  const statusCode = typeof value.statusCode === "number" ? value.statusCode : undefined;
  const rawMessage =
    typeof value.json?.message === "string"
      ? value.json.message
      : typeof value.reason === "string"
        ? value.reason
        : typeof value.message === "string"
          ? value.message
          : "";
  return { statusCode, message: rawMessage };
}

function isNotFound(error: unknown): boolean {
  const { statusCode, message } = dockerErrorDetails(error);
  return statusCode === 404 || /\bnot found\b|\bno such volume\b/i.test(message);
}

function isConflict(error: unknown): boolean {
  const { statusCode, message } = dockerErrorDetails(error);
  return (
    statusCode === 409 ||
    /\bconflict\b|\bin[- ]use\b|\bbeing used\b|\bvolume is in use\b/i.test(message)
  );
}
