import type { StepReport } from '../engine/run.ts';
import type { SuiteReport } from '../engine/suite.ts';
import { unprovenAbsenceCount, warningCount, watchdogsApply } from '../engine/suite.ts';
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
 * else: URL characters only, no space, no bracket, no parenthesis, no quote,
 * no backslash, nothing invisible.
 */
const LINKABLE = /^https?:\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+$/;

function linkable(url: string | undefined): string | undefined {
  return url !== undefined && url.length <= 2048 && LINKABLE.test(url) ? url : undefined;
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

interface Section {
  /** A journey that failed or did not run: its detail is kept first. */
  failed: boolean;
  lines: string[];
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

function moreRows(rows: Row[]): string {
  const tally = (['execution error', 'failed', 'healed', 'passed'] as const)
    .map((label) => ({ label, count: rows.filter((row) => row.label === label).length }))
    .filter(({ count }) => count > 0)
    .map(({ label, count }) => `${count} ${label}`);
  return `| … | ${rows.length} more journey(s): ${tally.join(', ')} | | |`;
}

function omittedSections(count: number): string {
  return `> Report truncated: ${count} journey section(s) omitted — see the run.`;
}

/**
 * The report within the size a comment can have.
 *
 * What gets cut is the detail, never the verdict: the headline, the count and
 * the footer are always kept, the rows left out of the table are counted with
 * their result, and the sections left out are counted too. When sections must
 * go, those of journeys that passed (healed, or green with a warning) go
 * before those of journeys that failed.
 */
function bounded(parts: Parts, budget = BUDGET): string[] {
  // Both notices are reserved at their longest, so adding one never overflows.
  let left =
    budget -
    size(parts.head) -
    size(parts.footer) -
    size(['', moreRows(parts.rows), omittedSections(parts.sections.length)]);

  // The table may take half of what is left: the other half is for detail.
  const rows: string[] = [];
  let tableLeft = Math.floor(left / 2);
  for (const row of parts.rows) {
    const cost = size([row.line]);
    if (rows.length === MAX_ROWS || cost > tableLeft) break;
    rows.push(row.line);
    tableLeft -= cost;
    left -= cost;
  }
  const unlisted = parts.rows.slice(rows.length);

  const kept = new Set<Section>();
  for (const failed of [true, false]) {
    for (const section of parts.sections) {
      if (section.failed !== failed) continue;
      const cost = size(section.lines);
      if (cost > left) continue;
      kept.add(section);
      left -= cost;
    }
  }
  const omitted = parts.sections.length - kept.size;

  return [
    ...parts.head,
    ...rows,
    ...(unlisted.length > 0 ? [moreRows(unlisted)] : []),
    ...parts.sections.filter((section) => kept.has(section)).flatMap((section) => section.lines),
    '',
    ...(omitted > 0 ? [omittedSections(omitted)] : []),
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
  const runUrl = linkable(options.runUrl);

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
        lines: ['', `### ${mdCode(entry.scenarioId)}`, '', mdBlock(entry.error ?? 'unknown failure')],
      });
      continue;
    }
    // A green journey that tripped a watchdog has something to show: without
    // this section the warning exists nowhere in the comment, and the `warn`
    // level is useless.
    const warned = entry.report.steps.some((step) => (step.warnings ?? []).length > 0);
    if (entry.report.status === 'passed' && !warned) continue;

    const lines = ['', `### ${mdCode(entry.scenarioId)}`, ''];
    for (const step of entry.report.steps) {
      const silent = (step.warnings ?? []).length === 0;
      if (silent && (step.status === 'passed' || step.status === 'skipped')) continue;
      lines.push(...stepDetail(step, runUrl));
    }
    sections.push({ failed: entry.report.status === 'failed', lines });
  }

  const heals = report.entries.reduce((total, e) => total + (e.report?.healCount ?? 0), 0);
  const footer: string[] = [];

  if (report.status === 'failed') {
    footer.push(
      '> No repair was applied on an assertion failure: it is an application regression, not a stale test.',
    );
  }
  if (heals > 0) {
    footer.push(
      `> ${heals} repair(s) written to \`.qai/resolutions/\` — **review the diff before merging**.`,
    );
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
