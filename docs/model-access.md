# Model access

Settings → **Model access** (server owner only, needs [Omni](omni-module.md)). Choose what each AI may see in your
notes, by tag. For example: a model on your own computer sees everything, a hosted one sees everything except what
you tagged `health`, or only what you tagged `work`.

**This version only watches. It blocks nothing:** every AI can still open every note. It records what each AI was
shown, so you can see what your choices would hold back before anything enforces them.

Prism knows no AI and no tag by itself, and there is nothing to set up elsewhere. Until you save, nothing is recorded.

## The choices

| Choice | An AI may see |
|---|---|
| Sees everything | Every note |
| Everything except… | Notes with none of these tags. **A note you haven't tagged can still be seen** |
| Only… | Notes with at least one of these tags. A note without one stays hidden |
| Sees nothing | No note |

- There is one line per provider, for all its models. A single model can be given a choice of its own.
- **Any AI you add later** goes by the last line until you choose for it. It starts at *Sees nothing*.

## Private conversations

This part shows when [Auto](omni-module.md) is set up, and **works as soon as you save**. Say in your own words what
counts as private. When a conversation on Auto touches on it, it stays on the AI you choose. A message that could not
be judged goes there too. You can choose from the models in `OMNI_AUTO_ROUTES`; one that is no longer there is
replaced by the `local` one.

## Conversations count too

A model reads the whole conversation, so it may read one only if it may see **every** note opened in it, by any AI.
One that Auto judged private is only for an AI that sees everything, or the one it is kept on.

Sometimes nobody knows what is in a conversation: it began before you started watching or outside the app (Telegram,
a scheduled job, a suggestion), a turn in it was not watched, or it was shown something whose tags could not be read.
Only an AI that sees everything may read those.

## The report

It covers the last 7 days, and applies your choices **as they are now** to what was recorded. Change a choice, save,
and the same days are counted again, so you can try settings out.

It lists, per model, the notes it opened that would have been held back, answers given in conversations it could
not have read, earlier conversations its search found, and the tools whose results Prism could not judge.

## What it does not see

- Anything outside the app's conversations: scheduled jobs, Telegram, other AI apps connected to your vault.
- What you type, paste or attach, and text Prism itself adds to a conversation.
- What files, a terminal, a web page, a calendar or the agent's own memory showed. Those tools are listed by name.
- What a helper agent looked up on its own.
- A lookup the agent already shortened to a summary during one very long answer. It is listed as a tool Prism could not
  judge, and its notes are missing from the conversation.
- Whether a tag is right.

## What is kept

Ids of notes and conversations, the tags the notes had, the model, tool names and counts, for 30 days. Never text or
titles; titles in the report are looked up when you open it. What a conversation holds (tags only) stays.

## API

Under `/api/omni`, for the owner's own session or device.

- `GET /model-access`: the policy and the AIs. `PUT /model-access`: save the policy (a person only; an agent-origin
  request gets 403).
- `GET /model-access/report`

```json
{ "watching": true,
  "rules": [{ "provider": "lmstudio", "model": "*", "access": "all" }, { "provider": "anthropic", "model": "*", "access": { "except": ["health"] } }],
  "other": { "only": [] },
  "privateChats": { "about": "health, client names", "keepOn": null } }
```

`model` `*` is every model of that provider without a rule of its own. `"only": []` is nothing. `null` in
`privateChats` means Prism's own words, or the `local` route.

Code: `apps/server/src/omni/model-access.ts`; screen `packages/core/src/components/layout/ModelAccessSettings.tsx`.
Tests: `apps/server/test/omni-model-access.test.ts`, `apps/web/e2e-fixtures/model-access.spec.ts`.
