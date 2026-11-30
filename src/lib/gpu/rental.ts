import { clusterById, MODELS } from "./catalog";
import {
  createInstance,
  destroyInstance,
  getInstance,
  instanceHealthy,
  weightFilesForRepo,
} from "./provision";
import { listOfferedModels, offeredModel } from "@/lib/offered-models";
import type { OfferedModel } from "@/lib/offered-models";

/**
 * Everything the rental lifecycle needs from the world: the provider it rents
 * from, and the model catalogue it rents for.
 *
 * The lifecycle owns policy (lease protocol, uptime billing, teardown rules).
 * This port is the far side, so the policy can be exercised with a fixture
 * instead of the vast network and the offered-models table. The production
 * adapter is `liveRentalPort()` below.
 */
export interface RentalPort {
  /** Rent an instance for a cluster; resolves its provider id. */
  create(clusterId: string, apiKey: string, userId: string, opts: {
    hfRepo: string | null;
    modelName: string | null;
    modelFiles: string[];
    /** The window the offered model captured; null keeps the launch fallback. */
    contextTokens: number | null;
  }): Promise<number>;
  /** Provider view of an instance. */
  inspect(instanceId: number): Promise<{
    curState: string;
    publicIp: string | null;
    servePort: number | null;
  }>;
  /** Tear an instance down. Disposable by design: weights re-download. */
  destroy(instanceId: number): Promise<void>;
  /** Is the served endpoint answering? Used when the provider API blips. */
  healthy(endpoint: string, apiKey: string): Promise<boolean>;
  /** The model a rental should serve: the chosen one, else the cluster default. */
  modelFor(cluster: { id: string }, modelId?: string): Promise<OfferedModel | null>;
  /** The alias to send as `model`, for a rental whose row records a model id. */
  servedName(modelId: string | null): Promise<string>;
  /** GGUF filenames of a repo's recommended quant, for the onstart download. */
  weightFiles(hfRepo: string): Promise<string[]>;
}

/** The production adapter: real vast API and the offered-models registry. */
export function liveRentalPort(): RentalPort {
  return {
    create: (clusterId, apiKey, userId, opts) =>
      createInstance(clusterId, apiKey, userId, opts),
    inspect: (instanceId) => getInstance(instanceId),
    destroy: (instanceId) => destroyInstance(instanceId),
    healthy: (endpoint, apiKey) => instanceHealthy(endpoint, apiKey),
    async modelFor(cluster, modelId) {
      if (modelId) return offeredModel(modelId);
      const all = await listOfferedModels();
      const mine = all.filter((m) => m.clusterIds.includes(cluster.id));
      return mine[0] ?? null;
    },
    async servedName(modelId) {
      if (!modelId) return MODELS[0].name;
      const model = await offeredModel(modelId);
      return model?.name ?? MODELS[0].name;
    },
    weightFiles: (hfRepo) => weightFilesForRepo(hfRepo).catch(() => []),
  };
}

/** GGUF filenames of a repo's recommended quant (for the onstart download). */
export async function weightFilesFor(hfRepo: string): Promise<string[]> {
  return weightFilesForRepo(hfRepo).catch(() => []); // no weights = default script
}

/** Cluster lookup used by callers that validate before starting. */
export function knownCluster(clusterId: string) {
  return clusterById(clusterId);
}
