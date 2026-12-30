#!/usr/bin/env node
/**
 * One call per step of tailoring, so a resume costs the agent as few turns as possible.
 *
 *   node tailor.mts brief [vacancy.md]   — the rated base, the CV's dated entries, the vacancy
 *   node tailor.mts build --terms="React,Kafka" --core="React" --vacancy=<id>|none <<'EOF' … EOF
 *                                        — gate the blocks, then write the HTML and the PDF
 *
 * Flags of build: --blocks-only (gate, write nothing), --force (overwrite)
 *
 * No flag names a file to read the base from or to write to: the skill runs this without asking,
 * so a path flag would let a draft bring its own skills.csv or overwrite any file.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve as inData } from '../../../lib/data-dir.mts';
import { outputPath, parseBlocks, vacancyProblem, validate, type Blocks } from '../../../lib/render.mts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const SKILLS = resolve(HERE, 'skills.mts');
const RENDER = resolve(ROOT, 'lib/render.mts');
const TOPDF = resolve(ROOT, 'lib/topdf.mts');

interface Skill { name: string; rating: number | null }
interface Rated { name: string; rating: number | null }
/** What `skills.mts check` says about an empty draft: every row the vacancy asks for. */
interface Asked {
  missing: Rated[];
  optionalMissing: Rated[];
  unresolvedVacancyTerms: string[];
}
export interface Coverage {
  missing: Rated[];
  optionalMissing: Rated[];
  weakNotRequired: string[];
  misplaced: { term: string; category: string }[];
}

const run = (script: string, args: string[], input?: string) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', input, cwd: process.cwd() });

function fail(message: string): never {
  console.error(message.trimEnd());
  process.exit(1);
}

function dataFile(name: string): string {
  const path = inData(name);
  if (!existsSync(path)) fail(`No data repo found or ${name} is missing (${path}) — run the setup skill.`);
  return path;
}

function readBase(): Skill[] {
  const r = run(SKILLS, ['list', '--json', `--csv=${dataFile('skills.csv')}`]);
  if (r.status !== 0) fail(r.stderr);
  return JSON.parse(r.stdout) as Skill[];
}

/** The draft is left out on purpose: its items are matched here by row, never re-read from text. */
function askedRows(terms: string[]): Asked {
  const r = run(SKILLS, ['check', '-', ...terms, '--json', `--csv=${dataFile('skills.csv')}`], '');
  if (!r.stdout) fail(r.stderr);
  return JSON.parse(r.stdout) as Asked;
}

/** Only ever names spans of the writer's own Summary, so the posting's file is not echoed back. */
function copiedProblems(summary: string, posting: string): string[] {
  const r = run(SKILLS, ['overlap', '-', posting, '--json', `--csv=${dataFile('skills.csv')}`], summary);
  if (!r.stdout) fail(r.stderr);
  const spans = JSON.parse(r.stdout) as string[];
  return spans.length ? [`Summary copies phrases from the vacancy (rewrite or remove): ${spans.join('; ')}`] : [];
}

// ─────────────────────────────────────────── brief

const DATED = /((?:19|20)\d\d)(?:[-/.](?:0[1-9]|1[0-2]))?\s*(?:[–—-]|to\b)\s*(?:\p{L}{3,12}\.?\s+|\d{1,2}[-/.])?(?:(?:19|20)\d\d|\d\d(?!\d)|present|now|current|today|ongoing|obecnie|teraz|heute)/iu;

export function datedEntries(html: string): string[] {
  const lines = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(p|li|h[1-6]|div|tr)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;|&mdash;/g, '–')
    .replace(/&#(x?)([0-9a-f]+);/gi, (_, hex: string, code: string) => String.fromCodePoint(parseInt(code, hex ? 16 : 10)))
    .replace(/&amp;/g, '&')
    .split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.flatMap((line, i) => {
    const found = DATED.exec(line);
    if (!found) return [];
    // dates alone in their paragraph say nothing about the job: take the line above with them
    const rest = line.replace(new RegExp(DATED, 'giu'), '').replace(/\p{L}{3,12}\.?(?=\s*$)|[^\p{L}]/gu, '');
    const above = lines[i - 1];
    return [rest.length < 3 && above !== undefined && !DATED.test(above) ? `${above} · ${line}` : line];
  });
}

/**
 * The year the user says their commercial software work began. It settles what the dated entries
 * cannot: a job title that does not read as software.
 */
export function softwareSince(config: string, year: number): number | null {
  const { softwareSince: since } = JSON.parse(config) as { softwareSince?: unknown };
  if (since === undefined || since === null) return null;
  if (typeof since === 'number' && Number.isInteger(since) && since >= 1950 && since <= year) return since;
  throw new Error(`softwareSince in data/resume-config.json must be a year such as 2019, not ${JSON.stringify(since)}`);
}

function readSince(year: number): number | null {
  const path = inData('resume-config.json');
  if (!existsSync(path)) return null;
  try {
    return softwareSince(readFileSync(path, 'utf8'), year);
  } catch (error) {
    return fail(`Nothing written. ${(error as Error).message}`);
  }
}

export function brief(skills: Skill[], baseHtml: string, year: number, since: number | null = null): string {
  const line = (rating: number) => skills.filter((s) => s.rating === rating).map((s) => s.name).join('; ');
  const dated = datedEntries(baseHtml);
  return [
    '## Rated base — anything not listed here is never claimed',
    `5: ${line(5)}`,
    `4: ${line(4)}`,
    `3: ${line(3)}`,
    `2: ${line(2)}`,
    '',
    `## Dated entries of the CV (current year ${year})`,
    ...(dated.length || since !== null ? dated : ['none found — ask the user which year to count experience from']),
    ...(since === null ? [] : [`The user counts commercial software experience from ${since}: use that year, not the entries.`]),
    '',
  ].join('\n');
}

// ─────────────────────────────────────────── gates on the prose

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Spellings of a row: "RAG / Retrieval-Augmented Generation" is mentioned by either half. */
const spellings = (name: string) => [name, ...name.split(' / ').filter((p) => p !== name && p !== 'Data')];

/** Other names people write for a row. An alias is judged by its row's rating, never on its own. */
const ALIASES: Record<string, string> = {
  TS: 'TypeScript', JS: 'JavaScript', k8s: 'Kubernetes', golang: 'Go', Postgres: 'PostgreSQL',
  ReactJS: 'React', 'React.js': 'React', NodeJS: 'Node.js', Mongo: 'MongoDB', HTML: 'HTML5', CSS: 'CSS3', OAuth: 'OAuth 2.0',
  Tailwind: 'Tailwind CSS', Prisma: 'Prisma ORM', WebSocket: 'WebSockets', 'Google Cloud': 'GCP',
  'multi-tenant': 'Multi-tenant Systems', 'multi-tenancy': 'Multi-tenant Systems',
};
/** Real technologies that would otherwise pass as two known words ("SQL" + "Server"). */
const KNOWN_UNRATED = ['SQL Server'];

const spellingsOf = (skills: Skill[]) => [
  ...skills.flatMap((skill) => spellings(skill.name).map((spelling) => ({ spelling, skill }))),
  ...Object.entries(ALIASES).flatMap(([spelling, name]) => skills
    .filter((skill) => skill.name === name)
    .map((skill) => ({ spelling, skill }))),
].sort((a, b) => b.spelling.length - a.spelling.length);

/**
 * Common technologies, so that one the base does not back is caught in any case, listed in --terms
 * or not. Names that are also everyday words (Go, Spring, Swift) are left to the other checks.
 */
const KNOWN_TECH = [
  'Kubernetes', 'Kafka', 'Terraform', 'Ansible', 'Jenkins', 'GraphQL', 'gRPC', 'Redis', 'MongoDB', 'PostgreSQL', 'MySQL',
  'SQLite', 'Cassandra', 'DynamoDB', 'Elasticsearch', 'RabbitMQ', 'Snowflake', 'Databricks', 'BigQuery', 'Redshift', 'Oracle',
  'Django', 'Flask', 'FastAPI', 'Laravel', 'Ruby', 'Ruby on Rails', 'Rails', 'Spring Boot', 'ASP.NET', '.NET', 'C#', 'C++',
  'Python', 'Java', 'Kotlin', 'Scala', 'PHP', 'Golang', 'Rust', 'Perl', 'Haskell', 'Elixir', 'Erlang', 'Clojure', 'Solidity',
  'Angular', 'Vue', 'Svelte', 'Nuxt', 'Next.js', 'NestJS', 'React Native', 'Flutter', 'SwiftUI', 'Android', 'iOS',
  'AWS', 'Azure', 'GCP', 'Docker', 'Helm', 'Argo CD', 'Prometheus', 'Grafana', 'Datadog', 'Splunk', 'New Relic',
  'Airflow', 'Hadoop', 'PySpark', 'Apache Spark', 'TensorFlow', 'PyTorch', 'pandas', 'NumPy',
  'Salesforce', 'SAP', 'Shopify', 'Magento', 'WordPress', 'Webflow', 'Figma', 'Webpack', 'Vite',
  'Jest', 'Cypress', 'Playwright', 'Selenium', 'pytest', 'JUnit', 'blockchain', 'Web3',
];

/** What can stand in front of "Developer" or "Engineer" in a software job title. */
const TITLE_TECH = [...KNOWN_TECH, ...Object.keys(ALIASES), 'React', 'Node', 'Node.js', 'TypeScript', 'JavaScript', 'Unity', 'BI',
  // left out of KNOWN_TECH as everyday words; in front of "Developer" they are not
  'Go', 'Swift', 'Spring', 'SQL', 'Symfony', 'Drupal', 'ETL', 'Delphi', 'COBOL'];

export function unlistedTech(blocks: Blocks, skills: Skill[]): string[] {
  const claimable = skills.filter((s) => (s.rating ?? 0) >= 3);
  const prose = [blocks.title, blocks.summary, ...blocks.skills.map((s) => s.category)].join('\n');
  const found = KNOWN_TECH.filter((name) => mention(name).test(prose)
    && !rowOf(name, claimable) && !claimable.some((s) => mention(name).test(s.name))
    && !skills.some((s) => s.name === name)); // a rated row is judged by its rating elsewhere
  return found.length ? [`Title, Summary or a category names technologies the base does not back: ${found.join(', ')}`] : [];
}

/** Names that are also English words, so only their exact case counts. */
const EXACT_CASE = new Set(['Go', 'LESS', 'R', 'JS', 'TS', 'SOLID']);

/** "data pipeline", "Data-Pipelines" and "Data Pipelines" are one name. */
const mention = (name: string) => {
  const words = name.split(/[\s\-/]+/).map(escapeRegex);
  const last = words.length - 1;
  if (last > 0) words[last] = words[last]!.replace(/s$/i, '');
  return new RegExp(
    `(?<![A-Za-z0-9])${words.join('[\\s\\-/]*')}(?:s(?![A-Za-z0-9]))?(?![A-Za-z0-9+#])`,
    EXACT_CASE.has(name) ? 'g' : 'gi',
  );
};

const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#]+/g, '');
const noApi = (s: string) => {
  const cut = key(s).replace(/apis?$/, '');
  return cut.length >= 3 ? cut : key(s);
};
/**
 * "Express" is "Express.js" and "REST" is "REST API". Only a row's own ".js" may be left out: adding
 * one names something else ("SolidJS" is not "SOLID"). A singular passes only for a name of several
 * words ("Design System"): "Redi" is not "Redis".
 */
const same = (row: string, item: string) => noApi(row) === noApi(item)
  || (/\.js$/i.test(row) && key(row) === `${key(item)}js`)
  || key(item) === `${key(row)}s`
  || (row.includes(' ') && key(row) === `${key(item)}s`);

/**
 * The row a skills item names, by spelling only. `skills.mts` matches loosely on purpose, for the
 * agent to judge; nothing judges here, so "Preact" must not pass as "React".
 */
export function rowOf(item: string, skills: Skill[]): Skill | null {
  const all = spellingsOf(skills);
  const found = all.find((c) => key(c.spelling) === key(item)) ?? all.find((c) => same(c.spelling, item));
  return found?.skill ?? null;
}

/** Role wording and area labels: not skills, so they need no row. */
const PLAIN_WORDS = /^(full[- ]?stack|front[- ]?end|back[- ]?end|software|web|cloud|security|ui|ux|ui\/ux)$/i;

/** Capitalised words that claim nothing: seniority, role nouns, area labels and sentence openers. */
const ORDINARY = new Set(`a an and as at for in of on or the to with i o ii iii
  senior mid junior lead staff principal engineer engineers developer architect consultant specialist
  programmer manager software web frontend backend front back end full stack fullstack platform product
  application applications system systems cloud security ui ux team tech technical
  experienced strong hands skilled also works brings comfortable focused deep proven backed known
  combines mentors leads delivers designs ships owns builds building develops creates maintains
  broad versatile practical reliable pragmatic adept proficient accomplished versed specializes
  specializing specialising provides handles drives supports partners turns takes writes applies uses
  focus focuses background beyond plus across currently further end
  middle mobile solution solutions qa associate founding enterprise powered collaborates integrates
  improves optimizes programista starszy młodszy inżynier deweloper oprogramowania entwickler
  softwareentwickler b2b b2c shapes crafts
  contributes solid familiar working engineering experience data weighted practices quality delivery
  architecture leadership collaboration tooling tools databases database languages frameworks testing
  performance integration integrations operations observability devops growth practice design real
  time api apis accessibility covers breadth`.split(/\s+/));

/** A dated line counts only when it names a software role, and is not schooling, sales or an internship. */
const SOFTWARE_ROLE = /\b(front[- ]?end|back[- ]?end|full[- ]?stack|devops|sre|sdet|tech lead|programist(a|ka)|deweloper(ka)?|inżynier oprogramowania|(software|web|app|anwendungs|frontend|backend|fullstack)[- ]?entwickler(in)?)(?!\p{L})/iu;
/**
 * There are too many other developers and engineers to list, so those titles count only with nothing
 * in front of them but how senior or employed, or a word of software, or a technology.
 */
const MODIFIER = /(\s|^)(senior|junior|sr\.?|jr\.?|mid[- ]level|mid|middle|lead|staff|principal|founding|associate|freelance|contract|remote|part[- ]time|infrastructure)\s*$/i;
const SOFTWARE_BEFORE = /(^|[·•|,@:;(/–—]|\s-|\b(19|20)\d\d|\b(present|now|current|gmbh|inc\.?|ltd\.?|llc|software|software development|qa automation|game|database|api|embedded|ui|ux|ios|android|web|mobile|data|cloud|platform|product|application|applications|security|qa|test automation|site reliability|machine learning|ml|ai|front[- ]?end|back[- ]?end|full[- ]?stack|devops))\s*$/i;
/** "Engineer, Aerospace", "Engineer II (Civil)": the field written after the title. */
const FIELD_AFTER = /^(\s+([IVX]+|\d))?\s*[,(–—-]?\s*(aerospace|automotive|mechanical|civil|electrical|electronics|chemical|industrial|structural|marine|biomedical|environmental|mining|petroleum|manufacturing|hardware)\b/i;
const softwareTitle = (line: string) => [...line.matchAll(/\b(developer|programmer|engineer|architect|entwickler(in)?)\b/gi)].some((m) => {
  if (FIELD_AFTER.test(line.slice(m.index + m[0].length))) return false;
  let before = line.slice(0, m.index).trimEnd();
  while (MODIFIER.test(before)) before = before.replace(MODIFIER, '').trimEnd();
  // a fixed list, not the user's base: that also rates domains, and "Telecom Engineer" is not software
  return SOFTWARE_BEFORE.test(before)
    || TITLE_TECH.some((name) => new RegExp(`(?<![A-Za-z0-9])${escapeRegex(name)}-?$`, 'i').test(before));
});
const SCHOOLING = /\b(bsc|msc|b\.sc|m\.sc|b\.?eng|m\.?eng|phd|bachelor|master'?s|master of|degree|diploma|school|college|university|uniwersytet|politechnika|academy|faculty|student|studies|course|bootcamp|intern|internship|trainee|sales)\b/i;
const NOT_CODING = /\b(support|helpdesk|hardware)\b/i;
const isSoftwareWork = (line: string) => (SOFTWARE_ROLE.test(line) || softwareTitle(line))
  && !SCHOOLING.test(line)
  && (!NOT_CODING.test(line) || /\b(developer|software engineer)\b/i.test(line));

/** The CV's software entries bound any "N+ years": which one counts is still the writer's call. */
export function yearsProblem(text: string, dated: string[], year: number, since: number | null = null): string | null {
  if (/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[a-z]+teen|(twen|thir|for|fif|six|seven|eigh|nine)ty|dozen)\b[A-Za-z\s-]{0,25}\b(years?|yrs?)\b|\bdecades?\b/i.test(text)) {
    return 'Write years of experience as "N+ years", in digits';
  }
  const starts = dated.filter((l) => isSoftwareWork(l))
    .flatMap((l) => [...l.matchAll(new RegExp(DATED, 'giu'))].map((m) => Number(m[1])));
  const first = since ?? (starts.length ? Math.min(...starts) : year);
  const most = year - first;
  const claimed = [...text.matchAll(/(\d+)\s*\+?[\s-]*(?:[A-Za-z]+[\s-]+){0,2}?(?:years?|yrs?)\b/gi)].map((m) => Number(m[1]));
  const over = claimed.find((n) => n > most);
  if (over === undefined) return null;
  return since === null
    ? `Title, Summary or a category claims ${over} years, more than the CV's software entries cover (${most}). `
      + 'If an entry is software work under an unusual title, drop the years and tell the user to set softwareSince in data/resume-config.json'
    : `Title, Summary or a category claims ${over} years, more than softwareSince in data/resume-config.json gives (${most})`;
}

/** Ordinary words that are still a skill when the vacancy names them. */
const PRACTICES = new Set(['devops', 'observability', 'qa', 'accessibility', 'leadership', 'testing', 'mobile',
  'performance', 'database', 'databases', 'architecture']);

/** What the lookup over the base cannot see: the posting's own terms that have no row. */
export function borrowedProblems(blocks: Blocks, unresolved: string[], skills: Skill[]): string[] {
  // "migrations" is backed by the row "Database Migrations"
  const claimable = skills.filter((s) => (s.rating ?? 0) >= 3).map((s) => s.name);
  const backed = (term: string) => claimable.some((name) => mention(term).test(name));
  const prose = `${blocks.title}\n${blocks.summary}`;
  const headings = blocks.skills.map((s) => s.category).join('\n');
  const only = (term: string, words: (word: string) => boolean) => term.toLowerCase().split(/\s+/).every(words);
  // "DevOps" may head a line of tools; in a sentence it is a claim and needs a row
  const claimed = (t: string) => (mention(t).test(prose) && !only(t, (w) => ORDINARY.has(w) && !PRACTICES.has(w)))
    || (mention(t).test(headings) && !only(t, (w) => ORDINARY.has(w)));
  const borrowed = unresolved.filter(
    (t) => !PLAIN_WORDS.test(t) && !backed(t) && (rowOf(t, skills)?.rating ?? 0) < 3 && claimed(t),
  );
  return borrowed.length
    ? [`Title, Summary or a category names vacancy terms with no row in the base: ${borrowed.join(', ')}`]
    : [];
}

/** Splits at list separators that are not inside parentheses. */
export const splitOutside = (text: string) => text.split(/[,;|](?![^()]*\))/);

/** A list, keeping whole any row whose own name holds a separator ("HTML, CSS"). */
export function splitList(text: string, skills: Skill[]): string[] {
  const held = skills.map((s) => s.name).filter((name) => splitOutside(name).length > 1);
  const masked = held.reduce((rest, name, i) => rest.replaceAll(name, `\u0000${i}\u0000`), text);
  return splitOutside(masked).map((part) => part.replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)]!));
}

/** The items of a skills line: parentheses group, and "/" splits unless the whole chunk is a row. */
export function itemsOf(line: string, skills: Skill[]): string[] {
  return splitList(line, skills)
    .flatMap((chunk) => (rowOf(chunk, skills) ? [chunk] : chunk.split(/[(),;|]/)))
    .map((item) => item.replace(/[*_`]/g, '').trim())
    .filter(Boolean)
    .flatMap((item) => (item.includes('/') && !rowOf(item, skills) ? item.split('/').map((p) => p.trim()) : [item]));
}

export function skillsShapeProblems(blocks: Blocks, skills: Skill[]): string[] {
  const problems: string[] = [];
  const unknown: string[] = [];
  const weak: string[] = [];
  const repeated: string[] = [];
  const seen = new Map<Skill, string>();
  let total = 0;
  for (const { category, items } of blocks.skills) {
    const bad = mentions(category, skills).filter((s) => s.rating === null || s.rating < 3);
    if (bad.length) problems.push(`Category "${category}" names skills rated below 3: ${bad.map((s) => s.name).join(', ')}`);
    const line = itemsOf(items, skills);
    total += line.length;
    if (line.length > MAX_LINE) problems.push(`Category "${category}" has ${line.length} items, at most ${MAX_LINE}`);
    for (const item of line) {
      const row = rowOf(item, skills);
      if (!row) unknown.push(item);
      else if (row.rating === null || row.rating < 2) weak.push(item);
      else {
        const first = seen.get(row);
        // "TypeScript, TS" is the one allowed repetition: a short form beside its full name
        if (first !== undefined && (key(first) === key(item) || !(SHORT_FORMS.has(item) || SHORT_FORMS.has(first)))) repeated.push(item);
        seen.set(row, item);
      }
    }
  }
  const list = (title: string, items: string[]) => (items.length ? [`${title}: ${items.join(', ')}`] : []);
  return [
    ...problems,
    ...(blocks.skills.length > MAX_CATEGORIES ? [`${blocks.skills.length} categories, at most ${MAX_CATEGORIES}`] : []),
    ...(total > MAX_ITEMS ? [`${total} skills items, at most ${MAX_ITEMS}`] : []),
    ...list('Skills items that are not rows of the base (write the row\'s name or remove)', unknown),
    ...list('Skills has items rated 1 or lower', weak),
    ...list('Skills lists these twice', repeated),
  ];
}

/** Which rows a text mentions, longest first, so "System Design" does not also count as "Design". */
export function mentions(text: string, skills: Skill[]): Skill[] {
  let rest = text;
  const found = new Set<Skill>();
  const unrated = KNOWN_UNRATED.filter((n) => !skills.some((s) => s.name === n))
    .map((name) => ({ spelling: name, skill: { name, rating: null } }));
  // prose says "AWS" for the row "AWS (Lambda, S3)", and that row's rating still applies
  const heads = skills.flatMap((skill) => {
    const head = skill.name.split(' (')[0]!;
    return head !== skill.name && !skills.some((s) => s.name === head) ? [{ spelling: head, skill }] : [];
  });
  const all = [...spellingsOf(skills), ...heads].sort((a, b) => b.spelling.length - a.spelling.length);
  for (const { spelling, skill } of [...unrated, ...all]) {
    const pattern = mention(spelling);
    if (!pattern.test(rest)) continue;
    found.add(skill);
    rest = rest.replace(pattern, ' · ');
  }
  return [...found];
}

const NAME_LIKE = /[A-Z#]|[a-z]\d|\d[a-z]|[a-z]\.[a-z]|\+\+/;

/**
 * A closed vocabulary: a word that looks like a name must come from a claimable row or be ordinary.
 * This is what catches a technology the base has no row for, whatever the writer put in --terms.
 */
export function unbacked(text: string, skills: Skill[], minRating: number, looks = NAME_LIKE): string[] {
  const claimable = skills.filter((s) => (s.rating ?? 0) >= minRating);
  let rest = text;
  for (const { spelling } of spellingsOf(claimable)) rest = rest.replace(mention(spelling), ' ');
  // "REST" alone is backed by the row "REST API"
  const parts = new Set(claimable.flatMap((s) => s.name.toLowerCase().split(/[^a-z0-9+#.]+/)));
  const known = (part: string) => ORDINARY.has(part) || parts.has(part);
  const words = rest.split(/[\s,;:()[\]"'—–/&|]+/).map((w) => w.replace(/^[\-+]+|[.\-]+$/g, ''));
  return [...new Set(words.filter(
    (w) => looks.test(w) && !/^\d+\+?$/.test(w) && !w.toLowerCase().split('-').every(known),
  ))];
}

/**
 * Words a heading is made of. A heading is in Title Case, so there a name ("Flink") looks like any
 * other word, and only a closed list tells them apart. English, like the rest of the vocabulary.
 * Generic words only: a domain or a field ("Payments", "AI") is a claim and needs a row.
 */
const HEADING_WORDS = new Set(`access additional agile analysis analytics animation animations areas assurance asynchronous auth
  authentication authorization automated automation browser browsers build bundling caches caching
  client code collaborative communication compliance component components compute concepts
  concurrency configuration containerization containers content control core cross debugging
  deployment desktop dev development distributed documentation domain domains driven dynamic
  ecosystem editor editors end environment environments error estimation event events
  experimentation expertise external feature features fetching formatting forms foundations
  frontends functional fundamentals general graphics handling high hosting identity industry
  infrastructure interaction interactions interface interfaces internal internationalization job
  jobs key knowledge layout level libraries linting localization logging low management manual maps
  markup measurement mentoring mentorship messaging methodologies methodology methods micro
  microservices migration misc miscellaneous modeling modelling monitoring monorepo monorepos native
  navigation networking non object optimization orchestration oriented other ownership package
  packaging paradigms party patterns persistence pipelines planning platform principles problem
  process processes product production profiling programming project prototyping query querying
  queues relational release reliability rendering reporting research responsibilities responsive
  reviews rich routing runtime runtimes scalability scripting search server serverless side soft
  solving source stack stakeholder state static storage streaming styling technologies technology
  text third to toolchain toolchains types typing unit user validation version virtualization
  visualization ways workflow workflows`.split(/\s+/));

/** Words of the category names that neither a claimable row nor the heading vocabulary explains. */
export const headingProblems = (blocks: Blocks, skills: Skill[]): string[] => {
  const words = unbacked(blocks.skills.map((s) => s.category).join(', '), skills, 3, /\p{L}{2}|[#\d]/u)
    .filter((w) => !w.toLowerCase().split('-').every((part) => HEADING_WORDS.has(part) || ORDINARY.has(part)));
  return words.length ? [`A category name has words no rated row backs (use a plain heading): ${words.join(', ')}`] : [];
};

export function vocabularyProblems(blocks: Blocks, skills: Skill[]): string[] {
  const places: [string, string][] = [['Title', blocks.title], ['Summary', blocks.summary]];
  return [
    ...places.flatMap(([where, text]) => {
      const words = unbacked(text, skills, 3);
      return words.length ? [`${where} has words no rated row backs (reword or drop): ${words.join(', ')}`] : [];
    }),
    ...headingProblems(blocks, skills),
  ];
}

const HEDGE = /hands-on|working knowledge|exposure|familiar/i;
const MAX_KEYWORDS = 14;
const MAX_CATEGORIES = 7;
const MAX_LINE = 14;
const MAX_ITEMS = 60;
const SHORT_FORMS = new Set(['TS', 'JS']);

export function proseProblems(blocks: Blocks, skills: Skill[]): string[] {
  const problems: string[] = [];
  const named = (list: Skill[]) => list.map((s) => `${s.name} (${s.rating ?? 'unrated'})`).join(', ');
  const banned = (text: string) => mentions(text, skills).filter((s) => s.rating === null || s.rating < 3);
  const hedged = (text: string) => mentions(text, skills).filter((s) => s.rating === 3);

  for (const [where, text] of [['Title', blocks.title], ['Summary', blocks.summary]] as const) {
    const bad = banned(text);
    if (bad.length) problems.push(`${where} names skills rated below 3: ${named(bad)}`);
  }
  if (hedged(blocks.title).length) problems.push(`Title names rating-3 skills: ${named(hedged(blocks.title))}`);
  const first = blocks.summary.split(/(?<=[.!?])\s+/)[0] ?? '';
  if (hedged(first).length) problems.push(`Summary sentence 1 names rating-3 skills: ${named(hedged(first))}`);
  for (const sentence of blocks.summary.split(/(?<=[.!?])\s+/).slice(1)) {
    if (hedged(sentence).length && !HEDGE.test(sentence)) {
      problems.push(`Hedge the rating-3 skills ("hands-on experience with"): ${named(hedged(sentence))}`);
    }
  }
  if (hedged(blocks.summary).length > 2) problems.push(`Summary names more than 2 rating-3 skills: ${named(hedged(blocks.summary))}`);

  // the rule is 8–12 technology keywords; the slack is for rows such as Mentoring or SaaS
  const keywords = mentions(blocks.summary, skills).length;
  if (keywords > MAX_KEYWORDS) problems.push(`Summary names ${keywords} skills, at most ${MAX_KEYWORDS}: it reads as keyword stuffing`);

  // years have their own check; a digit inside a row's name (OAuth 2.0, HTML5) is part of the name
  const categories = blocks.skills.map((s) => s.category).join(', ');
  for (const [where, text] of [['Title', blocks.title], ['Summary', blocks.summary], ['A category name', categories]] as const) {
    let bare = text.replace(/\d+\s*\+?[\s-]*(?:[A-Za-z]+[\s-]+){0,2}?(?:years?|yrs?)\b/gi, ' ').replace(/\bB2[BC]\b/g, ' ');
    for (const { spelling } of spellingsOf(skills)) bare = bare.replace(mention(spelling), ' ');
    const numbers = bare.match(/\S*\d\S*|\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[a-z]+teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|tens|dozens?|hundreds?|half|twice|couple of|scores of|zero[- ]downtime|quadrupl\w*|(?:two|three|four|five|ten|hundred|thousand|many)-?fold|thousands?|millions?|billions?|doubl(?:e[ds]?|ing)|tripl(?:e[ds]?|ing)|halv(?:e[ds]?|ing))\b/gi);
    if (numbers) problems.push(`${where} has numbers nothing backs (drop them): ${numbers.join(', ')}`);
  }

  const words = blocks.summary.split(/\s+/).filter(Boolean).length;
  if (words < 40 || words > 75) problems.push(`Summary is ${words} words, must be 40–75`);
  if (/\bI\b(?!\/O)|\b[Mm]y\b|\b[Mm]e\b/.test(blocks.summary)) problems.push('Summary is in the first person');
  return problems;
}

/** Which asked rows the Skills lines hold, and whether rating-2 ones sit where they may. */
export function coverageOf(blocks: Blocks, asked: Asked, skills: Skill[]): Coverage {
  const wanted = new Set([...asked.missing, ...asked.optionalMissing].map((s) => s.name));
  const covered = new Set<string>();
  const weakNotRequired: string[] = [];
  const misplaced: Coverage['misplaced'] = [];
  for (const { category, items } of blocks.skills) {
    const line = itemsOf(items, skills).map((term) => ({ term, row: rowOf(term, skills) }));
    const lastStrong = line.findLastIndex(({ row }) => (row?.rating ?? 0) >= 3);
    line.forEach(({ term, row }, at) => {
      if (!row) return;
      covered.add(row.name);
      if (row.rating !== 2) return;
      if (!wanted.has(row.name)) weakNotRequired.push(term);
      else if (at < lastStrong) misplaced.push({ term, category });
    });
  }
  return {
    missing: asked.missing.filter((s) => !covered.has(s.name)),
    optionalMissing: asked.optionalMissing.filter((s) => !covered.has(s.name)),
    weakNotRequired,
    misplaced,
  };
}

export function coverageProblems(report: Coverage): string[] {
  const list = (title: string, items: string[]) => (items.length ? [`${title}: ${items.join(', ')}`] : []);
  return [
    ...list('Skills misses vacancy requirements rated 3+', report.missing.map((s) => s.name)),
    ...list('Skills has rating-2 items the vacancy did not ask for', report.weakNotRequired),
    ...list('Move these rating-2 items to the end of their line', report.misplaced.map((f) => `${f.term} (${f.category})`)),
  ];
}

/** A blank line ends the Skills block, so categories after it would vanish without a word. */
export function droppedLines(text: string, kept: number): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/[*_`#]/g, '').trim());
  const at = lines.findIndex((l) => /^skills\b/i.test(l));
  if (at === -1) return [];
  // "Skills: Frontend: React" holds its first category on the header's own line
  const all = [lines[at]!.replace(/^skills\s*:?\s*/i, ''), ...lines.slice(at + 1)];
  return all.filter((l) => /^(?:[^:.]|\.(?=\w)){1,60}:\s*\S/.test(l)).length > kept
    ? ['Some category lines were not read: write the Skills categories with no blank lines between them']
    : [];
}

/**
 * The warning the reply opens with when the base lacks the core stack, or null. "," joins
 * requirements that all hold ("React,Go"); "|", "/" or "or" the alternatives of one ("Java|Node.js").
 */
export function coreWarning(core: string, skills: Skill[]): string | null {
  // "AWS" is the row "AWS (Lambda, S3)"
  const listed = (name: string) => (rowOf(name, skills)?.rating ?? 0) >= 2
    || skills.some((s) => (s.rating ?? 0) >= 2 && key(s.name.split(' (')[0]!) === key(name));
  const lacking = core.split(/[,;](?![^()]*\))/)
    .map((one) => (rowOf(one, skills) ? [one] : one.split(/[|/]|\sor\s/i)).map((name) => name.trim()).filter(Boolean))
    .filter((names) => names.length && !names.some((name) => PLAIN_WORDS.test(name) || listed(name)));
  return lacking.length
    ? `**Warning, core stack missing:** ${lacking.map((names) => names.join(' or ')).join(', ')}. The base does not have it and the resume does not claim it.`
    : null;
}

/** The ID in the posting's own onetap.work link; null when it links to none or to several jobs. */
export function postingVacancy(posting: string): string | null {
  const ids = new Set([...posting.matchAll(/onetap\.work\/job\/(?:[\w%-]*-)?([a-z0-9]{20,30})(?![\w-])/g)].map((m) => m[1]!));
  return ids.size === 1 ? [...ids][0]! : null;
}

// ─────────────────────────────────────────── build

async function build(flags: Map<string, string>): Promise<void> {
  const posting = flags.get('posting');
  if (posting !== undefined && !existsSync(posting)) fail(`Nothing written. --posting file not found: ${posting}`);
  const linked = posting === undefined ? null : postingVacancy(readFileSync(posting, 'utf8'));
  if (linked && (flags.get('vacancy') ?? 'none') === 'none') flags.set('vacancy', linked);
  if (!flags.has('vacancy') && !flags.has('blocks-only')) {
    fail('Nothing written. Pass --vacancy="<id>", which autofill finds the resume by, or --vacancy=none when the request names no ID');
  }
  if (flags.get('vacancy') === 'none') flags.delete('vacancy');
  const badId = vacancyProblem(flags);
  if (badId) fail(`Nothing written. ${badId}`);
  const text = readFileSync(0, 'utf8');
  const blocks = parseBlocks(text);
  const incomplete = validate(blocks);
  if (incomplete.length) fail(`Nothing written. ${incomplete.join('; ')}`);

  if (!flags.get('terms')?.trim()) fail('Nothing written. Pass --terms="<every skill the vacancy names>"');
  if (!flags.get('core')?.trim()) {
    fail('Nothing written. Pass --core="<the language or framework the role is built on>", or --core=none when it names none');
  }

  const base = readBase();
  const terms = splitList(flags.get('terms')!, base).map((t) => t.trim()).filter(Boolean);
  // the lookup is given row names, so it judges "k8s" or "HTML" by the row they stand for
  const asked = askedRows(terms.map((t) => rowOf(t, base)?.name ?? t));
  const report = coverageOf(blocks, asked, base);

  const year = new Date().getFullYear();
  const cv = readFileSync(dataFile('CV_Base.html'), 'utf8');
  const years = yearsProblem([blocks.title, blocks.summary, ...blocks.skills.map((s) => s.category)].join('. '), datedEntries(cv), year, readSince(year));
  const problems = [
    ...proseProblems(blocks, base),
    ...(years === null ? [] : [years]),
    ...vocabularyProblems(blocks, base),
    ...borrowedProblems(blocks, terms, base),
    ...unlistedTech(blocks, base),
    ...skillsShapeProblems(blocks, base),
    ...coverageProblems(report),
    ...droppedLines(text, blocks.skills.length),
    ...(posting === undefined ? [] : copiedProblems(blocks.summary, posting)),
  ];
  if (problems.length) fail(`Nothing written. Fix these and run build again:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const items = blocks.skills.reduce((n, s) => n + itemsOf(s.items, base).length, 0);
  const notes = [
    ...(blocks.skills.length < 4 || items < 35 ? [`Thin Skills block: ${blocks.skills.length} categories, ${items} items`] : []),
    ...(asked.unresolvedVacancyTerms.length ? [`Vacancy terms with no clear row: ${asked.unresolvedVacancyTerms.join(', ')}`] : []),
    ...(report.optionalMissing.length ? [`Rated 2, not in the block: ${report.optionalMissing.map((s) => s.name).join(', ')}`] : []),
  ];
  const core = flags.get('core')!.trim();
  const warning = core === 'none' ? null : coreWarning(core, base);
  const opening = warning ? [`Open your reply with this line, in the user's language:\n${warning}`] : [];
  if (flags.has('blocks-only')) return console.log([...opening, 'Blocks pass.', ...notes].join('\n'));

  const planned = outputPath(blocks, flags);
  const pdfOf = (html: string) => html.replace(/\.html$/i, '.pdf');
  // a PDF with no HTML beside it is not ours to replace
  if (!flags.has('force') && existsSync(pdfOf(planned)) && !existsSync(planned)) {
    fail(`Nothing written. ${pdfOf(planned)} already exists — add --force to overwrite`);
  }

  const force = flags.has('force') ? ['--force'] : [];
  const names = ['company', 'vacancy'].flatMap((n) => flags.has(n) ? [`--${n}=${flags.get(n)}`] : []);
  const rendered = run(RENDER, ['-', `--base=${dataFile('CV_Base.html')}`, ...names, ...force], text);
  if (rendered.status !== 0) fail(rendered.stderr);
  const html = resolve(ROOT, rendered.stdout.split('\n')[0] ?? '');
  const target = pdfOf(html);

  if (!flags.has('force') && existsSync(target)) {
    const stale = statSync(target).mtimeMs < statSync(html).mtimeMs;
    notes.unshift(`The PDF already existed and was kept${stale ? '; it is older than the HTML, --force rebuilds it' : ''}`);
  } else {
    const pdf = run(TOPDF, [html, ...force]);
    if (pdf.status !== 0) fail(`HTML written to ${html}, PDF failed:\n${pdf.stderr}`);
  }
  console.log([...opening, `PDF: ${target}`, ...notes].join('\n'));
}

// ─────────────────────────────────────────── main

const USAGE = `Usage:
  node tailor.mts brief [vacancy.md]
  node tailor.mts build --terms="A,B" --core="A"|none --vacancy=<id>|none [--company=Acme] [--posting=<file>] [--blocks-only] [--force]  < blocks`;

const VALUE_FLAGS = ['terms', 'core', 'company', 'vacancy', 'posting'];
const SWITCHES = ['blocks-only', 'force'];

async function main(argv: string[]): Promise<void> {
  const args = argv.slice(2);
  const flags = new Map(args.filter((a) => a.startsWith('--')).map((a) => {
    const at = a.indexOf('=');
    return at === -1 ? [a.slice(2), 'true'] : [a.slice(2, at), a.slice(at + 1)];
  }));
  const [command, file, ...extra] = args.filter((a) => !a.startsWith('--'));
  const bare = args.filter((a) => VALUE_FLAGS.includes(a.slice(2)));
  if (bare.length || extra.length || (command === 'build' && file)) {
    fail(`Nothing written. Write values as --flag="value": ${[...bare, ...(command === 'build' && file ? [file] : extra)].join(' ')}`);
  }

  const stray = [...flags.keys()].filter((f) => !VALUE_FLAGS.includes(f) && !SWITCHES.includes(f));
  if (stray.length) fail(`Nothing written. Unknown flag: --${stray.join(', --')}`);

  if (command === 'brief') {
    const missing = ['skills.csv', 'CV_Base.html'].map((n) => inData(n)).filter((path) => !existsSync(path));
    if (missing.length) {
      console.log(`No data repo found, missing: ${missing.join(', ')}. Write no resume; reply that the setup skill has to run.`);
      return;
    }
    const base = readFileSync(dataFile('CV_Base.html'), 'utf8');
    const year = new Date().getFullYear();
    process.stdout.write(brief(readBase(), base, year, readSince(year)));
    if (file) process.stdout.write(`\n## Vacancy\n${readFileSync(file, 'utf8')}`);
    return;
  }
  if (command === 'build') return build(flags);
  console.error(USAGE);
  process.exit(2);
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv);
}
