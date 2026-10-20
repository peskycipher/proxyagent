"use client";

/**
 * My-GPU modal: rent a personal vast.ai instance from inside the chat.
 *
 * Flow mirrors vast.sh: pick a model → the recommended GPU clusters for it
 * appear (the script's table, from lib/gpu/catalog) → buy per-GPU time at
 * that cluster's instance rate → Start rents the best live offer and the
 * instance provisions itself (weights download; tens of minutes). Uptime is
 * debited from the pack; the instance auto-destroys when idle or unpaid, so
 * an abandoned rental cannot bleed credits.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PurchaseCard, { fmt } from "@/components/payment/purchase-card";

interface Pack {
  hours: number;
  discount: number;
  usdCents: number;
}
interface Cluster {
  id: string;
  gpuName: string;
  numGpus: number;
  gpuRamGb: number;
  costHrUsd: number;
  estTokS: number;
  note: string;
  sellRateUsdCentsHr: number;
  packs: Pack[];
}
interface ModelOpt {
  id: string;
  name: string;
  contextWindow: number;
  clusters: string[];
}
interface Pod {
  state: "off" | "starting" | "running";
  clusterId: string | null;
  instanceId: number | null;
  endpoint: string | null;
  balanceSeconds: number;
  lastActivityAt: number | null;
}
interface Options {
  enabled: boolean;
  models: ModelOpt[];
  clusters: Cluster[];
  balances: Record<string, number>;
  pod: Pod;
  coins: string[];
}

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export default function MyGpuModal({ onClose }: { onClose: () => void }) {
  const [opts, setOpts] = useState<Options | null>(null);
  const [pod, setPod] = useState<Pod | null>(null);
  const [balances, setBalances] = useState<Record<string, number>>({});
  const [modelId, setModelId] = useState("");
  const [clusterId, setClusterId] = useState("");
  const [showBuy, setShowBuy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetch("/api/gpu/options");
    if (!res.ok) return;
    const body = (await res.json()) as Options;
    setOpts(body);
    setPod(body.pod);
    setBalances(body.balances);
    setModelId((cur) => cur || body.models[0]?.id || "");
    setClusterId((cur) => {
      if (cur && body.clusters.some((c) => c.id === cur)) return cur;
      if (body.pod.clusterId && body.clusters.some((c) => c.id === body.pod.clusterId))
        return body.pod.clusterId;
      return body.models[0]?.clusters[0] ?? body.clusters[0]?.id ?? "";
    });
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Poll rental state while it lives (endpoint discovery + balance drain).
  useEffect(() => {
    if (!pod || pod.state === "off") return;
    pollRef.current = setInterval(async () => {
      const res = await fetch("/api/gpu/status");
      if (!res.ok) return;
      const body = (await res.json()) as Pod;
      setPod(body);
      if (body.clusterId)
        setBalances((b) => ({ ...b, [body.clusterId as string]: body.balanceSeconds }));
    }, 10_000);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = null;
    };
  }, [pod?.state, pod?.instanceId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const model = opts?.models.find((m) => m.id === modelId);
  const clusters = useMemo(
    () => (opts ? opts.clusters.filter((c) => model?.clusters.includes(c.id)) : []),
    [opts, model],
  );
  const cluster = clusters.find((c) => c.id === clusterId);
  const balance = balances[clusterId] ?? 0;
  const rentedHere = pod && pod.state !== "off" && pod.clusterId === clusterId;

  async function start() {
    setBusy(true);
    setError("");
    const res = await fetch("/api/gpu/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clusterId }),
    });
    const body = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setError(body.error ?? "could not start the instance");
      return;
    }
    setPod(body as Pod);
  }

  async function stop() {
    setBusy(true);
    const res = await fetch("/api/gpu/stop", { method: "POST" });
    setBusy(false);
    if (res.ok) {
      setPod((await res.json().catch(() => ({}))) as Pod);
      void refresh();
    }
  }

  return (
    <div
      className="modal-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal modal-wide" role="dialog" aria-modal="true" aria-label="My dedicated GPU">
        <div className="modal-card-head">
          <div className="modal-title">My dedicated GPU</div>
          <button type="button" className="modal-x" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>

        {!opts ? (
          <div className="muted">Loading GPU options…</div>
        ) : !opts.enabled ? (
          <div className="muted">GPU rentals are not enabled on this deployment.</div>
        ) : (
          <>
            <div className="tier-field" style={{ marginBottom: 12 }}>
              <div className="muted field-label">Model</div>
              <select
                className="input"
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
                aria-label="Model to run on your instance"
              >
                {opts.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} ({(m.contextWindow / 1024).toFixed(0)}K ctx)
                  </option>
                ))}
              </select>
            </div>

            <div className="muted field-label">Recommended GPU clusters</div>
            <div
              role="radiogroup"
              aria-label="GPU cluster"
              style={{ border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}
            >
              {clusters.map((c) => {
                const selected = c.id === clusterId;
                return (
                  <button
                    key={c.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      setClusterId(c.id);
                      setShowBuy(false);
                    }}
                    className={`tier-btn${selected ? " selected" : ""}`}
                    style={{ width: "100%", display: "flex", gap: 12, borderRadius: 0, textAlign: "left" }}
                  >
                    <span style={{ flex: 2 }}>
                      {c.gpuName} × {c.numGpus}
                      <span className="muted"> · {c.gpuRamGb * c.numGpus} GB VRAM</span>
                    </span>
                    <span style={{ flex: 1 }}>~{c.estTokS} tok/s</span>
                    <span style={{ fontWeight: 600 }}>{usd(c.sellRateUsdCentsHr)}/h</span>
                    <span className="muted" style={{ flex: 1 }}>{c.note}</span>
                  </button>
                );
              })}
            </div>

            {cluster && (
              <div className="panel" style={{ padding: 16, marginTop: 16 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div>
                    <strong>{cluster.gpuName} × {cluster.numGpus}</strong>{" "}
                    <span className="muted">
                      — {usd(cluster.sellRateUsdCentsHr)}/h · paid time left: {fmt(balance)}
                    </span>
                  </div>
                  <button type="button" className="btn" onClick={() => setShowBuy((s) => !s)}>
                    {showBuy ? "Hide packs" : "Buy time"}
                  </button>
                </div>

                {showBuy && (
                  <div style={{ marginTop: 16 }}>
                    <PurchaseCard
                      tiers={cluster.packs.map((p) => ({ hours: p.hours, discount: p.discount, cents: p.usdCents }))}
                      coins={opts.coins}
                      clusterId={cluster.id}
                      onBalanceUpdate={() => void refresh()}
                    />
                  </div>
                )}

                {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}

                <div style={{ marginTop: 16, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  {rentedHere && pod ? (
                    <>
                      <span>
                        {pod.state === "running" ? (
                          <strong>Live</strong>
                        ) : (
                          <strong>Provisioning…</strong>
                        )}
                        <span className="muted">
                          {" "}
                          {pod.state === "running"
                            ? `· ${pod.endpoint} · instance ${pod.instanceId} · auto-destroys when idle or out of paid time`
                            : " · renting the best offer and downloading the model — first start takes tens of minutes; billed from rental"}
                        </span>
                      </span>
                      <button type="button" className="btn" style={{ marginLeft: "auto" }} onClick={() => void stop()} disabled={busy}>
                        {busy ? "Destroying…" : "Destroy now"}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void start()}
                        disabled={busy || balance < 1}
                        title={balance < 1 ? "Buy a time pack for this cluster first" : undefined}
                      >
                        {busy
                          ? "Renting…"
                          : balance < 1
                            ? "Buy time first"
                            : `Start instance — ${usd(cluster.sellRateUsdCentsHr)}/h of paid time`}
                      </button>
                      <span className="muted">
                        One dedicated instance per account — starting a different cluster destroys the
                        current rental (unspent time stays banked).
                      </span>
                    </>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
