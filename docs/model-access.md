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

## Left out: the offer, labels and search

`OMNI_PRIVATE_CHATS` in the server's settings. Needs Auto and saved choices.

| Value | |
|---|---|
| `off` (default) | Nothing |
| `record` | After each answer that went without private notes, the decision model on this machine judges whether the question was about them. Only the verdict is kept. The report shows how often, and in which conversations |
| `on` | The app also acts on it, see below. Turn it on once the agent's tools hold notes back; before that, "left out" would not be true |

With `on`:

- **The offer.** Under such an answer the app shows a button to ask the AI private conversations stay on. A tap asks it
  the same question in the same conversation, which is private from then on. Nothing switches by itself. Most searches
  pass near some private note, so that alone shows nothing.
- **Labels.** A conversation is private when something in it is not for every AI in the picker, or when you say so in
  the model menu. You can also say every AI may read it; what is opened in it later counts again.
- **Switching.** An AI that may not read a private conversation cannot be switched to there. You get a new one with it,
  if you like begun with a summary that the private AI writes without private things. You read it before it is sent.
  The summary needs that AI to run on the `lmstudio` server.
- **Auto** keeps a conversation on the private AI once a note was opened in it that another AI on Auto may not see.

The verdict is wrong now and then. Measured on invented questions: `apps/server/scripts/left-out-live.ts`.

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
- `GET /hooks/model-access`: the choices (`watching`, `rules`, `other`), or `null`, for the agent's tools on the same
  machine (loopback and the service token). It cannot change them.
- `POST /hooks/model-access/readable` `{models, notes, chats, thread?}`: which of these ids all of these models may see,
  for tools that filter what they show. Unknown = not allowed. With `thread`, the rest is remembered for its running turn.
- `POST /threads/:id/ask-private` `{turnId}`, `PATCH /threads/:id` `{private}`, `POST /threads/:id/summary`: a person only.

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
