"use client";

import { useEffect, useRef, useState } from "react";
import { signOut } from "next-auth/react";
import PurchaseCard from "@/components/payment/purchase-card";
import { coinLabel, fmt, type Tier } from "@/lib/payment-display";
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

/** A GPU cluster able to run a model, with pack prices at the live offer rate + margin. */
export interface PortalCluster {
  id: string;
  gpuName: string;
  numGpus: number;
  gpuRamGb: number;
  vcpu: number;
  hostRamGb: number;
  estTokS: number;
  note: string;
  /** Null = no qualifying live price ("Price unavailable" — not an estimate). */
  rateHrUsd: number | null;
  /** Null alongside rateHrUsd: the per-GPU time blocks are unpriced. */
  tiers: Tier[] | null;
}

/** A model from the vast.sh script. Its clusters load from /api/gpu/clusters. */
export interface PortalModel {
  id: string;
  name: string;
}

export default function PortalClient({
  email,
  balanceSeconds,
  tiers,
  coins,
  models,
  isAdmin,
  purchases,
}: {
  email: string;
  balanceSeconds: number;
  tiers: Tier[];
  coins: string[];
  /** Models from the vast.sh script (names only — clusters load on selection). */
  models?: PortalModel[];
  /** Admin accounts get the link to model management. */
  isAdmin?: boolean;
  purchases: PastPurchase[];
}) {
  const [balance, setBalance] = useState(balanceSeconds);
  /** "" = shared pod; a model id reveals its cluster table. */
  const [modelId, setModelId] = useState("");
  const [clusterId, setClusterId] = useState("");
  /** Clusters for the picked model, fetched (and live-priced) on selection. */
  const [clusters, setClusters] = useState<PortalCluster[] | null>(null);
  const [clustersLoading, setClustersLoading] = useState(false);
  const [clustersError, setClustersError] = useState("");
  /** Host for the purchase card's currency select (top-right of the heading). */
  const currencySlotRef = useRef<HTMLDivElement>(null);
  const [currencySlot, setCurrencySlot] = useState<HTMLElement | null>(null);
  /** Host for the time-block buttons (a row under the selected cluster). */
  const tiersSlotRef = useRef<HTMLDivElement>(null);
  const [tiersSlot, setTiersSlot] = useState<HTMLElement | null>(null);
  // Slots mount after the first render (the tiers one only once a cluster is
  // picked); capture them so the card can portal into the heading and row.
  useEffect(() => {
    setCurrencySlot(currencySlotRef.current);
    setTiersSlot(tiersSlotRef.current);
  }, [clusterId]);

  const model = models?.find((m) => m.id === modelId);
  const cluster = clusters?.find((c) => c.id === clusterId);
  // Distinct third state (not loading, not clustersError): the cluster list
  // loaded fine but no qualifying live price exists for the picked cluster —
  // the tier buttons, coin picker and Buy are withheld, not placeholders.
  const quoteUnavailable = !!model && !!cluster && cluster.tiers === null;
  /**
   * The card prices the SHARED product unless the user has deliberately opened
   * the dedicated-GPU section and picked a priced cluster. The portal used to
   * render "$--" and a disabled Buy until a model was chosen, which left the
   * default purchase path (shared time credits) unusable from the portal.
   */
  const dedicatedMode = !!model;
  const activeTiers = dedicatedMode ? (cluster?.tiers ?? []) : tiers;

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
          {isAdmin && <a className="btn" href="/admin">Models</a>}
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
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>Buy time credits</h2>
          <div ref={currencySlotRef} />
        </div>
        <p className="muted" style={{ marginTop: 0, marginBottom: 12 }}>
          {dedicatedMode
            ? "Dedicated GPU time — bills per hour of instance uptime, including while you are not chatting. Buying hours banks them; start the instance in Chat → My GPU. While it runs it serves your chats and its own pack pays; time credits stay untouched."
            : "Shared model time — bills per second of model time while a reply is being generated. A dedicated GPU is a separate rental below: it bills per hour while it exists, and while one is running it serves your chats on its own pack, leaving these credits untouched."}
        </p>
        {models && models.length > 0 && (
          <div className="tier-field" style={{ marginBottom: 16 }}>
            <div className="muted field-label">Dedicated GPU rental (optional)</div>
            <select
              id="model-select"
              className="input"
              value={modelId}
              onChange={(e) => {
                const id = e.target.value;
                setModelId(id);
                setClusterId(""); // a model change invalidates the cluster pick
                setClusters(null);
                setClustersError("");
                if (!id) {
                  setClustersLoading(false);
                  return;
                }
                // Clusters are filtered by the model's parameters and priced
                // from the live vast.ai market — the slow call the spinner covers.
                setClustersLoading(true);
                fetch(`/api/gpu/clusters?model=${encodeURIComponent(id)}`)
                  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
                  .then((b: { clusters?: PortalCluster[] }) => setClusters(b.clusters ?? []))
                  .catch(() => setClustersError("Could not load GPU clusters — pick the model again to retry."))
                  .finally(() => setClustersLoading(false));
              }}
              aria-label="Model to run"
            >
              <option value="">No GPU — shared model time</option>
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
            {clustersLoading ? (
              <div className="muted" role="status" style={{ display: "flex", alignItems: "center", gap: 8, padding: "14px 0" }}>
                <span className="spinner" aria-hidden="true" />
                Calculating GPU clusters and live vast.ai prices…
              </div>
            ) : clustersError ? (
              <div className="error" style={{ marginTop: 8 }}>{clustersError}</div>
            ) : (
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
                {(clusters ?? []).map((c) => {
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
                      <td>
                        {c.rateHrUsd === null ? (
                          <span className="error">Price unavailable</span>
                        ) : (
                          `$${c.rateHrUsd.toFixed(2)}`
                        )}
                      </td>
                      <td className="muted">{c.note}</td>
                    </tr>
                  );
                })}
                {/* The selected cluster's time blocks render into this row
                    (the purchase card portals them) instead of below the table;
                    an unpriced cluster gets the unavailable statement here. */}
                {cluster && (
                  <tr>
                    <td colSpan={6} style={{ padding: "8px" }}>
                      <div
                        ref={tiersSlotRef}
                        className={quoteUnavailable ? undefined : "tier-grid"}
                      />
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            )}
            <div className="muted" style={{ marginTop: 6 }}>
              {quoteUnavailable
                ? "Live GPU rate unavailable, so dedicated rentals can't be priced right now. Shared time credits above are unaffected and can still be bought."
                : cluster && cluster.rateHrUsd !== null
                  ? `Renting ${cluster.gpuName} × ${cluster.numGpus} at $${cluster.rateHrUsd.toFixed(2)}/h (live Vast rate + 20%). Buying hours banks them on that cluster; start the instance in Chat → My GPU, and it bills while it exists.`
                  : "Select a cluster above to price the rental hours."}
            </div>
          </div>
        )}
        <PurchaseCard
          tiers={activeTiers}
          coins={coins}
          clusterId={cluster?.id}
          currencySlot={currencySlot}
          tiersSlot={dedicatedMode ? tiersSlot : null}
          quoteUnavailable={quoteUnavailable}
          offerAutoRent={!!cluster}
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