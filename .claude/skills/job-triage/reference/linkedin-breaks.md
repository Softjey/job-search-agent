# When LinkedIn breaks

## When LinkedIn breaks

Undocumented HTML endpoints, changed without notice.

- **`search` returns zero cards for every query** — the search HTML changed, or
  the IP is throttled. Check by hand:
  `curl -A "Mozilla/5.0" "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=React&location=Germany&start=0" | head -50`
- **`fetch` returns `ok: false` for everything** — the description selector
  changed (`show-more-less-html__markup`) or the guest view went behind an auth
  wall. Re-derive the selector from live HTML before touching anything else.
- **Sustained HTTP 429** — the script backs off and retries four times. Beyond
  that the run ends `crashed`; come back later and run `collect` again: it
  resumes from the checkpoint. Leave the ledger unwritten so nothing is lost.
- **`no_network`** — the network was gone for ten minutes. Once it is back,
  `collect` with no flags carries the run on. Leave the ledger unwritten so nothing is lost.
- **`--apply-linkedin` exits on 401/403/999** — the session died. `li_at`
  expires and `JSESSIONID` rotates on every logout, so re-copy both cookies.
  Judgements are unaffected: re-run `route` once the session is back.
- **A save or dismiss answers an unexpected status** — the Voyager endpoints are
  undocumented and versioned by nobody. Re-capture them from DevTools (filter on
  `voyagerJobsDashJobPostingRelevanceFeedback` and `voyagerFeedDashSaveStates`)
  rather than guessing at a new shape.

Report a breakage as a breakage, and carry on with onetap. Never fall back to
judging from search-card titles because the descriptions would not load.
