# Getting past "I can't"

### Getting past "I can't" — what to try before parking (learned 2026-10-08)

A vacancy parked by an earlier run is not dead. Before leaving one parked again, work this list in order:

1. **Find the real form.** The vacancy's `applyTarget` (or `get_apply_target({vacancyId})` when the record has none) gives the source posting URL. An aggregator copy
   (Himalayas, HexJobs, Indeed "apply on company site") is not the form: follow it to the employer's own
   career site or ATS (Exclusive Networks → its Workday tenant found via the employer's `/kariera` page).
2. **Gates that clear on their own.** A Cloudflare interstitial on Indeed / Himalayas goes away after ~10 s;
   wait and re-navigate, never click it. A visible reCAPTCHA / hCaptcha box is `autofill_captcha` (§ CAPTCHAs);
   `failed: Chrome's window stays hidden` means the window must be on screen — say so once, park, move on.
3. **Account walls are routine** (Taleo, Avature, Workday): Applier **Create account**, then the portal's own button.
4. **Do not trust prefilled data.** Resume parsers (Taleo) write nonsense names/employers — verify every field.
5. **A new fact needed → one batched `AskUserQuestion`** with real options (education dates, "no Electron
   experience"…), then `profile-qa.mts add` so it is never asked again.
6. **Park only what is truly the user's:** a voice/video recording, a CAPTCHA challenge, essays about
   things the user did that no story covers, "current pay" the user does not disclose. Say which, and
   leave the prepared values in `pending.md`.
7. A vacancy that is expired on the source (Indeed "expired") → `ARCHIVED`, not parked.
8. Pay under the floor: the user decides — "not interested" closes it (`NOT_INTERESTED`), "apply anyway" quotes the floor.
