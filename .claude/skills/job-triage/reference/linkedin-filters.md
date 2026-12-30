# Search filters

## How the filters differ

The two sources store their search in completely different places, and this
trips people up.

| | onetap.work | LinkedIn |
|---|---|---|
| Where the filter lives | server-side, on the account | `linkedin/filters.json`, in this repo |
| How it is applied | `search_vacancies` with `useSavedFilters: true` | params on each request |
| How to change it | `update_my_filters`, after confirmation | edit the file, or `sync-filters` |
| Shape | one structured query | a **matrix** of many queries |
| What it filters on | structured metadata onetap parsed | mostly full-text keyword search |

**onetap** has a real saved search: categories, keywords, three workplace groups
each with their own cities and countries, experience levels, employment types,
company size, date posted. Pass `useSavedFilters: true` rather than
transcribing it — a forgotten per-workplace `cities` silently returns worldwide
results.

**LinkedIn has no saved search at all** on the guest API. Job Alerts exist but
live behind a login. So `linkedin/filters.json` *is* the saved filter,
kept in the repo instead of on an account.

### Keep it in sync with onetap

onetap is the source of truth for what the candidate is looking for:

```bash
# save get_my_filters output to /tmp/onetap-filters.json first
node $S/sources/linkedin.mts sync-filters /tmp/onetap-filters.json --dry-run
node $S/sources/linkedin.mts sync-filters /tmp/onetap-filters.json
```

It copies over the keywords, the three workplace groups with their cities and
countries, and the date window. It deliberately does **not** copy categories
(LinkedIn has no equivalent), experience levels (its filter is unreliable), or
green/red words — those are judgement, and judgement lives in `criteria.md`.

It also leaves out every keyword listed under `exclude_keywords` in
`filters.json`, even while onetap still has it. onetap matches structured data
and LinkedIn only full text, so a keyword can earn its place in one and not the
other. Each entry records the measurement behind it: on 2026-09-10 `front-end`
(1 posting no other keyword found — a duplicate of `Frontend`) and `Tailwind`
(9 such postings, none kept, 58% not development at all) were dropped.
Re-measure before adding one — per keyword, count the postings no other
keyword found and how many of those were kept.

### Why it is a matrix

LinkedIn has one location box and one workplace toggle, so it cannot express
what onetap expresses in a single query:

> remote anywhere in one country **OR** hybrid/onsite in two named cities

So the search is a cross product — every keyword × every location group × every
time window — and each cell is fired as its own request. The union of their
results is the feed. 7 keywords × 3 location groups is 21 queries; check the
expansion before spending them:

```bash
node $S/sources/linkedin.mts search --dry-run
```

Narrow a run with `--location remote-poland`, `--keyword React`, or
`--max-pages`, all repeatable.

### Pagination: every query runs to the end

The endpoint serves 10 cards a page and reports no total, so a result set is
finished only when it says so — with a 0-card page. Every page before that
comes back full. There is **no page cap**, and adding one back is a mistake
that hides most of the feed. Measured 2026-09-10, run to the end:

| Query | Postings | Pages | A 3-page cap saw |
|---|---|---|---|
| `React` / Warsaw / 14d | 68 | 9 | 28 |
| `Typescript` / Poland / 14d | 402 | 45 | 28 |

The old `maxPages: 3` default read like a page limit but was really a silent
93% truncation on the broad queries. `--max-pages` still exists for cheap
sampling while iterating; do not use it for a real sweep.

That made a full uncapped 14-day sweep of the original 27 queries roughly
**600–900 search requests** at ~1.75s each — on the order of 20–30 minutes before a single
description is fetched. Run `--dry-run` first, and prefer narrowing by
`--keyword` / `--location` over capping pages when a full sweep is too much.

Because the sample drifts between requests, a page can re-serve cards already
held without the set being exhausted. One such page is pushed through; two in
a row ends the query (`STALL_PAGES` in `linkedin.mts`).

### What actually works, measured 2026-09-10

The endpoint returns a **shifting sample**, not a stable list: the same query
twice, 50 cards each, shared only 27 of ~47 results. That drift is the control
any filter claim has to beat, so comparing result sets alone proves nothing.

- **`keywords` works** — the endpoint is search-driven. This is the main lever.
- **`geoId` works, precisely.** `105076658` returned 30/30 postings in Warsaw;
  `106191263` returned only Pomorskie. A plain `location` string is just as
  good where no geoId is known — `"Gdansk, Poland"` gave 20/20 in the tri-city.
- **`f_TPR` works.** With `r86400` every result was posted today or yesterday;
  with `r1209600` the oldest was 14 days out and nothing fell outside the
  window; without it the same pages reached back to 2025-06-30.
- **`f_WT` is ignored — proven, not assumed.** `f_WT=2` (remote) and `f_WT=1`
  (on-site) are mutually exclusive, yet over 50 cards each they shared 30
  results, *more* overlap than the control run.
- **`f_E` is unreliable** (`f_E=4` returns `Not Applicable` and `Associate`),
  and **`f_JT` is unproven**.

So the real levers are **keywords + geoId/location + `f_TPR`**. Everything else
stays wide and `criteria.md` filters from the description body.

`workplace` in the config is therefore **declared intent, not a filter**. It
records which onetap workplace group a location group came from and rides along
on every posting as `expected_workplace`, so the judge knows what the query was
aiming at. Because the guest backend ignores it, two location groups differing
*only* by workplace are collapsed into one request rather than fired twice —
and a `voyager` backend, which does honour it, would send them separately.

**`expected_workplace` is not evidence.** A posting found by the `remote-poland`
cell has not been confirmed remote by anyone; Gate 3 still reads the location
out of the body.
