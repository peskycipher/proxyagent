# Review: uncommitted working-tree changes

**What this change does:** Add 1/3/6-hour credit blocks to the tier list, add a live vast.ai price lookup, make the model-card analyzer read context and output caps from the README plus size every published quant, add an admin role guard, and rework the portal's model select so clusters are fetched and live-priced on selection. It also adds an admin page, flag icons in the currency picker, editable analyzed fields, and two portal patterns that move UI into existing layout rows via portals.

## Must fix

1. **The portal cluster table can never load — the fetch was lost** (`src/app/portal/portal-client.tsx:131-136`, `:163`)
   - **What this is:** Selecting a model should fetch `GET /api/gpu/clusters?model=<id>` and render the result table.
   - **Problem:** The select's `onChange` only calls `setModelId` and clears the cluster pick. There is no `fetch` call to `/api/gpu/clusters` anywhere in the file — `grep -c "fetch("` returns 0. `clusters` stays `null` forever, so the table renders its header and nothing else. `clustersLoading`, `clustersError`, and `setClusters` are declared but never set, and the `.spinner` CSS in `globals.css` is unused.
   - **Fix:** Re-add the selection handler that fetches `/api/gpu/clusters?model=...`, sets loading/error/clusters state, and renders a spinner while `clustersLoading` and the error text when `clustersError` is set.
   - **If we skip it:** The portal's GPU table is permanently empty. Users cannot pick a cluster, so per-GPU packs cannot be bought from the portal. This is the core flow the whole feature exists for.

## Should fix

2. **Cluster sizing still uses a hardcoded 256K context** (`src/lib/gpu/analyze.ts:22-23`, `:253`)
   - **What this is:** `analyzeReadme` now reads the context length from the README, but `recommendGpus` sizes the KV cache with the exported constant `TARGET_CONTEXT = 262144`.
   - **Problem:** A model with a 128K context is sized for 256K, so it recommends bigger GPUs than it needs and prices them higher. `TARGET_OUTPUT` is exported but read nowhere after the README fields replaced it.
   - **Fix:** Pass the analyzed `contextTokens` into `recommendGpus` instead of reading the constant. Delete `TARGET_OUTPUT` outright.
   - **If we skip it:** Some models are over-provisioned and over-priced.

3. **`clustersError` is declared but never shown** (`src/app/portal/portal-client.tsx:76`)
   - **What this is:** The client keeps an error string for the cluster fetch.
   - **Problem:** Nothing reads it. When the fetch fails the user just sees an empty table with "Select a cluster above to price the time blocks."
   - **Fix:** Render it as an error line above the table (the `.error` class and the `error` div pattern already exist in the same file).
   - **If we skip it:** A failed search looks like a model with no GPUs, and the user retries blindly.

4. **The admin feature is half-committed** (`src/app/admin/page.tsx` untracked, `src/app/admin/admin-client.tsx` and the API routes committed)
   - **What this is:** The admin page, its client, and its API routes are split across the working tree and the last two commits.
   - **Problem:** `page.tsx` is untracked while `admin-client.tsx`, `src/app/api/admin/models/route.ts`, `src/app/api/admin/analyze/route.ts`, and `[id]/route.ts` are already committed. Committing only the tracked files now leaves a route with no page; committing the tracked portal work without `page.tsx` splits the feature.
   - **Fix:** `git add src/app/admin/page.tsx docs/portal-gpu-table.md` and commit them together with the rest of the working tree.
   - **If we skip it:** The next commit either omits the page (a dangling route) or splits the feature.

5. **Unrelated changes riding along in the working tree** (`.gitignore`, `package.json`, `package-lock.json`)
   - **What this is:** The diff removes a `/graft/` gitignore line and adds `playwright` as a devDependency. Neither came from this feature work.
   - **Problem:** Unrelated changes in the same diff make the review harder and can slip in unexamined. `playwright` is a large dependency to add without a stated purpose.
   - **Fix:** Revert `.gitignore` and drop `playwright` from `package.json`/`package-lock.json`, or commit them separately with their own message.
   - **If we skip it:** Reviewers have to guess which lines matter.

## Nice to have

6. **`TARGET_OUTPUT` is dead but exported** (`src/lib/gpu/analyze.ts:23`)
   - **What this is:** A constant no code reads since the README fields replaced it. (`weightsGb` on the analysis is still read by the form, so it stays.)
   - **Problem:** Exported dead code invites someone to import it later.
   - **Fix:** Delete the line.
   - **If we skip it:** One confusing constant.

7. **The spinner CSS has no rendered usage** (`src/app/globals.css:470-481`)
   - **What this is:** `.spinner` and `@keyframes spin` were added for the cluster load.
   - **Problem:** The markup that uses them was lost with the fetch (finding 1). Until that is restored the CSS is dead.
   - **Fix:** Comes free with fixing finding 1.
   - **If we skip it:** Twelve lines of dead CSS.

---

**Verdict: fix 1 first.** The cluster table is the feature; as the tree stands it does nothing. Findings 2, 3, and 4 follow before this ships.

**Lean: -~15 lines possible** (delete `TARGET_OUTPUT`, the unused `.spinner` CSS until finding 1 is fixed, and the dead `clustersError` state if the fetch restores it properly).

**Not checked:** I did not run the dev server against the current uncommitted tree, so I could not observe the empty table firsthand — the finding rests on the absence of any `fetch` in the file, which `grep` confirms. The live vast.ai and Hugging Face calls in `analyze.ts` and `provision.ts` were exercised in earlier sessions but not re-run against this diff.
