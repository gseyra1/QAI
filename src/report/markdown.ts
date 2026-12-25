import type { StepReport } from '../engine/run.ts';
import type { SuiteReport } from '../engine/suite.ts';
import { repairCounts, unprovenAbsenceCount, warningCount, watchdogsApply } from '../engine/suite.ts';
import { mdBlock, mdCell, mdCode } from './escape.ts';
import { intentLabel } from './text.ts';

/**
 * Invisible marker that lets CI find its own comment and update it, instead
 * of stacking one per run.
 */
export const COMMENT_MARKER = '<!-- qai-report -->';

export interface MarkdownOptions {
  /**
   * Link to the CI run, where captures are published as an artifact. Only a
   * plain http(s) address is linked; anything else is ignored.
   */
  runUrl?: string;
  artifactName?: string;
}

const HEADLINE = {
  passed: '✅ QAI — all green',
  healed: '🟠 QAI — healed, needs review',
  failed: '❌ QAI — regression detected',
} as const;

const MARK = { passed: '✅', healed: '🟠', failed: '❌', skipped: '⊘' } as const;

/**
 * GitHub refuses a comment body over 65,536 characters, and the action would
 * then post nothing. The budget is counted in UTF-8 bytes, which is never
 * less than a count of characters, whatever the host counts.
 */
const BUDGET = 60_000;

/** Beyond this many rows the table is no longer read: the rest is counted. */
const MAX_ROWS = 200;

/**
 * What a link destination can hold without ending it or starting something
 * else: URL characters only, no space, no bracket, no parenthesis, no double
 * quote, no backslash, nothing invisible.
 */
const LINKABLE = /^https?:\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+$/;

/**
 * The run address as the report links it, or nothing when it cannot be
 * linked. Spaces around it are not part of an address: a workflow that folds
 * the value over two lines leaves one. A caller in plain JavaScript may pass
 * a `URL` object: it is read as its text, as it was when the address was
 * interpolated as it came.
 */
export function linkableRunUrl(url: string | undefined): string | undefined {
  if (url === undefined || url === null) return undefined;
  let address: string;
  try {
    address = String(url).trim();
  } catch {
    return undefined;
  }
  return address.length <= 2048 && LINKABLE.test(address) ? address : undefined;
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * The lines of one step.
 *
 * Every value is written as code, never as prose: an intent, an error, a
 * reason, a repair note written by a model, a request address or a console
 * message is text nobody reviewing the pull request wrote, and as prose it
 * could open a heading, a list item, a link, a mention or a comment.
 */
function stepDetail(step: StepReport, runUrl: string | undefined): string[] {
  // "(verification only)" is a label of the report, not a value: it stays
  // prose, so an intent that reads the same cannot pass for it.
  const label = step.intent === '' ? intentLabel(step) : mdCode(step.intent);
  const lines = [`- ${MARK[step.status]} ${mdCode(step.stepId)}${label === '' ? '' : ` — ${label}`}`];

  if (step.error !== undefined) lines.push(`  - ${mdCode(step.error)}`);
  for (const failure of step.failures) {
    lines.push(`  - ${mdCode(failure.assertion)} → ${mdCode(failure.reason)}`);
  }
  for (const note of step.healNotes ?? []) lines.push(`  - healed: ${mdCode(note)}`);
  for (const warning of step.warnings ?? []) lines.push(`  - ⚠️ ${mdCode(warning)}`);

  if (step.screenshot !== undefined) {
    lines.push(
      runUrl === undefined
        ? `  - screenshot: ${mdCode(step.screenshot)}`
        : `  - [screenshot at the moment of failure](${runUrl}) (${mdCode(step.screenshot)})`,
    );
  }

  /**
   * Network and console next to the capture: it is what tells "the list is
   * empty" from "the call that fills it answered 500". The last three entries
   * are enough: beyond that, the pull request comment stops being read.
   */
  for (const entry of (step.network ?? []).slice(-3)) {
    const status = typeof entry.status === 'number' ? String(entry.status) : 'network failure';
    lines.push(`  - ↯ ${mdCode(`${entry.method} ${entry.url}`)} → ${status}`);
  }
  for (const error of (step.consoleErrors ?? []).slice(-3)) {
    lines.push(`  - ⚡ console: ${mdCode(error)}`);
  }
  return lines;
}

type RowLabel = 'execution error' | 'failed' | 'healed' | 'passed';

interface Row {
  line: string;
  label: RowLabel;
}

/** The lines of one step of a section. */
interface StepLines {
  failed: boolean;
  lines: string[];
}

interface Section {
  /** A journey that failed or threw: its detail is kept first. */
  failed: boolean;
  /** The heading, and for a journey that threw, the block of its error. */
  head: string[];
  /** One entry per step shown; none for a journey that threw. */
  steps: StepLines[];
}

interface Parts {
  /** Marker, headline, count, table header. */
  head: string[];
  rows: Row[];
  sections: Section[];
  /** What follows the sections: why nothing was repaired, repairs, warnings. */
  footer: string[];
}

/** UTF-8 bytes of the lines once joined, line breaks included. */
function size(lines: string[]): number {
  return lines.reduce((total, line) => total + Buffer.byteLength(line, 'utf8') + 1, 0);
}

/**
 * When the table cannot list every journey, the rows are chosen by result:
 * a journey that failed takes a row before one that passed, wherever it
 * stands in the suite. The rows kept stay in the order of the suite.
 */
const ROW_ORDER: RowLabel[][] = [['execution error', 'failed'], ['healed'], ['passed']];

function moreRows(rows: Row[]): string {
  const tally = (['execution error', 'failed', 'healed', 'passed'] as const)
    .map((label) => ({ label, count: rows.filter((row) => row.label === label).length }))
    .filter(({ count }) => count > 0)
    .map(({ label, count }) => `${count} ${label}`);
  // A row that counts failures carries their mark: the first column is the
  // one a reviewer scans.
  const red = rows.some((row) => row.label === 'execution error' || row.label === 'failed');
  return `| ${red ? MARK.failed : '…'} | ${rows.length} more journey(s): ${tally.join(', ')} | | |`;
}

function stepsNotShown(count: number): string {
  return `- … ${count} step(s) not shown`;
}

function truncated(omitted: number, shortened: number): string {
  const what =
    omitted === 0
      ? `${shortened} journey section(s) shortened`
      : `${omitted} journey section(s) omitted${shortened > 0 ? `, ${shortened} shortened` : ''}`;
  return `> Report truncated: ${what} — see the run.`;
}

/**
 * The report within the size a comment can have.
 *
 * What gets cut is the detail, never the verdict: the headline, the count and
 * the footer are always kept, the rows left out of the table are counted with
 * their result, and the sections left out or shortened are counted too.
 *
 * The room goes first to what explains a red: the steps that failed in each
 * journey that failed (or the error of a journey that threw), then the other
 * steps of those journeys, then the journeys that passed (healed, or green
 * with a warning). A section too large for the room left is shortened, and
 * says how many steps it leaves out; it is dropped only when none of the
 * steps it is there for fits.
 */
function bounded(parts: Parts, budget = BUDGET): string[] {
  const whole = (section: Section): string[] => [...section.head, ...section.steps.flatMap((step) => step.lines)];
  const detail = size(parts.sections.flatMap(whole));

  // Both notices are reserved at their longest, so adding one never overflows.
  const all = parts.sections.length;
  let left =
    budget - size(parts.head) - size(parts.footer) - size(['', moreRows(parts.rows), truncated(all, all)]);

  // The table takes what the detail does not need, and half of the room at
  // least: the other half is for detail.
  const listed = new Set<Row>();
  let tableLeft = left - Math.min(Math.floor(left / 2), detail);
  for (const labels of ROW_ORDER) {
    for (const row of parts.rows) {
      if (!labels.includes(row.label) || listed.size === MAX_ROWS) continue;
      const cost = size([row.line]);
      if (cost > tableLeft) continue;
      listed.add(row);
      tableLeft -= cost;
      left -= cost;
    }
  }
  const unlisted = parts.rows.filter((row) => !listed.has(row));

  // The steps kept of each section kept.
  const shown = new Map<Section, Set<StepLines>>();
  if (detail <= left) {
    for (const section of parts.sections) shown.set(section, new Set(section.steps));
  } else {
    // A section that may lose steps keeps the room to say so.
    const notice = (section: Section): number =>
      section.steps.length > 0 ? size([stepsNotShown(section.steps.length)]) : 0;
    const open = (section: Section): boolean => {
      const cost = size(section.head) + notice(section);
      if (cost > left) return false;
      left -= cost;
      shown.set(section, new Set());
      return true;
    };
    const add = (section: Section, wanted: (step: StepLines) => boolean): void => {
      const kept = shown.get(section);
      if (kept === undefined) return;
      for (const step of section.steps) {
        if (kept.has(step) || !wanted(step)) continue;
        const cost = size(step.lines);
        if (cost > left) continue;
        kept.add(step);
        left -= cost;
      }
    };
    /** A heading above no step at all says nothing: the section goes. */
    const dropIfEmpty = (section: Section, among: (step: StepLines) => boolean): void => {
      const kept = shown.get(section);
      if (kept === undefined || kept.size > 0 || !section.steps.some(among)) return;
      left += size(section.head) + notice(section);
      shown.delete(section);
    };

    const failed = parts.sections.filter((section) => section.failed);
    for (const section of failed) {
      if (!open(section)) continue;
      add(section, (step) => step.failed);
      dropIfEmpty(section, (step) => step.failed);
    }
    for (const section of failed) add(section, () => true);
    for (const section of failed) dropIfEmpty(section, () => true);
    for (const section of parts.sections) {
      if (section.failed || !open(section)) continue;
      add(section, () => true);
      dropIfEmpty(section, () => true);
    }
  }

  const sections: string[] = [];
  let shortened = 0;
  for (const section of parts.sections) {
    const kept = shown.get(section);
    if (kept === undefined) continue;
    const hidden = section.steps.length - kept.size;
    if (hidden > 0) shortened += 1;
    sections.push(
      ...section.head,
      ...section.steps.filter((step) => kept.has(step)).flatMap((step) => step.lines),
      ...(hidden > 0 ? [stepsNotShown(hidden)] : []),
    );
  }
  const omitted = parts.sections.length - shown.size;

  return [
    ...parts.head,
    ...parts.rows.filter((row) => listed.has(row)).map((row) => row.line),
    ...(unlisted.length > 0 ? [moreRows(unlisted)] : []),
    ...sections,
    '',
    ...(omitted + shortened > 0 ? [truncated(omitted, shortened)] : []),
    ...parts.footer,
  ];
}

/**
 * The report as it appears in a pull request.
 *
 * It only unfolds what needs action: a comment listing fifty green journeys
 * is not read, so it is not read at all. Detail appears only under journeys
 * that failed, were healed, or carry a warning.
 */
export function formatMarkdown(report: SuiteReport, options: MarkdownOptions = {}): string {
  const warnings = warningCount(report);
  const runUrl = linkableRunUrl(options.runUrl);

  /**
   * The status stays `passed` (a `warn` level does not fail, that is its
   * purpose), but "all green" above a run that carries warnings is a false
   * title. And the title is what most reviewers read, often the only thing.
   */
  const headline =
    report.status === 'passed' && warnings > 0
      ? '⚠️ QAI — green, with warnings'
      : HEADLINE[report.status];

  const head: string[] = [
    COMMENT_MARKER,
    `## ${headline}`,
    '',
    `${report.entries.length} journey(s) in ${seconds(report.durationMs)}.`,
    '',
    '| | Journey | Result | Duration |',
    '|:-:|---|---|---:|',
  ];

  const rows: Row[] = [];
  for (const entry of report.entries) {
    if (entry.report === null) {
      rows.push({ line: `| ❌ | ${mdCell(entry.scenarioId)} | execution error | — |`, label: 'execution error' });
      continue;
    }
    const { status, durationMs } = entry.report;
    const label = status === 'passed' ? 'passed' : status === 'healed' ? 'healed' : 'failed';
    rows.push({ line: `| ${MARK[status]} | ${mdCell(entry.scenarioId)} | ${label} | ${seconds(durationMs)} |`, label });
  }

  const sections: Section[] = [];
  for (const entry of report.entries) {
    if (entry.report === null) {
      // The message of a thrown error: several lines, any text. A block keeps
      // its lines and reads none of them.
      sections.push({
        failed: true,
        head: ['', `### ${mdCode(entry.scenarioId)}`, '', mdBlock(entry.error ?? 'unknown failure')],
        steps: [],
      });
      continue;
    }
    // A green journey that tripped a watchdog has something to show: without
    // this section the warning exists nowhere in the comment, and the `warn`
    // level is useless.
    const warned = entry.report.steps.some((step) => (step.warnings ?? []).length > 0);
    if (entry.report.status === 'passed' && !warned) continue;

    const steps: StepLines[] = [];
    for (const step of entry.report.steps) {
      const silent = (step.warnings ?? []).length === 0;
      if (silent && (step.status === 'passed' || step.status === 'skipped')) continue;
      steps.push({ failed: step.status === 'failed', lines: stepDetail(step, runUrl) });
    }
    sections.push({
      failed: entry.report.status === 'failed',
      head: ['', `### ${mdCode(entry.scenarioId)}`, ''],
      steps,
    });
  }

  const repairs = repairCounts(report.entries.map((entry) => entry.report));
  const footer: string[] = [];

  if (report.status === 'failed') {
    footer.push(
      '> No repair was applied on an assertion failure: it is an application regression, not a stale test.',
    );
  }
  if (repairs.written > 0) {
    footer.push(
      `> ${repairs.written} repair(s) written to \`.qai/resolutions/\` — **review the diff before merging**.`,
    );
  }
  // A journey that failed leaves its resolution file as it was: its repairs
  // are counted apart, never among those whose diff is to be reviewed.
  if (repairs.unwritten > 0) {
    footer.push(`> ${repairs.unwritten} repair(s) tried in a journey that failed: not written.`);
  }
  const unproven = unprovenAbsenceCount(report);
  if (unproven > 0) {
    footer.push(
      `> ${unproven} warning(s) from \`absent\` checks that could not see everything: scope them with \`within\`, or replay with \`--strict\` to fail them.`,
    );
  }
  const others = warnings - unproven;
  if (others > 0) {
    footer.push(
      watchdogsApply(report)
        ? `> ${others} warning(s) from watchdogs set to \`warn\`: reported, not failing. Raise them to \`fail\` once the list is empty.`
        : `> ${others} warning(s): reported, not failing.`,
    );
  }
  if (runUrl !== undefined && options.artifactName !== undefined) {
    footer.push('', `Screenshots: artifact ${mdCode(options.artifactName, 200)} from [the run](${runUrl}).`);
  }

  return `${bounded({ head, rows, sections, footer }).join('\n')}\n`;
}
