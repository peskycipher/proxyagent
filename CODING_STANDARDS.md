# Coding standards

Read during **review**, not during implementation. `AGENTS.md` points here.

Anything a check can enforce is enforced, not written down: `tsc` refuses unused locals and parameters, `npx tsc --noEmit` and `npm test` gate every push in CI. What remains below are judgement calls a reviewer applies and no guardrail can substitute for.

## 1. A new test must be proved by mutation

The failure this exists to catch: a test that compares two values the change itself introduced, passes forever, and proves nothing.

A test earns its place only if it can fail for the reason it claims. Before approving a new or changed test, break the implementation on purpose and confirm the test goes red.

```
delete the guard   → the test must fail
swap the operands → the test must fail
return the old value → the test must fail
```

Three real examples from this repo's history, each shipped green and each caught only by mutation:

- A projection test comparing a field to itself, where the bug was that a render multiplied by the GPU count twice. The suite stayed green while a 4-GPU cluster displayed 384 GB instead of 96.
- A schema test whose slice returned empty because the splitter had already stripped the terminator. It passed while a column was deleted from the declaration.
- A cadence test comparing two constants declared in the same new file. It passed while the screen it claimed to protect used a different literal.

If the mutation is awkward to perform, the test is reaching past the interface. Rewrite it against a value a caller can observe.

## 2. A test asserts a value, not a source string

`expect(source).toMatch(/usdCents/)` cannot fail when the number it names is wrong. It survives renames that break behaviour and breaks on refactors that change nothing.

Grep-based assertions over `src/` are reserved for generated artefacts whose text *is* the product (a shell script shipped to a provider, an SQL string). Everywhere else, call the module and assert what it returns.

`tests/no-source-grep.test.ts` enforces this. It fails on any test that reads a `src/` file, and its allowlist takes a generated artefact as the reason. Add an entry only for that case.

## 3. The linter is the rule

`npm run lint` runs `eslint .` with the Next.js config. It fails on a dead `eslint-disable` directive (`linterOptions.reportUnusedDisableDirectives`), so a suppression must still suppress something.

`eslint.config.mjs` carries every exception with the reason beside it. Add a scoped rule override there, not a comment at the call site, and say why the pattern is correct.

TypeScript is pinned twice on purpose. `typescript` aliases `@typescript/typescript6` so `typescript-eslint` can load its API, and `@typescript/native` provides the TypeScript 7 `tsc` that `npm run typecheck` uses. Remove either and one of lint or typecheck stops working.

## 4. Vocabulary: module, interface, implementation, depth, seam, adapter, leverage, locality

The domain terms live in `GLOSSARY.md`; the design terms come from the `codebase-design` skill and are used in issue text, commit messages, code comments, and review.

Never substitute *component*, *service*, or *unit* for **module**; *API* or *signature* for **interface**; *boundary* for **seam**. The words are the point: a comment saying "the component holds the policy" describes a different thing from one saying "the module holds the policy behind a seam".

## 5. A defect fix names the code path that produced it

When a change fixes a defect, the commit and the ticket say where the wrong value came from, not only what it should have been. "The projection multiplied an already-total figure" is reviewable; "fixed VRAM display" is not.

If the same defect shape appears twice in one branch, say so and fix both. Two identical failures in one change mean the first fix addressed a symptom.

## 6. Copy that describes money or destruction states the mechanism

A user deciding whether to buy or to keep using something needs to know what will happen, not how it will feel.

- "destroyed" when the contract ends, "stops" only when the instance survives.
- Say what remains ("paid time stays on the pack") and what is lost ("the next start re-downloads the model").
- Never soften an irreversible outcome into a reversible-sounding verb.

The failure this prevents: a warning that said an instance "stops automatically" and that paid time was "untouched", when the rule destroys the contract and re-downloads 84 GB on the next start.
