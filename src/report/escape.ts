/**
 * Rendering a value nobody on the reviewing side wrote into Markdown.
 *
 * A journey id, an intent, an error, a console message, a request address, a
 * repair note written by a model: all of them reach the pull request comment,
 * and Markdown gives text the power to become structure. A line break opens a
 * heading or a list item, `<!--` swallows what follows, `@name` notifies
 * someone under the bot's account, a link sends the reviewer elsewhere.
 *
 * So a value is never written as prose, escaped character by character: it is
 * written as code, where Markdown reads nothing. Four things can still end
 * code early (a line break, a backtick run as long as the fence, a fence
 * longer than a renderer follows, and in a table a pipe), and each helper
 * closes the ones that apply to it.
 */

/** A colour or cursor sequence of a terminal: without its ESC it is litter. */
const ANSI = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;

/** Everything a renderer or a terminal may take for the end of a line. */
const BREAKS = /\r\n|[\n\r\t\u000B\u000C\u0085\u2028\u2029]/g;

/**
 * C0, DEL, C1, and the bidirectional controls (marks, embeddings, overrides,
 * isolates): the first three are invisible or break the output, the last ones
 * display a text in another order than the one it is stored in. Zero-width
 * characters stay: a joiner is part of an emoji and of several scripts, and
 * none of them can end code.
 */
const CONTROLS = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CONTROLS_BUT_LINE_FEED = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

const ELLIPSIS = '…';

/** Cuts to `max` UTF-16 units, without leaving half of a surrogate pair. */
function cut(text: string, max: number): string {
  let end = Math.max(0, max);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

/**
 * The longest backtick run a value keeps. A fence has to outlast every run of
 * its text, and a renderer does not follow it forever: GitHub's reads no code
 * span fenced by more than 80 backticks (the fences are then literal and the
 * value is read as Markdown), and counts the fence of a block up to 255 only
 * (a longer one is closed by any line of 255). So a longer run is shortened
 * and marked, and no fence ever exceeds this plus one.
 */
const MAX_BACKTICK_RUN = 16;
const LONG_BACKTICK_RUN = new RegExp(`\`{${MAX_BACKTICK_RUN + 1},}`, 'g');

/** The whole run is replaced at once, so no new long run is formed. */
function shortRuns(text: string): string {
  return text.replace(LONG_BACKTICK_RUN, `${'`'.repeat(MAX_BACKTICK_RUN)}${ELLIPSIS}`);
}

/**
 * A report is written from what a run left, and a thrown value does not
 * always keep its promise of being a string (an error whose `message` is a
 * parsed response body): the report shows it rather than failing on it.
 */
function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** Without its trailing line feeds, in one pass whatever the text holds. */
function withoutTrailingLineFeeds(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end -= 1;
  return text.slice(0, end);
}

/**
 * One line of text, with nothing invisible in it.
 *
 * Line breaks and tabs become a space, control characters are removed, and
 * the result holds at most `max` characters, the last one an ellipsis when
 * the text was cut. This does NOT make a value safe as Markdown prose: it is
 * the first half of `mdCode`, and what a one-line plain-text output needs.
 */
export function plain(text: string, max = 500): string {
  const line = asText(text).replace(ANSI, '').replace(BREAKS, ' ').replace(CONTROLS, '');
  if (line.length <= max) return line;
  return `${cut(line, max - 1)}${ELLIPSIS}`;
}

/**
 * A value as an inline code span.
 *
 * A code span ends at the first backtick run as long as the one that opened
 * it, so the fence is one backtick longer than the longest run of the value,
 * once the runs a renderer would not follow are shortened. A value that
 * starts or ends with a backtick would lengthen the fence instead of
 * following it: a space on each side keeps them apart, and a renderer strips
 * it. An empty value would leave two fences that read as one: it is shown as
 * a span holding a space.
 */
export function mdCode(text: string, max?: number): string {
  const value = shortRuns(plain(text, max));
  const fence = '`'.repeat(longestBacktickRun(value) + 1);
  if (value === '') return '` `';
  const guard = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${guard}${value}${guard}${fence}`;
}

/**
 * A value as an inline code span inside a table cell.
 *
 * A table row is split into cells before anything inline is read: a pipe ends
 * the cell even inside a code span, unless a backslash escapes it. Renderers
 * do not agree on what escapes it: GitHub's holds a pipe as soon as one
 * backslash stands right before it; others pair backslashes from the left,
 * so that `\\|` is an escaped backslash followed by a bare pipe. An ODD
 * number of backslashes holds the pipe under both readings: one is added, two
 * when the value already had an odd number. The cell may then show one more
 * backslash than the value.
 */
export function mdCell(text: string, max?: number): string {
  return mdCode(text, max).replace(
    /(\\*)\|/g,
    (_match, run: string) => `${run}${run.length % 2 === 0 ? '\\' : '\\\\'}|`,
  );
}

/**
 * Indentation of a block, fence included. A renderer removes from each line
 * of a fenced block the indentation of its opening fence, so the text is
 * shown as it is; three spaces is the most a fence can take.
 */
const BLOCK_INDENT = '  ';

/**
 * A multi-line value as a fenced code block.
 *
 * Line breaks are kept, which is the point of a block; every other control
 * character goes. A fenced block ends at the first line holding a backtick
 * run at least as long as its fence, so the fence outlasts every run of the
 * text, once the runs a renderer would not follow are shortened.
 *
 * Every line is indented with the fence: no line of the output then starts
 * with text from the value, and a script reading the raw report line by line
 * (`^## ` for the verdict) is no more fooled than a renderer.
 *
 * The block starts and ends its own lines: the caller places it where a
 * paragraph could stand, not inside a list item or a table.
 */
export function mdBlock(text: string, max = 4000): string {
  const clean = withoutTrailingLineFeeds(
    asText(text)
      .replace(ANSI, '')
      .replace(/\r\n?|[\u000B\u000C\u0085\u2028\u2029]/g, '\n')
      .replace(/\t/g, ' ')
      .replace(CONTROLS_BUT_LINE_FEED, ''),
  );
  const body = shortRuns(
    clean.length <= max ? clean : `${withoutTrailingLineFeeds(cut(clean, max))}\n${ELLIPSIS} (truncated)`,
  );
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1));
  return [`${fence}text`, ...body.split('\n'), fence]
    .map((line) => (line === '' ? line : `${BLOCK_INDENT}${line}`))
    .join('\n');
}
