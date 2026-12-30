# Recording an answer from the user

### Where an answer from the user is recorded: `qa[]` or `data/stories.json`

Whenever the user gives you an answer — to a parked question, in a review, on their own
initiative — decide where it lives **before** you write it down:

| The answer is… | It goes to |
| --- | --- |
| a fact, a standing rule, a yes/no, a number, a short phrase, something about one employer | `qa[]` — `node $PROFILE_QA add …` |
| **an event**: a project they built, a problem they solved, a conflict, a failure, "what are you proud of", "tell us about a time…" — anything with a situation and what they did about it | **`data/stories.json`** — follow the `import-stories` skill (S/T/A/R, `themes`, `stack`, a `short` version, `stories.mts validate`) |
| a "tell me about yourself" / bio text | `data/stories.json` → `about[]` |

Rules:

- **All stories live in `data/stories.json`; `qa[]` holds only the simple answers.** A story
  is never stored as a `qa[]` answer, not even a short one — `profile-qa.mts add`
  refuses a long `narrative` for this reason. If a question has both a yes/no and an
  example ("Do you have AI experience? Describe it"), `qa[]` gets the one-line "Yes,
  built X" and the example lives in the story.
- The user's own words are the raw material. Write them into the story without adding
  a fact; ask only for the S/T/A/R piece they did not give. The `short` you draft from
  it is what goes into the box now; when the user sees it and says ok, set
  `shortReviewed: true`.
- If a form answer was grounded in a story, say which one in the run's `answers.md`
  (the story id), the way a `qa[]` id is named.
- Spotting an old `narrative` entry in `qa[]` that is really a story (long, tells what
  happened): move it — add the story, `profile-qa.mts remove <id>` — and tell the user.

#### The `qa[]` answer format: `answer`, `value`, `pick`

A `qa[]` entry speaks in two voices, and the extension must never confuse them:

| Field | Who reads it | What it holds |
| --- | --- | --- |
| `answer` | **you** (the agent) | the fact with its how-and-when: `B2B — the compensation anchor is <rate> PLN/h; open to UoP if B2B is unavailable`, `Tick it when the form makes it mandatory` |
| `value` | **a form box** (the extension types it; so do you) | the exact text a person would type: `B2B`, `In 2 weeks`, `3`. `null` means **never typed** — a standing rule only the agent applies |
| `pick` | a list / radio group | what to look for among the options when that is not `answer` (`3-4 years` where the box takes `3`) |

- A **box** receives `value`. A **list or radio** is matched against `pick`, else `answer`
  (its start is what names the option). An entry with no `value` is a legacy one: the
  resolver runs a heuristic over `answer` and hands anything that reads as an instruction
  back as `review`. Give such an entry a `value` rather than relying on that.
- When you record an answer, write `answer` for yourself and `value` for the form
  (`profile-qa.mts add … --value="B2B"`, or `--no-value` for a rule). `add` also needs a
  `--canonical` topic no other entry has and a `--kind` (`fact`, `policy`, `narrative`,
  `employer-specific`), and refuses a `narrative` over 450 characters: that is a story.
  Fix an old entry with
  `profile-qa.mts set-value <id> --value="…" | --no-value | --clear [--pick="…"]`.
  `profile-qa.mts migrate-values` proposes a `value` for every entry that has none
  (dry-run; `--apply` writes), and is safe to re-run.
- **Never type `answer` into a box by hand either**: if the entry has a `value`, that is the
  text; if it is `null`, the entry is a rule you apply (leave a field empty, pick the
  highest option) and not a string.
