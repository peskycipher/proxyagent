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
import type { AnalysisResult } from "@/lib/gpu/analyze";

/** The analyzed settings, as label/value pairs for the read-only fields. */
function analyzedFields(r: AnalysisResult): { label: string; value: string }[] {
  const a = r.analysis;
  const s = a.sampler;
  const show = (v: number | null) => (v === null ? "—" : String(v));
  return [
    { label: "Weights", value: a.weightsGb ? `${a.weightsGb.toFixed(1)} GB` : "—" },
    { label: "Mode", value: a.mode ?? "—" },
    { label: "Thinking levels", value: a.thinkingLevels.join(", ") || "—" },
    { label: "Context", value: `${(a.contextTokens / 1024).toFixed(0)}K` },
    { label: "Max output", value: `${(a.maxOutputTokens / 1024).toFixed(0)}K` },
    { label: "Temperature", value: show(s.temperature) },
    { label: "Top K", value: show(s.topK) },
    { label: "Top P", value: show(s.topP) },
    { label: "Min P", value: show(s.minP) },
    { label: "Presence penalty", value: show(s.presencePenalty) },
    { label: "Repetition penalty", value: show(s.repetitionPenalty) },
    { label: "Tools temp", value: show(s.toolsTemp) },
  ];
}

interface Choice { id: string; name?: string; label?: string }

export default function AdminClient({
  models,
  catalogModels,
  clusters,
}: {
  models: OfferedModel[];
  catalogModels: Choice[];
  clusters: Choice[];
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
    setQuant(result.analysis.quant ?? result.analysis.quants[0] ?? "");
    if (result.analysis.name) setName(result.analysis.name);
  }

  async function add() {
    setBusy(true);
    setError("");
    const res = await fetch("/api/admin/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, hfRepo }),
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

  const clusterLabel = (id: string) => clusters.find((c) => c.id === id)?.label ?? id;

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
                onChange={(e) => setQuant(e.target.value)}
                aria-label="Quant"
              >
                {analysis.analysis.quants.map((q) => (
                  <option key={q} value={q}>{q}</option>
                ))}
              </select>
            </div>
            {analyzedFields(analysis).map((f) => (
              <div key={f.label} className="tier-field" style={{ marginTop: 0 }}>
                <div className="muted field-label">{f.label}</div>
                <input className="input" value={f.value} readOnly aria-readonly="true" aria-label={f.label} />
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
