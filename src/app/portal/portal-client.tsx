"use client";

import { useState } from "react";
import { signOut } from "next-auth/react";
import PurchaseCard, { fmt, type Tier } from "@/components/payment/purchase-card";
import { CLUSTERS } from "@/lib/gpu/catalog";

interface PastPurchase {
  id: string;
  coin: string;
  seconds: number;
  amountUsdCents: number;
  status: string;
  createdAt: number;
  /** Set for per-GPU packs — the cluster the time buys. */
  clusterId?: string | null;
}

/** Cluster id -> human label: "rtx4090x8" -> "RTX 4090 × 8". */
function clusterLabel(id: string): string {
  const c = CLUSTERS.find((x) => x.id === id);
  return c ? `${c.gpuName} × ${c.numGpus}` : id;
}

/** A GPU cluster able to run a model, with pack prices at the GPU rate + margin. */
export interface PortalCluster {
  id: string;
  gpuName: string;
  numGpus: number;
  gpuRamGb: number;
  vcpu: number;
  hostRamGb: number;
  estTokS: number;
  note: string;
  rateHrUsd: number;
  tiers: Tier[];
}

/** A model from the vast.sh script plus the clusters computed for it. */
export interface PortalModel {
  id: string;
  name: string;
  clusters: PortalCluster[];
}

/** Coin id -> display label: "trc20_usdt" -> "TRC20 USDT", "btc" -> "BTC". */
function coinLabel(coin: string): string {
  return coin.replace(/_/g, " ").toUpperCase();
}

export default function PortalClient({
  email,
  balanceSeconds,
  tiers,
  coins,
  models,
  purchases,
}: {
  email: string;
  balanceSeconds: number;
  tiers: Tier[];
  coins: string[];
  /** Models from the vast.sh script, each with the clusters able to run it. */
  models?: PortalModel[];
  purchases: PastPurchase[];
}) {
  const [balance, setBalance] = useState(balanceSeconds);
  /** "" = shared pod; a model id reveals its cluster table. */
  const [modelId, setModelId] = useState("");
  const [clusterId, setClusterId] = useState("");

  const model = models?.find((m) => m.id === modelId);
  const cluster = model?.clusters.find((c) => c.id === clusterId);
  const activeTiers = cluster?.tiers ?? tiers;

  return (
    <main style={{ maxWidth: 860, margin: "0 auto", padding: "40px 20px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
        <div>
          <div style={{ fontSize: 24, fontWeight: 700 }}>Portal</div>
          <div className="muted">{email}</div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {balance > 1 ? (
            <a className="btn btn-chat" href="/chat">Chat</a>
          ) : (
            <button type="button" className="btn btn-chat" disabled title="No credits — buy time below">Chat</button>
          )}
          <button type="button" className="btn" onClick={() => void signOut({ callbackUrl: "/" })}>Sign out</button>
        </div>
      </div>

      <div className="panel" style={{ padding: 20, marginBottom: 20 }}>
        <div className="muted">Available credits</div>
        <div style={{ fontSize: 34, fontWeight: 700, color: balance > 0 ? "var(--text)" : "var(--danger)" }}>
          {fmt(balance)}
        </div>
      </div>

      <div className="panel" style={{ padding: 20, marginBottom: 20 }}>
        <h2 style={{ margin: 0, marginBottom: 12 }}>Buy time credits</h2>
        {models && models.length > 0 && (
          <div className="tier-field">
            <div className="muted field-label">Model to run</div>
            <select
              id="model-select"
              className="input"
              value={modelId}
              onChange={(e) => {
                setModelId(e.target.value);
                setClusterId(""); // a model change invalidates the cluster pick
              }}
              aria-label="Model to run"
            >
              <option value="">Shared pod (classic pricing)</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {model && (
          <div style={{ marginTop: 12 }}>
            <div className="muted field-label">
              GPU clusters able to run this model — select one to price the time blocks
            </div>
            <table className="purchases" style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr className="muted" style={{ textAlign: "left" }}>
                  <th style={{ padding: "6px 8px" }}>GPU cluster</th>
                  <th>VRAM</th>
                  <th>CPU / RAM</th>
                  <th>~tok/s</th>
                  <th>$/h</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                {model.clusters.map((c) => {
                  const selected = c.id === clusterId;
                  return (
                    <tr
                      key={c.id}
                      onClick={() => setClusterId(c.id)}
                      aria-selected={selected}
                      style={{
                        cursor: "pointer",
                        background: selected ? "var(--border)" : undefined,
                        fontWeight: selected ? 600 : undefined,
                      }}
                    >
                      <td style={{ padding: "6px 8px" }}>
                        {c.gpuName} × {c.numGpus}
                      </td>
                      <td>{c.gpuRamGb * c.numGpus} GB</td>
                      <td className="muted">{c.vcpu}c / {c.hostRamGb} GB</td>
                      <td>~{c.estTokS}</td>
                      <td>${c.rateHrUsd.toFixed(2)}</td>
                      <td className="muted">{c.note}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="muted" style={{ marginTop: 6 }}>
              {cluster
                ? `Pricing ${cluster.gpuName} × ${cluster.numGpus} at $${cluster.rateHrUsd.toFixed(2)}/h (GPU cost + 20%). Credits land on that cluster's pack — start the instance in Chat → My GPU.`
                : "Select a cluster above to price the time blocks."}
            </div>
          </div>
        )}
        <PurchaseCard
          tiers={activeTiers}
          coins={coins}
          clusterId={cluster?.id}
          onBalanceUpdate={setBalance}
        />
      </div>

      <div className="panel" style={{ padding: 20 }}>
        <h2 style={{ marginTop: 0 }}>Recent purchases</h2>
        {purchases.length === 0 ? (
          <div className="muted">No purchases yet.</div>
        ) : (
          <table className="purchases" style={{ width: "100%", borderCollapse: "collapse" }}>
            <tbody>
              {purchases.map((p) => (
                <tr key={p.id}>
                  <td style={{ padding: "6px 0" }}>{fmt(p.seconds)}</td>
                  <td className="muted">
                    {coinLabel(p.coin)}
                    {p.clusterId ? ` · ${clusterLabel(p.clusterId)}` : ""}
                  </td>
                  <td className="muted">{new Date(p.createdAt).toLocaleDateString()}</td>
                  <td style={{ textAlign: "right" }}>
                    ${(p.amountUsdCents / 100).toFixed(2)}{" "}
                    <span style={{ color: p.status === "confirmed" ? "var(--accent)" : "var(--muted)" }}>({p.status})</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </main>
  );
}