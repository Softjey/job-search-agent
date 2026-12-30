import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FieldDescriptor, SalaryBand, SalaryQuote } from '@applier/protocol';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(import.meta.resolve('@job-search/lib/salary-quote.mts'));

export type SalaryResult =
  | { status: 'quote'; quote: SalaryQuote }
  | { status: 'below-floor'; note: string }
  | { status: 'error'; message: string };

interface QuoteJson {
  quote: number;
  unit: SalaryQuote['unit'];
  belowFloor: boolean;
  note: string;
}

/**
 * The figure for one salary field, computed by salary-quote.mts — the same script the
 * agent uses — from the band THIS vacancy published (or none). The unit it is quoted in
 * follows what the field asks for, so an hourly-rate field never gets a rounded month.
 */
export class SalaryService {
  async quote(field: FieldDescriptor, band?: SalaryBand): Promise<SalaryResult> {
    const text = `${field.label} ${(field.options ?? []).map((o) => o.label).join(' ')}`;
    const period = periodOf(field.label);
    if (period === 'day') {
      return { status: 'error', message: 'the field asks for a daily rate: work it out by hand' };
    }
    const args = ['--json', `--as=${period}`];
    const basis = basisOf(field.label);
    if (basis) args.push(`--as-basis=${basis}`);
    if (band) {
      if (band.min !== undefined) args.push(`--min=${band.min}`);
      if (band.max !== undefined) args.push(`--max=${band.max}`);
      args.push(
        `--currency=${band.unit.currency}`,
        `--period=${band.unit.period}`,
        `--basis=${band.unit.basis}`,
      );
    }
    const currency = currencyOf(text);
    if (currency) args.push(`--as-currency=${currency}`);

    try {
      const { stdout } = await run('node', [SCRIPT, ...args], { env: process.env });
      const json = JSON.parse(stdout) as QuoteJson;
      return { status: 'quote', quote: { amount: json.quote, unit: json.unit, note: json.note } };
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string; message: string };
      // Exit code 3 = the quote is under the floor: do not submit, ask the user.
      if (err.code === 3 && err.stdout) {
        return { status: 'below-floor', note: (JSON.parse(err.stdout) as QuoteJson).note };
      }
      return { status: 'error', message: err.stderr?.trim() || err.message };
    }
  }
}

const periodOf = (label: string): 'hour' | 'day' | 'year' | 'month' =>
  /hourly|(per|an|\/)\s*(hour|hr)\b|godzin|\/\s*(h|godz)\b/i.test(label)
    ? 'hour'
    : /daily|(per|a|\/)\s*day\b|day rate|dzienn|\/\s*(md|dzie[nń])\b|man-?day/i.test(label)
      ? 'day'
      : /annual|(per|a|\/)\s*(year|yr)\b|per annum|\bp\.a\.|yearly|rocz|\/\s*rok\b/i.test(label)
        ? 'year'
        : 'month';

/** The contract form the label names. Both or neither: the script's own default stands. */
const basisOf = (label: string): 'uop-gross' | 'b2b-net' | undefined => {
  const gross = /\bgross\b|brutto|\buop\b|umow\S* o prac/i.test(label);
  const net = /\bnet\b|\bnetto\b|\bb2b\b/i.test(label);
  return gross === net ? undefined : gross ? 'uop-gross' : 'b2b-net';
};

const currencyOf = (text: string): string | undefined =>
  /\bEUR\b|€/.test(text)
    ? 'EUR'
    : /\bUSD\b|\$/.test(text)
      ? 'USD'
      : /\bGBP\b|£/.test(text)
        ? 'GBP'
        : undefined;
