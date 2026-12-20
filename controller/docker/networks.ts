import type Docker from "dockerode";
import type { NetworkEnsureOptions } from "../../sdk/graph.ts";

const NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface NetworkManager {
  /** Create the overlay if missing; true when this call created it. */
  ensure(name: string, options?: NetworkEnsureOptions): Promise<boolean>;
}

/**
 * Low-level Swarm network operations behind the internal API.
 *
 * `ensure` is the only operation deploy packages need: networks are explicit,
 * and a service never creates one as a side effect.
 */
export function createNetworkManager(docker: Docker): NetworkManager {
  return {
    async ensure(name, options) {
      validateNetworkName(name);
      validateNetworkOptions(options);

      const networks = await docker.listNetworks({ filters: { name: [name] } });
      // Docker's name filter is a substring match, so "apps" also returns
      // "apps2"; only an exact Name match means the network already exists.
      if (networks.some((network) => network.Name === name)) {
        return false;
      }

      try {
        await docker.createNetwork({
          Name: name,
          Driver: "overlay",
          Attachable: options?.attachable === true,
        });
        return true;
      } catch (error) {
        // Another caller may have created the network between list and create.
        if (isAlreadyExists(error)) return false;
        throw error;
      }
    },
  };
}

function validateNetworkName(name: unknown): asserts name is string {
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error("network name must be a non-empty string");
  }
  if (!NETWORK_NAME.test(name)) {
    throw new Error(
      `invalid network name ${JSON.stringify(name)}; expected ${NETWORK_NAME.source}`,
    );
  }
}

function validateNetworkOptions(
  options: unknown,
): asserts options is NetworkEnsureOptions | undefined {
  if (options === undefined) return;
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new Error("network options must be an object");
  }
  const attachable = (options as { attachable?: unknown }).attachable;
  if (attachable !== undefined && typeof attachable !== "boolean") {
    throw new Error("network option attachable must be a boolean");
  }
}

interface DockerError {
  statusCode?: number;
  message?: string;
  reason?: string;
  json?: { message?: string };
}

function isAlreadyExists(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const dockerError = error as DockerError;
  if (dockerError.statusCode === 409) return true;

  const text = dockerError.json?.message ?? dockerError.reason ?? dockerError.message ?? "";
  return /already exists/i.test(text);
}
