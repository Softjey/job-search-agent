import type { FillSummary } from '@applier/protocol';
import type { SiteAdapter } from '../adapters';
import { sleep as defaultSleep } from './sleep';

const POLL_MS = 250;
/** A single-page app can take a while to paint the Apply button after the HTML arrives. */
const BUTTON_WAIT_MS = 8_000;
/** After a click: how long the form gets to show before we decide the click was swallowed. */
const FORM_WAIT_MS = 2_000;
const MAX_CLICKS = 3;

/** What the page itself says when the offer is over. */
const EXPIRED =
  /oferta wygas|offer (has )?expired|no longer (active|available|accepting|open)|nieaktualn|position (has been )?(filled|closed)|(job|posting|vacancy) (has )?(expired|closed)|zako[nń]czona rekrutacja/i;

export type OpenResult =
  | { open: true }
  | { open: false; external: string }
  | { open: false; closed: NonNullable<FillSummary['closed']> };

export interface OpenOptions {
  adapter: SiteAdapter;
  doc: Document;
  /** Did the last click open a new tab (an external ATS)? Its URL when so. */
  spawned?: () => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
}

const closedAs = (
  doc: Document,
  otherwise: NonNullable<FillSummary['closed']>,
): NonNullable<FillSummary['closed']> =>
  EXPIRED.test(doc.body?.innerText || doc.body?.textContent || '') ? 'expired' : otherwise;

/** Is the application form on screen? An adapter without a `scope` has the whole page as its form. */
export const formIsOpen = (adapter: SiteAdapter, doc: Document): boolean =>
  adapter.scope ? adapter.scope(doc) !== null : true;

/**
 * Press the offer page's Apply button until the form shows. justjoin.it swallows the first click
 * after a load fairly often and can open-then-close on two quick ones, so: click, WAIT, and click
 * again only when nothing happened — and never when the click opened another tab, which would
 * multiply external application pages.
 */
export async function openForm({
  adapter,
  doc,
  spawned,
  sleep = defaultSleep,
}: OpenOptions): Promise<OpenResult> {
  if (formIsOpen(adapter, doc)) return { open: true };
  if (!adapter.opener) {
    // The form is on this page, but a single-page app may not have painted it yet.
    for (let waited = 0; waited < BUTTON_WAIT_MS; waited += POLL_MS) {
      await sleep(POLL_MS);
      if (formIsOpen(adapter, doc)) return { open: true };
    }
    return { open: false, closed: closedAs(doc, 'no-form') };
  }

  for (let click = 0; click < MAX_CLICKS; click++) {
    let button = adapter.opener(doc);
    for (let waited = 0; !button && waited < BUTTON_WAIT_MS; waited += POLL_MS) {
      await sleep(POLL_MS);
      if (formIsOpen(adapter, doc)) return { open: true };
      button = adapter.opener(doc);
    }
    if (!button) return { open: false, closed: closedAs(doc, 'no-apply-button') };

    button.click();
    for (let waited = 0; waited < (adapter.formMountMs ?? FORM_WAIT_MS); waited += POLL_MS) {
      await sleep(POLL_MS);
      if (formIsOpen(adapter, doc)) return { open: true };
      const external = await spawned?.();
      if (external) return { open: false, external };
    }
  }
  // It had an Apply button, so it is not over, whatever else the page says.
  return { open: false, closed: 'apply-did-nothing' };
}
