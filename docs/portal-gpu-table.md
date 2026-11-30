Here is the portal page's GPU-table logic, top to bottom.

## 1. The models are names only

The server page builds the select from the model registry — just `id` and `name`, nothing else:

```10:19:src/app/portal/page.tsx
async function portalModels() {
  return (await listOfferedModels()).map((m) => ({ id: m.id, name: m.name }));
}
```

The admin page is where the parameters live. The portal deliberately starts with no cluster data, because the clusters have to be searched per model.

## 2. Picking a model fires the search

State in `portal-client.tsx`:

```69:76:src/app/portal/portal-client.tsx
const [modelId, setModelId] = useState("");
const [clusterId, setClusterId] = useState("");
/** Clusters for the picked model, fetched (and live-priced) on selection. */
const [clusters, setClusters] = useState<PortalCluster[] | null>(null);
const [clustersLoading, setClustersLoading] = useState(false);
const [clustersError, setClustersError] = useState("");
```

The select's `onChange` sets the model, clears any previous cluster pick, and issues the fetch:

```126:143:src/app/portal/portal-client.tsx
<select id="model-select" value={modelId} onChange={(e) => {
  setModelId(e.target.value);
  setClusterId(""); // a model change invalidates the cluster pick
  ...
  fetch(`/api/gpu/clusters?model=${encodeURIComponent(id)}`)
```

That calls the endpoint, which is where the real work happens:

```21:34:src/app/api/gpu/clusters/route.ts
const model = await offeredModel(modelId);
const clusters = await Promise.all(
  clustersForModel(model).map(async (c) => {
    const live = await liveOfferPrice(c.id).catch(() => null);
    const rateCents = live === null ? rateUsdCents(c.id) : Math.round(live * 100 * SELL_MARKUP);
    ...tiers: TIERS.map((t) => ({ ... cents: <rate x hours, tier discount> }))
```

Two steps inside that endpoint:

**Filtering.** `clustersForModel(model)` in `offered-models.ts` decides which GPUs can run the model, from the parameters the admin captured — weights plus a KV-cache estimate for the captured context length:

```172:180:src/lib/offered-models.ts
export function clustersForModel(model: OfferedModel): GpuCluster[] {
  const weights = model.config?.weightsGb;
  if (!weights) return CLUSTERS.filter((c) => model.clusterIds.includes(c.id));
  const context = model.config?.contextTokens ?? 262144;
  const kvGb = (12 * 2 * 2 * 2 * 128 * context) / 1e9;
  const needGb = weights + kvGb;
  return CLUSTERS.filter((c) => c.gpuRamGb * c.numGpus >= needGb);
}
```

**Pricing.** Each surviving cluster gets a live vast.ai search via `liveOfferPrice`, the cheapest rentable offer's `dph_total` plus the 20% margin, and its four time blocks are priced from that rate with the tier discounts. A cluster whose search fails or finds nothing rentable falls back to the catalog estimate and comes back flagged `estimated`.

## 3. The table renders from state

While the fetch is in flight, the table is replaced by a spinner:

```146:149:src/app/portal/portal-client.tsx
{model && (
  <div style={{ marginTop: 12 }}>
    {clustersLoading ? (
      <div className="muted" role="status" ...>
        <span className="spinner" aria-hidden="true" />
        Calculating GPU clusters and live vast.ai prices…
      </div>
    ) : (
```

Once loaded, each row is one cluster — GPU and count, total VRAM, CPU/RAM, tok/s, the `$/h` rate, and the note:

```162:185:src/app/portal/portal-client.tsx
{(clusters ?? []).map((c) => {
  const selected = c.id === clusterId;
  return (
    <tr key={c.id} onClick={() => setClusterId(c.id)} aria-selected={selected}
      style={{ cursor: "pointer", background: selected ? "var(--border)" : undefined }}>
      <td>{c.gpuName} × {c.numGpus}</td>
      <td>{c.gpuRamGb * c.numGpus} GB</td>
      <td className="muted">{c.vcpu}c / {c.hostRamGb} GB</td>
      <td>~{c.estTokS}</td>
      <td>${c.rateHrUsd.toFixed(2)}</td>
      <td className="muted">{c.note}</td>
    </tr>
  );
})}
```

Clicking a row sets `clusterId`. A failed fetch shows an error line instead of the table.

## 4. Picking a cluster prices the time blocks, in the row

The selected cluster's tiers feed the purchase card, and the card portals its time-block buttons into a row directly under the selected cluster, spanning the table:

```187:195:src/app/portal/portal-client.tsx
{cluster && (
  <tr>
    <td colSpan={6} style={{ padding: "8px" }}>
      <div ref={tiersSlotRef} className="tier-grid" />
    </td>
  </tr>
)}
```

```91:93:src/app/portal/portal-client.tsx
const cluster = clusters?.find((c) => c.id === clusterId);
/** No model picked yet → the card shows "$--" placeholders instead of prices. */
const activeTiers = model ? (cluster?.tiers ?? []) : tiers.map((t) => ({ ...t, cents: -1 }));
```

Two refs make the portals work: `tiersSlotRef` captures the row's div once it mounts (which happens only when a cluster is picked), and `currencySlotRef` captures the heading's div. Both are captured in a `useEffect` keyed on `clusterId`, because React mounts a ref's element only after render:

```85:89:src/app/portal/portal-client.tsx
useEffect(() => {
  setCurrencySlot(currencySlotRef.current);
  setTiersSlot(tiersSlotRef.current);
}, [clusterId]);
```

The card receives both slots and portals into them — `createPortal(currencySelect, currencySlot)` into the heading's top-right, and the tier buttons into the row.

## 5. The purchase carries the cluster

`PurchaseCard` gets `clusterId={cluster?.id}` and `tiers={activeTiers}`. Its buy button posts `{hours, coin, clusterId}` to `/api/purchases`. The endpoint validates the cluster, prices the pack from it, and the webhook credits `gpu_balances` for that user and cluster when payment confirms.

## The whole chain, in one paragraph

Server page hands the client model names → user picks one → client fetches `/api/gpu/clusters?model=<id>` → endpoint filters the catalog by the model's captured weights and context (`clustersForModel`) → endpoint live-prices each survivor from vast.ai plus 20% and computes its four time blocks → client renders a spinner, then the table → user clicks a row → the time blocks portal into that row → user clicks buy → the purchase is tagged with that `clusterId` → payment confirm credits that cluster's balance.

The one thing to be careful about in this flow: the cluster search hits the vast.ai console API once per surviving cluster, and that API rate-limits aggressively, so a model with many qualifying clusters can take a while and some rows may come back `estimated` rather than live-priced.
