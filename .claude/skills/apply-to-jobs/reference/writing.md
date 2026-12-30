# Free-text answers

### Essays and "tell us about" questions

A required free-text question about experience, a hard problem, an AI workflow and
the like is **drafted by you, not parked** — including when the form says "no AI" or
"in your own words". The user reads the result; the rules in Phase 4 step 3 decide how
it must read.

1. `node $STORIES find "<the question>"`, then judge titles and tags yourself
   (§ Phase 4 step 4). Ground every clause in one story's Situation/Task/Action/Result.
2. **A story fits cleanly → write it and submit as part of the normal flow.** No
   pause, no question.
3. **Nothing fits, or the best story fits only partly** (the question asks for
   something the story only touches, a different stack, a different kind of problem)
   → still write the best draft, fill the rest of the form, and park the vacancy and offer the user **2–3 distinct drafts** (different stories or
   angles, not one sentence reworded; recommended one first), each with the story it came
   from. A pick → submit it. None fits → the user's comment decides: rewrite, or another
   story.
4. An optional essay stays empty. A "why do you want to work here" box keeps its own
   rule (Phase 4 step 3): the reason is the user's pick.

3. **How a free-text answer must read.** Each rule below is a correction from a
   real submitted form.

   - **Answer the question asked.** "Describe your most relevant experience"
     wants what they worked on and what they did, not the stack list. Re-read the
     question after drafting.
   - **Relevant = matches the vacancy's stack**, not the biggest or newest job.
     `data/profile.json.projects[]` says which project is the example for which
     stack.
   - **Full sentences, first person, natural — like telling a friend what you
     do, at the English level in `profile.languages`.** Plain words, concrete detail (what they did, how long).
     No literary turns ("the backend as my centre of gravity", "from problem to
     production"), no "commercial" before "experience".
   - **"Why do you want to work here?" / "what do you like about our
     product?" are about the employer, not about the user.** Research the company
     (culture page, engineering blog, the product, its security and
     regulatory record), hand the user a list of concrete things one could like,
     and let them pick and say why — the reason is theirs, never inferred and
     never a CV story used as a bridge to the posting. Then write it as the user's
     own reflection: one sentence that frames the thought ("There are many
     reasons why I'd like to work at X, but there are two I'd really want to
     highlight."), then each point in whole sentences that explain
     themselves. Every fact about the company that goes into the text is
     verified first and worded precisely (a competitor "is out of the EU
     market", not "lost its license", if that is what actually happened).
   - **Never tezy, and "shorter" never means fragments.** "Two things. First,
     dogfooding." and "The first is dogfooding: …" were both rejected —
     headline fragments with a justification attached do not read like a
     person. When an answer is too long, cut what repeats a thought already
     made and what was added on top of the user's words (analogies, "it really
     resonated with me", a tail that restates the point); keep every sentence
     whole and the core thought complete.
   - **A project is described by the technologies this employer screens for,
     plus that they owned it.** Architecture level only ("microservices in NestJS
     over PostgreSQL") — never the list of services, what a service does, or
     that the product is theirs.
   - **Nothing from the posting comes back as a claim about the user.** No echoing
     its selling points ("used to taking a problem from analysis to delivery"),
     its framing ("React is the side I support"), or meta-sentences ("which
     matches this role"). No editorial tail on a factual answer — asked for the
     stack, list the stack and stop. Draft from `data/profile.json`, `data/stories.json`
     and the tailored resume, then re-read with the posting closed.
   - **No salary and no links** in a box that did not ask for them; they are in
     the CV.
   - **A skill the user's policy says to mention only when asked stays out** of
     every free-text answer unless the question is about that area.
   - **Salary fields get what a person would type**: a number-only input gets
     `30000`, a short text input gets `30000 netto B2B`. `$SALARY_QUOTE`'s
     `Note` line is for the OneTap note, never for the form.

4. Draft `narrative` fields — 1–2 sentences, grounded only in the tailored
   resume, `data/profile.json` and `data/stories.json`, no new claims. Flag every drafted
   sentence in the run summary. A question naming what the user *built* is not
   narrative: search `data/stories.json` first (`node $STORIES find "<the question>"`),
   and only ask if nothing there really fits.

   `data/stories.json` holds the user's own STAR stories (each tagged with `themes`
   and `stack`) and `about[]` texts, built by the `import-stories` skill. It is
   what makes "describe the hardest problem you solved" answerable without
   inventing anything: pick the story that genuinely fits, compress it to the
   length the field wants, and keep every clause traceable to its
   Situation/Task/Action/Result. `$STORIES find` maps the question onto the
   fixed theme list and shows the stories sharing a theme (`*` marks the shared
   ones); a question that names a technology also pulls stories with that
   `stack`. Each story may carry a `short` (1–2 sentences) — use it as the draft
   for a small box, but while `shortReviewed` is `false` the user has not
   approved it, so flag it like any drafted sentence. "No story shares a theme"
   means ask or park — never stretch a story to fit. A clean fit is written and
   submitted; a partial fit or none is drafted anyway and goes to the user as 2–3 drafts
   to choose from (§ Essays and "tell us about" questions) — not a blank parked
   question. A question about something the user did that has no story at all is
   a gap: tell the user, and the `import-stories` skill is how it gets filled.
