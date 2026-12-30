import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = join(ROOT, '.claude/skills/resume-blocks/skills.mts');

type Row = { name: string; term: string; verdict: string };

const CSV = [
  'section,skill,rating,already_seen',
  'Languages,JavaScript,5,',
  'Languages,TypeScript,5,',
  'Frontend,React,5,',
  'Frontend,Next.js,5,',
  'Frontend,Vue.js,3,',
  'Frontend,Angular,2,',
  'Frontend,"TanStack Query / React Query",4,',
  'Frontend,Remix,,',
  'Backend,Node.js,5,',
  'Backend,REST API,4,',
  'Backend,"CI/CD",4,',
  'Cloud,GCP,3,',
  'Cloud,Azure,1,',
  'Cloud,Kubernetes,0,',
  'Practices,Design Systems,5,',
  'Practices,System Design,3,',
].join('\n');

let dir: string;
let csvPath: string;

const cli = (args: string[], input?: string) => spawnSync(process.execPath, [SCRIPT, ...args, `--csv=${csvPath}`], { encoding: 'utf8', input, cwd: dir });
const json = (args: string[], input?: string) => {
  const r = cli([...args, '--json'], input);
  // `any`: each command prints its own shape, and the assertions are what check it.
  return { code: r.status, body: JSON.parse(r.stdout) as any, stderr: r.stderr };
};
const rateOne = (term: string) => json(['rate', term]).body[0];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'skills-'));
  csvPath = join(dir, 'skills.csv');
  writeFileSync(csvPath, CSV);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('rate verdicts', () => {
  const cases: [string, string, number | null, string][] = [
    ['React', 'React', 5, 'core'],
    ['Vue.js', 'Vue.js', 3, 'support'],
    ['Angular', 'Angular', 2, 'tail'],
    ['Azure', 'Azure', 1, 'weak'],
    ['Kubernetes', 'Kubernetes', 0, 'weak'],
    ['Remix', 'Remix', null, 'unrated'],
  ];
  for (const [term, match, rating, verdict] of cases) {
    it(`${term} → ${verdict}`, () => {
      assert.deepEqual((({ match: m, rating: r, verdict: v }) => ({ match: m, rating: r, verdict: v }))(rateOne(term)), { match, rating, verdict });
    });
  }

  it('a term with no close row is missing, not guessed', () => {
    assert.equal(rateOne('Rust').verdict, 'missing');
    assert.equal(rateOne('Rust').match, null);
  });

  it('spelling variants resolve to the base row', () => {
    assert.equal(rateOne('NextJS').match, 'Next.js');
    assert.equal(rateOne('Node').match, 'Node.js');
    assert.equal(rateOne('REST').match, 'REST API');
  });

  it('one of several spellings in a row matches it', () => {
    assert.equal(rateOne('React Query').match, 'TanStack Query / React Query');
  });

  it('words in a different order are not a confident match', () => {
    const r = rateOne('Design System Architecture');
    assert.notEqual(r.match, 'System Design');
  });

  it('reads terms from stdin when none are given as arguments', () => {
    const r = json(['rate'], 'React\nAzure\n');
    assert.deepEqual(r.body.map((x: Row) => x.verdict), ['core', 'weak']);
  });
});

describe('search and list', () => {
  it('search finds how the base names a skill', () => {
    assert.ok(json(['search', 'react query']).body.some((s: Row) => s.name === 'TanStack Query / React Query'));
  });

  it('list filters by rating and text', () => {
    assert.deepEqual(json(['list', '--min=5', '--grep=script']).body.map((s: Row) => s.name), ['JavaScript', 'TypeScript']);
    assert.deepEqual(json(['list', '--max=1']).body.map((s: Row) => s.name), ['Azure', 'Kubernetes']);
  });

  it('list skips unrated rows when a rating bound is set', () => {
    assert.ok(!json(['list', '--max=5']).body.some((s: Row) => s.name === 'Remix'));
  });
});

describe('check', () => {
  const draft = (text: string) => {
    const p = join(dir, `draft-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(p, text);
    return p;
  };

  it('passes a complete block with weak skills at the tail', () => {
    const p = draft('Frontend: React, Next.js, Vue.js, Angular\nBackend: Node.js, REST API, CI/CD');
    const r = json(['check', p, 'React', 'Vue.js', 'Angular', 'Node.js']);
    assert.equal(r.code, 0);
    assert.deepEqual([r.body.missing, r.body.forbidden, r.body.misplaced, r.body.weakNotRequired], [[], [], [], []]);
  });

  it('reports a required skill rated 3+ that the block forgot', () => {
    const p = draft('Frontend: React, Next.js');
    const r = json(['check', p, 'React', 'Vue.js']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.body.missing.map((s: Row) => s.name), ['Vue.js']);
  });

  it('a rating-2 requirement is optional, not missing', () => {
    const r = json(['check', draft('Frontend: React, Next.js'), 'React', 'Angular']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.body.optionalMissing.map((s: Row) => s.name), ['Angular']);
  });

  it('flags skills rated below 2 or unrated as forbidden', () => {
    const r = json(['check', draft('Cloud: GCP, Azure\nFrontend: React, Remix'), 'GCP']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.body.forbidden.map((s: Row) => s.name).sort(), ['Azure', 'Remix']);
  });

  it('flags a rating-2 skill placed before a stronger one on its line', () => {
    const r = json(['check', draft('Frontend: Angular, React, Next.js'), 'React', 'Angular']);
    assert.deepEqual(r.body.misplaced.map((s: Row) => s.term), ['Angular']);
  });

  it('flags a rating-2 skill the vacancy did not ask for', () => {
    const r = json(['check', draft('Frontend: React, Next.js, Angular'), 'React']);
    assert.deepEqual(r.body.weakNotRequired.map((s: Row) => s.name), ['Angular']);
  });

  it('keeps CI/CD whole and splits an unknown slash pair', () => {
    const r = json(['check', draft('Backend: CI/CD, Node.js\nFrontend: React/Vue.js'), 'React']);
    assert.ok(!r.body.unknown.includes('CI') && !r.body.unknown.includes('CD'));
    assert.ok(!r.body.unknown.includes('React/Vue.js'));
  });

  it('reads items inside parentheses', () => {
    const r = json(['check', draft('Backend: Node.js (REST API), CI/CD'), 'REST API']);
    assert.deepEqual(r.body.missing, []);
  });
});

describe('overlap', () => {
  const file = (text: string) => {
    const p = join(dir, `text-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(p, text);
    return p;
  };
  const shared = (summary: string, vacancy: string) => json(['overlap', file(summary), file(vacancy)]);

  it('reports a copied phrase as the summary writes it, and exits 1', () => {
    const r = shared('Engineer with a Strong testing culture.', '- We value a strong testing culture Jest, Playwright.');
    assert.equal(r.code, 1);
    assert.deepEqual(r.body, ['Strong testing culture']);
  });

  it('reports one maximal span, not its pieces', () => {
    const r = shared('Building fast-paced consumer trading products.', 'Our fast-paced consumer trading products grow.');
    assert.deepEqual(r.body, ['fast-paced consumer trading products']);
  });

  it('ignores stop words when matching and when counting', () => {
    assert.deepEqual(shared('A culture of craft and improvement.', 'culture, craft').body, []);
    assert.deepEqual(shared('Drives the culture of craft and improvement.', 'Culture craft improvement matter.').body, ['culture of craft and improvement']);
    assert.deepEqual(shared('Cares about testing and the culture.', 'testing culture').body, []);
  });

  it('keeps a phrase the base CV next to skills.csv already has', () => {
    const base = mkdtempSync(join(dir, 'base-'));
    const csvCopy = join(base, 'skills.csv');
    writeFileSync(csvCopy, 'skill,rating\nReact,5');
    writeFileSync(join(base, 'CV_Base.html'), '<style>p {}</style><p>Built <b>strong</b>\n  testing culture &amp; more.</p><li>Trading</li><li>products team</li>');
    const run = (text: string) => spawnSync(process.execPath, [SCRIPT, 'overlap', file(text), file(text), `--csv=${csvCopy}`, '--json'], { encoding: 'utf8' });

    assert.deepEqual(JSON.parse(run('A strong testing culture.').stdout), []);
    // list items are separate phrases, so this one is not in the base
    assert.deepEqual(JSON.parse(run('Trading products team.').stdout), ['Trading products team']);
  });

  it('passes a two-word match and exits 0', () => {
    const r = shared('Ships consumer products.', 'Consumer products for everyone.');
    assert.equal(r.code, 0);
    assert.deepEqual(r.body, []);
  });

  it('ignores a skills.csv row, including one spelling of a slash row', () => {
    assert.deepEqual(shared('Uses TanStack React Query.', 'We use TanStack React Query daily.').body, ['TanStack React Query']);
    assert.deepEqual(shared('Knows React Query well.', 'React Query').body, []);
    writeFileSync(csvPath, `${CSV}\nPractices,Event-driven Architecture,3,`);
    try {
      assert.deepEqual(shared('Designs event-driven architecture.', 'An event driven architecture.').body, []);
    } finally {
      writeFileSync(csvPath, CSV);
    }
  });

  it('ignores rows laid end to end, the role name and the years formula', () => {
    assert.deepEqual(shared('TypeScript React Next.js work.', 'TypeScript React Next.js').body, []);
    assert.deepEqual(shared('Senior Frontend Engineer with 6+ years of experience.', 'A Senior Frontend Engineer with 6+ years of experience').body, []);
  });

  it('does not join the items of a list into one span', () => {
    assert.deepEqual(shared('Focused on correctness, speed, testability.', 'correctness, speed, testability').body, []);
  });

  it('matches across a hard-wrapped line in either file', () => {
    assert.deepEqual(shared('Owns real user\nbehaviour.', 'based on real\nuser behaviour').body, ['real user behaviour']);
  });

  it('prints the spans as a list', () => {
    const r = cli(['overlap', file('A strong testing culture.'), file('strong testing culture')]);
    assert.match(r.stdout, /^- strong testing culture$/m);
  });
});

describe('command line', () => {
  it('fails on a csv without skill and rating columns', () => {
    const bad = join(dir, 'bad.csv');
    writeFileSync(bad, 'name,score\nReact,5');
    const r = spawnSync(process.execPath, [SCRIPT, 'rate', 'React', `--csv=${bad}`], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no skill\/rating columns/);
  });

  it('prints usage and exits 2 for an unknown command', () => {
    assert.equal(cli(['frobnicate']).status, 2);
  });
});

describe('check reading the draft from stdin', () => {
  it('takes "-" as the draft path', () => {
    const r = json(['check', '-', 'React'], 'Frontend: React');
    assert.equal(r.code, 0, r.stderr);
  });
});

describe('names that are only a common suffix', () => {
  it('are not matched to each other', () => {
    assert.equal(rateOne('CSS').match, null);
  });
});
