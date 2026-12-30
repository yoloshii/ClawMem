# Task diaries

A task diary is one markdown file per task. The agent writes it while it works: what was decided and why, what was tried and dropped, what stays open. ClawMem's hooks extract observations from what a session said. A diary holds what the task concluded, in full sentences, and it stays in a file you can read and edit.

It pays off at the start of the next task. The agent searches first and finds that someone already tried the worker thread in October and why it went.

## The file

`.tasks/2026-10-02-csv-import.md`:

```markdown
---
title: CSV import of supplier prices
content_type: decision
---

# CSV import of supplier prices

Status: done 2026-10-03, commit 4f2a91c

## Goal

A supplier uploads a price list of up to 50,000 rows, and the site stays responsive.

## Decided

- 2026-10-02: insert in chunks of 500 rows. One insert of the whole file blocked other requests for 9 seconds.

## Tried and dropped

- 2026-10-02: parsing in a worker thread. Parsing took 0.3 seconds, so the insert stayed the slow part.

## Open

- Files over 100 MB were not tried.
```

- **`content_type: decision`** sets how the diary ages in ranking. Without it the type comes from words in the file path: most diaries become a `note` with a 60-day half-life, `status` in the name makes it `progress` with 45 days, and `session` makes it a `handoff` with 30, so `2026-10-04-session-login.md` fades fastest of the three. A `decision` has 180 days and is exempt from attention decay ([composite scoring](../concepts/composite-scoring.md)).
- **"Tried and dropped"** is the section to insist on. The code shows what you chose. Nothing else shows what you ruled out.
- **Dates and commit hashes** let a reader check a claim against the repository.

## Index the folder

ClawMem skips every folder whose name starts with a dot, whatever the collection's `pattern` says ([excluded directories](../concepts/architecture.md#excluded-directories)). A collection on the project root therefore never sees `.tasks/`, and `update` prints no warning about it. Register the folder as a collection of its own:

```bash
clawmem collection add ~/projects/myapp/.tasks --name myapp-tasks
clawmem update --embed
```

If `clawmem watch` runs, restart it after `collection add`. It reads the list of collections when it starts, so until then it does not see changes in the new folder. As a service on Linux:

```bash
systemctl --user restart clawmem-watcher.service
```

Check the index with a word that only the diary has:

```bash
clawmem search "supplier prices chunks"
```

A folder without the dot, such as `tasks/`, needs no collection of its own when the project root is already indexed.

## Tell the agent

Put this into `CLAUDE.md` or `AGENTS.md`:

```markdown
## Task diaries

- Before a task, search the memory with two or three short queries that name the mechanism, not the whole goal.
- Keep one diary per task in `.tasks/YYYY-MM-DD-<slug>.md` with the sections Goal, Decided, Tried and dropped, Open.
- Start the file with frontmatter that has `title` and `content_type: decision`. Without it the diary ages as a note.
- Add a dated line when something is decided or dropped, with the reason. Do not save it for the end.
- When a task replaces an earlier decision, change the status line of the old diary to
  `Status: superseded by <file>` and say what no longer holds.
- At the end, set the status and the commit, then run `clawmem update --embed`.
- No keys, passwords or personal data: a diary is indexed and can be injected into a prompt.
```

The line on superseded decisions matters because ranking reads age and relevance, and an old diary can match a question better than the one that replaced it. The status line tells the reader which of the two holds.
