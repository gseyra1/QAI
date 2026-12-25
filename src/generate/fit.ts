import type { Locator, UINode } from '../driver/types.ts';
import { counted, interpolate, interpolateLocator, textOf, toNumber, usesEnv } from '../engine/assert.ts';
import { matchNodes } from '../engine/match.ts';
import type { Check } from '../resolution/types.ts';
import { locatorNames, namedCaptures } from './proposal.ts';

/**
 * Fitting an expectation to the screen, detected.
 *
 * Generation verifies every check against the live screen, and a check false
 * there goes back to the model with what the screen showed ("expected at least
 * 2, observed 1"). Nothing stopped the model from answering with the observed
 * value: `countAtLeast 2` became `countAtLeast 1`, true on the screen, written,
 * and green on the broken application forever. The expectation was simply false
 * on the screen generation ran on, and the loop rewrote it until it passed.
 *
 * So, within one step, every refused check is kept, per assertion key, with
 * what the screen showed, and a later check for that key is judged against
 * them. A revision that follows the screen instead of the expectation ends the
 * expectation as contradicted: nothing is written for it.
 *
 * Numbers: the threshold of `countAtLeast`, the operand of `numberEquals`, and
 * a `textEquals` or `textContains` value that is a single number ("2": a count
 * written as text). A number is "stated" when the expectation writes it in
 * digits, or when it is the value of a capture the expectation names (or a
 * template naming one). The step's intent is not read: it describes the
 * gesture ("add 1 more chair"), and its small numbers are the very values a fit
 * lands on. Number words ("two", "deux") are not parsed either: a revision to
 * the number they spell is treated as a fit, which refuses a step rather than
 * passing it. Against a refused number check, a revision is a fit when:
 *
 * - its number, not stated, lands on the number the screen showed, or past it
 *   (on the other side from the refused one);
 * - the refused number was stated, and the new one is not;
 * - the refused check was a `countAtLeast` of 2 or more that found nothing,
 *   and the new number, not stated, is lower;
 * - it compares no number at all, while the refused check stated its number,
 *   counted 2 or more, or found its target and read anything but a stated
 *   number; unless its value (a template read through the captures) or its
 *   target's names still hold the refused number, or a stated number the
 *   screen showed, and no unstated number the screen showed.
 *
 * A number refused in a text check is judged only when the expectation states
 * it: otherwise it is a guessed text like any other ("the total is shown",
 * `textEquals "130"` corrected to the "129" on screen). A text check whose
 * value shows one number among words ("2 items", "Cart 1", "130 €") is judged
 * on that number alone, and only against a revision to another number: when
 * the expectation states it, a revision whose number (compared, or the one
 * number of its text) is not stated is a fit.
 *
 * Texts are not judged: a text fit is not detected, and the prompt is the only
 * guard there. Phase A writes texts before the gesture, without seeing what it
 * produces, and correcting a guessed text is ordinary; telling that from a fit
 * on words alone proved unreliable.
 *
 * Otherwise a refusal that found no element ("no element matches the target")
 * says the locator was wrong, and fixing it is legitimate.
 */

/** What one refused check reported. */
export interface Refusal {
  check: Check;
  /** The engine's reason, as the model read it: "expected at least 2, observed 1". */
  reason: string;
  /** The number the screen showed, for a number check whose target was found. */
  observed?: number;
  /**
   * The target was found, so the value itself was compared: it matched at
   * least one element and, for `countAtLeast`, at least one match is counted
   * (shows something). A count whose matches all show nothing found nothing.
   */
  found: boolean;
}

/**
 * Does a refusal show what the screen holds instead: its target found, and, for
 * `numberEquals`, a number read from it? Only then can the model declare the
 * expectation contradicted. A check that matched nothing (a search not
 * submitted, results not rendered yet, a wrong locator), a count whose matches
 * all show nothing (a list still made of skeleton rows, which the built-in web
 * driver keeps in its tree as a third-party driver may keep empty elements) or
 * a check that read a header with no digit says the step or the check is wrong,
 * not the application.
 */
export function showsEvidence(refusal: Refusal): boolean {
  return refusal.found && (refusal.check.check !== 'numberEquals' || refusal.observed !== undefined);
}

/** What the step states, against which a revision is legitimate. */
export interface Stated {
  expectation: string;
  /** Captures known so far, this step's included. */
  bag: Readonly<Record<string, string>>;
}

const TEXT_CHECKS: ReadonlySet<string> = new Set(['textEquals', 'textContains']);

/**
 * A number written as such: not glued to a letter ("user1", "H1", "4K" are
 * names, not numbers an author states).
 */
const NUMBER = /(?<![\p{L}\p{N}])[-+]?\d(?:[\d.,'\s]*\d)?(?![\p{L}\p{N}])/gu;

function valueText(check: Check): string | undefined {
  const value = (check as { value?: unknown }).value;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function numbersIn(text: string): number[] {
  // A template's name is not a number the author wrote: "{{price2}}".
  const plain = text.replace(/\{\{[^{}]*\}\}/g, ' ');
  return (plain.match(NUMBER) ?? []).map((token) => toNumber(token)).filter((value): value is number => value !== null);
}

/** The number a text is, when it is a single number and nothing else: "2", " 1,5 ". */
function soleNumber(text: string): number | null {
  const trimmed = text.trim();
  const tokens = trimmed.match(NUMBER) ?? [];
  return tokens.length === 1 && tokens[0] === trimmed ? toNumber(trimmed) : null;
}

/** The one number a text shows, or `null` when it shows none or several. */
function shownNumber(text: string): number | null {
  const tokens = text.match(NUMBER) ?? [];
  return tokens.length === 1 ? toNumber(tokens[0] as string) : null;
}

/**
 * The number a check compares, interpolated, or `null`: no number, or one that
 * cannot be read here (a secret, an unknown capture), which then counts as no
 * number.
 */
function comparedNumber(check: Check, bag: Readonly<Record<string, string>>): number | null {
  if (check.check === 'countAtLeast') return typeof check.value === 'number' ? check.value : null;
  if (check.check !== 'numberEquals' && !TEXT_CHECKS.has(check.check)) return null;
  const value = valueText(check);
  if (value === undefined || usesEnv(value)) return null;
  let read: string;
  try {
    read = interpolate(value, bag);
  } catch {
    return null;
  }
  return check.check === 'numberEquals' ? toNumber(read) : soleNumber(read);
}

/** The one number a text check's value shows among words ("2 items"), interpolated, or `null`. */
function textNumber(check: Check, bag: Readonly<Record<string, string>>): number | null {
  if (!TEXT_CHECKS.has(check.check)) return null;
  const value = valueText(check);
  if (value === undefined || usesEnv(value)) return null;
  try {
    return shownNumber(interpolate(value, bag));
  } catch {
    return null;
  }
}

/**
 * What the screen showed for a check found false on it, read the way
 * `evaluateCheck` reads it on the same tree.
 */
export function refusalOf(
  check: Check,
  reason: string,
  root: UINode,
  bag: Readonly<Record<string, string>>,
  masked: (text: string) => boolean,
): Refusal {
  if (!('target' in check)) return { check, reason, found: false };
  let matched: UINode[];
  try {
    matched = matchNodes(root, interpolateLocator(check.target as Locator, bag));
  } catch {
    return { check, reason, found: false };
  }
  if (check.check === 'countAtLeast') {
    // What the count counts, so the number judged here is the one the model read.
    // Matches that all show nothing are no evidence: the target is not found.
    const shown = counted(matched).length;
    return shown === 0 ? { check, reason, found: false } : { check, reason, observed: shown, found: true };
  }
  const first = matched[0];
  if (first === undefined) return { check, reason, found: false };
  const text = textOf(first);
  let read: number | null = null;
  if (!masked(text)) {
    if (check.check === 'numberEquals') read = toNumber(text);
    else if (TEXT_CHECKS.has(check.check) && comparedNumber(check, bag) !== null) read = shownNumber(text);
  }
  return read === null ? { check, reason, found: true } : { check, reason, observed: read, found: true };
}

/** What a check writes: its value and the names of its target. */
function written(check: Check): string[] {
  const value = valueText(check);
  const names = 'target' in check ? locatorNames(check.target as Record<string, unknown>) : [];
  return [...(value === undefined ? [] : [value]), ...names];
}

/** Does the check's value name a capture the expectation names? */
function templated(check: Check, stated: Stated): boolean {
  const value = valueText(check);
  if (value === undefined) return false;
  const named = namedCaptures(stated.expectation);
  return namedCaptures(value).some((name) => named.includes(name));
}

/** Is `n` a number the expectation states: in digits, or as a capture it names? */
function statedNumber(n: number, stated: Stated): boolean {
  if (numbersIn(stated.expectation).includes(n)) return true;
  return namedCaptures(stated.expectation).some((name) => {
    const read = stated.bag[name];
    return read !== undefined && toNumber(read) === n;
  });
}

function summary(check: Check): string {
  const value = (check as { value?: unknown }).value;
  return value === undefined ? check.check : `${check.check} ${JSON.stringify(value)}`;
}

/** The refusals of one step, per assertion key. */
export class FitWatch {
  readonly #refused = new Map<string, Refusal[]>();
  /** The captures this step reads itself. */
  readonly #own: ReadonlySet<string>;

  constructor(ownCaptures: Iterable<string> = []) {
    this.#own = new Set(ownCaptures);
  }

  record(key: string, refusal: Refusal): void {
    // A refused `{{capture}}` the expectation names, read at an earlier step,
    // says the capture and the screen disagree, and the capture is the
    // suspect: a literal written in its place gets its own warning, which names
    // the capture (see `unusedWarnings`). A capture read at this step has no
    // such warning (it can be fixed here, keeping the template), nor has a
    // capture the expectation does not name: their refusal is judged like a
    // literal's.
    const value = valueText(refusal.check);
    const named = namedCaptures(key);
    if (value !== undefined && namedCaptures(value).some((name) => named.includes(name) && !this.#own.has(name))) return;
    const kept = this.#refused.get(key) ?? [];
    kept.push(refusal);
    this.#refused.set(key, kept);
  }

  /** The checks refused for `key` so far, oldest first. */
  refused(key: string): readonly Refusal[] {
    return this.#refused.get(key) ?? [];
  }

  /**
   * Why `next` fits the check of `key` to the screen, or `null`. The reason is
   * the message reported for the contradicted expectation.
   */
  fit(key: string, next: Check, stated: Stated): string | null {
    const refused = this.refused(key);
    const contradicted = (refusal: Refusal): string =>
      `expectation contradicted by the screen: expected "${key}", observed: ${refusal.reason}; then ${summary(refusal.check)} became ${summary(next)}, following the screen rather than the expectation, so nothing is written for it (if the first check was only a wrong guess, state the expected value in the expectation, in digits)`;
    const exempt = templated(next, stated);
    const n = exempt ? null : comparedNumber(next, stated.bag);
    const legit = (value: number): boolean => statedNumber(value, stated);

    // The numbers the screen showed in place of the ones compared.
    const observed = new Set(refused.flatMap((refusal) => (refusal.observed === undefined ? [] : [refusal.observed])));
    const weakened: Refusal[] = [];
    for (const refusal of refused) {
      const r = comparedNumber(refusal.check, stated.bag);
      if (r === null) continue;
      const bound = legit(r);
      // A number written as text is a guess like any text, unless the
      // expectation states it: "the badge shows 2" written `textEquals "2"`.
      if (TEXT_CHECKS.has(refusal.check.check) && !bound) continue;
      const plural = refusal.check.check === 'countAtLeast' && r >= 2;
      // A found target that showed the stated number agrees with the expectation:
      // the guess was wrong, not the screen.
      const agrees = refusal.observed !== undefined && legit(refusal.observed);
      if ((refusal.found && !agrees) || bound || plural) weakened.push(refusal);
      if (exempt || n === null || legit(n)) continue;
      // A number the expectation states stays: only another stated one replaces it.
      if (bound) return contradicted(refusal);
      // On the observed number, or past it: on the other side from the refused one.
      const o = refusal.observed;
      if (o !== undefined && r !== o && (n === o || Math.sign(n - o) !== Math.sign(r - o))) return contradicted(refusal);
      // "At least two" that found nothing, lowered: the list the fit reads is the one the screen shows.
      if (plural && !refusal.found && n < r) return contradicted(refusal);
    }
    if (weakened.length > 0 && n === null) {
      // A check that compares no number after a number refused: a weaker check,
      // unless it still writes a number the expectation states, and none the
      // screen showed instead. A template counts by what it reads: "{{n}}"
      // keeps the stated n, "{{customer}}" writes no number.
      const numbers = written(next)
        .map((part) => {
          try {
            return interpolate(part, stated.bag);
          } catch {
            return part;
          }
        })
        .flatMap(numbersIn);
      // Only the refused number, or a stated one the screen showed: another
      // stated number ("order 1042" in the container's name) keeps nothing.
      const kept = new Set([...weakened.flatMap((refusal) => comparedNumber(refusal.check, stated.bag) ?? []), ...observed]);
      const keeps = numbers.some((value) => legit(value) && kept.has(value)) && !numbers.some((value) => observed.has(value) && !legit(value));
      if (!keeps) return contradicted(weakened[0] as Refusal);
    }

    // A stated number written among words ("2 items"), replaced by another
    // number: "Cart 1" refused on "Cart 2", then "Cart 2" or `numberEquals "2"`.
    const m = exempt ? null : (n ?? textNumber(next, stated.bag));
    if (m !== null && !legit(m)) {
      for (const refusal of refused) {
        if (comparedNumber(refusal.check, stated.bag) !== null) continue;
        const r = textNumber(refusal.check, stated.bag);
        if (r !== null && legit(r)) return contradicted(refusal);
      }
    }
    return null;
  }
}
