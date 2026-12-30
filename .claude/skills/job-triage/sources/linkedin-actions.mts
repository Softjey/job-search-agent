import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { gunzipSync } from "node:zlib";
import * as dataDir from "../../../../lib/data-dir.mts";
import { Exit, command, exit, log, print, runIfMain, runProgram, type Program } from "../../../../lib/cli.mts";
import { HttpError, NetworkError, type Request, type Response } from "../../../../lib/http.mts";
import { dumps, has } from "../../../../lib/json.mts";
import { shown, strip, stripChars } from "../../../../lib/text.mts";

const DOC = `Act on LinkedIn jobs as the logged-in candidate: dismiss, save, and undo.

This is the *write* half of the LinkedIn source, and unlike \`linkedin.mts\` it
needs a real session — the guest endpoints can read postings but cannot change
anything on the account. Three endpoints, all captured from the live web app:

  POST voyagerJobsDashJobPostingRelevanceFeedback?action=dismiss      -> 201
  POST voyagerJobsDashJobPostingRelevanceFeedback?action=undoDismiss  -> 200
  POST voyagerFeedDashSaveStates/urn:li:fsd_saveState:(SAVE,<urn>)    -> 204

Dismiss is what the "X / Not interested" button on a job card does; the job
stops coming back in search. Save is the bookmark, and its unsave is the same
call with \`saved: false\` — there is no separate endpoint.

Session
  The cookies of a logged-in browser, supplied either as
    - $LINKEDIN_COOKIE, a whole \`Cookie:\` header, or
    - linkedin/session.json, {"cookie": "..."} or {"li_at": ..., "jsessionid": ...}
  \`csrf-token\` is not a separate secret: it is the JSESSIONID value with its
  quotes stripped, so nothing beyond the cookies has to be captured.

Subcommands
  check           confirm the session still works, without touching any job
  dismiss         hide jobs from search ("not interested")
  undo-dismiss    bring them back
  save            bookmark jobs
  unsave          remove the bookmark
  apply           run a verdicts file: SAVED -> save, NOT_INTERESTED -> dismiss

Everything is Node's standard library. Run with node, no install step.`;

const API = "https://www.linkedin.com/voyager/api";
const ME_URL = `${API}/me`;
const feedbackUrl = (action: FeedbackAction) => `${API}/voyagerJobsDashJobPostingRelevanceFeedback?action=${action}`;
const saveUrl = (jobId: string) =>
  `${API}/voyagerFeedDashSaveStates/urn:li:fsd_saveState:(SAVE,urn:li:fsd_jobPosting:${jobId})`;

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

function localTimezone(): string {
  try {
    return realpathSync("/etc/localtime").split("zoneinfo/").slice(1).join("zoneinfo/") || "UTC";
  } catch {
    return "UTC";
  }
}

// Tracking headers. Voyager rejects requests without x-restli-protocol-version;
// the rest is what the web app sends and is cheaper to mirror than to test.
const CLIENT_VERSION = "1.13.46516";
const TRACK = JSON.stringify({
  clientVersion: CLIENT_VERSION,
  mpVersion: CLIENT_VERSION,
  osName: "web",
  timezoneOffset: Math.floor(-new Date().getTimezoneOffset() / 60),
  timezone: localTimezone(),
  deviceFormFactor: "DESKTOP",
  mpName: "voyager-web",
});

// The dismiss endpoint records which surface the click came from. The triage
// run is the search results page, which is what JOB_SEARCH means.
const CHANNEL = "JOB_SEARCH";

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown): boolean =>
  !value || (typeof value === "object" && Object.keys(value).length === 0);

/** `JSON.parse` quotes the text it fails on, and that text can be the session file. */
function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${source} is not valid JSON`);
  }
}

// --------------------------------------------------------------------------
// session
// --------------------------------------------------------------------------

type SessionSource = { cookie: string; origin: string };

/** The Cookie header, from the environment or the session file. */
function loadCookie(): SessionSource {
  const raw = strip(process.env["LINKEDIN_COOKIE"] ?? "");
  if (raw) return { cookie: raw, origin: "$LINKEDIN_COOKIE" };

  const path = dataDir.resolve("linkedin", "session.json");
  if (!existsSync(path)) {
    exit(
      "no LinkedIn session.\n"
      + `  Write one to ${path}:\n`
      + '    {"li_at": "<li_at cookie>", "jsessionid": "ajax:<digits>"}\n'
      + '  or paste a whole Cookie header as {"cookie": "..."},\n'
      + "  or export it as $LINKEDIN_COOKIE.\n"
      + "  Both come from DevTools > Application > Cookies on linkedin.com\n"
      + "  while logged in. The file is gitignored.",
    );
  }
  const session = parseJson(readFileSync(path, "utf8"), path);
  if (!isObject(session)) throw new Error(`${path} is not a JSON object`);
  const field = (...names: string[]): string => {
    const value = names.map((name) => session[name]).find((v) => !isEmpty(v)) ?? "";
    if (typeof value !== "string") throw new Error(`${path}: '${names[0]}' is not a text`);
    return strip(value);
  };
  if (!isEmpty(session["cookie"])) return { cookie: field("cookie"), origin: path };
  const liAt = field("li_at");
  const jsessionid = field("jsessionid", "JSESSIONID");
  if (!liAt || !jsessionid) exit(`${path} needs either 'cookie', or both 'li_at' and 'jsessionid'`);
  return { cookie: `li_at=${liAt}; JSESSIONID="${stripChars(jsessionid, '"')}"`, origin: path };
}

/** LinkedIn's csrf-token is the JSESSIONID value with the quotes stripped. */
function csrfFrom(cookie: string): string {
  for (const part of cookie.split(";")) {
    const [name, ...value] = strip(part).split("=");
    if (name !== "JSESSIONID") continue;
    const token = stripChars(strip(value.join("=")), '"');
    // The value stays out of the message: it is a part of the session.
    if (!token.startsWith("ajax:")) exit("JSESSIONID looks wrong; expected it to start with 'ajax:'");
    return token;
  }
  return exit("no JSESSIONID in the cookie — that cookie carries the csrf token, "
    + "so it has to be copied along with li_at");
}

/** A fresh tracking id per run. Voyager logs it; nothing depends on it. */
const pageInstance = (): string => `urn:li:page:d_flagship3_search_srp_jobs;${randomBytes(16).toString("base64")}`;

// --------------------------------------------------------------------------
// http
// --------------------------------------------------------------------------

type Answer = Response & { reason: string; location: string | undefined };

function requestOnce(url: URL, { method = "GET", headers = {}, body, timeoutSeconds = 30 }: Request): Promise<Answer> {
  return new Promise((resolve, reject) => {
    let isSent = false;
    let isTimedOut = false;
    // Once the request is out, a broken connection does not say whether the write
    // happened, so only a timeout or a failure to send counts as a NetworkError.
    const fail = (error: NodeJS.ErrnoException) => {
      const message = error.message || error.code || error.name;
      reject(isSent && !isTimedOut ? new Error(`no complete answer from LinkedIn: ${message}`) : new NetworkError(message));
    };
    const req = (url.protocol === "http:" ? http : https).request(url, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Length": String(Buffer.byteLength(body)) }), Host: url.host, ...headers },
      // One connection per call: no pool, nothing kept of the session.
      agent: false,
      timeout: timeoutSeconds * 1000,
    }, (res) => {
      const chunks: Buffer[] = [];
      const status = res.statusCode ?? 0;
      const isSuccess = status >= 200 && status < 300;
      const finish = () => {
        const raw = Buffer.concat(chunks);
        const isGzip = isSuccess && res.headers["content-encoding"] === "gzip" && raw.length > 0;
        try {
          resolve({
            status, reason: res.statusMessage ?? "", location: res.headers.location, body: isGzip ? gunzipSync(raw) : raw,
          });
        } catch (error) {
          reject(error);
        }
      };
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", finish);
      res.on("error", isSuccess ? fail : finish);
      // A refusal counts by its status, even when its body never arrives in full:
      // a 401 taken for a timeout would be sent again.
      if (!isSuccess) req.off("error", fail).on("error", finish);
    });
    req.on("finish", () => (isSent = true));
    req.on("timeout", () => {
      isTimedOut = true;
      req.destroy(new Error("timed out"));
    });
    req.on("error", fail);
    req.end(body);
  });
}

/**
 * One request and its redirects. `send` of lib/http.mts serves reads: it reports every
 * broken connection the same way, so a write whose answer was lost would be sent again,
 * and it follows a redirect to the same page ten times. Here it is followed four times.
 */
async function send(target: string, request: Request): Promise<Response> {
  let url = new URL(target);
  let current = request;
  const visits = new Map<string, number>();
  for (;;) {
    const answer = await requestOnce(url, current);
    if (answer.status >= 200 && answer.status < 300) return answer;
    const isFollowed = [301, 302, 303].includes(answer.status) || ([307, 308].includes(answer.status) && current.method === "GET");
    const next = isFollowed && answer.location ? new URL(answer.location, url) : null;
    const seen = next ? visits.get(next.href) ?? 0 : 0;
    if (!next || seen >= 4 || visits.size >= 10) throw new HttpError(answer.status, answer.reason, answer.body);
    visits.set(next.href, seen + 1);
    const dropped = ["content-type"];
    // The session cookie never follows a redirect to another host, or from https to http.
    if (next.origin !== url.origin) dropped.push("cookie", "csrf-token");
    const { body: _, headers = {}, ...rest } = current;
    current = {
      ...rest,
      method: "GET",
      headers: Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.includes(name.toLowerCase()))),
    };
    url = next;
  }
}

/** What tests replace, so that no test reaches LinkedIn or waits out a pause. */
export const io = {
  send,
  async sleep(seconds: number): Promise<void> {
    await new Promise((done) => setTimeout(done, seconds * 1000));
  },
};

type CallOptions = { body?: JsonObject; pem?: string; method?: string };

const TRIES = 3;

class Session {
  readonly origin: string;
  readonly dryRun: boolean;
  readonly #cookie: string;
  readonly #csrf: string;
  readonly #page = pageInstance();

  constructor({ cookie, origin }: SessionSource, dryRun: boolean) {
    this.origin = origin;
    this.dryRun = dryRun;
    this.#cookie = cookie;
    this.#csrf = csrfFrom(cookie);
  }

  #headers(pem: string | undefined): Record<string, string> {
    return {
      Accept: "application/vnd.linkedin.normalized+json+2.1",
      "Accept-Language": "en-US,en;q=0.9",
      "Accept-Encoding": "gzip",
      "Content-Type": "application/json; charset=UTF-8",
      Cookie: this.#cookie,
      "Csrf-Token": this.#csrf,
      Origin: "https://www.linkedin.com",
      Referer: "https://www.linkedin.com/jobs/search-results/",
      "User-Agent": UA,
      "X-Li-Lang": "en_US",
      "X-Li-Page-Instance": this.#page,
      "X-Li-Track": TRACK,
      "X-Restli-Protocol-Version": "2.0.0",
      ...(pem ? { "X-Li-Pem-Metadata": pem } : {}),
    };
  }

  /** One Voyager call. The answer's body is null when it is empty. */
  async call(url: string, { body, pem, method = "POST" }: CallOptions): Promise<{ status: number; body: unknown }> {
    // An id that is not a number could make the parser rewrite the address: `1/../2` names another job.
    if (new URL(url).href !== url) throw new Error(`not a valid address, nothing was sent: ${url}`);
    const request: Request = {
      method,
      headers: this.#headers(pem),
      ...(body ? { body: dumps(body, { ascii: true }) } : {}),
      timeoutSeconds: 30,
    };
    let delay = 3;
    for (let attempt = 1; ; attempt++) {
      const isLast = attempt === TRIES;
      let problem: string;
      try {
        const answer = await io.send(url, request);
        const text = answer.body.toString("utf8");
        return { status: answer.status, body: strip(text) ? parseJson(text, `the answer from ${url}`) : null };
      } catch (error) {
        if (error instanceof HttpError) {
          // An expired or mistyped session is not worth retrying, and the
          // 999 is LinkedIn's "we think you are a bot" answer.
          if ([401, 403, 999].includes(error.status)) {
            exit(
              `LinkedIn refused the session (HTTP ${error.status}) on ${url}\n`
              + `  cookies came from ${this.origin}\n`
              + "  li_at expires and JSESSIONID rotates on logout — re-copy both.",
            );
          }
          if (![429, 500, 502, 503, 504].includes(error.status) || isLast) {
            exit(`HTTP ${error.status} on ${url}\n  ${error.body.subarray(0, 400).toString("utf8")}`);
          }
          problem = `http ${error.status}`;
        } else if (error instanceof NetworkError && !isLast) {
          problem = error.message;
        } else {
          throw error;
        }
      }
      log(`  ${problem}, retrying in ${delay}s\n`);
      await io.sleep(delay);
      delay *= 2;
    }
  }
}

type Pause = readonly [least: number, most: number];

const PAUSE: Pause = [1.2, 2.6];
const SAVE_PAUSE: Pause = [2, 5];

/** These are writes on a real account. Do not machine-gun them. */
const polite = ([least, most]: Pause): Promise<void> => io.sleep(least + (most - least) * Math.random());

// --------------------------------------------------------------------------
// the three actions
// --------------------------------------------------------------------------

type FeedbackAction = "dismiss" | "undoDismiss";

type Result = { job_id: string; action: string } & (
  | { dry_run: true; url: string; body: JsonObject }
  | { status: number; dismissed?: unknown; saved?: boolean; ok: boolean }
);

type Action = (session: Session, jobId: string) => Promise<Result>;

/** The records Voyager sends along with an answer. */
function includedIn(body: unknown): JsonObject[] {
  if (isEmpty(body)) return [];
  if (!isObject(body)) throw new Error("unexpected answer from LinkedIn: not a JSON object");
  return body["included"] === undefined ? [] : body["included"] as JsonObject[];
}

/** dismiss / undoDismiss. Both take the same body and differ only in ?action. */
const feedback = (action: FeedbackAction): Action => async (session, jobId) => {
  const url = feedbackUrl(action);
  const body = {
    jobPostingRelevanceFeedbackUrn: `urn:li:fsd_jobPostingRelevanceFeedback:urn:li:fsd_jobPosting:${jobId}`,
    channel: CHANNEL,
  };
  if (session.dryRun) return { job_id: jobId, action, dry_run: true, url, body };
  const answer = await session.call(url, {
    body,
    pem: `Voyager - Careers - Job Card=job-card-action-${action === "dismiss" ? "dismiss" : "undo-dismiss"}`,
  });

  // The response echoes the resulting state, so the outcome is checkable
  // rather than assumed from the status code.
  let dismissed: unknown = null;
  for (const record of includedIn(answer.body)) {
    if (has(record, "dismissed")) dismissed = record["dismissed"];
  }
  const isExpected = dismissed === null || dismissed === (action === "dismiss");
  return { job_id: jobId, action, status: answer.status, dismissed, ok: [200, 201].includes(answer.status) && isExpected };
};

/** Bookmark or un-bookmark. One endpoint, a patch that flips `saved`. */
const saveState = (saved: boolean): Action => async (session, jobId) => {
  const url = saveUrl(jobId);
  const body = { patch: { $set: { saved } } };
  const action = saved ? "save" : "unsave";
  if (session.dryRun) return { job_id: jobId, action, dry_run: true, url, body };
  const { status } = await session.call(url, {
    body,
    pem: "Voyager - Careers - Job Details=job-details-save-job,"
      + "Voyager - Careers - Critical - careers-api=job-details-save-job",
  });
  // A successful patch answers 204 with an empty body.
  return { job_id: jobId, action, status, saved, ok: [200, 204].includes(status) };
};

type Batch = { label: string; act: Action; pause: Pause };

const BATCHES = {
  dismiss: { label: "dismiss", act: feedback("dismiss"), pause: PAUSE },
  undoDismiss: { label: "undo-dismiss", act: feedback("undoDismiss"), pause: PAUSE },
  save: { label: "save", act: saveState(true), pause: SAVE_PAUSE },
  unsave: { label: "unsave", act: saveState(false), pause: PAUSE },
} satisfies Record<string, Batch>;

type Step = { job_id: string; action: string };
/** Where a batch ended early. Nothing was sent for the steps in `not_sent`. */
type Stopped = Step & { reason: string; not_sent: Step[] };
type Outcome = { results: Result[]; stopped: Stopped | null };

const stepsOf = ({ label }: Batch, jobIds: string[]): Step[] => jobIds.map((job_id) => ({ job_id, action: label }));

/**
 * Apply one action across job ids, one at a time, and report each.
 *
 * A call that fails for good ends the batch, but never loses it: LinkedIn has
 * already carried out the calls before it, and the caller has to record them.
 */
async function runBatch(session: Session, jobIds: string[], batch: Batch): Promise<Outcome> {
  const { label, act, pause } = batch;
  const results: Result[] = [];
  for (const [i, jobId] of jobIds.entries()) {
    if (i) await polite(pause);
    let result: Result;
    try {
      result = await act(session, jobId);
    } catch (error) {
      log(`  [${i + 1}/${jobIds.length}] ${label} ${jobId}: STOPPED\n`);
      if (error instanceof Error && !(error instanceof Exit)) log(`${error.stack}\n`);
      const reason = error instanceof Exit ? String(error.code) : error instanceof Error ? error.message : String(error);
      return { results, stopped: { job_id: jobId, action: label, reason, not_sent: stepsOf(batch, jobIds.slice(i + 1)) } };
    }
    results.push(result);
    const mark = "dry_run" in result ? "dry" : result.ok ? "ok" : "FAILED";
    log(`  [${i + 1}/${jobIds.length}] ${label} ${jobId}: ${mark}\n`);
  }
  return { results, stopped: null };
}

const countFailed = (results: Result[]): number => results.filter((r) => !("dry_run" in r) && !r.ok).length;
const printJson = (data: JsonObject): void => print(dumps(data, { indent: 2, ascii: true }));

function report(summary: JsonObject, { results, stopped }: Outcome): void {
  printJson({ results, ...summary, ...(stopped ? { stopped } : {}) });
  if (stopped) exit(stopped.reason);
  if (countFailed(results)) exit(1);
}

// --------------------------------------------------------------------------
// commands
// --------------------------------------------------------------------------

type GlobalArgs = { dry_run: boolean };

const openSession = (args: GlobalArgs): Session => new Session(loadCookie(), args.dry_run);

/** Prove the session works without changing anything on the account. */
async function check(args: GlobalArgs): Promise<void> {
  const session = openSession(args);
  const { status, body } = await session.call(ME_URL, { method: "GET" });
  const person = includedIn(body).find((record) => record["firstName"]);
  const { firstName, lastName = "" } = person ?? {};
  printJson({
    status,
    ok: status === 200,
    identity: person ? strip(`${shown(firstName)} ${shown(lastName)}`) : null,
    cookie_from: session.origin,
  });
  if (status !== 200) exit(1);
}

const actOnJobs = (batch: Batch) => async (args: GlobalArgs & { job_ids: string[] }): Promise<void> => {
  const outcome = await runBatch(openSession(args), args.job_ids, batch);
  const failed = countFailed(outcome.results);
  report({ done: outcome.results.length - failed, failed }, outcome);
};

/**
 * Turn verdicts into LinkedIn actions: SAVED saves, NOT_INTERESTED dismisses.
 *
 * Input is either triage.mts's `linkedin_actions` block or a bare list of
 * {job_id|ref, verdict}. UNDECIDED and UNREADABLE are left alone — the first
 * has to resurface next run, and the second is already gone from LinkedIn.
 */
async function apply(args: GlobalArgs & { json_file: string | null }): Promise<void> {
  const isStdin = !args.json_file || args.json_file === "-";
  let entries = parseJson(readFileSync(isStdin ? 0 : args.json_file ?? 0, "utf8"), isStdin ? "stdin" : args.json_file ?? "");
  if (isObject(entries)) {
    entries = [entries["linkedin_actions"], entries["verdicts"]].find((block) => !isEmpty(block)) ?? [];
  }
  if (!Array.isArray(entries)) throw new Error("the verdicts are not a list");

  const toSave: string[] = [];
  const toDismiss: string[] = [];
  const skipped: JsonObject[] = [];
  for (const entry of entries as unknown[]) {
    if (!isObject(entry)) throw new Error("a verdict is not a JSON object");
    const { job_id: id, ref = "", verdict } = entry;
    if (isEmpty(id) && typeof ref !== "string") throw new Error("a verdict has no job_id, and its ref is not a text");
    const jobId = isEmpty(id) ? String(ref).slice(String(ref).indexOf(":") + 1) : shown(id);
    if (!jobId) continue;
    if (verdict === "SAVED") toSave.push(jobId);
    else if (verdict === "NOT_INTERESTED") toDismiss.push(jobId);
    else skipped.push({ job_id: jobId, verdict });
  }

  log(`linkedin: ${toSave.length} to save, ${toDismiss.length} to dismiss, ${skipped.length} left alone\n`);
  const session = openSession(args);
  const outcome = await runBatch(session, toSave, BATCHES.save);
  if (outcome.stopped) {
    outcome.stopped.not_sent.push(...stepsOf(BATCHES.dismiss, toDismiss));
  } else {
    if (toSave.length && toDismiss.length) await polite(SAVE_PAUSE);
    const { results, stopped } = await runBatch(session, toDismiss, BATCHES.dismiss);
    outcome.results.push(...results);
    outcome.stopped = stopped;
  }
  report({
    skipped, saved: toSave.length, dismissed: toDismiss.length, failed: countFailed(outcome.results),
  }, outcome);
}

const jobsCommand = (name: string, help: string, batch: Batch) =>
  command<GlobalArgs & { job_ids: string[] }>({
    name,
    help,
    positionals: [{ name: "job_ids", count: "some", help: "LinkedIn numeric job ids" }],
    run: actOnJobs(batch),
  });

const program: Program = {
  name: "linkedin-actions.mts",
  doc: DOC,
  options: [{ flags: ["--dry-run"], kind: "switch", help: "print the calls without sending them" }],
  commands: [
    command<GlobalArgs>({ name: "check", help: "verify the session", run: check }),
    jobsCommand("dismiss", "hide jobs from search", BATCHES.dismiss),
    jobsCommand("undo-dismiss", "bring dismissed jobs back", BATCHES.undoDismiss),
    jobsCommand("save", "bookmark jobs", BATCHES.save),
    jobsCommand("unsave", "remove the bookmark", BATCHES.unsave),
    command<GlobalArgs & { json_file: string | null }>({
      name: "apply",
      help: "run a verdicts file against LinkedIn",
      positionals: [{ name: "json_file", count: "optional", help: "verdicts file (default: stdin)" }],
      run: apply,
    }),
  ],
};

export const main = (argv: string[]): Promise<void> => runProgram(program, argv);

runIfMain(import.meta.url, main);
