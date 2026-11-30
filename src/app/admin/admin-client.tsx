"use client";

/**
 * Admin model management: the models offered in the portal's "Model to run"
 * select. Add a built-in catalog model, or a custom one by naming it and
 * ticking the GPU clusters able to run it. The built-in default is always
 * offered and cannot be removed.
 */

import { Fragment, useState } from "react";
import { useRouter } from "next/navigation";
import type { OfferedModel } from "@/lib/offered-models";
import { clusterShortfall } from "@/lib/gpu/catalog";
import type { AnalysisResult } from "@/lib/gpu/analyze";

/** The analyzed settings, as label/value pairs for the read-only fields. */
const FIELD_LABELS: Record<string, string> = {
  weights: "Weights",
  thinkingLevels: "Thinking levels",
  context: "Context",
  reasoningOutput: "Reasoning output",
  responseOutput: "Response output",
  temperature: "Temperature",
  topK: "Top K",
  topP: "Top P",
  minP: "Min P",
  presencePenalty: "Presence penalty",
  repetitionPenalty: "Repetition penalty",
  toolsTemp: "Tools temp",
};

/** The analyzed settings as editable text, seeded from the README. */
function analyzedFields(r: AnalysisResult, quant: string): Record<string, string> {
  const a = r.analysis;
  const s = a.sampler;
  const show = (v: number | null) => (v === null ? "" : String(v));
  const weights = a.weightsByQuant?.[quant];
  return {
    weights: weights ? `${weights.toFixed(1)} GB` : "",
    thinkingLevels: a.thinkingLevels.join(", "),
    context: a.contextTokens ? `${(a.contextTokens / 1024).toFixed(0)}K` : "",
    reasoningOutput: a.reasoningTokens ? `${(a.reasoningTokens / 1024).toFixed(0)}K` : "",
    responseOutput: a.responseTokens ? `${(a.responseTokens / 1024).toFixed(0)}K` : "",
    temperature: show(s.temperature),
    topK: show(s.topK),
    topP: show(s.topP),
    minP: show(s.minP),
    presencePenalty: show(s.presencePenalty),
    repetitionPenalty: show(s.repetitionPenalty),
    toolsTemp: show(s.toolsTemp),
  };
}

export default function AdminClient({
  models,
}: {
  models: OfferedModel[];
}) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [hfRepo, setHfRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState("");
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  /** The quant chosen from the repo's published options. */
  const [quant, setQuant] = useState("");
  /** Reasoning, instruct, or both — defaults to what the README documents. */
  const [mode, setMode] = useState("");
  /** Analyzed settings, editable. Reseeded on each analysis and quant change. */
  const [fields, setFields] = useState<Record<string, string>>({});

  async function analyze() {
    setAnalyzing(true);
    setError("");
    setAnalysis(null);
    const res = await fetch("/api/admin/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: hfRepo }),
    });
    const data = await res.json().catch(() => ({}));
    setAnalyzing(false);
    if (!res.ok) {
      setError(data.error ?? "could not analyze the repo");
      return;
    }
    const result = data as AnalysisResult;
    setAnalysis(result);
    const q = result.analysis.quant ?? result.analysis.quants[0] ?? "";
    setQuant(q);
    setMode(result.analysis.mode ?? "both");
    setFields(analyzedFields(result, q));
    if (result.analysis.name) setName(result.analysis.name);
  }

  async function add() {
    setBusy(true);
    setError("");
    const res = await fetch("/api/admin/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, hfRepo, config: configFromFields() }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setError(data.error ?? "could not add the model");
      return;
    }
    setName("");
    setHfRepo("");
    setAnalysis(null);
    router.refresh();
  }

  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editRepo, setEditRepo] = useState("");
  function startEdit(m: OfferedModel) {
    setEditing(m.id);
    setEditName(m.name);
    setEditRepo(m.hfRepo ?? "");
    setError("");
  }

  async function saveEdit() {
    if (!editing) return;
    setBusy(true);
    setError("");
    const res = await fetch(`/api/admin/models/${editing}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: editName, hfRepo: editRepo }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setError(data.error ?? "could not save the model");
      return;
    }
    setEditing(null);
    router.refresh();
  }

  async function remove(id: string) {
    setError("");
    const res = await fetch(`/api/admin/models/${id}`, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(data.error ?? "could not remove the model");
      return;
    }
    router.refresh();
  }

    /** The displayed fields as a run config: numbers parsed where they are. */
  function configFromFields(): Record<string, string | number | undefined> {
    const num = (v: string | undefined) => (v && v.trim() !== "" ? Number(v) : undefined);
    const numK = (v: string | undefined) => {
      if (!v || v.trim() === "") return undefined;
      // Scale only a real "K" suffix — a hand-typed raw count ("262144") is
      // already tokens; multiplying would inflate it 1024×.
      return /K$/i.test(v.trim()) ? Number(v.replace(/K$/i, "")) * 1024 : Number(v);
    };
    return {
      quant: quant || undefined,
      mode: mode || undefined,
      weightsGb: num(fields.weights?.replace(/ GB$/i, "")),
      contextTokens: numK(fields.context),
      reasoningTokens: numK(fields.reasoningOutput),
      responseTokens: numK(fields.responseOutput),
      temperature: num(fields.temperature),
      topK: num(fields.topK),
      topP: num(fields.topP),
      minP: num(fields.minP),
      presencePenalty: num(fields.presencePenalty),
      repetitionPenalty: num(fields.repetitionPenalty),
      toolsTemp: num(fields.toolsTemp),
    };
  }

  return (
    <main style={{ maxWidth: 860, margin: "0 auto", padding: "40px 20px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
        <div style={{ fontSize: 24, fontWeight: 700 }}>Model management</div>
        <a className="btn" href="/portal">Portal</a>
      </div>

      <div className="panel" style={{ padding: 20, marginBottom: 20 }}>
        <h2 style={{ marginTop: 0 }}>Offered models</h2>
        <div className="muted" style={{ marginBottom: 12 }}>
          These appear in the portal&#39;s &ldquo;Model to run&rdquo; select. The built-in model is always offered.
        </div>
        <table className="purchases" style={{ width: "100%", borderCollapse: "collapse" }}>
          <tbody>
            {models.map((m) => (
              <Fragment key={m.id}>
              <tr>
                <td style={{ padding: "8px 8px 8px 0" }}>
                  <div style={{ fontWeight: 600 }}>{m.name}</div>
                  <div className="muted">
                    {m.hfRepo ? `${m.hfRepo} · ` : ""}{m.clusterIds.length} clusters{m.removable ? "" : " · built-in"}
                  </div>
                  {(() => {
                    const why = clusterShortfall({ ...(m.config ?? {}), clusterIds: m.clusterIds });
                    return why ? <div className="error" style={{ marginTop: 4 }}>{why}</div> : null;
                  })()}
                </td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  {m.removable && (
                    <>
                      <button type="button" className="chat-row-del" aria-label={`Edit ${m.name}`} title="Edit" onClick={() => startEdit(m)}>
                        {/* nerd-fonts symbol: cod-edit */}
                        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
                          <path d="M13.23 1l1.77 1.77L5.77 12H4v-1.77L13.23 1zM2 14h12v1H2z" />
                        </svg>
                      </button>
                      <button type="button" className="chat-row-del" aria-label={`Delete ${m.name}`} title="Delete" onClick={() => void remove(m.id)}>
                        {/* nerd-fonts symbol: cod-trash */}
                        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
                          <path d="M10 2h4v1h-1.05l-.86 10.3A1 1 0 0 1 11.09 14H4.91a1 1 0 0 1-1-.7L3.05 3H2V2h4V1h4v1zM4.06 3l.82 10h6.24l.82-10H4.06z" />
                        </svg>
                      </button>
                    </>
                  )}
                </td>
              </tr>
              {editing === m.id && (
                <tr>
                  <td colSpan={2} style={{ padding: "8px 0 12px" }}>
                    <div className="tier-field">
                      <div className="muted field-label">Name</div>
                      <input className="input" value={editName} onChange={(e) => setEditName(e.target.value)} aria-label={`Edit name for ${m.name}`} />
                    </div>
                    <div className="tier-field">
                      <div className="muted field-label">Hugging Face repo</div>
                      <input className="input" value={editRepo} onChange={(e) => setEditRepo(e.target.value)} aria-label={`Edit repo for ${m.name}`} />
                    </div>
                    <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void saveEdit()}>
                        {busy ? "Saving…" : "Save"}
                      </button>
                      <button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button>
                    </div>
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <div className="panel" style={{ padding: 20 }}>
        <h2 style={{ marginTop: 0 }}>Add a model</h2>

        <div className="tier-field">
          <div className="muted field-label">Name</div>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Shown in the portal's Model to run select"
            aria-label="Model name"
          />
        </div>
        <div className="tier-field">
          <div className="muted field-label">Hugging Face repo</div>
          <input
            className="input"
            value={hfRepo}
            onChange={(e) => setHfRepo(e.target.value)}
            placeholder="owner/repo"
            aria-label="Hugging Face repo"
          />
        </div>
        <button
          type="button"
          className="btn"
          style={{ marginTop: 12 }}
          disabled={analyzing || !hfRepo.trim()}
          onClick={() => void analyze()}
        >
          {analyzing ? "Analyzing…" : "Analyze"}
        </button>

        {analysis && (
          <div style={{ marginTop: 16, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div className="tier-field" style={{ marginTop: 0 }}>
              <div className="muted field-label">Quant</div>
              <select
                className="input"
                value={quant}
                onChange={(e) => {
                  setQuant(e.target.value);
                  // Only weights follow the quant; the user's other edits stand.
                  setFields((cur) => ({ ...cur, weights: analyzedFields(analysis, e.target.value).weights }));
                }}
                aria-label="Quant"
              >
                {analysis.analysis.quants.map((q) => (
                  <option key={q} value={q}>{q}</option>
                ))}
              </select>
            </div>
            <div className="tier-field" style={{ marginTop: 0 }}>
              <div className="muted field-label">Mode</div>
              <select className="input" value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Mode">
                <option value="reasoning">Reasoning</option>
                <option value="instruct">Instruct</option>
                <option value="both">Reasoning and instruct</option>
              </select>
            </div>
            {Object.entries(fields).map(([key, value]) => (
              <div key={key} className="tier-field" style={{ marginTop: 0 }}>
                <div className="muted field-label">{FIELD_LABELS[key] ?? key}</div>
                <input
                  className="input"
                  value={value}
                  aria-label={FIELD_LABELS[key] ?? key}
                  onChange={(e) => setFields((cur) => ({ ...cur, [key]: e.target.value }))}
                />
              </div>
            ))}
          </div>
        )}

        {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginTop: 16 }}
          disabled={busy || !name.trim() || !hfRepo.trim()}
          onClick={() => void add()}
        >
          {busy ? "Adding…" : "Add model"}
        </button>
      </div>
    </main>
  );
}
