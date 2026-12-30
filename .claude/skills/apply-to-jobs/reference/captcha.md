# CAPTCHAs

### CAPTCHAs — tick the box, stop at a challenge

A captcha no longer parks a vacancy by itself. The Applier extension ticks a visible
"I'm not a robot" box (reCAPTCHA v2, hCaptcha) the way a person does: it scrolls the page
with the mouse wheel if the box is off screen, moves the pointer there along a curved,
human-paced path and clicks once — a real, trusted click sent through Chrome's debugger,
in any tab of the user's Chrome (a Simplify form, a hand-filled form, a portal sign-up),
and in any embedded frame. It never touches a picture or audio challenge. Most of the time
the user's own browser passes on the tick alone; when the widget wants more, that is the
one case the user gets.

**When.** Right before Submit — after every field is filled, verified and approved. A tick
expires after about two minutes, so tick last and press Submit straight after it, without
other work in between. The same at a portal's Sign up / Sign in button.

**How.** `autofill_captcha({url: "<the tab's URL>"})` (or `{tab}` from
`autofill_open_and_fill`). It needs `autofill_status` → `extensionConnected: true`; without
the extension, the old rule applies: park the vacancy with the filled tab open. The Chrome
tab comes to the front while it works and Chrome shows "Applier Autofill started debugging
this browser" for a moment — that is the click. On the Applier MCP path
`autofill_submit` does this step itself.

Call it as the MCP tool, never through `curl` or a script in a shell: Claude Code's auto
mode judges each such click on an employer's site on its own and blocks it as often as not.
The run is unattended only when the user has allowed the tool once —
`/permissions` → Allow → `mcp__applier-autofill__autofill_captcha`. Without that rule a refused call is not a `failed`: park the vacancy as for
`challenge` and say in the end-of-run list that the rule is missing. The agent never adds
the rule itself.

| `status` | What it means | What you do |
| --- | --- | --- |
| `none` | no box to tick: no captcha, or an invisible one (v3 badge, invisible v2, Turnstile) | press Submit |
| `solved` / `already-solved` | the box is ticked | press Submit **now** |
| `challenge` | the widget asks for pictures / audio | park: tab stays open, note says "solve the captcha and press Submit" |
| `failed` | no tick (see `note`) | act on the `note` once (below); still `failed` → park as for `challenge` |

Two `failed` notes have a fix: "this tab was open before the extension updated" → reload
the tab, fill the form again, call again; "Chrome's window stays hidden" → the window is on
another desktop or will not come up — say so to the user, it is theirs to show. The tool
brings Chrome's window to the front itself (a hidden page takes no mouse input), so do
not run it while the user is mid-typing elsewhere without warning them in the run's plan.

**After Submit.** Some forms show a captcha only after the first press (BambooHR's
"Please confirm you're not a robot to continue"), and an invisible v2 may open a challenge
then. When the page did not confirm, call `autofill_captcha` again: `solved` → press Submit
once more; `challenge` → park. A captcha is never a reason to retry Submit blindly.

**Record it.** The captcha is a row in `answers.md` like any field: `reCAPTCHA "I'm not a
robot" | ticked by autofill_captcha (solved)` — or `challenge — left to the user`.
