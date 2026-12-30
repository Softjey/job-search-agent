import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = join(ROOT, '.claude/skills/resume-blocks/tailor.mts');

const CSV = [
  'section,skill,rating,already_seen',
  'L,TypeScript,5,',
  'L,JavaScript,5,',
  'L,Java,0,',
  'L,Go,1,',
  'F,React,5,',
  'F,Next.js,5,',
  'F,Angular,2,',
  'B,Node.js,5,',
  'B,GraphQL,4,',
  'C,GCP,3,',
  'C,Docker,4,',
  'C,Kubernetes,1,',
  'C,OAuth 2.0,3,',
  'C,Redis,3,',
  'A,Data Pipelines,1,',
  'A,System Design,4,',
].join('\n');

const BASE_HTML = '<style>.c{margin:0}</style><p>[Position placeholder]</p><p>[Summary placeholder]</p>'
  + '<p>[skills placeholder]</p><p>Acme · Engineer · 2019 – present</p><p>Built things.</p>';

const SUMMARY = 'Senior Engineer specializing in React, TypeScript and Node.js, building scalable web products for '
  + 'global teams and their customers. Experienced in system design, reusable interfaces, service integration and '
  + 'careful delivery of features from first idea to production. Hands-on experience with GCP, shipping reliable '
  + 'software together with product and design colleagues.';

type Parts = { title?: string; summary?: string; skills?: string };
const blocks = ({ title = 'Senior Engineer', summary = SUMMARY, skills = 'Frontend: React, TypeScript, Next.js' }: Parts = {}) =>
  `**Title:** ${title}\n\n**Summary:** ${summary}\n\n**Skills:**\n${skills}\n`;

let dir: string;
const file = (name: string) => join(dir, name);

const run = (args: string[], input?: string, data = dir, script = SCRIPT) => spawnSync(
  process.execPath,
  [script, ...args],
  { encoding: 'utf8', input, cwd: dir, env: { ...process.env, JOB_TRIAGE_DATA_DIR: data } },
);
/** Fills in the flags every build must decide on, so a test names only the one it is about. */
const tailor = (args: string[], input?: string, data = dir) => run([
  ...args,
  ...(args[0] === 'build' ? ['--core=React', '--vacancy=none'] : []).filter((d) => !args.some((a) => a.startsWith(d.split('=')[0]!))),
], input, data);
const OUT = 'out/Senior-Engineer/CV';
const gate = (parts?: Parts, extra: string[] = []) => tailor(['build', '--terms=React', '--blocks-only', ...extra], blocks(parts));

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tailor-test-'));
  writeFileSync(file('skills.csv'), CSV);
  writeFileSync(file('CV_Base.html'), BASE_HTML);
  writeFileSync(file('vacancy.md'), '# A vacancy\n');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('brief', () => {
  it('lists only claimable skills, the dated CV entries and the vacancy', () => {
    const r = tailor(['brief', 'vacancy.md']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^5: TypeScript; JavaScript; React; Next\.js; Node\.js$/m);
    assert.match(r.stdout, /^2: Angular$/m);
    assert.doesNotMatch(r.stdout, /Kubernetes|Built things|margin/);
    assert.match(r.stdout, /Acme · Engineer · 2019 – present/);
    assert.match(r.stdout, /# A vacancy/);
  });
});

describe('a missing data file', () => {
  it('tells the writer to stop, and still lets the skill load', () => {
    const r = tailor(['brief'], undefined, file('nowhere'));
    assert.equal(r.status, 0);
    assert.match(r.stdout, /setup skill has to run/);
  });
});

describe('build gates', () => {
  it('passes a clean draft', () => {
    const r = gate();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Blocks pass/);
  });

  const rejected: [string, Parts, RegExp][] = [
    ['a low-rated skill in the Summary', { summary: SUMMARY.replace('system design', 'data pipelines') }, /Data Pipelines \(1\)/],
    ['a low-rated skill in the Title', { title: 'Senior Java Engineer' }, /Java \(0\)/],
    ['a rating-3 skill in the Title', { title: 'Senior GCP Engineer' }, /Title names rating-3/],
    ['a rating-3 skill in sentence 1', { summary: SUMMARY.replace('Node.js', 'Redis') }, /sentence 1 names rating-3/],
    ['three rating-3 skills', { summary: SUMMARY.replace('with GCP,', 'with GCP, Redis and OAuth 2.0,') }, /more than 2 rating-3/],
    ['a short Summary', { summary: 'Senior Engineer.' }, /must be 40–75/],
    ['a keyword-stuffed Summary', { summary: `${SUMMARY} JavaScript, Next.js, GraphQL, Docker, OAuth 2.0, Angular, Redis, Java, Go, Kubernetes, Data Pipelines.` }, /reads as keyword stuffing/],
    ['the first person', { summary: `${SUMMARY} I ship.` }, /first person/],
    ['a skill the base rates 1', { skills: 'Frontend: React, Kubernetes' }, /rated 1 or lower: Kubernetes/],
    ['an item that is not in the base', { skills: 'Frontend: React, Zig' }, /not rows of the base.*Zig/],
    ['a rating-2 item nobody asked for', { skills: 'Frontend: React, Angular' }, /did not ask for: Angular/],
  ];
  for (const [name, parts, message] of rejected) {
    it(`rejects ${name}`, () => {
      const r = gate(parts);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, message);
    });
  }

  it('rejects vacancy terms with no row, in the prose or a category', () => {
    const build = (parts?: Parts) => tailor(['build', '--terms=React,Ruby on Rails,Full Stack', '--blocks-only'], blocks(parts));
    for (const parts of [
      { title: 'Senior Ruby on Rails Engineer' },
      { summary: SUMMARY.replace('system design', 'Ruby on Rails') },
      { skills: 'Ruby on Rails: React' },
    ]) assert.match(build(parts).stderr, /no row in the base: Ruby on Rails/);
    assert.equal(build({ title: 'Senior Full Stack Engineer' }).status, 0);
  });

  it('accepts a term that is part of a claimable row, or a plain area word', () => {
    const r = tailor(
      ['build', '--terms=React,design,cloud', '--blocks-only'],
      blocks({ summary: SUMMARY.replace('careful delivery', 'careful design and cloud delivery') }),
    );
    assert.doesNotMatch(r.stderr, /no row in the base/);
  });

  it('rejects more years than the CV dates cover', () => {
    const r = gate({ summary: SUMMARY.replace('Senior Engineer', 'Senior Engineer with 40+ years,') });
    assert.match(r.stderr, /claims 40 years/);
  });

  it('checks category names and overlong items', () => {
    assert.match(gate({ skills: 'Kubernetes: React' }).stderr, /Category "Kubernetes"/);
    assert.match(gate({ skills: 'Frontend: React, shipping large services at a very big scale' }).stderr, /not rows of the base/);
  });

  it('refuses a flag written without =, which would skip the completeness check', () => {
    const r = tailor(['build', '--terms', 'React', '--blocks-only'], blocks());
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--flag="value"/);
  });

  it('does not read I/O as the first person', () => {
    assert.equal(gate({ summary: SUMMARY.replace('reusable interfaces', 'I/O handling') }).status, 0);
  });

  it('does not read ordinary words as skills', () => {
    const r = gate({ summary: SUMMARY.replace('first idea', 'the first go at an idea') });
    assert.equal(r.status, 0, r.stderr);
  });

  it('reports a forgotten vacancy requirement', () => {
    const r = tailor(['build', '--terms=React,GraphQL', '--blocks-only'], blocks());
    assert.match(r.stderr, /misses vacancy requirements rated 3\+: GraphQL/);
  });

  it('has no switch that waves an unknown item through', () => {
    const r = gate({ skills: 'Frontend: React, COBOL' }, ['--allow=COBOL']);
    assert.match(r.stderr, /Unknown flag: --allow/);
  });

  // a technology with no row must not pass even when the writer leaves it out of --terms
  for (const [where, parts] of [
    ['the Summary', { summary: SUMMARY.replace('system design', 'Elixir') }],
    ['the start of a sentence', { summary: `Elixir services. ${SUMMARY}` }],
    ['the Title', { title: 'Senior Rails Engineer' }],
    ['a category name', { skills: 'CoffeeScript: React' }],
    ['a spelling with a digit', { summary: SUMMARY.replace('system design', 'web3') }],
  ] as [string, Parts][]) {
    it(`rejects a technology with no row, unlisted in --terms, in ${where}`, () => {
      assert.match(gate(parts).stderr, /no rated row backs/);
    });
  }

  it('judges an alias by its row', () => {
    assert.equal(gate({ skills: 'Frontend: React, TypeScript, TS, ReactJS' }).status, 1, 'ReactJS repeats React');
    assert.equal(gate({ skills: 'Frontend: React, TypeScript, TS' }).status, 0);
    assert.match(gate({ summary: SUMMARY.replace('system design', 'golang') }).stderr, /Go \(1\)/);
    assert.match(gate({ skills: 'Cloud: React, k8s' }).stderr, /rated 1 or lower: k8s/);
  });

  // skills.mjs matches loosely for a human-judged lookup; the gate must not
  for (const item of ['Preact', 'MSSQL', 'DB', 'UI', 'CSS']) {
    it(`does not accept ${item} as a near match of another row`, () => {
      assert.match(gate({ skills: `Frontend: React, ${item}` }).stderr, new RegExp(`not rows of the base.*${item}`));
    });
  }

  it('accepts the plain spelling variants of a row', () => {
    const r = gate({ skills: 'Frontend: React, NextJS, NodeJS, System Design, Redis' });
    assert.equal(r.status, 0, r.stderr);
  });

  it('accepts part of a row name, and an ordinary heading', () => {
    const r = gate({
      summary: SUMMARY.replace('system design', 'System'),
      skills: 'Messaging & Experimentation: React, TypeScript',
    });
    assert.equal(r.status, 0, r.stderr);
  });

  it('does not strip the s of a name that ends in one', () => {
    assert.match(gate({ skills: 'Frontend: React, Redi' }).stderr, /not rows of the base.*Redi/);
    assert.equal(gate({ skills: 'Cloud: React, Redis' }).status, 0);
  });

  it('caps a line, the block and repeats', () => {
    assert.match(gate({ skills: 'Frontend: React, React' }).stderr, /lists these twice: React/);
    assert.match(gate({ skills: Array.from({ length: 8 }, (_, i) => `C${'abcdefgh'[i]}: React`).join('\n') }).stderr, /8 categories/);
    assert.match(gate({ skills: `Frontend: ${Array.from({ length: 15 }, () => 'React').join(', ')}` }).stderr, /15 items/);
  });

  it('writes nothing when a gate fails, and the file when all pass', () => {
    const out = file(`${OUT}.html`);
    const build = (parts?: Parts) => tailor(['build', '--terms=React'], blocks(parts));
    build({ title: 'Senior Java Engineer' });
    assert.equal(existsSync(out), false);
    // PDF needs a browser, so only the HTML step is asserted here
    build();
    assert.match(readFileSync(out, 'utf8'), /Senior Engineer/);
  }, 30_000); // the build also starts a browser for the PDF, which is slow on a cold CI runner

  it('rejects a Summary phrase copied from the posting, without echoing the posting', () => {
    writeFileSync(file('posting.md'), 'We expect careful delivery of features from first idea to production.\nSecret line.\n');
    const r = gate(undefined, ['--posting=posting.md']);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /copies phrases from the vacancy.*careful delivery of features/);
    assert.doesNotMatch(r.stderr, /Secret line/);
    assert.equal(gate(undefined, ['--posting=vacancy.md']).status, 0);
    assert.match(gate(undefined, ['--posting=nope.md']).stderr, /--posting file not found/);
  });

  it('takes no flag that names a file to write, or another base', () => {
    for (const flag of ['--out=/tmp/x', '--csv=fake.csv', '--base=fake.html']) {
      assert.match(tailor(['build', '--terms=React', flag], blocks()).stderr, /Unknown flag/);
    }
  });

  for (const [name, summary] of [
    ['a singular of a low-rated row', 'a data pipeline'],
    ['a hyphenated low-rated row', 'data-pipelines'],
    ['a known technology made of two row words', 'SQL Server'],
    ['a lower-case low-rated row', 'java'],
  ] as [string, string][]) {
    it(`rejects ${name}`, () => {
      assert.equal(gate({ summary: SUMMARY.replace('system design', summary) }).status, 1);
    });
  }

  for (const years of ['ten years of experience', '40+ yrs of experience', 'a 40-year background', '40+ professional years', 'two decades']) {
    it(`rejects "${years}"`, () => {
      assert.match(gate({ summary: `${SUMMARY} Brings ${years}.` }).stderr, /years/);
    });
  }

  it('counts years from software entries only', () => {
    writeFileSync(file('CV_Base.html'), `${BASE_HTML}<p>Shop · Hardware support · 1990 – 1995</p>`);
    const r = gate({ summary: SUMMARY.replace('Senior Engineer', 'Senior Engineer with 30+ years,') });
    writeFileSync(file('CV_Base.html'), BASE_HTML);
    assert.match(r.stderr, /claims 30 years/);
  });

  it('requires a hedge on a rating-3 skill', () => {
    const r = gate({ summary: SUMMARY.replace('Hands-on experience with GCP,', 'GCP knowledge supports') });
    assert.match(r.stderr, /Hedge the rating-3/);
  });

  it('keeps a rating-3 or lower skill out of a category name', () => {
    assert.match(gate({ skills: 'Angular: React' }).stderr, /Category "Angular" names skills rated below 3/);
  });

  it('accepts a short name of a rated row', () => {
    const r = gate({ skills: 'Cloud: React, OAuth' });
    assert.equal(r.status, 0, r.stderr);
  });

  it('does not accept a library as the row its name starts with', () => {
    assert.match(gate({ skills: 'Frontend: React, ReactiveJS' }).stderr, /not rows of the base/);
    assert.match(gate({ skills: 'Frontend: React, AngularJS' }).stderr, /not rows of the base.*AngularJS/);
    for (const lib of ['three.js', 'Solid.js', 'chart.js']) {
      assert.match(gate({ summary: SUMMARY.replace('system design', lib) }).stderr, /no rated row backs/);
    }
    assert.equal(gate({ skills: 'Frontend: React.js, NextJS, Node' }).status, 0);
  });

  it('reads an alias in --terms as its row', () => {
    const r = tailor(['build', '--terms=React,JS,TS,CSS', '--blocks-only'], blocks({ skills: 'Frontend: React, JS, TS' }));
    assert.doesNotMatch(r.stderr, /SQL/);
    assert.doesNotMatch(r.stderr, /did not ask for/);
  });

  for (const claim of ['for 12 million users', 'cutting load time by 60%', 'since 2010', 'for millions of users']) {
    it(`rejects the invented number in "${claim}"`, () => {
      assert.match(gate({ summary: SUMMARY.replace('for their customers', claim).replace('system design', `system design ${claim}`) }).stderr, /numbers nothing backs/);
    });
  }

  it('rejects spelled-out tens of years, and counts nothing from a CV without software entries', () => {
    assert.match(gate({ summary: `${SUMMARY} Brings thirty years of experience.` }).stderr, /in digits/);
    writeFileSync(file('CV_Base.html'), BASE_HTML.replace('Acme · Engineer', 'Shop · Hardware support'));
    const r = gate({ summary: SUMMARY.replace('Senior Engineer', 'Senior Engineer with 3+ years,') });
    writeFileSync(file('CV_Base.html'), BASE_HTML);
    assert.match(r.stderr, /claims 3 years/);
  });

  it('accepts OAuth 2.0 and B2B, which only look like numbers', () => {
    const r = gate({ summary: SUMMARY.replace('with GCP', 'with OAuth 2.0').replace('web products', 'B2B web products') });
    assert.equal(r.status, 0, r.stderr);
  });
});

describe('round 3 regressions', () => {
  const lib = () => import('../tailor.mts');

  it('lets every rated row pass coverage and shape, however it is named', async () => {
    const { coverageOf, itemsOf, skillsShapeProblems } = await lib();
    const names = ['Accessibility (a11y)', 'CI/CD (GitHub Actions)', 'Vue (2/3)', 'AWS (S3, EC2)',
      'Building and scaling large distributed systems'];
    const skills = names.map((name) => ({ name, rating: 4 }));
    for (const skill of skills) {
      const block = { title: '', summary: '', skills: [{ category: 'Tools', items: skill.name }] };
      assert.deepEqual(itemsOf(skill.name, skills), [skill.name]);
      assert.deepEqual(skillsShapeProblems(block, skills), []);
      assert.deepEqual(coverageOf(block, { missing: [skill], optionalMissing: [], unresolvedVacancyTerms: [] }, skills).missing, []);
    }
  });

  it('reads the common ways a CV writes dates', async () => {
    const { datedEntries, yearsProblem } = await lib();
    for (const range of ['Feb 2020 – Jan 2022', '03/2019 - 05/2021', '2019-03 – 2021-05', '2019 – Today', '2019–21', '2019 &#8211; 2021']) {
      const dated = datedEntries(`<p>Acme · Developer · ${range}</p>`);
      assert.equal(dated.length, 1, range);
      assert.equal(yearsProblem('5+ years', dated, 2026), null, range);
    }
  });

  it('counts no years from school, other jobs or a bare date', async () => {
    const { datedEntries, yearsProblem } = await lib();
    for (const line of ['BSc Software Engineering · 2008 – 2012', 'High School · 2005 – 2008', 'PhD Physics · 2005 – 2010',
      'Barista · Cafe · 2005 – 2010', 'Software sales · 2005 – 2010', '2005 – 2010']) {
      const dated = datedEntries(`<p>${line}</p><p>Acme · Developer · 2020 – present</p>`);
      assert.match(yearsProblem('15+ years', dated, 2026) ?? '', /cover \(6\)/, line);
    }
    assert.equal(yearsProblem('10+ years', datedEntries('<p>Backend Developer, Acme</p><p>2014 – present</p>'), 2026), null);
  });

  it('checks the title for invented years and numbers', () => {
    assert.match(gate({ title: '30+ yrs Senior Engineer' }).stderr, /claims 30 years/);
    assert.match(gate({ title: 'Senior Engineer 500' }).stderr, /Title has numbers/);
    assert.match(gate({ summary: `${SUMMARY} Leading ten engineers.` }).stderr, /numbers nothing backs.*ten/);
    assert.match(gate({ summary: `${SUMMARY} Doubling revenue.` }).stderr, /numbers nothing backs.*Doubling/);
  });

  it('needs a row for a practice claimed in a sentence, not for one heading a line', () => {
    const build = (parts?: Parts) => tailor(['build', '--terms=React,DevOps,Observability', '--blocks-only'], blocks(parts));
    assert.match(build({ summary: `${SUMMARY} Experienced in observability.` }).stderr, /no row in the base: Observability/);
    const r = build({ skills: 'DevOps: React' });
    assert.equal(r.status, 0, r.stderr);
  });

  it('fails when a blank line would drop a category', () => {
    assert.match(gate({ skills: 'Frontend: React\n\nBackend: Node.js, Kubernetes' }).stderr, /no blank lines/);
  });

  it('never replaces a PDF unless told to', () => {
    const data = mkdtempSync(join(tmpdir(), 'tailor-pdf-'));
    for (const name of ['skills.csv', 'CV_Base.html']) writeFileSync(join(data, name), readFileSync(file(name)));
    mkdirSync(join(data, 'out/Senior-Engineer'), { recursive: true });
    writeFileSync(join(data, `${OUT}.pdf`), 'mine');
    const alone = tailor(['build', '--terms=React'], blocks(), data);
    assert.match(alone.stderr, /already exists/);
    assert.equal(existsSync(join(data, `${OUT}.html`)), false);

    rmSync(join(data, `${OUT}.pdf`));
    tailor(['build', '--terms=React'], blocks(), data); // writes the HTML, with or without a browser
    writeFileSync(join(data, `${OUT}.pdf`), 'mine');
    utimesSync(join(data, `${OUT}.pdf`), new Date(0), new Date(0));
    const again = tailor(['build', '--terms=React'], blocks(), data);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /was kept/);
    assert.equal(readFileSync(join(data, `${OUT}.pdf`), 'utf8'), 'mine');
    rmSync(data, { recursive: true, force: true });
  });
});

describe('round 4 regressions', () => {
  it('counts no years from degrees or other professions', async () => {
    const { datedEntries, yearsProblem } = await import('../tailor.mts');
    for (const line of ['Software Engineering, Warsaw University of Technology · 2010 – 2014', 'B.Eng. Software Engineering · AGH · 2010 – 2014',
      'Bosch · Mechanical Engineer · 2010 – 2019', 'Network Engineer · 2010 – 2019', 'Business Developer · 2010 – 2019',
      'Landscape Architect · 2010 – 2019', 'Office Manager · Acme Software · 2010 – 2019', 'Recruiter · Software House · 2010 – 2019',
      'Software Engineer trainee · 2010 – 2011']) {
      const dated = datedEntries(`<p>${line}</p><p>Acme · Senior Software Engineer · 2020 – present</p>`);
      assert.match(yearsProblem('16+ years', dated, 2026) ?? '', /cover \(6\)/, line);
    }
  });

  it('judges a bracketed row by its short name in prose', async () => {
    const { mentions } = await import('../tailor.mts');
    const skills = [{ name: 'AWS (Lambda, S3)', rating: 3 }, { name: 'Machine Learning (ML)', rating: 1 }];
    assert.deepEqual(mentions('Works with AWS and machine learning', skills).map((s) => s.rating).sort(), [1, 3]);
  });

  it('keeps a row with a comma in its name whole', async () => {
    const { itemsOf } = await import('../tailor.mts');
    assert.deepEqual(itemsOf('HTML, CSS, React', [{ name: 'HTML, CSS', rating: 4 }, { name: 'React', rating: 5 }]), ['HTML, CSS', 'React']);
  });

  it('checks category names and more number words', () => {
    assert.match(gate({ skills: '30+ Years of Frontend: React' }).stderr, /claims 30 years/);
    for (const words of ['tens of teams', 'quadrupled revenue', 'half of the traffic', 'tenfold growth']) {
      assert.match(gate({ summary: `${SUMMARY} Leading ${words}.` }).stderr, /numbers nothing backs/, words);
    }
    assert.match(gate({ skills: 'Frontend: React\n\nNode.js Backend: Node.js' }).stderr, /no blank lines/);
  });
});

describe('round 5 regressions', () => {
  const check = async (line: string) => {
    const { datedEntries, yearsProblem } = await import('../tailor.mts');
    return yearsProblem('10+ years', datedEntries(`<p>${line}</p>`), 2026);
  };

  it('counts no years from other engineering professions, listed or not', async () => {
    for (const role of ['Aerospace Engineer', 'Automotive Engineer', 'Mechanical Design Engineer', 'Quality Engineer', 'Project Engineer',
      'Sound Engineer', 'Network & Systems Engineer', 'Marine Architect', 'CNC Programmer', 'Real Estate Developer']) {
      assert.match(await check(`Acme · ${role} · 2010 – 2019`) ?? '', /cover \(0\)/, role);
    }
  });

  it('still counts the usual software titles', async () => {
    for (const line of ['Acme · Engineer', 'Senior Software Engineer', 'React Engineer', 'Node.js Engineer', 'Java Developer',
      'Full Stack Engineer', 'Front-end Engineer', 'Site Reliability Engineer', 'Machine Learning Engineer', 'Solutions - Engineer', 'Frontend Developer',
      'Sr. Engineer', 'Software Development Engineer', 'UI Engineer', 'iOS Engineer']) {
      assert.equal(await check(`${line} · 2010 – 2019`), null, line);
    }
  });
});

describe('remaining risks', () => {
  it('rejects a common technology the base does not back, in any case and with no term for it', async () => {
    const { unlistedTech } = await import('../tailor.mts');
    const skills = [{ name: 'React', rating: 5 }, { name: 'JavaScript', rating: 5 }, { name: 'AWS (Lambda)', rating: 4 }, { name: 'Go', rating: 4 }];
    const run = (summary: string) => unlistedTech({ title: '', summary, skills: [] }, skills).join();
    for (const name of ['kafka', 'terraform', 'ruby on rails', 'react native', 'java']) assert.match(run(`uses ${name} daily`), new RegExp(name, 'i'));
    assert.equal(run('React, JavaScript, aws, golang and lambda, with a go-to mindset'), '');
    assert.match(gate({ summary: SUMMARY.replace('system design', 'kafka') }).stderr, /does not back: Kafka/);
  });

  it('reads the field written after or around an engineering title', async () => {
    const { datedEntries, yearsProblem } = await import('../tailor.mts');
    const check = (role: string) => yearsProblem('10+ years', datedEntries(`<p>${role} · 2010 – 2019</p>`), 2026);
    for (const role of ['Aerospace Senior Engineer', 'Engineer, Aerospace', 'Senior Engineer (Civil)', 'Process Automation Engineer']) {
      assert.match(check(role) ?? '', /cover \(0\)/, role);
    }
    for (const role of ['Founding Engineer', 'Senior Lead Engineer', 'Engineer, Acme', 'Test Automation Engineer']) {
      assert.equal(check(role), null, role);
    }
  });

  it('overwrites changed HTML only with --force', () => {
    const data = mkdtempSync(join(tmpdir(), 'tailor-force-'));
    for (const name of ['skills.csv', 'CV_Base.html']) writeFileSync(join(data, name), readFileSync(file(name)));
    const id = 'cmtgy8k2j0001abcd1234efgh';
    const html = join(data, `out/Acme_${id}-Senior-Engineer/CV.html`);
    const build = (parts?: Parts, extra: string[] = []) => tailor(['build', '--terms=React', '--company=Acme', `--vacancy=${id}`, ...extra], blocks(parts), data);
    build();
    const first = readFileSync(html, 'utf8');
    assert.match(build({ title: 'Lead Engineer' }).stderr, /already exists/);
    assert.equal(readFileSync(html, 'utf8'), first);
    build({ title: 'Lead Engineer' }, ['--force']);
    assert.match(readFileSync(html, 'utf8'), /Lead Engineer/);
    assert.deepEqual(readdirSync(join(data, 'out')), [`Acme_${id}-Senior-Engineer`], 'a new title is not a new folder');
    rmSync(data, { recursive: true, force: true });
  });
});

describe('acceptance review 1', () => {
  const check = async (role: string) => {
    const { datedEntries, yearsProblem } = await import('../tailor.mts');
    return yearsProblem('10+ years', datedEntries(`<p>${role} · 2010 – 2019</p>`), 2026);
  };

  it('counts no years from developers and engineers outside software', async () => {
    for (const role of ['Cosmetics Developer', 'Curriculum Developer', 'Training Developer', 'Leadership Developer',
      'Organizational Developer', 'Film Developer', 'Process Developer', 'Engineer II, Mechanical', 'Engineer Civil', 'Business Developer']) {
      assert.match(await check(`Acme · ${role}`) ?? '', /cover \(0\)/, role);
    }
  });

  it('counts the software titles it used to miss', async () => {
    for (const role of ['Softwareentwickler', 'Webentwickler', 'Programistka', 'Inżynier oprogramowania', 'Tech Lead', 'SRE', 'SDET',
      'Infrastructure Engineer', 'Mid-level Engineer', 'Senior Software Developer', 'Java Developer', 'Senior .NET Developer', 'Developer']) {
      assert.equal(await check(`Acme · ${role}`), null, role);
    }
  });
});

describe('acceptance review 2', () => {
  const check = async (line: string) => {
    const { datedEntries, yearsProblem } = await import('../tailor.mts');
    return yearsProblem('10+ years', datedEntries(`<p>${line}</p>`), 2026);
  };

  it('does not take a domain or a German compound for software', async () => {
    for (const role of ['Telecom Engineer', 'Logistics Engineer', 'Healthcare Architect', 'Personalentwickler', 'Immobilienentwickler',
      'Civil Infrastructure Engineer', 'Rail Infrastructure Engineer']) {
      assert.match(await check(`Acme · ${role} · 2010 – 2019`) ?? '', /cover \(0\)/, role);
    }
  });

  it('counts ordinary software titles and layouts', async () => {
    for (const role of ['Freelance Developer', 'ReactJS Developer', 'Node Developer', 'UI/UX Developer', 'React.js Developer', 'HTML/CSS Developer',
      'Unity Developer', 'Contract Developer', 'Associate Developer', 'Middle Developer', 'Infrastructure Engineer', 'Softwareentwickler',
      'Senior Entwickler']) {
      assert.equal(await check(`Acme · ${role} · 2010 – 2019`), null, role);
    }
    assert.equal(await check('2010 – 2019 Senior Developer, Acme'), null);
    assert.equal(await check('Acme GmbH Senior Developer · 2010 – 2019'), null);
  });
});

describe('acceptance review 3', () => {
  it('counts titles named after a language, hyphenated German ones and a few more', async () => {
    const { datedEntries, yearsProblem } = await import('../tailor.mts');
    for (const role of ['Go Developer', 'Senior Go Engineer', 'Swift Developer', 'SQL Developer', 'PL/SQL Developer', 'Spring Developer',
      'Symfony Developer', 'Drupal Developer', 'ETL Developer', 'Java-Entwickler', 'PHP-Entwickler', 'Python-Entwickler', '.NET-Entwickler',
      'Anwendungsentwickler', 'QA Automation Engineer', 'Remote Developer', 'Part-time Developer']) {
      assert.equal(yearsProblem('10+ years', datedEntries(`<p>Acme · ${role} · 2010 – 2019</p>`), 2026), null, role);
    }
  });
});

describe('acceptance review 4', () => {
  it('counts no years from titles that are often not development work', async () => {
    const { datedEntries, yearsProblem } = await import('../tailor.mts');
    for (const role of ['Solution Architect', 'Solutions Engineer', 'Solution Engineer', 'Technical Lead, Civil Works', 'Technical Lead Mechanical']) {
      assert.match(yearsProblem('10+ years', datedEntries(`<p>Acme · ${role} · 2010 – 2019</p>`), 2026) ?? '', /cover \(0\)/, role);
    }
  });
});

describe('the core stack', () => {
  const skills = [{ name: 'React', rating: 5 }, { name: 'Node.js', rating: 5 }, { name: 'Angular', rating: 2 }, { name: 'Java', rating: 1 },
    { name: 'AWS (Lambda, S3)', rating: 4 }];

  it('is warned about by the build, whatever the writer thinks of it', async () => {
    const { coreWarning } = await import('../tailor.mts');
    for (const [core, missing] of [['Ruby on Rails', 'Ruby on Rails'], ['React,Go', 'Go'], ['Java', 'Java'], ['Java|Kotlin', 'Java or Kotlin'],
      ['React Native', 'React Native'], ['C#/.NET', 'C# or .NET']] as const) {
      assert.match(coreWarning(core, skills) ?? '', new RegExp(`core stack missing:\\*\\* ${missing.replace(/[.#]/g, '\\$&')}\\.`), core);
    }
    for (const core of ['React', 'React.js', 'Java|Node.js', 'Java or Node.js', 'React, Node', 'Angular', 'AWS', 'Full Stack']) {
      assert.equal(coreWarning(core, skills), null, core);
    }
  });

  it('opens the output with the warning, and must be named', () => {
    const r = gate(undefined, ['--core=Ruby']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Open your reply with this line.*\n\*\*Warning, core stack missing:\*\* Ruby\./);
    assert.doesNotMatch(gate(undefined, ['--core=none']).stdout, /Warning/);
    assert.match(run(['build', '--terms=React', '--vacancy=none'], blocks()).stderr, /Pass --core/);
  });
});

describe('the vacancy id', () => {
  const id = 'cmtgy8k2j0001abcd1234efgh';

  it('must be given or refused when a file is written', () => {
    assert.match(run(['build', '--terms=React', '--core=React'], blocks()).stderr, /Pass --vacancy/);
    assert.equal(run(['build', '--terms=React', '--core=React', '--blocks-only'], blocks()).status, 0);
  });

  it('is read from the one onetap.work link of the posting', async () => {
    const { postingVacancy } = await import('../tailor.mts');
    const link = (job: string) => `https://onetap.work/job/senior-engineer-${job}/`;
    assert.equal(postingVacancy(`See ${link(id)} and ${link(id)}`), id);
    assert.equal(postingVacancy(`https://onetap.work/job/${id}`), id);
    assert.equal(postingVacancy(`${link(id)} ${link('cmtgy8k2j0002abcd1234efgh')}`), null);
    assert.equal(postingVacancy('https://example.com/job/senior-engineer'), null);
  });

  it('names the folder when only the posting has it', () => {
    const data = mkdtempSync(join(tmpdir(), 'tailor-id-'));
    for (const name of ['skills.csv', 'CV_Base.html']) writeFileSync(join(data, name), readFileSync(file(name)));
    writeFileSync(join(data, 'job.md'), `https://onetap.work/job/senior-engineer-${id}/`);
    tailor(['build', '--terms=React', '--company=Acme', `--posting=${join(data, 'job.md')}`], blocks(), data);
    assert.deepEqual(readdirSync(join(data, 'out')), [`Acme_${id}-Senior-Engineer`]);
    rmSync(data, { recursive: true, force: true });
  }, 30_000);
});

describe('category names', () => {
  it('rejects a technology no list knows, unless it is backed', () => {
    for (const category of ['Effect-TS', 'Apache Flink', 'Temporal Workflows', 'Streaming & Flink', 'S3 Storage', 'Payments']) {
      assert.match(gate({ skills: `${category}: React` }).stderr, /category name has words no rated row backs/, category);
    }
  });

  it('accepts the headings resumes use', async () => {
    const { headingProblems } = await import('../tailor.mts');
    for (const category of ['Programming Languages', 'Frontend & UI', 'Backend & Data', 'State Management & Data Fetching', 'Styling & Design Systems',
      'Cloud, Containers & Delivery', 'Testing & Code Quality', 'Architecture & System Design', 'Messaging & Event-Driven Systems',
      'Build Tools & Performance', 'APIs & Integrations', 'Ways of Working', 'Databases & Storage', 'Real-Time & Streaming', 'Security & Authentication',
      'React Ecosystem', 'Collaboration & Leadership', 'Developer Experience', 'Monitoring & Observability', 'Core Technologies']) {
      assert.deepEqual(headingProblems({ title: '', summary: '', skills: [{ category, items: 'React' }] }, [{ name: 'React', rating: 5 }]), []);
    }
  });
});

describe("the user's own starting year", () => {
  it('replaces what the job titles say, both ways', async () => {
    const { brief, yearsProblem } = await import('../tailor.mts');
    const dated = ['Acme · Wizard of Light Bulb Moments · 2015 – 2020'];
    assert.match(yearsProblem('8+ years', dated, 2026) ?? '', /set softwareSince/);
    assert.equal(yearsProblem('8+ years', dated, 2026, 2015), null);
    assert.match(yearsProblem('12+ years', dated, 2026, 2015) ?? '', /more than softwareSince.*\(11\)/);
    assert.match(brief([], '', 2026, 2015), /experience from 2015/);
  });

  it('must be a year', async () => {
    const { softwareSince } = await import('../tailor.mts');
    assert.equal(softwareSince('{"softwareSince":2015}', 2026), 2015);
    assert.equal(softwareSince('{"resumeFileName":"CV.pdf"}', 2026), null);
    for (const bad of ['"2015"', '2015.5', '3000', '15']) assert.throws(() => softwareSince(`{"softwareSince":${bad}}`, 2026), /must be a year/);
  });
});

describe('an installed copy', () => {
  it('runs through a symlinked skill folder', () => {
    const link = file('linked-skill');
    symlinkSync(dirname(SCRIPT), link);
    assert.match(run(['brief'], undefined, dir, join(link, 'tailor.mts')).stdout, /Rated base/);
  });
});
