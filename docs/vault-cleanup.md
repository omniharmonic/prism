# Vault clean-up

Settings → **Clean-up** (server owner only). The owner writes the rules; there is none to begin with.
A rule says:

| Part | Meaning |
|---|---|
| Tags | One or more; a note must have any of them, or all of them |
| Age | 1 to 3,650 days, counted from the newest of the note's own dates and its creation |
| Folder | Optional: only notes below it |
| Other tags | Any tag the rule does not name keeps a note. The preview lists those tags, and the owner picks the ones that don't matter |
| Linked, project | Keep notes other notes link to, and notes that belong to a project. On unless unticked |

So `alert` can go after 7 days, `tweet-draft` after 60 and `low` mail after 30, each with its own Trash.
Three ready-made rules (job receipts, low-importance email, informational email) are offered to start from.
Rules saved by the first version, which had only those three, became ordinary rules with their age and state.
That version finds its rules switched off if it is ever put back, and lists the Trash of its own three only.

## Turning a rule on

1. **Show what it would remove** lists the notes and counts the old ones it keeps, by reason. This
   changes nothing. The server refuses to turn on a rule that was not looked at, exactly as it is, in the last
   day (`409 review_first`).
2. **Turn on**.
3. **Clean up now**, once, by hand: it moves everything the rule matches. Take a vault backup first.
   Once such a run has gone through (not one that was stopped), a nightly pass (22:00 to 02:00 server time)
   moves at most 500 notes, for all rules together.

Changing anything but the name starts again at step 1. Turning a rule off stops its run, its nights and its
deletions. A rule can be removed once its Trash is empty.
Only a person can change anything: an agent-origin request gets `403 agent_origin_refused`.

## What is always kept

A note that is a favorite, is locked, is shared (itself, its tag, its folder, or a page above it shared with
sub-pages), has a saved live document (someone typed in it in Prism's editor), has comments, has sub-pages, is a task that is not
finished, is mail from the last 14 days or in a conversation the owner replied to from Comms or that contains
a message tagged with anything unusual, is a failed job from the last 90 days, has a date that cannot be read
(or is mail or a job receipt without one), or was put back before. No rule can be about notes tagged `person`, `agent-skill`, `agent-session`,
`template`, `dashboard`, `governance-…` or `prism-…`, which Prism runs on, or about chats (`message-thread`,
`message-archive`), which go on in the same note. A change to a note's properties, or made outside the editor, does
not protect it.

Not known: a reply sent from another mail app. The mail sync reads only the inbox, so such a
conversation is kept only for one of the other reasons. A source that lists old items again (a meeting
recorder, for example) may bring a deleted note back; mail is the exception, see below.

## The clean-up Trash

A moved note carries the ordinary trash tag and stamp, so it leaves the sidebar and search at once.
It is listed under its rule, not in the page Trash. It can be put back for 30 days. The nightly pass
then deletes at most 500 notes, only from `cleanup_ledger`, only with the exact stamp, and only if
the rule is on and started and, as it is by then, still takes the note: age, tags and everything above. `TRASH_PURGE_ENABLED` is about pages and has no say here.
The Message-ID of deleted mail is remembered (hashed), so Prism's Proton sync does not re-create it.
Mail stays in the mailbox. The vault keeps its own history of deleted notes, so the database file
may not get smaller.

## Job receipts

Completed runs of a skill share one note a day, `<skill>-daily`: the latest run in full, a line for each
earlier one, and `metadata.runs`. A failed or cancelled run keeps a note of its own.

Code: `apps/server/src/cleanup.ts` (rules), `cleanup-store.ts` (tables), `routes/cleanup.ts`. Prism apps up to
0.9.4 know only the first version and are told to update (`GET /api/cleanup` answers 410).
