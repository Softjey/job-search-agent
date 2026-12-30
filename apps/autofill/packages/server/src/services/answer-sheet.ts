import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FieldDescriptor, FormField } from '@applier/protocol';
import type { ClassifyResult, Resolver } from '../legacy/resolver';

const RUN_FOLDER = /^runs\/[A-Za-z0-9][\w.-]*\/[^/\\]+_[A-Za-z0-9]+$/;
const HEADER = '| # | Question (as the form words it) | Answer | Source |\n|---|---|---|---|';
const MARK = '<!-- written by autofill_read_form -->';

export interface SheetResult {
  sheet: string;
  rows: number;
  /** Required controls the page shows empty: the form is not ready. */
  requiredEmpty: string[];
  /** Answers that are not simply the profile's own value: read these before the approval pause. */
  check: { label: string; value: string; expected?: string }[];
}

/**
 * answers.md, written from what the PAGE shows, so the agent neither copies the form into the
 * conversation nor retypes it. The resolver is asked what each answer should have been: a value
 * that agrees gets its source, any other goes to `check` for the agent to judge.
 */
export class AnswerSheet {
  constructor(private readonly resolver: Resolver) {}

  /** The absolute path for a sheet; throws before anything is read when the folder is wrong. */
  async pathFor(dir: string): Promise<string> {
    if (!RUN_FOLDER.test(dir)) {
      throw new Error(`sheet must be runs/<run-id>/<Company>_<vacancyId>, got: ${dir}`);
    }
    const { dataPath } = await import('@job-search/lib/data-dir.mts');
    const folder = dataPath(dir);
    if (!existsSync(folder)) throw new Error(`no ${dir}: make it with run-folder.mts first`);
    const path = resolve(folder, 'answers.md');
    if (existsSync(path) && !readFileSync(path, 'utf8').startsWith(MARK)) {
      throw new Error(`${dir}/answers.md was written by hand: not overwritten`);
    }
    return path;
  }

  async write(dir: string, fields: readonly FormField[]): Promise<SheetResult> {
    const path = await this.pathFor(dir);
    // After Submit the form is gone; an empty read must not replace the record of what was sent.
    if (!fields.length) throw new Error(`the page shows no form: ${dir}/answers.md not written`);
    const rows: string[] = [];
    const requiredEmpty: string[] = [];
    const check: SheetResult['check'] = [];
    for (const [i, field] of fields.entries()) {
      const row = await this.row(field);
      if (row.empty && field.required) requiredEmpty.push(field.label);
      if (row.check) check.push({ label: field.label, value: field.value, ...row.check });
      rows.push(`| ${i + 1} | ${cell(field.label)} | ${cell(row.answer)} | ${cell(row.source)} |`);
    }
    writeFileSync(path, `${MARK}\n\n${HEADER}\n${rows.join('\n')}\n`);
    return { sheet: `${dir}/answers.md`, rows: rows.length, requiredEmpty, check };
  }

  private async row(field: FormField): Promise<{
    answer: string;
    source: string;
    empty?: boolean;
    check?: { expected?: string };
  }> {
    const isBox = field.kind === 'checkbox-group';
    if (field.value.trim() === '') {
      return { answer: isBox ? 'left unticked' : 'left empty', source: '—', empty: true };
    }
    if (field.kind === 'file') return { answer: field.value, source: 'tailored CV' };
    const known = await this.resolver.classify({
      id: 'sheet',
      key: '',
      label: field.label,
      kind: field.kind as FieldDescriptor['kind'],
      required: field.required,
    });
    const source = known.source ?? known.runtime ?? known.status;
    if (agrees(field, known)) return { answer: field.value, source };
    const expected = known.status === 'resolved' ? String(known.value) : undefined;
    return {
      answer: field.value,
      source: expected === undefined ? `to confirm (${source})` : `differs from ${source}`,
      check: expected === undefined ? {} : { expected },
    };
  }
}

const cell = (text: string): string => text.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}@.]+/gu, '');

/** Does the page show the resolver's own answer? A consent or a list counts only when it is clear. */
function agrees(field: FormField, known: ClassifyResult): boolean {
  if (known.status !== 'resolved') return false;
  const expected = String(known.value ?? '');
  if (known.source === 'consent policy') return expected.startsWith('CHECK') && field.required;
  return plain(field.value) === plain(expected);
}
