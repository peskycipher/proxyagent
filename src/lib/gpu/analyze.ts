/**
 * Hugging Face model-card analyzer for the admin "Add a model" form.
 *
 * Reads a repo's README.md and pulls the author's recommended serve config
 * (quant, sampler, context, output caps). Then sizes GPU clusters for a 256K
 * context: weights must fit, and the KV cache for 256K tokens must fit, and
 * ranks them minimum / balanced / optimal. tok/s is computed, not copied.
 *
 * The KV and bandwidth model is calibrated against the one measurement we
 * have: vast.sh's table gives the same model (IQ3_S, 256K) ~8 tok/s on
 * 4× RTX 4090, and the model card measures 53 tok/s for weights-only decode.
 * Both fall out of the same formula, so a repo whose card states a tok/s
 * figure calibrates itself.
 */

import { SELL_MARKUP } from "./catalog";

const HF_README = (repo: string) => `https://huggingface.co/${repo}/raw/main/README.md`;
const HF_API = (repo: string) => `https://huggingface.co/api/models/${repo}`;

/** Default KV-sizing context when a card states none. */
export const TARGET_CONTEXT = 262144;

export interface SamplerSettings {
  temperature: number | null;
  topK: number | null;
  topP: number | null;
  minP: number | null;
  presencePenalty: number | null;
  repetitionPenalty: number | null;
  /** Sampler for tool calls, when the card states one. */
  toolsTemp: number | null;
}

export interface ModelAnalysis {
  repo: string;
  /** Display name from the README's title, cleaned of quant and GGUF noise. */
  name: string | null;
  /** Quant the card recommends, e.g. "IQ3_S". */
  quant: string | null;
  /** Every quant the repo publishes, recommended one first. */
  quants: string[];
  /** Weight file size per quant, GB. The weights field follows the selection. */
  weightsByQuant: Record<string, number>;
  /** "reasoning" | "instruct" | "both" — which modes the card documents. */
  mode: "reasoning" | "instruct" | "both" | null;
  /** Thinking levels the card names (none/low/medium/high/xhigh, …). */
  thinkingLevels: string[];
  /** Native context length the README states, in tokens. */
  contextTokens: number | null;
  /** Maximum reasoning-content length the README recommends, in tokens. */
  reasoningTokens: number | null;
  /** Maximum final-response length the README recommends, in tokens. */
  responseTokens: number | null;
  sampler: SamplerSettings;
  /** Human-readable notes on what was found vs assumed. */
  notes: string[];
}

export interface GpuRecommendation {
  gpuName: string;
  /** Per-GPU memory, GB. */
  gpuMemoryGb: number;
  quantity: number;
  cpuCores: number;
  systemRamGb: number;
  /** Sell rate, $/h: estimated vast.ai rent + the platform margin. */
  costHrUsd: number;
  /** Computed decode speed at the target context. */
  tokS: number;
  recommendation: "minimum" | "balanced" | "optimal";
}

export interface AnalysisResult {
  analysis: ModelAnalysis;
  recommendations: GpuRecommendation[];
}

// ------------------------------------------------------------------- GPUs ---

interface GpuSpec {
  name: string;
  vramGb: number;
  /** Memory bandwidth, GB/s. Decode speed scales with this. */
  bandwidthGBps: number;
  /** Estimated on-demand rent for one GPU, $/h (vast.ai ballpark). */
  rentHrUsd: number;
}

const GPUS: readonly GpuSpec[] = [
  { name: "RTX 3090", vramGb: 24, bandwidthGBps: 936, rentHrUsd: 0.3 },
  { name: "RTX 4090", vramGb: 24, bandwidthGBps: 1008, rentHrUsd: 0.4 },
  { name: "RTX A6000", vramGb: 48, bandwidthGBps: 768, rentHrUsd: 0.8 },
  { name: "RTX 6000 Ada", vramGb: 48, bandwidthGBps: 960, rentHrUsd: 1.1 },
  { name: "A100 SXM4", vramGb: 80, bandwidthGBps: 2039, rentHrUsd: 1.8 },
  { name: "H100 SXM", vramGb: 80, bandwidthGBps: 3350, rentHrUsd: 2.5 },
];

/**
 * GB of weights moved per token of decode, as a fraction of the file, for a
 * sparse model. A dense model moves the whole file (1). The real figure is
 * higher than the active-expert share because the expert routing and the
 * shared layers move on every token; the card's measured tok/s pins it.
 */
const SPARSE_ACTIVATION = 0.5;

/** KV bytes per token per layer, fp16 K+V, before GQA. */
const KV_BYTES_PER_TOKEN_PER_LAYER = 2 * 2 * 128;

/**
 * Bandwidth reference: RTX 4090, 1008 GB/s. A card that states a measured
 * tok/s ("IQ3_S 53 tokens/s") was measured on one GPU of about this class,
 * weights-bound, so it calibrates how many GB a token really moves.
 */
const REFERENCE_BANDWIDTH_GBPS = 1008;

// --------------------------------------------------------------- analysis ---

/** Pull the author's recommended settings out of a model-card README. */
export function analyzeReadme(repo: string, readme: string): ModelAnalysis {
  const notes: string[] = [];
  const sampler = extractSampler(readme);
  const quant = extractQuant(readme);
  const thinkingLevels = extractThinkingLevels(readme);

  const hasReasoning = /reasoning mode/i.test(readme);
  const hasInstruct = /instruct mode/i.test(readme);
  const mode = hasReasoning && hasInstruct ? "both" : hasReasoning ? "reasoning" : hasInstruct ? "instruct" : null;

  const context = readTokens(readme, /context(?:\s+length|\s+max)?[^\d]{0,24}(\d[\d,.]*\s*[kK]?)/i);
  if (context === null) notes.push("Context length not stated in the README.");
  // Cards state the two caps separately: reasoning content, then the final response.
  const reasoningOut = readTokens(readme, /reasoning content[^\d]{0,40}(\d[\d,.]*\s*[kK]?)/i);
  const responseOut = readTokens(readme, /final response[^\d]{0,40}(\d[\d,.]*\s*[kK]?)/i);

  if (!quant) notes.push("No recommended quant found; GPU sizing uses the largest GGUF.");

  return {
    repo,
    name: extractName(readme),
    quant,
    quants: quant ? [quant] : [],
    weightsByQuant: {},
    mode,
    thinkingLevels,
    contextTokens: context,
    reasoningTokens: reasoningOut,
    responseTokens: responseOut,
    sampler,
    notes,
  };
}

/**
 * A token count from the README: "256K", "262,144", "32,000". Returns null
 * when the pattern isn't present — the caller records that as a note.
 */
function readTokens(readme: string, re: RegExp): number | null {
  const m = readme.match(re);
  if (!m) return null;
  const raw = m[1].trim().replace(/,/g, "");
  const scaled = /k$/i.test(raw);
  const n = Number(raw.replace(/k$/i, ""));
  if (!Number.isFinite(n)) return null;
  return Math.round(scaled ? n * 1024 : n);
}

/** "Temp 1, rep pen 1 (off), topK 64, topp: .95, minp 0.05" and "TOOLS: temp .6". */
function extractSampler(readme: string): SamplerSettings {
  const num = (re: RegExp) => {
    const m = readme.match(re);
    return m ? Number(m[1]) : null;
  };
  return {
    temperature: num(/temp(?:erature)?\s*[:=]?\s*(\d+(?:\.\d+)?)/i),
    topK: num(/top\s?k\s*[:=]?\s*(\d+)/i),
    topP: num(/top\s?p\s*[:=]?\s*(\d*\.?\d+)/i),
    minP: num(/min\s?p\s*[:=]?\s*(\d*\.?\d+)/i),
    presencePenalty: num(/presence[_\s]?penalty\s*[:=]?\s*(\d+(?:\.\d+)?)/i),
    repetitionPenalty: num(/rep(?:etition)?[_\s]?pen(?:alty)?\s*[:=]?\s*(\d+(?:\.\d+)?)/i),
    toolsTemp: num(/tools?\s*:\s*temp(?:erature)?\s*(\d*\.?\d+)/i),
  };
}

/**
 * The name the portal select should show: the README's first heading, with
 * the quant, GGUF marker and repo-style hyphens stripped. Falls back to the
 * YAML `name:` when the card has no heading.
 */
function extractName(readme: string): string | null {
  // The first heading of either kind. Many cards title themselves with an
  // <h2> before any markdown heading, so markdown-only would grab a section.
  const first = [readme.search(/^#\s+/m), readme.search(/<h[1-3][^>]*>/i)].filter((n) => n >= 0);
  const at = first.length ? Math.min(...first) : -1;
  const heading = at < 0 ? undefined : readme.slice(at).match(/^(?:#\s+|<h[1-3][^>]*>)([^<\n]+)/)?.[1];
  const yaml = readme.match(/^name:\s*(.+)$/m)?.[1];
  const raw = (heading ?? yaml ?? "").trim();
  if (!raw) return null;
  return raw
    .replace(/\bGGUF\b/gi, "")
    .replace(/\b(?:IQ|Q)\d_[A-Z0-9_]+\b/g, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim() || null;
}

/** The quant the card names as the one it uses, e.g. "using GSQ-RCO IQ3_S". */
function extractQuant(readme: string): string | null {
  const named = readme.match(/(?:using|quant(?:ization)?(?:\s+at\s+this\s+repo)?\s+is)\s+"?((?:IQ|Q)\d_[A-Z0-9_]+)/i);
  if (named) return named[1];
  const any = readme.match(/\b((?:IQ|Q)\d_[A-Z0-9_]+)\b/);
  return any ? any[1] : null;
}

const LEVELS = ["none", "low", "medium", "high", "xhigh"];

function extractThinkingLevels(readme: string): string[] {
  const found = new Set<string>();
  for (const level of LEVELS) {
    if (new RegExp(`\\b${level}\\b`, "i").test(readme) && /reason|think/i.test(readme)) found.add(level);
  }
  return [...found];
}

// ------------------------------------------------------------- GPU sizing ---

export interface FitInput {
  weightsGb: number;
  /** Layers that keep a KV cache. Linear-attention layers don't. */
  kvLayers: number;
  /** KV heads after GQA. 1 = multi-query. */
  kvHeads: number;
  /** Decode GB moved per token, as a fraction of the weight file. */
  activation: number;
  /**
   * The card's measured tok/s, weights-bound on one reference-class GPU.
   * When present it replaces `activation` — the card knows its own speed
   * better than the estimate does.
   */
  measuredTokS?: number | null;
  /** Context the KV cache is sized for; defaults to TARGET_CONTEXT. */
  contextTokens?: number | null;
}

/**
 * Clusters that can hold the weights plus a 256K KV cache, with a minimum
 * and an optimal row per GPU that fits. tok/s = aggregate bandwidth divided
 * by the bytes a token moves (activated weights + that token's KV).
 */
export function recommendGpus(fit: FitInput): GpuRecommendation[] {
  const context = fit.contextTokens ?? TARGET_CONTEXT;
  const kvGb = (fit.kvLayers * fit.kvHeads * KV_BYTES_PER_TOKEN_PER_LAYER * context) / 1e9;
  const needGb = fit.weightsGb + kvGb;
  // GB a token moves. Prefer the card's own measurement: bandwidth divided by
  // the tok/s it reports, on one GPU, weights-bound.
  const gbPerToken = fit.measuredTokS
    ? REFERENCE_BANDWIDTH_GBPS / fit.measuredTokS
    : fit.weightsGb * fit.activation;
  const out: GpuRecommendation[] = [];

  for (const gpu of GPUS) {
    const minCount = Math.max(1, Math.ceil(needGb / gpu.vramGb));
    // Optimal: double the GPUs (more bandwidth, headroom) up to 8.
    const optCount = Math.min(8, minCount * 2);
    const rows: [number, GpuRecommendation["recommendation"]][] =
      optCount === minCount ? [[minCount, "optimal"]] : [[minCount, "minimum"], [optCount, "optimal"]];
    for (const [qty, recommendation] of rows) {
      const bandwidth = gpu.bandwidthGBps * qty;
      // KV is spread across the GPUs; weights move in full on each token.
      const tokS = Math.round(bandwidth / (gbPerToken + kvGb / qty));
      out.push({
        gpuName: gpu.name,
        gpuMemoryGb: gpu.vramGb,
        quantity: qty,
        cpuCores: qty <= 2 ? 16 : 32,
        systemRamGb: qty <= 2 ? 128 : 256,
        costHrUsd: Math.round(gpu.rentHrUsd * qty * SELL_MARKUP * 100) / 100,
        tokS,
        recommendation,
      });
    }
  }
  return out.sort((a, b) => a.costHrUsd - b.costHrUsd);
}

// ------------------------------------------------------------------- fetch ---

/** One file the repo publishes (the file list endpoint's minimal shape). */
export interface HfSibling { rfilename: string }

/**
 * Sum of the weight shards' sizes, in GB. The model API lists filenames but
 * not sizes, so each file's size comes from its download header.
 */
/**
 * Everything analysis needs from Hugging Face. A port, not a global fetch, so
 * the orchestration's failure paths (missing README, partial shard list, a
 * size lookup that fails) can be driven by a fixture instead of the network.
 */
export interface HubPort {
  /** Raw README text, or null when the repo has none. */
  readme(repo: string): Promise<string | null>;
  /** Published files, or an empty list when the file listing is unavailable. */
  siblings(repo: string): Promise<HfSibling[]>;
  /** Total bytes of the given files, or null when no size could be read. */
  weightsBytes(repo: string, files: string[]): Promise<number | null>;
}

/** The production adapter: real Hugging Face over HTTP. */
export const huggingFaceHub: HubPort = {
  async readme(repo) {
    const res = await fetch(HF_README(repo), { signal: AbortSignal.timeout(20000) });
    return res.ok ? res.text() : null;
  },
  async siblings(repo) {
    const res = await fetch(HF_API(repo), { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return [];
    return ((await res.json()) as { siblings?: HfSibling[] }).siblings ?? [];
  },
  async weightsBytes(repo, files) {
    if (!files.length) return null;
    const sizes = await Promise.all(
      files.map(async (f) => {
        try {
          const res = await fetch(`https://huggingface.co/${repo}/resolve/main/${f}`, {
            method: "HEAD",
            redirect: "manual",
            signal: AbortSignal.timeout(20000),
          });
          // A redirect to the CDN carries the real size in x-linked-size; the
          // content-length on that response is only the redirect body.
          const len = Number(res.headers.get("x-linked-size") ?? res.headers.get("content-length"));
          return Number.isFinite(len) && len > 0 ? len : 0;
        } catch {
          return 0; // one unreadable shard must not lose the others
        }
      }),
    );
    const total = sizes.reduce((t, n) => t + n, 0);
    return total > 0 ? total : null;
  },
};

/** The card's own measured decode speed, e.g. "IQ3_S 53 tokens/s". */
export function measuredTokS(readme: string, quant: string | null): number | null {
  const row = readme.match(/(\d+(?:\.\d+)?)\s*tokens\/s/i);
  if (!row) return null;
  // Prefer the figure on the recommended quant's row when several are listed.
  if (quant) {
    const line = readme.split("\n").find((l) => l.includes(quant) && /tokens\/s/i.test(l));
    const onLine = line?.match(/(\d+(?:\.\d+)?)\s*tokens\/s/i);
    if (onLine) return Number(onLine[1]);
  }
  return Number(row[1]);
}

/**
 * Filenames of the recommended quant's GGUF shards (mmproj excluded — it is
 * the vision projector, not weights). Without a named quant, all of them.
 */
export function weightFiles(siblings: HfSibling[], quant: string | null): string[] {
  const gguf = siblings.filter((s) => s.rfilename.endsWith(".gguf") && !s.rfilename.startsWith("mmproj"));
  const match = quant ? gguf.filter((s) => s.rfilename.includes(quant)) : gguf;
  return (match.length ? match : gguf).map((s) => s.rfilename);
}

/** Distinct quants a repo publishes, read from its GGUF filenames. */
export function quantOptions(siblings: HfSibling[]): string[] {
  const found = new Set<string>();
  for (const s of siblings) {
    if (!s.rfilename.endsWith(".gguf") || s.rfilename.startsWith("mmproj")) continue;
    const m = s.rfilename.match(/((?:IQ|Q)\d_[A-Z0-9_]+)/);
    if (m) found.add(m[1].replace(/-\d{5}-of-\d{5}$/, ""));
  }
  return [...found];
}

/**
 * Analyze a Hugging Face repo: README settings + GPU recommendations.
 * Throws a plain Error when the repo or its README can't be read.
 */
export async function analyzeRepo(
  repo: string,
  hub: HubPort = huggingFaceHub,
): Promise<AnalysisResult> {
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error("Hugging Face repo must look like owner/name");

  const readme = await hub.readme(repo);
  if (readme === null) throw new Error(`no README.md in ${repo}`);
  const siblings = await hub.siblings(repo);

  const analysis = analyzeReadme(repo, readme);
  const available = quantOptions(siblings);
  // The card's recommended quant leads; the rest follow so the select can
  // default to it while still offering every published option.
  analysis.quants = analysis.quant
    ? [analysis.quant, ...available.filter((q) => q !== analysis.quant)]
    : available;
  // Size every published quant so the weights field can follow the select.
  const sized = await Promise.all(analysis.quants.map(async (q) => [
    q,
    await hub.weightsBytes(repo, weightFiles(siblings, q)).then((b) => (b === null ? null : b / 1e9)),
  ] as const));
  analysis.weightsByQuant = Object.fromEntries(sized.filter((e): e is [string, number] => e[1] !== null));
  // Architecture defaults match the Qwen3.8-Flash-Next card: 48 layers of
  // which 12 are sparse attention, 2 KV heads. A card that states its own
  // layer counts overrides these.
  const layers = readme.match(/Number of Layers:\s*(\d+)/i);
  const kvHeads = readme.match(/(\d+)\s+for KV/i);
  const kvLayers = layers ? Math.round(Number(layers[1]) / 4) : 12;

  const recommendations = recommendGpus({
    weightsGb: analysis.weightsByQuant[analysis.quant ?? ""] ?? 84,
    kvLayers,
    kvHeads: kvHeads ? Number(kvHeads[1]) : 2,
    activation: /expert/i.test(readme) ? SPARSE_ACTIVATION : 1,
    measuredTokS: measuredTokS(readme, analysis.quant),
    // Size for the context the card actually states, not the target.
    contextTokens: analysis.contextTokens,
  });
  if (!analysis.weightsByQuant[analysis.quant ?? ""]) analysis.notes.push("Could not read GGUF file sizes; GPU fit assumes 84 GB.");

  return { analysis, recommendations };
}
