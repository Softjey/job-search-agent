# Adding a source

## Adding a source

`triage.mts` is the only place that knows about source shapes. A new source
needs a `normalise*` function producing the unified record, a branch in
`route` for its write call, and its own "already judged" mechanism. Nothing
about the judgement changes.

Keep reading and writing in separate modules the way LinkedIn does —
`linkedin.mts` needs no credentials and `linkedin-actions.mts` needs a live
session, and a collection run should never be able to fail on an expired
login.
