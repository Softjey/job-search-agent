# Collecting from LinkedIn

**LinkedIn.** No login, no cookies — `lib/linkedin.mts` uses LinkedIn's
public `jobs-guest` endpoints. (Only the *writes* in step 5 need a session.)

A collect runs an hour or more, so it lives on its own: it is a separate
process, not a task of this session, and its whole state sits in
`data/cache/linkedin-collect/` (git-ignored): the snapshot `linkedin.json`,
the checkpoint `state.json` + `jobs.jsonl`, `collect.log` and `status.json`.
Closing Claude or the terminal does not end it. **Always start with the
status**, before step 0's questions and before starting anything:

```bash
node $S/triage.mts collect-status          # --json for the same, as data
```

It says the state, how far the run got (query N of M, postings new and
fetched, how many are not judged yet), the time elapsed with a rough estimate
of what is left, the window and any gap, and ends with the commands to run
next. Go by the state:

- **`running`** — tell the candidate how far it is and roughly how long is
  left. Do not start another (`collect` would only print this status again).
  The snapshot is valid at any moment: `batch --linkedin` it and judge what is
  in while the rest comes in. Put a watcher on it (below) if this session has
  none yet.
- **`done`** with postings not yet judged — judge them first, however old the
  run is: `batch --linkedin`, then the usual steps. `collect` refuses to start
  over them (`--fresh` would throw them away — only on the candidate's say-so).
- **`done`** with nothing left to judge, or **`none`** — ask step 0's
  questions and start a new run. The new run clears the folder itself and
  keeps the last log once, as `collect.log.1`.
- **`stopped`** (by hand), **`no_network`**, **`crashed`** or **`vanished`**
  (the process is gone with no recorded end: a reboot, a `kill -9`) — carry it
  on: `collect --source linkedin` **with no flags** resumes it with the flags
  it was started with. For `crashed` the status shows the end of the log: read
  it before resuming. `--fresh` throws the run away and starts over.

Starting a run:

```bash
node $S/triage.mts collect --source linkedin --workers 2
```

It returns at once with `{"started": "new" | "resume", "pid": …}`; the run
goes on in the background, kept awake by `caffeinate -i` (macOS) or
`systemd-inhibit` (Linux) where there is one — the status says when there is
none. Then, in this session, **always set a watcher**: one background task
that waits for that pid to end and wakes you, for example

```bash
while kill -0 <pid> 2>/dev/null; do sleep 60; done; node $S/triage.mts collect-status
```

and go on with other work (onetap, judging the snapshot). When it fires, read
the status and carry on from the state it names. The candidate gets one
desktop notification when the run ends or stops (`osascript` /
`notify-send`); that is for the person only — you learn of the end through
the watcher, or in a new session through `collect-status`. Nothing restarts a
run by itself after a reboot or a stop: the next `collect` or the agent does.

Add `--max-age-days N` when the candidate picked N days in step 0; with no
flag the window runs since the last run. Either way the window is applied at
LinkedIn itself:

- **`--max-age-days N`** sends LinkedIn `f_TPR` of N+1 days and drops, on top,
  any card dated before midnight N days ago (LinkedIn occasionally slips an
  older one in). The extra day is because `f_TPR` counts seconds back from now
  and the cutoff counts from midnight; without it the boundary day is cut short.
- **No flag** is `--max-age-days` of the days since the latest `judged_at` in
  `linkedin/ledger.json`, but never wider than the window in
  `linkedin/filters.json` (`defaults.timePosted`, 30 days today, synced from
  onetap). An empty ledger, or a last run older than that, uses the configured
  window as it is. A run that stopped before anything was judged leaves no
  mark, so the next window is wider, not narrower.
- The window is settled when the run starts and kept in the checkpoint: a
  resumed run collects the same window, however much was judged in between.
- **A gap warning.** When the window starts after the last run — an explicit
  one shorter than the time since, or the default capped at the configured
  window — the log
  prints `WARNING: the window leaves a gap…` with the dates, the status shows
  it, and the snapshot carries `window_gap: {from, to}`. The run goes on — the
  choice was the candidate's — but the gap goes in the report (step 10).

`--dry-run` on `lib/linkedin.mts search` shows the `f_TPR` each query will
send before anything is spent.

That runs search and fetch **interleaved**: each query's new postings are
fetched as soon as that query is searched. `--workers` is the answer from
step 0 (default 1, capped at 4). It parallelises the description fetches only;
the search itself stays one request at a time.

**A run can be stopped at any point and loses nothing.** A full 14-day sweep
was 4283 postings, ~3800 new, on 2026-09-11 — an hour or more; a 30-day one
on 2026-12-12 ran over two hours — so this is built in, not an afterthought:

- The snapshot `linkedin.json` is rewritten after every query and every 25
  descriptions. At any moment it is a valid file of complete, judgeable
  records: `"complete"`, `queries_done`/`queries_total`, `queries_pending` and
  `not_yet_fetched` say how far it got. `batch --linkedin` takes it with no
  path.
- The checkpoint is `state.json` after every search page and `jobs.jsonl` a
  line per description.
- **`kill -INT <pid>`** (the status prints it) finishes the requests in
  flight, writes the snapshot with `"complete": false` and records `stopped`.
  A second one aborts at once; even a `kill -9` loses only the request in
  flight.
- **The network.** A failure below HTTP (DNS, refused, reset, timeout) does
  not end the run: the request is retried with growing pauses, ten minutes in
  all, and the run carries on from the same request. Past that it stops as if
  by hand and records `no_network`. HTTP answers are not network failures:
  429 and 5xx are retried four times as before.
- **`collect` again resumes**, with the flags the run started with: finished
  queries are not searched again, fetched postings are not fetched again.
  Other flags are refused, with the way out (no flags, or `--fresh`).
  `--since-days` is the exception — see "Cutting down a run under way" below.
- Postings judged into the ledger off an earlier snapshot are left out of the
  output on resume (`judged_since_snapshot` counts them), so nothing is judged
  twice.

Progress goes to `collect.log` — a line per page, a summary per query
(`[7/21] … done: 68 postings, 12 new | so far 340 seen, 120 new, 118 fetched |
9m14s | snapshot -> …`), and per description a percentage, the unreadable
count and an ETA. `collect-status` sums it up; read the log only for detail.
`--foreground` runs the collect in the current process instead, for debugging.

**Rare: a window to the hour.** For an ask like "published since Saturday
14:00", `--since-days X` sends LinkedIn an exact `f_TPR` of X days (fractional
ok) and applies no date cutoff. With `--max-age-days` as well, `f_TPR` comes
from `--since-days` and the cutoff from `--max-age-days`.

```bash
node $S/triage.mts collect --source linkedin --since-days 2.5 --workers 2
```

**Cutting down a run under way.** A run that is taking too long can be
narrowed without losing anything: stop it (`kill -INT <pid>`), wait for
`collect-status` to say `stopped`, then run `collect` with only a narrower
`--since-days`. The checkpoint is
accepted — `--since-days` is not part of its fingerprint — queries already
searched and descriptions already fetched are kept, the query that was cut off
carries on from its page in the new window, and the rest run with it. The cutoff stays the one
the run started with. Measured 2026-12-12: a 30-day window collected for a
7-day ask threw away 1035 of 1917 cards as too old; restarted with
`--since-days 7`, none were.

The two halves also exist separately, when you want to inspect the search
before spending the fetches. They are neither checkpointed nor resumable —
prefer `collect` for a real run:

```bash
node $S/sources/linkedin.mts search --max-age-days 7 > /tmp/li-search.json
node $S/sources/linkedin.mts fetch --from-search /tmp/li-search.json --workers 2 > /tmp/linkedin.json
```

`search` drops everything already in the ledger, and deduplicates across matrix
cells — a posting found by three queries is one record, with `found_by` naming
all three. Narrow a run with `--location`, `--keyword` or `--query`, and check
the cost first with `--dry-run`.

**One LinkedIn run is not complete coverage.** The guest endpoint serves a
shifting sample, not a stable ordered list: two runs of the same query seconds
apart returned 19 and 17 cards with 9 postings the first never showed. A
posting can surface days after it went up. Run daily rather than weekly, and
trust `posted_at` over position.
