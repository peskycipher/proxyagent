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
import type { AnalysisResult, GpuRecommendation } from "@/lib/gpu/analyze";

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
  /** GPU recommendation the user confirmed from the analysis table. */
  const [picked, setPicked] = useState<GpuRecommendation | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);

  async function analyze() {
    setAnalyzing(true);
    setError("");
    setAnalysis(null);
    setPicked(null);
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
    setAnalysis(data as AnalysisResult);
  }

  async function add() {
    setBusy(true);
    setError("");
    const res = await fetch("/api/admin/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name,
        hfRepo,
        recommendation: picked
          ? { gpuName: picked.gpuName, quantity: picked.quantity, tokS: picked.tokS, costHrUsd: picked.costHrUsd }
          : undefined,
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setError(data.error ?? "could not add the model");
      return;
    }
    setName("");
    setHfRepo("");
    setPicked(null);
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
          <div style={{ marginTop: 16 }}>
            <div className="muted" style={{ marginBottom: 8 }}>
              {analysis.analysis.quant ?? "quant unknown"}
              {analysis.analysis.weightsGb ? ` · ${analysis.analysis.weightsGb.toFixed(1)} GB` : ""}
              {" · "}{analysis.analysis.mode ?? "mode unknown"}
              {" · context "}{(analysis.analysis.contextTokens / 1024).toFixed(0)}K
              {" · output "}{(analysis.analysis.maxOutputTokens / 1024).toFixed(0)}K
              {analysis.analysis.sampler.temperature !== null ? ` · temp ${analysis.analysis.sampler.temperature}` : ""}
              {analysis.analysis.sampler.topK !== null ? ` · topK ${analysis.analysis.sampler.topK}` : ""}
              {analysis.analysis.sampler.topP !== null ? ` · topP ${analysis.analysis.sampler.topP}` : ""}
              {analysis.analysis.sampler.minP !== null ? ` · minP ${analysis.analysis.sampler.minP}` : ""}
            </div>
            <table className="purchases" style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr className="muted" style={{ textAlign: "left" }}>
                  <th style={{ padding: "6px 8px" }}>GPU</th>
                  <th>Memory</th><th>Qty</th><th>CPU</th><th>RAM</th>
                  <th>$/h</th><th>tok/s</th><th>Recommendation</th>
                </tr>
              </thead>
              <tbody>
                {analysis.recommendations.map((r) => {
                  const key = `${r.gpuName}x${r.quantity}`;
                  const selected = picked?.gpuName === r.gpuName && picked?.quantity === r.quantity;
                  return (
                    <tr key={key} onClick={() => setPicked(r)} aria-selected={selected}
                      style={{ cursor: "pointer", background: selected ? "var(--border)" : undefined }}>
                      <td style={{ padding: "6px 8px" }}>{r.gpuName}</td>
                      <td>{r.gpuMemoryGb} GB</td>
                      <td>{r.quantity}</td>
                      <td>{r.cpuCores}</td>
                      <td>{r.systemRamGb} GB</td>
                      <td>${r.costHrUsd.toFixed(2)}</td>
                      <td>{r.tokS}</td>
                      <td className="muted">{r.recommendation}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="muted" style={{ marginTop: 6 }}>Select a row to confirm the GPU, then add the model.</div>
          </div>
        )}

        {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginTop: 16 }}
          disabled={busy || !name.trim() || !hfRepo.trim() || !picked}
          onClick={() => void add()}
        >
          {busy ? "Adding…" : "Add model"}
        </button>
      </div>
    </main>
  );
}
