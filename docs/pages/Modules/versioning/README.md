---
sidebar_label: "@webda/versioning"
---
# versioning

> Diff, patch, and 3-way merge for JSON-serializable objects — adaptive string strategies, array identity tracking, and git-style conflict markers for collaborative model editing.

:::tip Try the live demo
Open the [interactive versioning demo](/versioning-demo) to play with concurrent edits, conflict markers, and the resolution workflow side-by-side with two simulated users — backed by this exact library.
:::

## When to use it

- You need to compute a diff between two versions of a Webda model and apply it as an incremental patch.
- You need 3-way merge for collaborative editing where two users modified the same object concurrently.
- You want to show git-style `<<<<<<<` / `=======` / `>>>>>>>` conflict markers to users for manual resolution.

## Install

```bash
pnpm add @webda/versioning
```

## Configuration

`@webda/versioning` is a pure library — no `webda.config.json` entry required. Configure per-call via `VersioningConfig`.

| Config option | Type | Description |
|---|---|---|
| `stringStrategy` | `Record<path, "line" \| "replace">` | Override the string diff strategy per JSON pointer path |
| `arrayId` | `Record<path, string>` | Field name used to identify array items by identity (enables move/insert/delete detection) |
| `limits` | `Partial<VersioningLimits>` | Limits of the work of the call, see [Limits](#limits) |
| `budget` | `VersioningBudget` | Budget shared by several calls, used in place of `limits` |

## Usage

```typescript fragment
import { diff, patch, merge3, resolve } from "@webda/versioning";
import type { VersioningConfig } from "@webda/versioning";

// 2-way diff and patch
const base = { title: "Hello", body: "First draft\nSecond line\n" };
const updated = { title: "Hello World", body: "First draft\nEdited line\n" };

const delta = diff(base, updated);
// delta describes what changed: title replacement, body line edit

const result = patch(base, delta);
// result === updated

// 3-way merge (base + two concurrent edits)
const ours = { title: "Hello World", body: "First draft\nOUR edit\n" };
const theirs = { title: "Hello", body: "First draft\nTHEIR edit\n" };

const mergeResult = merge3(base, ours, theirs);
// mergeResult.clean === false (conflict in body)
// mergeResult.conflicts[0].kind === "line"

// Programmatic resolution
const final = resolve(mergeResult, new Map([["/body", { choose: "ours" }]]));
// final.clean === true

// Git-marker workflow for editor-driven resolution
import { toGitMarkers, fromGitMarkers } from "@webda/versioning";

const withMarkers = toGitMarkers(mergeResult);
// Conflicts shown as: <<<<<<< / ======= / >>>>>>>
const edited = await openInEditor(withMarkers);
const resolved = fromGitMarkers(edited, mergeResult);

// CoreModel adapter (optional)
import { CoreModelAdapter } from "@webda/versioning/coremodel";

const r = CoreModelAdapter.merge3(baseModel, oursModel, theirsModel);
```

## Limits

`diff`, `patch`, `reverse` and `merge3` do a bounded amount of work, so they can be given documents and deltas written by
a client:

| Limit      | Default      | Past it                                                                                    |
| ---------- | ------------ | ------------------------------------------------------------------------------------------ |
| `maxSize`  | `10,000,000` | a document or a delta with more characters of JSON is refused                              |
| `maxDepth` | `256`        | a deeper document or delta is refused                                                      |
| `maxSteps` | `2,000,000`  | comparisons stop, about a second at most: the result is coarse, or refused when it cannot be |

A refusal is a `VersioningError` with the code `LIMIT_EXCEEDED`. A **coarse result** is exact but larger: a text gets one
hunk from its first changed line to its last one, an array is replaced as a whole, a text changed on both sides of a merge
is one conflict.

`patch` checks a delta before it applies it: a form that `diff` does not produce is refused with `BAD_FORMAT`, a change
outside the document, such as a hunk placed after the last line of a text, with `STRATEGY_MISMATCH`. The result is never
larger than the document and the delta together.

`patch` and `reverse` accept whatever `diff` produced: `maxSize` applies to them only when you give `limits` or a
`budget`. Give one for a delta sent by a client:

```typescript fragment
const document = patch(stored, received, { limits: { maxSize: 1_000_000 } });
```

`reverse` returns a delta that undoes the changes in the opposite order: when it has both structural and line changes, it
carries `textsFirst: true` and `patch` applies the lines first. `patch(patch(a, delta), reverse(delta))` is always `a`,
also for the deltas already stored. Keep the property when you store a reversed delta, and apply it with this version or a
later one.

To bound several calls together, for instance the deltas of one request, share a budget:

```typescript fragment
import { patch, VersioningBudget } from "@webda/versioning";

const budget = new VersioningBudget({ maxSteps: 1_000_000 });
for (const delta of deltas) {
  document = patch(document, delta, { budget });
}
```

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/versioning/`.
- Source: [`packages/versioning`](https://github.com/loopingz/webda.io/tree/main/packages/versioning)
- Related: [`@webda/core`](https://github.com/loopingz/webda.io/tree/main/packages/core) for the `CoreModel` that this package can diff/merge; [`@webda/serialize`](https://github.com/loopingz/webda.io/tree/main/packages/serialize) for round-tripping complex model instances through JSON.
