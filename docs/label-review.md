# Label review

Settings → **Label review** (server owner only). When something puts labels on notes by itself, such as a
model that sorts them into two groups, this is where a person looks through its verdicts and corrects them.
Prism has no classifier of its own and knows no label by itself: the owner makes a **set**.

| Part | Meaning |
|---|---|
| Labels | 2 to 5 tags of which a note should have one, each with a name to show |
| Prefix | The word the classifier's properties start with |

Prism offers a set ready-made when it finds one: 2 to 5 tags that begin alike (`mood-calm`, `mood-loud`), on notes that
carry a classifier's property of that name (`mood_by`). Clean-up does not count these labels, or those of your sets, as
tags that protect a note. Removing a set leaves every label on its note.

## What a classifier writes

For the prefix `scope`:

| Property | Meaning |
|---|---|
| `scope_by` | Who decided. Prism reads `rule` (a fixed rule), `fail-safe` (unsure, so the safe label) and writes `person`. Any other word is shown as an ordinary verdict |
| `scope_confidence` | 0 to 1. With `fail-safe` this is how sure the model was of its own answer, which may be another label |
| `scope_at` | When, ISO 8601 |
| `scope_review` | `true`: a person should look |

A classifier should leave a note alone that already has a label, or at least one with `person`.

## The lists

- **To check**: `…_review` is true, or the note has more than one of the labels. Contradictions first, then the
  verdicts the model was surest of: a `fail-safe` at 95% is the likeliest mistake. The order can be turned round.
- **Recent**: verdicts by anything but a person, newest first.
- **No label**, and **Yours**.

Search looks at titles, senders and paths. A title shows the beginning of its note.

## Deciding

- One tap on another label changes the note; one tap on its own says it is right. Both are saved as `person`,
  100%, no longer to check. The note stays where it is, with **Undo**, until the next notes are asked for.
- Up to 50 notes on screen can be set together. What a fixed rule decided is left out of that and has to be
  changed one at a time. "All are right" only stands below the last note.
- Every decision is a compare-and-set write on the note as it is, and only if its labels are still the ones the
  person saw. Otherwise it is left alone and the screen says so.
- `label_decisions` keeps what was there before the last decision. Undo puts exactly that back, unless the note
  was labelled again since.
- Only a person can decide: an agent-origin request gets `403 agent_origin_refused`. This does not stop an agent
  that may edit notes from changing a tag directly.

The lists are read from the vault once and kept for ten minutes, in step with the decisions taken here.
**Refresh** reads them again.

Code: `apps/server/src/label-review.ts`, `routes/label-review.ts`; screen `packages/core/src/components/layout/LabelReview.tsx`.
Tests: `apps/server/test/label-review.test.ts`, `apps/web/e2e-fixtures/label-review.spec.ts`.
