import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { ENV_VAR } from "../../../../lib/data-dir.mts";
import { Exit } from "../../../../lib/cli.mts";
import { io, main } from "../sources/linkedin-actions.mts";
import { capture, readJsonFile, tempDir, writeJsonFile } from "../../../../lib/tests/helpers.mts";

// Every case was first observed on the Python version, against a server like this one.
// Nothing here reaches LinkedIn: `io.send` is pointed at a server on 127.0.0.1.

const LINKEDIN = "https://www.linkedin.com";
const API = `${LINKEDIN}/voyager/api`;
const FEEDBACK_PATH = "/voyager/api/voyagerJobsDashJobPostingRelevanceFeedback";
const savePath = (id: string) =>
  `/voyager/api/voyagerFeedDashSaveStates/urn:li:fsd_saveState:(SAVE,urn:li:fsd_jobPosting:${id})`;
const feedbackBody = (id: string) =>
  `{"jobPostingRelevanceFeedbackUrn": "urn:li:fsd_jobPostingRelevanceFeedback:urn:li:fsd_jobPosting:${id}", "channel": "JOB_SEARCH"}`;

type Reply = { status: number; headers?: Record<string, string>; body?: string | Buffer } | "close" | "hang" | "hang after 401";
type Seen = { method: string; path: string; headers: [string, string][]; body: string };

const included = (...records: object[]) => JSON.stringify({ data: {}, included: records });
const SAVED: Reply = { status: 204 };
const DISMISSED: Reply = { status: 201, body: included({ other: 1 }, { dismissed: true }) };
const RESTORED: Reply = { status: 200, body: included({ dismissed: false }) };
const ME: Reply = { status: 200, body: included({}, { firstName: "Żan", lastName: "Test" }) };

const REAL_IO = { ...io };
let servers: http.Server[];
let base: string;
let replies: Reply[];
let seen: Seen[];
let sleeps: number[];
let timeouts: (number | undefined)[];
let data: string;
let sessionPath: string;

async function serve(record: Seen[], next: () => Reply | undefined): Promise<string> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const headers = req.rawHeaders.flatMap((name, i): [string, string][] =>
        i % 2 ? [] : [[name, req.rawHeaders[i + 1] ?? ""]]);
      record.push({ method: req.method ?? "", path: req.url ?? "", headers, body });
      const reply = next() ?? SAVED;
      if (reply === "close") return void req.socket.destroy();
      if (reply === "hang") return;
      if (reply === "hang after 401") return void res.writeHead(401, { "content-length": "9" }).write("x");
      res.writeHead(reply.status, reply.headers).end(reply.body);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  [servers, replies, seen, sleeps, timeouts] = [[], [], [], [], []];
  base = await serve(seen, () => replies.shift());
  data = tempDir();
  mkdirSync(join(data, "linkedin"));
  sessionPath = join(data, "linkedin", "session.json");
  writeJsonFile(sessionPath, { li_at: "FAKE", jsessionid: '"ajax:123"' });
  vi.stubEnv(ENV_VAR, data);
  vi.stubEnv("LINKEDIN_COOKIE", undefined);
  Object.assign(io, {
    send: (url, request) => {
      if (!url.startsWith(`${API}/`)) throw new Error(`unexpected address: ${url}`);
      timeouts.push(request.timeoutSeconds);
      return REAL_IO.send(base + url.slice(LINKEDIN.length), { ...request, timeoutSeconds: 0.1 });
    },
    sleep: async (seconds) => void sleeps.push(seconds),
  } satisfies typeof io);
});
afterEach(async () => {
  Object.assign(io, REAL_IO);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

const cli = (...argv: string[]) => capture(() => main(argv));
const json = (out: string) => JSON.parse(out);
const calls = () => seen.map(({ method, path }) => `${method} ${path}`);
const header = (request: Seen | undefined, name: string) => request?.headers.find(([key]) => key === name)?.[1];

function verdictsFile(content: unknown): string {
  const path = join(data, "verdicts.json");
  writeJsonFile(path, content);
  return path;
}

describe("the request", () => {
  const PEM = "Voyager - Careers - Job Details=job-details-save-job,Voyager - Careers - Critical - careers-api=job-details-save-job";

  it("of a save has exactly these headers, in this order", async () => {
    await cli("save", "11");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", path: savePath("11"), body: '{"patch": {"$set": {"saved": true}}}' });
    expect(seen[0]?.headers).toEqual([
      ["Content-Length", "36"],
      ["Host", base.slice("http://".length)],
      ["Accept", "application/vnd.linkedin.normalized+json+2.1"],
      ["Accept-Language", "en-US,en;q=0.9"],
      ["Accept-Encoding", "gzip"],
      ["Content-Type", "application/json; charset=UTF-8"],
      ["Cookie", 'li_at=FAKE; JSESSIONID="ajax:123"'],
      ["Csrf-Token", "ajax:123"],
      ["Origin", LINKEDIN],
      ["Referer", `${LINKEDIN}/jobs/search-results/`],
      ["User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36"],
      ["X-Li-Lang", "en_US"],
      ["X-Li-Page-Instance", expect.stringMatching(/^urn:li:page:d_flagship3_search_srp_jobs;[\w+/]{22}==$/)],
      ["X-Li-Track", expect.stringMatching(
        /^\{"clientVersion":"1\.13\.46516","mpVersion":"1\.13\.46516","osName":"web","timezoneOffset":-?\d+,"timezone":"[^"]+","deviceFormFactor":"DESKTOP","mpName":"voyager-web"\}$/,
      )],
      ["X-Restli-Protocol-Version", "2.0.0"],
      ["X-Li-Pem-Metadata", PEM],
      ["Connection", "close"],
    ]);
    expect(timeouts).toEqual([30]);
  });

  it("of an unsave differs only in the body", async () => {
    await cli("unsave", "11");
    expect(seen[0]).toMatchObject({ method: "POST", path: savePath("11"), body: '{"patch": {"$set": {"saved": false}}}' });
    expect(header(seen[0], "X-Li-Pem-Metadata")).toBe(PEM);
  });

  it("of a dismiss and its undo differ in the action", async () => {
    replies = [DISMISSED, RESTORED];
    await cli("dismiss", "11");
    await cli("undo-dismiss", "11");
    expect(calls()).toEqual([`POST ${FEEDBACK_PATH}?action=dismiss`, `POST ${FEEDBACK_PATH}?action=undoDismiss`]);
    expect(seen.map((r) => r.body)).toEqual([feedbackBody("11"), feedbackBody("11")]);
    expect(seen.map((r) => header(r, "X-Li-Pem-Metadata"))).toEqual([
      "Voyager - Careers - Job Card=job-card-action-dismiss",
      "Voyager - Careers - Job Card=job-card-action-undo-dismiss",
    ]);
  });

  it("of a check is a GET with no body and no job metadata", async () => {
    replies = [ME];
    await cli("check");
    expect(calls()).toEqual(["GET /voyager/api/me"]);
    expect(seen[0]?.body).toBe("");
    const names = seen[0]?.headers.map(([name]) => name);
    expect(names).toContain("Content-Type");
    expect(names).not.toContain("Content-Length");
    expect(names).not.toContain("X-Li-Pem-Metadata");
  });

  it("keeps one page id for the whole run and takes a new one for the next", async () => {
    await cli("save", "11", "22");
    await cli("save", "33");
    const [first, second, third] = seen.map((r) => header(r, "X-Li-Page-Instance"));
    expect(first).toBe(second);
    expect(third).not.toBe(first);
  });

  it("is not sent for an id that would change the address", async () => {
    for (const id of ["1/../2", "../../me", "a b", "é", 'a"b']) {
      expect((await cli("save", id)).code).toContain("not a valid address, nothing was sent");
    }
    expect(seen).toEqual([]);
  });
});

describe("check", () => {
  it("says who is logged in, in ASCII", async () => {
    replies = [ME];
    const { out, err, code } = await cli("check");
    expect(out).toBe(
      `{\n  "status": 200,\n  "ok": true,\n  "identity": "\\u017ban Test",\n  "cookie_from": ${JSON.stringify(sessionPath)}\n}\n`,
    );
    expect([err, code]).toEqual(["", 0]);
  });

  it("reads a gzip answer", async () => {
    replies = [{ status: 200, headers: { "content-encoding": "gzip" }, body: gzipSync(included({ firstName: "A" })) }];
    expect(json((await cli("check")).out).identity).toBe("A");
  });

  it("asks also on a dry run", async () => {
    replies = [ME];
    expect((await cli("--dry-run", "check")).code).toBe(0);
    expect(seen).toHaveLength(1);
  });

  it("is ok without a name, and only with a 200", async () => {
    replies = [{ status: 200, body: "{}" }, { status: 201, body: "{}" }];
    expect(json((await cli("check")).out)).toMatchObject({ ok: true, identity: null });
    const other = await cli("check");
    expect(json(other.out)).toMatchObject({ status: 201, ok: false });
    expect(other.code).toBe(1);
  });

  it("fails on a login page", async () => {
    replies = [{ status: 200, body: "<html>login</html>" }];
    await expect(cli("check")).rejects.toThrow(`the answer from ${API}/me is not valid JSON`);
  });
});

describe("a batch", () => {
  it("goes one call at a time, with a pause between calls", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    let running = 0;
    let most = 0;
    const order: string[] = [];
    const { send } = io;
    io.send = async (url, request) => {
      most = Math.max(most, ++running);
      order.push("call");
      try {
        return await send(url, request);
      } finally {
        running -= 1;
      }
    };
    io.sleep = async (seconds) => {
      expect(running).toBe(0);
      order.push(`pause ${seconds}`);
    };
    const { out, err, code } = await cli("save", "11", "22", "33");
    expect(most).toBe(1);
    expect(order).toEqual(["call", "pause 2", "call", "pause 2", "call"]);
    expect(calls()).toEqual(["11", "22", "33"].map((id) => `POST ${savePath(id)}`));
    expect(err).toBe("  [1/3] save 11: ok\n  [2/3] save 22: ok\n  [3/3] save 33: ok\n");
    expect(json(out)).toEqual({
      results: ["11", "22", "33"].map((id) => ({ job_id: id, action: "save", status: 204, saved: true, ok: true })),
      done: 3,
      failed: 0, unknown: 0,
    });
    expect(code).toBe(0);
  });

  it.each([
    ["save", SAVED, 2, 5],
    ["unsave", SAVED, 1.2, 2.6],
    ["dismiss", DISMISSED, 1.2, 2.6],
    ["undo-dismiss", RESTORED, 1.2, 2.6],
  ] as const)("of %s pauses for its own length", async (name, reply, least, most) => {
    replies = [reply, reply, reply, reply];
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    await cli(name, "1", "2");
    random.mockReturnValue(1);
    await cli(name, "1", "2");
    expect(sleeps).toEqual([least, most]);
  });

  it("goes on after an answer that is not the expected state, and ends with 1", async () => {
    replies = [RESTORED, DISMISSED, { status: 202 }];
    const { out, err, code } = await cli("dismiss", "11", "22", "33");
    expect(err).toBe("  [1/3] dismiss 11: FAILED\n  [2/3] dismiss 22: ok\n  [3/3] dismiss 33: FAILED\n");
    expect(json(out)).toEqual({
      results: [
        { job_id: "11", action: "dismiss", status: 200, dismissed: false, ok: false },
        { job_id: "22", action: "dismiss", status: 201, dismissed: true, ok: true },
        { job_id: "33", action: "dismiss", status: 202, dismissed: null, ok: false },
      ],
      done: 1,
      failed: 2, unknown: 0,
    });
    expect(code).toBe(1);
  });

  it("takes the last state in the answer, and trusts the status when there is none", async () => {
    replies = [{ status: 201, body: included({ dismissed: false }, { dismissed: true }) }, { status: 201, body: "" }];
    const { out } = await cli("dismiss", "11", "22");
    expect(json(out).results).toMatchObject([{ dismissed: true, ok: true }, { dismissed: null, ok: true }]);
  });

  it("does not take a 201 for a save", async () => {
    replies = [{ status: 201 }];
    expect((await cli("save", "11")).code).toBe(1);
  });

  it("sends nothing on a dry run, and still pauses", async () => {
    const { out, err } = await cli("--dry-run", "undo-dismiss", "11", "22");
    expect(seen).toEqual([]);
    expect(sleeps).toHaveLength(1);
    expect(err).toBe("  [1/2] undo-dismiss 11: dry\n  [2/2] undo-dismiss 22: dry\n");
    expect(json(out)).toMatchObject({ done: 2, failed: 0, unknown: 0 });
    expect(json(out).results[0]).toEqual({
      job_id: "11", action: "undoDismiss", dry_run: true, url: `${LINKEDIN}${FEEDBACK_PATH}?action=undoDismiss`,
      body: JSON.parse(feedbackBody("11")),
    });
  });

  it("takes --dry-run only before the subcommand, and refuses it elsewhere", async () => {
    const { err, code } = await cli("dismiss", "11", "--dry-run");
    expect(code).toBe(2);
    expect(err).toContain("unrecognized arguments: --dry-run");
    expect((await cli("save")).code).toBe(2);
    expect(seen).toEqual([]);
  });
});

describe("a refusal", () => {
  it.each([401, 403, 999])("with %i stops the batch at once", async (status) => {
    replies = [SAVED, { status, body: "x" }];
    const { out, err, code } = await cli("save", "11", "22", "33");
    expect(code).toBe(
      `LinkedIn refused the session (HTTP ${status}) on ${LINKEDIN}${savePath("22")}\n`
      + `  cookies came from ${sessionPath}\n`
      + "  li_at expires and JSESSIONID rotates on logout — re-copy both.",
    );
    expect(json(out)).toMatchObject({
      results: [{ job_id: "11", ok: true }], done: 1, failed: 0,
      stopped: { job_id: "22", action: "save", reason: code, not_sent: [{ job_id: "33", action: "save" }] },
    });
    expect(err).toBe("  [1/3] save 11: ok\n  [2/3] save 22: STOPPED\n");
    expect(seen).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
  });

  it("with a 401 counts even when its body never ends", async () => {
    replies = ["hang after 401"];
    expect((await cli("save", "11")).code).toContain("refused the session (HTTP 401)");
    expect(seen).toHaveLength(1);
  });

  it.each([400, 404])("with %i stops the batch and shows the answer", async (status) => {
    replies = [{ status, body: `why ${"é".repeat(300)}` }];
    const { code } = await cli("dismiss", "11", "22");
    expect(code).toBe(`HTTP ${status} on ${LINKEDIN}${FEEDBACK_PATH}?action=dismiss\n  why ${"é".repeat(198)}`);
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it.each([500, 501, 502, 503, 504, 520])("with %i leaves a write unknown: it is not sent again, and the batch goes on", async (status) => {
    replies = [{ status, body: "busy" }, SAVED];
    const { out, err, code } = await cli("save", "11", "22");
    expect(calls()).toEqual([`POST ${savePath("11")}`, `POST ${savePath("22")}`]);
    expect(json(out)).toMatchObject({
      results: [{ job_id: "11", action: "save", unknown: `http ${status}` }, { job_id: "22", ok: true }],
      done: 1, failed: 0, unknown: 1,
    });
    expect(json(out).results[0]).not.toHaveProperty("ok");
    expect(err).toBe(`  [1/2] save 11: UNKNOWN (http ${status})\n  [2/2] save 22: ok\n`);
    expect(code).toBe(1);
  });

  it("that leaves three writes in a row unknown stops the batch", async () => {
    replies = Array(5).fill({ status: 502 });
    const { out, code } = await cli("dismiss", "11", "22", "33", "44");
    expect(code).toBe("3 writes in a row with an unknown outcome");
    expect(json(out)).toMatchObject({ unknown: 3, stopped: { job_id: "33", not_sent: [{ job_id: "44" }] } });
    expect(seen).toHaveLength(3);
  });

  it("counts the unknown writes in a row: an answer in between starts again, a change of action does not", async () => {
    const bad: Reply = { status: 502 };
    replies = [bad, bad, SAVED, bad, bad];
    expect(json((await cli("save", "1", "2", "3", "4", "5")).out)).toMatchObject({ unknown: 4, done: 1 });
    expect(seen).toHaveLength(5);

    seen.length = 0;
    replies = [bad, bad, bad];
    const verdicts = [["1", "SAVED"], ["2", "SAVED"], ["3", "NOT_INTERESTED"], ["4", "NOT_INTERESTED"]]
      .map(([job_id, verdict]) => ({ job_id, verdict }));
    const { out } = await cli("apply", verdictsFile(verdicts));
    expect(json(out)).toMatchObject({
      unknown: 3, stopped: { job_id: "3", action: "dismiss", not_sent: [{ job_id: "4", action: "dismiss" }] },
    });
    expect(seen).toHaveLength(3);
  });

  it.each([429, 500, 502, 503, 504])("with %i is retried by a check", async (status) => {
    replies = [{ status }, ME];
    expect((await cli("check")).code).toBe(0);
    expect(sleeps).toEqual([3]);
  });

  it("with 429 is retried after 3 and 6 seconds, then stops the batch", async () => {
    const status = 429;
    replies = Array(4).fill({ status, body: "busy" });
    const { out, err, code } = await cli("save", "11", "22");
    expect(err).toBe(`  http ${status}, retrying in 3s\n  http ${status}, retrying in 6s\n  [1/2] save 11: STOPPED\n`);
    expect(code).toBe(`HTTP ${status} on ${LINKEDIN}${savePath("11")}\n  busy`);
    expect(json(out)).toMatchObject({ results: [], stopped: { job_id: "11", not_sent: [{ job_id: "22" }] } });
    expect(sleeps).toEqual([3, 6]);
    expect(seen).toHaveLength(3);
  });

  it("that passes repeats the same request, and the next job starts at 3 seconds again", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    replies = [{ status: 429 }, SAVED, { status: 429 }, SAVED];
    expect((await cli("save", "11", "22")).code).toBe(0);
    expect(sleeps).toEqual([3, 2, 3]);
    expect(seen[1]).toEqual(seen[0]);
  });
});

describe("a lost connection", () => {
  it("is not retried once the write is out: it may have happened", async () => {
    replies = ["close"];
    const { out, code } = await cli("save", "11");
    expect(code).toBe(1);
    expect(json(out).results[0].unknown).toContain("no complete answer from LinkedIn");
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("is not retried after a timeout of a write either", async () => {
    replies = ["hang", SAVED];
    const { out, code } = await cli("save", "11");
    expect(code).toBe(1);
    expect(json(out)).toMatchObject({ unknown: 1, failed: 0 });
    expect(json(out).results[0].unknown).toContain("timed out");
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("is retried after a timeout of a check", async () => {
    replies = ["hang", ME];
    expect((await cli("check")).code).toBe(0);
    expect(seen).toHaveLength(2);
  });

  it("is retried twice when nothing could be sent", async () => {
    base = "http://127.0.0.1:1";
    expect((await cli("save", "11", "22")).code).toContain("ECONNREFUSED");
    expect(sleeps).toEqual([3, 6]);
  });
});

describe("an answer that cannot be read", () => {
  it.each<[string, Reply]>([
    ["not JSON", { status: 200, body: "<html>" }],
    ["broken gzip", { status: 200, headers: { "content-encoding": "gzip" }, body: "x" }],
    ["not an object", { status: 200, body: "[1]" }],
    ["records that are not objects", { status: 200, body: '{"included":[null]}' }],
  ])("(%s) leaves the write unknown, and the batch goes on", async (_, reply) => {
    replies = [reply, DISMISSED];
    const { out, code } = await cli("dismiss", "11", "22");
    expect(json(out)).toMatchObject({ results: [{ job_id: "11", unknown: expect.any(String) }, { job_id: "22", ok: true }] });
    expect(code).toBe(1);
    expect(seen).toHaveLength(2);
  });
});

describe("a redirect", () => {
  it.each([301, 302, 303, 307])("with %i to the login page is a refused session", async (status) => {
    replies = [{ status, headers: { location: "/uas/login?x=1" } }];
    expect((await cli("save", "11", "22")).code).toContain("LinkedIn refused the session (HTTP 401)");
    expect(seen).toHaveLength(1);
  });

  it.each<[string, Reply]>([
    ["a 429", { status: 429 }],
    ["a 404", { status: 404 }],
    ["a lost connection", "close"],
  ])("of a write that ends in %s never sends the write again", async (_, reply) => {
    replies = [{ status: 303, headers: { location: "/next" } }, reply];
    const { out } = await cli("save", "11");
    expect(json(out)).toMatchObject({ unknown: 1, results: [{ job_id: "11", unknown: expect.any(String) }] });
    expect(calls()).toEqual([`POST ${savePath("11")}`, "GET /next"]);
  });

  it("of a write that cannot be followed never sends the write again", async () => {
    replies = [{ status: 303, headers: { location: "http://127.0.0.1:1/next" } }];
    expect(json((await cli("save", "11")).out)).toMatchObject({ unknown: 1 });
    expect(seen).toHaveLength(1);
  });

  it.each([302, 307])("with %i and an unreadable address leaves the write unknown", async (status) => {
    replies = [{ status, headers: { location: "http://[" } }, SAVED];
    const { out } = await cli("save", "11", "22");
    expect(json(out)).toMatchObject({ results: [{ job_id: "11", unknown: expect.any(String) }, { job_id: "22", ok: true }] });
    expect(seen).toHaveLength(2);
  });

  it.each([301, 302, 303])("with %i is followed with a GET that has no body", async (status) => {
    replies = [{ status, headers: { location: "/next" } }, SAVED];
    expect((await cli("save", "11")).code).toBe(0);
    expect(calls()).toEqual([`POST ${savePath("11")}`, "GET /next"]);
    expect(seen[1]?.body).toBe("");
    const names = seen[1]?.headers.map(([name]) => name);
    expect(names).toContain("Cookie");
    expect(names).not.toContain("Content-Type");
    expect(names).not.toContain("Content-Length");
  });

  it.each([307, 308])("with %i never repeats a write", async (status) => {
    replies = [{ status, headers: { location: "/elsewhere" }, body: "b" }];
    expect((await cli("save", "11")).code).toBe(`HTTP ${status} on ${LINKEDIN}${savePath("11")}\n  b`);
    expect(seen).toHaveLength(1);
  });

  it("with 307 is followed by a check", async () => {
    replies = [{ status: 307, headers: { location: "/me2" } }, ME];
    expect((await cli("check")).code).toBe(0);
  });

  it("to the same page is followed four times", async () => {
    replies = Array(20).fill({ status: 302, headers: { location: "/voyager/api/me" }, body: "z" });
    expect((await cli("check")).code).toBe(`HTTP 302 on ${API}/me\n  z`);
    expect(seen).toHaveLength(5);
  });

  it("is followed ten times in all", async () => {
    replies = Array.from({ length: 20 }, (_, i) => ({ status: 302, headers: { location: `/p${i}` } }));
    await cli("check");
    expect(seen).toHaveLength(11);
  });

  // The one deliberate change from the Python version, which sent the cookie along.
  it("to another host leaves the session behind", async () => {
    const elsewhere: Seen[] = [];
    const other = await serve(elsewhere, () => ME);
    replies = [{ status: 302, headers: { location: `${other}/x` } }];
    await cli("check");
    expect(elsewhere).toHaveLength(1);
    const names = elsewhere[0]?.headers.map(([name]) => name);
    expect(names).not.toContain("Cookie");
    expect(names).not.toContain("Csrf-Token");
  });
});

describe("the session", () => {
  const cookieSent = async () => {
    seen.length = 0;
    replies = [ME];
    const { out } = await cli("check");
    return { cookie: header(seen[0], "Cookie"), csrf: header(seen[0], "Csrf-Token"), from: json(out).cookie_from };
  };

  it("is built from the two cookies, whatever their quotes and key", async () => {
    writeJsonFile(sessionPath, { li_at: " A ", JSESSIONID: "ajax:2" });
    expect(await cookieSent()).toEqual({ cookie: 'li_at=A; JSESSIONID="ajax:2"', csrf: "ajax:2", from: sessionPath });
  });

  it("can be a whole Cookie header, which wins over the two", async () => {
    writeJsonFile(sessionPath, { cookie: '  a=b=c; JSESSIONID="ajax:9=8" ; li_at=B  ', li_at: "A", jsessionid: "ajax:1" });
    expect(await cookieSent()).toMatchObject({ cookie: 'a=b=c; JSESSIONID="ajax:9=8" ; li_at=B', csrf: "ajax:9=8" });
  });

  it("comes from the environment before the file", async () => {
    vi.stubEnv("LINKEDIN_COOKIE", ' li_at=E; JSESSIONID="ajax:7" ');
    expect(await cookieSent()).toEqual({ cookie: 'li_at=E; JSESSIONID="ajax:7"', csrf: "ajax:7", from: "$LINKEDIN_COOKIE" });
    vi.stubEnv("LINKEDIN_COOKIE", "  ");
    expect((await cookieSent()).from).toBe(sessionPath);
  });

  it("is required, on a dry run and with nothing to do as well", async () => {
    vi.stubEnv(ENV_VAR, join(data, "nowhere"));
    const path = join(data, "nowhere", "linkedin", "session.json");
    const message = `no LinkedIn session.\n  Write one to ${path}:\n`
      + '    {"li_at": "<li_at cookie>", "jsessionid": "ajax:<digits>"}\n'
      + '  or paste a whole Cookie header as {"cookie": "..."},\n'
      + "  or export it as $LINKEDIN_COOKIE.\n"
      + "  Both come from DevTools > Application > Cookies on linkedin.com\n"
      + "  while logged in. The file is gitignored.";
    expect((await cli("save", "11")).code).toBe(message);
    expect((await cli("--dry-run", "save", "11")).code).toBe(message);
    expect((await cli("apply", verdictsFile([]))).code).toBe(message);
    expect(seen).toEqual([]);
  });

  it.each([
    [{}, "needs either 'cookie', or both 'li_at' and 'jsessionid'"],
    [{ li_at: "SECRET" }, "needs either 'cookie', or both 'li_at' and 'jsessionid'"],
    [{ jsessionid: "ajax:SECRET", li_at: "" }, "needs either 'cookie', or both 'li_at' and 'jsessionid'"],
    [{ cookie: "li_at=SECRET" }, "no JSESSIONID in the cookie — that cookie carries the csrf token, so it has to be copied along with li_at"],
    [{ li_at: "x", jsessionid: "SECRETSECRETSECRET" }, "JSESSIONID looks wrong; expected it to start with 'ajax:'"],
  ])("is refused when incomplete: %j", async (session, message) => {
    writeJsonFile(sessionPath, session);
    const { code } = await cli("save", "11");
    expect(code).toContain(message);
    expect(code).not.toContain("SECRET");
    expect(seen).toEqual([]);
  });

  it.each([
    ['{"li_at": SECRET', "is not valid JSON"],
    ["[1]", "is not a JSON object"],
    ['{"li_at": 5, "jsessionid": "ajax:1"}', "'li_at' is not a text"],
    ['{"cookie": "li_at=SECRET\\nX: y; JSESSIONID=ajax:1"}', "Invalid character in header content"],
    ['{"cookie": "li_at=SECRET…; JSESSIONID=ajax:1"}', "Invalid character in header content"],
  ])("never shows in an error about it: %s", async (text, message) => {
    writeFileSync(sessionPath, text);
    const shown = await cli("save", "11").then(({ out, err, code }) => out + err + code, (e: Error) => `${e.stack} ${String(e.cause)}`);
    expect(shown).toContain(message);
    expect(shown).not.toContain("SECRET");
    expect(seen).toEqual([]);
  });

  it("is never printed or written anywhere else", async () => {
    writeJsonFile(sessionPath, { li_at: "SECRET", jsessionid: "ajax:SECRET" });
    const before = readdirSync(data, { recursive: true });
    replies = [SAVED, { status: 500 }, { status: 401 }];
    const { out, err, code } = await cli("save", "11", "22", "33");
    expect(out + err + code).not.toContain("SECRET");
    expect(readdirSync(data, { recursive: true })).toEqual(before);
    expect(readJsonFile(sessionPath)).toEqual({ li_at: "SECRET", jsessionid: "ajax:SECRET" });
  });
});

describe("apply", () => {
  const VERDICTS = [
    { job_id: 11, verdict: "SAVED" },
    { job_id: "22", verdict: "NOT_INTERESTED", action: "dismiss" },
    { ref: "linkedin:33", verdict: "SAVED" },
    { ref: "44", verdict: "UNDECIDED" },
    { verdict: "SAVED" },
    { job_id: "", ref: "linkedin:a:b", verdict: "Ł" },
    { job_id: "55" },
    { job_id: "66", verdict: "NOT_INTERESTED" },
  ];

  it("saves first, then dismisses, and leaves the rest alone", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    replies = [SAVED, SAVED, DISMISSED, DISMISSED];
    const { out, err, code } = await cli("apply", verdictsFile(VERDICTS));
    expect(code).toBe(0);
    expect(calls()).toEqual([
      `POST ${savePath("11")}`, `POST ${savePath("33")}`,
      `POST ${FEEDBACK_PATH}?action=dismiss`, `POST ${FEEDBACK_PATH}?action=dismiss`,
    ]);
    expect(seen.slice(2).map((r) => r.body)).toEqual([feedbackBody("22"), feedbackBody("66")]);
    expect(sleeps).toEqual([5, 5, 2.6]);
    expect(err).toBe(
      "linkedin: 2 to save, 2 to dismiss, 3 left alone\n"
      + "  [1/2] save 11: ok\n  [2/2] save 33: ok\n  [1/2] dismiss 22: ok\n  [2/2] dismiss 66: ok\n",
    );
    expect(Object.keys(json(out))).toEqual(["results", "skipped", "saved", "dismissed", "failed", "unknown"]);
    expect(json(out)).toMatchObject({
      skipped: [{ job_id: "44", verdict: "UNDECIDED" }, { job_id: "a:b", verdict: "Ł" }, { job_id: "55", verdict: null }],
      saved: 2, dismissed: 2, failed: 0,
    });
    expect(out).toContain('"verdict": "\\u0141"');
  });

  it("reads the block that triage writes, or its verdicts when that is empty", async () => {
    await cli("apply", verdictsFile({ linkedin_actions: [VERDICTS[0]], verdicts: [VERDICTS[2]] }));
    await cli("apply", verdictsFile({ linkedin_actions: [], verdicts: [VERDICTS[2]] }));
    expect(calls()).toEqual([`POST ${savePath("11")}`, `POST ${savePath("33")}`]);
    expect(json((await cli("apply", verdictsFile({}))).out)).toEqual({ results: [], skipped: [], saved: 0, dismissed: 0, failed: 0, unknown: 0 });
  });

  it("goes on after a failed item, and stops at a refused one", async () => {
    replies = [SAVED, { status: 201 }, RESTORED, DISMISSED];
    const failed = await cli("apply", verdictsFile(VERDICTS));
    expect(json(failed.out)).toMatchObject({ results: [{ ok: true }, { ok: false }, { ok: false }, { ok: true }], failed: 2 });
    expect(failed.code).toBe(1);
    seen.length = 0;
    replies = [SAVED, { status: 400, body: "bad" }];
    const refused = await cli("apply", verdictsFile(VERDICTS));
    expect(refused.code).toBe(`HTTP 400 on ${LINKEDIN}${savePath("33")}\n  bad`);
    expect(json(refused.out)).toMatchObject({
      results: [{ job_id: "11", action: "save", ok: true }], failed: 0,
      stopped: {
        job_id: "33", action: "save", reason: refused.code,
        not_sent: [{ job_id: "22", action: "dismiss" }, { job_id: "66", action: "dismiss" }],
      },
    });
    expect(seen).toHaveLength(2);
    expect(sleeps.at(-1)).toBeLessThanOrEqual(5);
  });

  it("reports a stop among the dismissals too", async () => {
    replies = [SAVED, SAVED, DISMISSED, { status: 401 }];
    const { out, code } = await cli("apply", verdictsFile(VERDICTS));
    expect(code).toContain("refused the session");
    expect(json(out).results).toHaveLength(3);
    expect(json(out).stopped).toMatchObject({ job_id: "66", action: "dismiss", not_sent: [] });
  });

  it("shows where an unexpected error came from", async () => {
    const { err, out } = await cli("save", "a b");
    expect(err).toContain("linkedin-actions.mts:");
    expect(json(out).stopped.job_id).toBe("a b");
  });

  it.each([[null], ["abc"], [[VERDICTS[0], 1]], [[VERDICTS[0], { ref: null }]], [{ verdicts: { a: 1 } }]])(
    "sends nothing when the input is not a list of verdicts: %j", async (input) => {
      const error = await cli("apply", verdictsFile(input)).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(Exit);
      expect(seen).toEqual([]);
    },
  );

  it.each([["apply", "-"], ["apply"]])("reads stdin as a command: %s %s", (...argv) => {
    const script = fileURLToPath(new URL("../sources/linkedin-actions.mts", import.meta.url));
    const run = spawnSync(process.execPath, [script, "--dry-run", ...argv], {
      input: JSON.stringify([{ job_id: "11", verdict: "SAVED" }]), encoding: "utf8",
    });
    expect(run).toMatchObject({ status: 0, stderr: "linkedin: 1 to save, 0 to dismiss, 0 left alone\n  [1/1] save 11: dry\n" });
    expect(json(run.stdout).results).toEqual([
      { job_id: "11", action: "save", dry_run: true, url: LINKEDIN + savePath("11"), body: { patch: { $set: { saved: true } } } },
    ]);
  });
});
