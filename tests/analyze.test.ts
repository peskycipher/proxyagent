import { describe, expect, it, vi } from "vitest";
import { analyzeReadme, recommendGpus, weightFiles } from "@/lib/gpu/analyze";

const CARD = `
This model has 27 reasoning modes and 27 instruct modes, plus 9 xhigh reasoning modes.
We are using GSQ-RCO IQ3_S.
- Context max: 256K, suggest min 32,000.
- Temp 1, rep pen 1 (off), topK 64, topp: .95, minp 0.05.
- TOOLS: temp .6 to .7 .
IQ3_S 53 tokens/s.
Number of Layers: 48
Number of Attention Heads: 24 for Q and 2 for KV
512 experts, 10 activated per token.
`;

describe("analyzeReadme", () => {
  const a = analyzeReadme("owner/repo", CARD);

  it("pulls the sampler the card states", () => {
    expect(a.sampler).toMatchObject({
      temperature: 1, topK: 64, topP: 0.95, minP: 0.05, repetitionPenalty: 1, toolsTemp: 0.6,
    });
  });

  it("finds the recommended quant and both modes", () => {
    expect(a.quant).toBe("IQ3_S");
    expect(a.mode).toBe("both");
  });

  it("reads the context the card states", () => {
    expect(a.contextTokens).toBe(256 * 1024);
  });

  it("leaves the output caps empty when the card doesn't state them", () => {
    expect(a.reasoningTokens).toBeNull();
    expect(a.responseTokens).toBeNull();
  });

  it("names the thinking levels the card mentions", () => {
    expect(a.thinkingLevels).toContain("xhigh");
  });
});

describe("recommendGpus", () => {
  // Qwen3.8-Flash-Next: 83.9 GB IQ3_S, 12 sparse-attention layers, 2 KV heads.
  // The card measures 53 tok/s weights-bound, which pins the per-token cost.
  const rows = recommendGpus({ weightsGb: 83.9, kvLayers: 12, kvHeads: 2, activation: 0.5, measuredTokS: 53 });

  it("needs 4 of a 24 GB GPU and 2 of an 80 GB GPU at minimum", () => {
    const rtx = rows.find((r) => r.gpuName === "RTX 4090" && r.recommendation === "minimum");
    const h100 = rows.find((r) => r.gpuName === "H100 SXM" && r.recommendation === "minimum");
    expect(rtx?.quantity).toBe(4);
    expect(h100?.quantity).toBe(2);
  });

  it("scales tok/s with GPU count from the card's measured speed", () => {
    const rtx = rows.find((r) => r.gpuName === "RTX 4090" && r.recommendation === "minimum");
    // 4 GPUs over the 1-GPU measurement, less the KV spread across them.
    expect(rtx?.tokS).toBeGreaterThan(150);
    expect(rtx?.tokS).toBeLessThan(53 * 4);
  });

  it("doubles the GPUs for the optimal row and prices it higher", () => {
    const min = rows.find((r) => r.gpuName === "RTX 4090" && r.recommendation === "minimum");
    const opt = rows.find((r) => r.gpuName === "RTX 4090" && r.recommendation === "optimal");
    expect(opt?.quantity).toBe(8);
    expect(opt!.costHrUsd).toBeGreaterThan(min!.costHrUsd);
    expect(opt!.tokS).toBeGreaterThan(min!.tokS);
  });

  it("sells at the rent plus the 20% margin", () => {
    const rtx = rows.find((r) => r.gpuName === "RTX 4090" && r.recommendation === "minimum");
    // 4 × $0.40 × 1.2 = $1.92
    expect(rtx?.costHrUsd).toBe(1.92);
  });
});

describe("weightFiles", () => {
  const siblings = [
    { rfilename: "model-IQ3_S-00001-of-00002.gguf" },
    { rfilename: "model-IQ3_S-00002-of-00002.gguf" },
    { rfilename: "model-Q4_K_M.gguf" },
    { rfilename: "mmproj-BF16.gguf" },
  ];

  it("keeps only the recommended quant's shards, never the projector", () => {
    expect(weightFiles(siblings, "IQ3_S")).toEqual([
      "model-IQ3_S-00001-of-00002.gguf",
      "model-IQ3_S-00002-of-00002.gguf",
    ]);
  });

  it("falls back to every weight file when no quant is named", () => {
    expect(weightFiles(siblings, null)).toHaveLength(3);
  });
});

describe("analyzeRepo orchestration through the hub port", () => {
  const README = "Number of Layers: 48\nNumber of Attention Heads: 24 for Q and 2 for KV\nIQ3_S 53 tokens/s";

  function fixture(over: Partial<import("@/lib/gpu/analyze").HubPort>) {
    return {
      readme: async () => README,
      siblings: async () => [
        { rfilename: "model-IQ3_S-00001-of-00002.gguf" },
        { rfilename: "model-IQ3_S-00002-of-00002.gguf" },
      ],
      weightsBytes: async () => 84e9,
      ...over,
    };
  }

  it("analyzes through an injected hub", async () => {
    const { analyzeRepo } = await import("@/lib/gpu/analyze");
    const res = await analyzeRepo("owner/repo", fixture({}));
    expect(res.analysis.repo).toBe("owner/repo");
    expect(res.recommendations.length).toBeGreaterThan(0);
  });

  it("reports a missing README instead of reading an error page as a card", async () => {
    const { analyzeRepo } = await import("@/lib/gpu/analyze");
    await expect(analyzeRepo("owner/repo", fixture({ readme: async () => null }))).rejects.toThrow(
      /no README\.md/,
    );
  });

  it("survives an unavailable file listing and notes the size assumption", async () => {
    const { analyzeRepo } = await import("@/lib/gpu/analyze");
    const res = await analyzeRepo(
      "owner/repo",
      fixture({ siblings: async () => [], weightsBytes: async () => null }),
    );
    // No quants published → the fit falls back to the documented assumption
    // and says so, rather than silently sizing against a wrong number.
    expect(res.analysis.notes.join(" ")).toMatch(/Could not read GGUF file sizes/);
  });

  it("keeps the shards it could size when one lookup fails", async () => {
    const { huggingFaceHub } = await import("@/lib/gpu/analyze");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("a.gguf")) return new Response(null, { headers: { "x-linked-size": "1000" } });
        throw new Error("network down");
      }),
    );
    try {
      // The adapter, not the orchestration: one shard failing must not zero
      // the others, or every model would look too small to fit anywhere.
      const bytes = await huggingFaceHub.weightsBytes("o/r", ["a.gguf", "b.gguf"]);
      expect(bytes).toBe(1000);
      expect(calls).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
