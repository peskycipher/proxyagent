/**
 * Models offered in the portal's "Model to run" select.
 *
 * The built-in catalog (lib/gpu/catalog.ts) is the default offer and is not
 * stored. Rows here are added from /admin: either another catalog model, or a
 * custom one whose cluster set is chosen by hand. cluster_ids is the JSON
 * list of catalog cluster ids the model can run on — the same ids
 * /api/gpu/clusters prices against the live vast.ai market.
 */

import { getDb, newId } from "@/lib/db";
import { CLUSTERS, MODELS, clusterById, type GpuCluster } from "@/lib/gpu/catalog";

/** The run parameters the admin captured for a model. */
export interface ModelConfig {
  quant?: string;
  mode?: string;
  contextTokens?: number;
  weightsGb?: number;
  temperature?: number;
  topK?: number;
  topP?: number;
  minP?: number;
  presencePenalty?: number;
  repetitionPenalty?: number;
  toolsTemp?: number;
  reasoningTokens?: number;
  responseTokens?: number;
}

export interface OfferedModel {
  id: string;
  /** What the portal select shows. */
  name: string;
  /** Hugging Face repo the instance serves (owner/name), or null for the built-in. */
  hfRepo: string | null;
  /** Run parameters captured from the README. The portal filters its GPU search by these. */
  config: ModelConfig | null;
  /** Catalog cluster ids able to run it. Empty for models whose GPUs are searched live. */
  clusterIds: string[];
  /** False for the built-in default — it cannot be removed. */
  removable: boolean;
}

interface OfferedRow {
  id: string;
  name: string;
  hf_repo: string | null;
  cluster_ids: string;
  config: string | null;
}

/** The catalog default, always offered and never stored. */
function builtinOffer(): OfferedModel {
  const m = MODELS[0];
  return { id: m.id, name: m.name, hfRepo: null, config: null, clusterIds: [...m.clusters], removable: false };
}

export async function listOfferedModels(): Promise<OfferedModel[]> {
  const rows = await (await getDb()).all<OfferedRow>(
    "SELECT id, name, hf_repo, cluster_ids, config FROM offered_models ORDER BY created_at",
  );
  const added = rows.map((r) => ({
    id: r.id,
    name: r.name,
    hfRepo: r.hf_repo,
    config: parseConfig(r.config),
    clusterIds: parseClusterIds(r.cluster_ids),
    removable: true,
  }));
  return [builtinOffer(), ...added];
}

/** One offered model by id, or null. The built-in catalog model counts. */
export async function offeredModel(id: string): Promise<OfferedModel | null> {
  if (id === MODELS[0].id) return builtinOffer();
  const row = await (await getDb()).get<OfferedRow>(
    "SELECT id, name, hf_repo, cluster_ids, config FROM offered_models WHERE id = ?",
    id,
  );
  return row
    ? { id: row.id, name: row.name, hfRepo: row.hf_repo, config: parseConfig(row.config), clusterIds: parseClusterIds(row.cluster_ids), removable: true }
    : null;
}

/**
 * Add a model to the select. `name` is what the select shows; `hfRepo` is the
 * Hugging Face repo (owner/name) the instance serves; `clusterIds` are the
 * GPU clusters able to run it. Rejects an empty name, a malformed repo, and
 * unknown or empty cluster sets — a model with nowhere to run cannot be priced.
 */
export async function addOfferedModel(input: {
  name: string;
  hfRepo: string;
  /** Run parameters captured from the README. GPUs are searched at purchase time. */
  config?: ModelConfig;
}): Promise<OfferedModel> {
  const name = input.name.trim();
  if (!name) throw new Error("name is required");
  const hfRepo = input.hfRepo.trim();
  if (!/^[^\s/]+\/[^\s/]+$/.test(hfRepo)) throw new Error("Hugging Face repo must look like owner/name");

  const id = newId("model");
  await (await getDb()).run(
    "INSERT INTO offered_models (id, name, hf_repo, cluster_ids, config, created_at) VALUES (?,?,?,?,?,?)",
    id, name, hfRepo, "[]", input.config ? JSON.stringify(input.config) : null, Date.now(),
  );
  return { id, name, hfRepo, config: input.config ?? null, clusterIds: [], removable: true };
}

/** Remove an added model. The built-in catalog model cannot be removed. */
export async function removeOfferedModel(id: string): Promise<boolean> {
  if (id === MODELS[0].id) return false;
  const res = await (await getDb()).run("DELETE FROM offered_models WHERE id = ?", id);
  return res.changes > 0;
}

/**
 * Edit an added model's name, repo, or clusters. The built-in catalog model
 * is fixed. Only the provided fields change; clusters are re-validated.
 */
export async function updateOfferedModel(
  id: string,
  patch: { name?: string; hfRepo?: string; clusterIds?: string[] },
): Promise<OfferedModel> {
  const existing = await offeredModel(id);
  if (!existing || !existing.removable) throw new Error("cannot edit that model");

  const name = (patch.name ?? existing.name).trim();
  if (!name) throw new Error("name is required");
  const hfRepo = (patch.hfRepo ?? existing.hfRepo ?? "").trim();
  if (!/^[^\s/]+\/[^\s/]+$/.test(hfRepo)) throw new Error("Hugging Face repo must look like owner/name");
  const clusterIds = patch.clusterIds ?? existing.clusterIds;
  if (patch.clusterIds) {
    const unknown = clusterIds.filter((c) => !clusterById(c));
    if (unknown.length) throw new Error(`unknown clusters: ${unknown.join(", ")}`);
    if (!clusterIds.length) throw new Error("pick at least one cluster");
  }

  await (await getDb()).run(
    "UPDATE offered_models SET name = ?, hf_repo = ?, cluster_ids = ? WHERE id = ?",
    name, hfRepo, JSON.stringify(clusterIds), id,
  );
  return { id, name, hfRepo, config: existing.config, clusterIds, removable: true };
}

function parseConfig(raw: string | null): ModelConfig | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as ModelConfig;
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

function parseClusterIds(raw: string): string[] {
  try {
    const ids = JSON.parse(raw) as unknown;
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string" && !!clusterById(x)) : [];
  } catch {
    return [];
  }
}

/**
 * The clusters able to run a model, derived from the parameters the admin
 * captured. A model with no captured weights falls back to its stored
 * cluster list (the built-in catalog model). A cluster qualifies when its
 * total VRAM holds the weights plus the KV cache for the captured context.
 */
export function clustersForModel(model: OfferedModel): GpuCluster[] {
  const weights = model.config?.weightsGb;
  if (!weights) return CLUSTERS.filter((c) => model.clusterIds.includes(c.id));
  // fp16 KV, 12 sparse-attention layers, 2 KV heads: ~3 GB at 256K context.
  const context = model.config?.contextTokens ?? 262144;
  const kvGb = (12 * 2 * 2 * 2 * 128 * context) / 1e9;
  const needGb = weights + kvGb;
  return CLUSTERS.filter((c) => c.gpuRamGb * c.numGpus >= needGb);
}

/** Cluster choices the admin form offers (id + human label). */
export function clusterChoices(): { id: string; label: string }[] {
  return CLUSTERS.map((c) => ({ id: c.id, label: `${c.gpuName} × ${c.numGpus} (${c.note})` }));
}
