import type { Action, Locator, Platform, PlatformFallback, Role } from '../driver/types.ts';
import type { Scenario, Step } from '../scenario/types.ts';
import { appliesTo, authoredTexts, expectationsOf, intentFor } from '../scenario/types.ts';
import type { Check, Resolution, StepResolution } from './types.ts';
import { RESOLUTION_VERSION, valueOf } from './types.ts';

/**
 * The single definition of a well-formed resolution, shared by generation and
 * loading.
 *
 * Generation checks what the model proposes with these functions before using
 * it; the loader checks every file with the same functions before replaying
 * it. Two definitions would drift, and a shape refused to the model would
 * still replay green once written by hand or by an agent: a field the engine
 * ignores, or a locator that matches every node, proves nothing.
 *
 * Each refusal names the offending key and what is allowed in its place: the
 * model corrects itself from it on the next turn, and a reviewer knows which
 * field of the file to fix.
 *
 * The rules are those of `schema/resolution.schema.json`, stricter where the
 * schema lets through a green that proves nothing.
 */

/** Typed against `Role`: a role added to the union and forgotten here does not compile. */
const ROLE_NAMES = {
  button: true, link: true, text: true, heading: true, image: true, textbox: true, searchbox: true,
  combobox: true, checkbox: true, radio: true, switch: true, slider: true, list: true, listitem: true,
  table: true, row: true, cell: true, tab: true, tablist: true, dialog: true, menu: true, menuitem: true,
  progressbar: true, alert: true, group: true, unknown: true,
} as const satisfies Record<Role, true>;

/** Every role a locator may name. */
export const ROLES: ReadonlySet<string> = new Set(Object.keys(ROLE_NAMES));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function extraKey(value: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(value).find((key) => !allowed.includes(key));
}

/** Typed against `Locator`: a key added to the type and forgotten here does not compile. */
const LOCATOR_KEY_NAMES = { role: true, name: true, nth: true, within: true } as const satisfies Record<keyof Locator, true>;

export const LOCATOR_KEYS: readonly string[] = Object.keys(LOCATOR_KEY_NAMES);

/**
 * The deepest `within` chain a locator may hold. Generation writes two or
 * three levels; a deeper chain is refused with a message rather than
 * exhausting the stack of every function that walks it.
 */
const MAX_WITHIN_DEPTH = 32;

function locatorShapeIssue(value: unknown, where: string, depth = 0): string | null {
  if (!isRecord(value)) return `${where} must be an object`;
  if (depth > MAX_WITHIN_DEPTH) return `${where} nests more than ${MAX_WITHIN_DEPTH} "within" containers`;
  const extra = extraKey(value, LOCATOR_KEYS);
  if (extra !== undefined) {
    const hint = extra === 'fallback' ? ' — a fallback belongs to an action target, beside "primary", never inside a locator' : '';
    return `${where} has an unknown key "${extra}": a locator only takes ${LOCATOR_KEYS.join(', ')}${hint}`;
  }
  const { role, name, nth, within } = value;
  if (role !== undefined && (!isString(role) || !ROLES.has(role))) {
    return `${where}.role "${String(role)}" is not a known role`;
  }
  if (name !== undefined && !isString(name)) {
    if (!isRecord(name) || !isString(name['contains']) || Object.keys(name).length !== 1) {
      return `${where}.name must be a string or { "contains": "..." }`;
    }
  }
  if (nth !== undefined && (typeof nth !== 'number' || !Number.isInteger(nth) || nth < 0)) {
    return `${where}.nth must be an integer ≥ 0`;
  }
  if (within !== undefined) return locatorShapeIssue(within, `${where}.within`, depth + 1);
  return null;
}

/** A name that narrows the match: a non-blank literal or `contains` fragment. */
export function nonEmptyName(name: unknown): boolean {
  const literal = isRecord(name) ? name['contains'] : name;
  return isString(literal) && literal.trim() !== '';
}

/**
 * A role or a non-empty name somewhere in the `within` chain.
 *
 * Without either, a locator matches every node of the screen, the root
 * included: `visible {}` is true on any screen, and `{ "nth": 0 }` is the
 * root itself. A name made only of blanks, or `{ "contains": "" }`, narrows
 * nothing either.
 */
export function anchoredLocator(locator: unknown): boolean {
  for (let level: unknown = locator, depth = 0; isRecord(level) && depth <= MAX_WITHIN_DEPTH; level = level['within'], depth++) {
    if (level['role'] !== undefined || nonEmptyName(level['name'])) return true;
  }
  return false;
}

/**
 * The role of the root wrapper of an observed screen: `<body>` on the web, an
 * unnamed group as soon as it holds an element; the application element on
 * iOS, a group named after the app. A group locator that names nothing
 * matches either. (A `<body>` that holds only text is a `text` node: the
 * content itself, see `refuseRootMatch`.)
 */
export const ROOT_ROLE = 'group';

/**
 * The locator can designate the root of the screen — the page or the app
 * itself, present and visible on any screen.
 *
 * Without a `within` container the root is a candidate, and first in
 * document order: `{ "role": "group" }` matches it, and so does `nth` 0.
 * `visible` and `countAtLeast 1` are then true whatever the screen shows. A
 * named locator can still match the iOS app node: the runtime net
 * (`refuseRootMatch`) raises on it.
 */
function rootLocator(locator: unknown): boolean {
  if (!isRecord(locator) || locator['within'] !== undefined || nonEmptyName(locator['name'])) return false;
  const nth = locator['nth'];
  return locator['role'] === ROOT_ROLE && (nth === undefined || nth === 0);
}

/**
 * The locator designates only layout: every level of its `within` chain is an
 * unnamed group, or has no role and no name.
 *
 * On the web every element that wraps others is an unnamed group in the tree
 * replay reads, and the first one under the page wraps an error page as well
 * as the application; on iOS `{ "role": "group", "nth": 1 }` is the window of
 * every screen. Whether such a node is there says nothing about what the
 * screen shows, so `visible`, `absent`, `countAtLeast` and a capture on it
 * prove nothing about the step. The root is one of them.
 */
export function layoutLocator(locator: unknown): boolean {
  for (let level: unknown = locator, depth = 0; depth <= MAX_WITHIN_DEPTH; level = level['within'], depth++) {
    if (!isRecord(level)) return depth > 0;
    const role = level['role'];
    if ((role !== undefined && role !== ROOT_ROLE) || nonEmptyName(level['name'])) return false;
  }
  return false;
}

/** The checks whose verdict depends only on whether their target is there. */
const PRESENCE_CHECKS: readonly string[] = ['visible', 'absent', 'countAtLeast'];

const READ_LOCATOR_FIX = 'target the element that shows what the step states, by its role and its visible name';

/** A capture reads a value that changes from run to run: never locate it by that value. */
const CAPTURE_LOCATOR_FIX =
  'locate the element that holds the value inside a named container, or by the fixed part of its name with { "contains": … } — never by the value it reads';

/**
 * What a check or a capture reads must not be the root of the screen, nor —
 * for a check that only tests presence, or a capture — a layout wrapper.
 *
 * Not applied to a gesture's target: the web driver resolves it through the
 * accessibility API, where the page is no group, and a lone unnamed group
 * there is a real element.
 */
function readLocatorIssue(value: unknown, where: string, presence: boolean, fix = READ_LOCATOR_FIX): string | null {
  const issue = locatorIssue(value, where);
  if (issue !== null) return issue;
  if (rootLocator(value)) {
    return `${where} can match the root of the screen — the page or the app itself, present on any screen —, so nothing it is used for can fail: ${fix}`;
  }
  if (presence && layoutLocator(value)) {
    return `${where} designates only unnamed "${ROOT_ROLE}" containers — layout wrappers present on almost any screen, an error page included —, so it proves nothing about the step: ${fix}`;
  }
  return null;
}

/** `where` prefixes the message: « assertion "…": target », « action 2: target.primary »… */
export function locatorIssue(value: unknown, where: string): string | null {
  const shape = locatorShapeIssue(value, where);
  if (shape !== null) return shape;
  return anchoredLocator(value)
    ? null
    : `${where} designates nothing in particular: give it a role or a non-empty name, on itself or on a "within" container — without either it matches the whole screen, so nothing it is used for can fail`;
}

const FALLBACK_KEY_NAMES = { testId: true, selector: true, accessibilityId: true } as const satisfies Record<keyof PlatformFallback, true>;
const FALLBACK_KEYS: readonly string[] = Object.keys(FALLBACK_KEY_NAMES);

export function targetIssue(value: unknown, where: string): string | null {
  if (!isRecord(value)) return `${where} must be an object with "primary"`;
  const extra = extraKey(value, ['primary', 'fallback']);
  if (extra !== undefined) return `${where} has an unknown key "${extra}": a target only takes primary, fallback`;
  if (value['primary'] === undefined) return `${where} has no "primary" locator`;
  const primary = locatorIssue(value['primary'], `${where}.primary`);
  if (primary !== null) return primary;
  const fallback = value['fallback'];
  if (fallback === undefined) return null;
  if (!isRecord(fallback)) return `${where}.fallback must be an object`;
  const unknown = extraKey(fallback, FALLBACK_KEYS);
  if (unknown !== undefined) {
    return `${where}.fallback has an unknown key "${unknown}": it only takes ${FALLBACK_KEYS.join(', ')}`;
  }
  const notString = FALLBACK_KEYS.find((key) => fallback[key] !== undefined && !isString(fallback[key]));
  return notString === undefined ? null : `${where}.fallback.${notString} must be a string`;
}

/** The fields of each gesture, besides `kind`, and those that are required. */
const ACTION_FIELDS = {
  navigate: { allowed: ['to'], required: ['to'] },
  click: { allowed: ['target'], required: ['target'] },
  fill: { allowed: ['target', 'value'], required: ['target', 'value'] },
  select: { allowed: ['target', 'option'], required: ['target', 'option'] },
  press: { allowed: ['key'], required: ['key'] },
  scrollTo: { allowed: ['target'], required: ['target'] },
  hover: { allowed: ['target'], required: ['target'] },
  swipe: { allowed: ['direction'], required: ['direction'] },
  upload: { allowed: ['target', 'files'], required: ['target', 'files'] },
  expectDialog: { allowed: ['response', 'promptText'], required: ['response'] },
} satisfies Record<Action['kind'], { allowed: string[]; required: string[] }>;

/** Every gesture kind a resolution may hold. Anything else is refused, never ignored. */
export const ACTION_KINDS: ReadonlySet<string> = new Set(Object.keys(ACTION_FIELDS));

export function actionIssue(value: unknown, where: string): string | null {
  if (!isRecord(value) || !isString(value['kind'])) return `${where} has no "kind"`;
  const kind = value['kind'];
  const fields: { allowed: string[]; required: string[] } | undefined = Object.hasOwn(ACTION_FIELDS, kind)
    ? ACTION_FIELDS[kind as Action['kind']]
    : undefined;
  if (fields === undefined) {
    return `${where}: unknown gesture "${kind}" (known: ${Object.keys(ACTION_FIELDS).join(', ')})`;
  }
  const extra = extraKey(value, ['kind', ...fields.allowed]);
  if (extra !== undefined) {
    return `${where}: ${kind} has an unknown key "${extra}" (it takes ${fields.allowed.join(', ')})`;
  }
  const missing = fields.required.find((key) => value[key] === undefined);
  if (missing !== undefined) return `${where}: ${kind} needs "${missing}"`;

  if (value['target'] !== undefined) {
    const target = targetIssue(value['target'], `${where}: target`);
    if (target !== null) return target;
  }
  for (const key of ['to', 'value', 'option', 'key', 'promptText']) {
    if (value[key] !== undefined && !isString(value[key])) return `${where}: "${key}" must be a string`;
  }
  if (kind === 'swipe' && !['up', 'down', 'left', 'right'].includes(String(value['direction']))) {
    return `${where}: swipe "direction" must be up, down, left or right`;
  }
  if (kind === 'expectDialog' && !['accept', 'dismiss'].includes(String(value['response']))) {
    return `${where}: expectDialog "response" must be accept or dismiss`;
  }
  if (kind === 'upload') {
    const files = value['files'];
    if (!Array.isArray(files) || files.length === 0 || !files.every(isString)) {
      return `${where}: upload "files" must be a non-empty list of paths`;
    }
  }
  return null;
}

const STATES = ['checked', 'disabled', 'selected'];

/** Typed against `Check`: a check kind added to the union and forgotten here does not compile. */
const CHECK_NAMES = {
  visible: 'target', absent: 'target', textEquals: 'target', textContains: 'target', countAtLeast: 'target',
  numberEquals: 'target', stateIs: 'target', urlContains: 'url', urlEquals: 'url',
  noFailedRequests: 'observation', noConsoleErrors: 'observation',
} as const satisfies Record<Check['check'], 'target' | 'url' | 'observation'>;

/** Every check kind a resolution may hold. Anything else is refused at load, and fails at replay. */
export const CHECK_KINDS: ReadonlySet<string> = new Set(Object.keys(CHECK_NAMES));
const KNOWN_CHECKS = Object.keys(CHECK_NAMES).join(', ');

function checksBearingOn(subject: 'target' | 'url' | 'observation'): string[] {
  return Object.entries(CHECK_NAMES).filter(([, bearing]) => bearing === subject).map(([kind]) => kind);
}

const TARGET_CHECKS = checksBearingOn('target');
const URL_CHECKS = checksBearingOn('url');
const OBSERVATION_CHECKS = checksBearingOn('observation');

/** The check kinds that bear on a target node. */
export const TARGET_CHECK_KINDS: ReadonlySet<string> = new Set(TARGET_CHECKS);

/**
 * A well-formed check, or the reason it is refused.
 *
 * Stricter than the schema on two points, because these shapes pass without
 * proving anything: a value set on `visible` or `absent` is never compared —
 * the reviewer believes the number is checked, it is not — and
 * `countAtLeast` 0 is true on any screen.
 */
export function checkIssue(value: unknown, where: string): string | null {
  if (!isRecord(value) || !isString(value['check'])) {
    return `${where} has no "check" (known: ${KNOWN_CHECKS})`;
  }
  const kind = value['check'];

  if (TARGET_CHECKS.includes(kind)) {
    const extra = extraKey(value, ['check', 'target', 'value']);
    if (extra !== undefined) return `${where}: ${kind} has an unknown key "${extra}" (it takes check, target, value)`;
    if (value['target'] === undefined) return `${where}: ${kind} needs a "target" locator`;
    const target = readLocatorIssue(value['target'], `${where}: target`, PRESENCE_CHECKS.includes(kind));
    if (target !== null) return target;
    const given = value['value'];

    if (kind === 'visible' || kind === 'absent') {
      return given === undefined
        ? null
        : `${where}: ${kind} compares no value, so "value" would never be checked — drop it, or use textEquals, textContains or numberEquals`;
    }
    if (kind === 'countAtLeast') {
      return typeof given === 'number' && Number.isInteger(given) && given >= 1
        ? null
        : `${where}: countAtLeast needs an integer "value" ≥ 1 (0 is true on any screen)`;
    }
    if (kind === 'stateIs') {
      return isString(given) && STATES.includes(given)
        ? null
        : `${where}: stateIs needs a "value" among ${STATES.join(', ')}`;
    }
    if (kind === 'textContains' && isString(given) && given.trim() === '') {
      return `${where}: textContains "${given}" is blank, and almost every text contains it — the check would prove nothing; give the words the target must show`;
    }
    // textEquals, textContains, numberEquals.
    return isString(given) || typeof given === 'number'
      ? null
      : `${where}: ${kind} needs a "value" — the text or number it compares the target to`;
  }

  if (URL_CHECKS.includes(kind)) {
    const extra = extraKey(value, ['check', 'value']);
    if (extra !== undefined) {
      return `${where}: ${kind} has an unknown key "${extra}" — it bears on the address, so it takes only check and value`;
    }
    const given = value['value'];
    if (!isString(given)) return `${where}: ${kind} needs a string "value"`;
    if (kind === 'urlContains' && (given.trim() === '' || schemePiece(given))) {
      return `${where}: urlContains "${given}" is in every address of the application — the check would prove nothing; use urlEquals on the whole location, or urlContains with the path of the screen`;
    }
    return null;
  }

  if (OBSERVATION_CHECKS.includes(kind)) {
    const extra = extraKey(value, ['check', 'allow']);
    if (extra !== undefined) return `${where}: ${kind} has an unknown key "${extra}" (it takes check, allow)`;
    const allow = value['allow'];
    if (allow === undefined) return null;
    if (!Array.isArray(allow) || !allow.every(isString)) return `${where}: ${kind} "allow" must be a list of strings`;
    const universal = allow.find((pattern) => universalFragment(kind, pattern));
    if (universal === undefined) return null;
    return universal.trim() === ''
      ? `${where}: ${kind} "allow" holds an empty fragment, which every request or message contains — the check would prove nothing; remove it`
      : `${where}: ${kind} "allow" holds "${universal}", a piece of the scheme every http(s) address carries — the check would prove nothing on a deployment served over it; name the path or the host it tolerates`;
  }

  return `${where}: unknown check "${kind}" (known: ${KNOWN_CHECKS})`;
}

/**
 * An `allow` fragment found in every entry the check reads, so it tolerates
 * them all: a blank one, and for `noFailedRequests`, whose fragments are
 * matched against the address, a piece of the scheme (`/`, `:`, `//`, `http`,
 * `https://`…). A piece of `https://` alone is in every address of a
 * deployment served over https, staging and production included.
 */
export function universalFragment(kind: string, fragment: string): boolean {
  if (fragment.trim() === '') return true;
  return kind === 'noFailedRequests' && schemePiece(fragment);
}

/** A piece of `http://` or `https://`: every address of a deployment served over one holds it. */
function schemePiece(text: string): boolean {
  return 'http://'.includes(text) || 'https://'.includes(text);
}

export function captureIssue(value: unknown, where: string): string | null {
  if (!isRecord(value)) return `${where} must be an object with "from" and "extract"`;
  const extra = extraKey(value, ['from', 'extract', 'after', 'before']);
  if (extra !== undefined) {
    return `${where} has an unknown key "${extra}" (it takes from, extract, after, before)`;
  }
  if (value['from'] === undefined) return `${where} needs a "from" locator`;
  const from = readLocatorIssue(value['from'], `${where}: from`, true, CAPTURE_LOCATOR_FIX);
  if (from !== null) return from;
  for (const bound of ['after', 'before']) {
    const anchor = value[bound];
    if (anchor === undefined) continue;
    if (!isString(anchor) || anchor.trim() === '') return `${where}: "${bound}" must be a non-empty text`;
  }
  return ['text', 'value', 'number'].includes(String(value['extract']))
    ? null
    : `${where} needs "extract": text, value or number`;
}

/**
 * The address a web navigation reaches, judged by its scheme.
 *
 * Only http:, https: and about:blank are replayed on the web; a path without a
 * scheme is relative to the run's base URL, as `src/resolution/url.ts` reads
 * it. `file:` would read a local file — and, during `qai resolve`, send it to
 * the model provider —, `data:` would replay a green journey without ever
 * touching the application. The address is parsed as the driver parses it, so
 * leading blanks or a tab inside the scheme cannot slip one through.
 *
 * Other origins over http(s) are not judged here.
 */
export function webNavigationIssue(to: string, where: string): string | null {
  let url: URL;
  try {
    url = new URL(to, 'http://qai.invalid/');
  } catch {
    return `${where}: navigate "${to}" is not a readable address — use a path relative to the base URL, or an http(s) address`;
  }
  if (url.protocol === 'http:' || url.protocol === 'https:' || url.href === 'about:blank') return null;
  return `${where}: navigate "${to}" uses the "${url.protocol}" scheme — on the web, only a path relative to the base URL, http:, https: or about:blank is replayed`;
}

/**
 * Keys that cannot name a step, a capture or an assertion.
 *
 * `JSON.parse` keeps a `"__proto__"` key as an own property, but assigning it
 * anywhere sets a prototype instead: the entry would vanish from every
 * enumeration, `qai check` included, and from the file once rewritten.
 * `constructor` and `prototype` are not refused: a plain object holds them as
 * ordinary keys, QAI 0.6.0 writes and replays them, and the engine reads every
 * record by own property only.
 */
export const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__']);

/** An own entry of a record, never one inherited from `Object.prototype`. */
export function ownEntry<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function field(key: string): string {
  return /^[A-Za-z_$][\w$-]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

function recordIssues(
  value: unknown,
  where: string,
  check: (entry: unknown, path: string) => string | null,
): string[] {
  if (value === undefined) return [];
  if (!isRecord(value)) return [`${where} must be an object`];
  const issues: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    const path = `${where}${field(key)}`;
    if (RESERVED_KEYS.has(key)) {
      issues.push(`${path}: "${key}" is a reserved key, it cannot name an entry — rename it in the scenario`);
      continue;
    }
    const issue = check(entry, path);
    if (issue !== null) issues.push(issue);
  }
  return issues;
}

const STEP_KEYS = ['actions', 'captures', 'assertions', 'healedAt', 'healNote'];

/** The problems of one step entry, each prefixed by its field path inside the step. */
function stepResolutionIssues(value: unknown, platform: string): string[] {
  if (!isRecord(value)) return ['the step entry must be an object with "actions"'];
  const issues: string[] = [];
  const extra = extraKey(value, STEP_KEYS);
  if (extra !== undefined) issues.push(`unknown key "${extra}" (a step takes ${STEP_KEYS.join(', ')})`);

  const actions = value['actions'];
  if (!Array.isArray(actions)) {
    issues.push('missing actions field (a list of gestures, empty for a verification-only step)');
  } else {
    for (const [index, action] of actions.entries()) {
      const where = `actions[${index}]`;
      const issue = actionIssue(action, where);
      if (issue !== null) {
        issues.push(issue);
        continue;
      }
      const to = (action as Record<string, unknown>)['to'];
      if (platform === 'web' && isString(to)) {
        const scheme = webNavigationIssue(to, where);
        if (scheme !== null) issues.push(scheme);
      }
    }
  }
  issues.push(...recordIssues(value['assertions'], 'assertions', checkIssue));
  issues.push(...recordIssues(value['captures'], 'captures', captureIssue));

  const healedAt = value['healedAt'];
  if (healedAt !== undefined && healedAt !== null && !isString(healedAt)) {
    issues.push('healedAt must be a timestamp or null');
  }
  if (value['healNote'] !== undefined && !isString(value['healNote'])) issues.push('healNote must be a string');
  return issues;
}

const PLATFORMS: readonly string[] = ['web', 'ios', 'android'];
const DOCUMENT_KEYS = ['$comment', 'version', 'observation', 'scenario', 'platform', 'recordedAt', 'appVersion', 'steps'];

function positiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/**
 * The problem that makes a document unreadable as a resolution, or `null`: not
 * an object, a missing or invalid top-level field, a format newer than this
 * QAI. The steps of such a document mean nothing yet.
 */
export function documentIssue(doc: unknown): string | null {
  if (!isRecord(doc)) return 'the document is not an object';
  if (!isString(doc['scenario'])) return 'missing scenario field';
  const platform = doc['platform'];
  if (!isString(platform)) return 'missing platform field';
  if (!PLATFORMS.includes(platform)) return `unknown platform "${platform}" (expected: ${PLATFORMS.join(', ')})`;
  if (!isString(doc['recordedAt'])) return 'missing recordedAt field';
  if (!isRecord(doc['steps'])) return 'missing steps field';

  const version = doc['version'];
  if (version !== undefined) {
    if (!positiveInteger(version)) return 'invalid version field (expected an integer ≥ 1)';
    // Reading it anyway would give greens that prove nothing: a newer format
    // can describe an observation this engine cannot reproduce.
    if ((version as number) > RESOLUTION_VERSION) {
      return `resolution is v${String(version)}, this QAI reads up to v${RESOLUTION_VERSION} — upgrade QAI or regenerate the resolution`;
    }
  }
  const observation = doc['observation'];
  if (observation !== undefined && !positiveInteger(observation)) {
    return 'invalid observation field (expected an integer ≥ 1)';
  }
  return null;
}

/**
 * Every problem of a parsed resolution document, for every format version the
 * loader reads (a missing `version` is 1; `observation` is optional and never
 * refused for being newer).
 *
 * A document-level problem (`documentIssue`) is returned alone. Otherwise each
 * problem names its field: `step "<id>": <field path>: <reason>` for a step.
 *
 * Pure: it reads nothing but its argument. The rule that ties a step's
 * `{{env.NAME}}` to its intent needs the scenario, see `stepEnvIssues`.
 */
export function validateResolution(doc: unknown): string[] {
  const fatal = documentIssue(doc);
  if (fatal !== null || !isRecord(doc)) return [fatal ?? 'the document is not an object'];
  const platform = doc['platform'] as string;

  const issues: string[] = [];
  const extra = extraKey(doc, DOCUMENT_KEYS);
  if (extra !== undefined) issues.push(`unknown top-level key "${extra}" (a resolution takes ${DOCUMENT_KEYS.join(', ')})`);
  if (doc['appVersion'] !== undefined && !isString(doc['appVersion'])) issues.push('appVersion must be a string');
  if (doc['$comment'] !== undefined && !isString(doc['$comment'])) issues.push('$comment must be a string');

  for (const [stepId, step] of Object.entries(doc['steps'] as Record<string, unknown>)) {
    if (RESERVED_KEYS.has(stepId)) {
      issues.push(`step "${stepId}": "${stepId}" is a reserved key, it cannot be a step id — rename the step in the scenario`);
      continue;
    }
    for (const issue of stepResolutionIssues(step, platform)) issues.push(`step "${stepId}": ${issue}`);
  }
  return issues;
}

/**
 * The characters of a variable name in `{{env.NAME}}`. The one definition:
 * replay's interpolation (`src/engine/assert.ts`) builds its pattern from it,
 * so the rule below sees every variable replay reads.
 */
export const ENV_NAME = '[A-Za-z_][A-Za-z0-9_]*';

const ENV_TEMPLATE = new RegExp(`\\{\\{env\\.(${ENV_NAME})\\}\\}`, 'g');

function strings(value: unknown, depth = 0): string[] {
  // Bounded like a locator chain: a hostile value cannot exhaust the stack.
  if (depth > MAX_WITHIN_DEPTH * 2) return [];
  if (isString(value)) return [value];
  if (Array.isArray(value)) return value.flatMap((each) => strings(each, depth + 1));
  if (isRecord(value)) return Object.values(value).flatMap((each) => strings(each, depth + 1));
  return [];
}

/** The variable names that `{{env.NAME}}` templates read anywhere in a value, without duplicates. */
function envNamesIn(value: unknown): string[] {
  const names = new Set<string>();
  for (const text of strings(value)) {
    for (const match of text.matchAll(ENV_TEMPLATE)) names.add(match[1] as string);
  }
  return [...names];
}

/**
 * The text names the variable as a whole word: « QAI_API_KEY » does not name
 * `API_KEY`. A word is a run of letters, digits and underscores, the
 * characters a variable name is made of.
 */
export function namesVariable(text: string, name: string): boolean {
  const words: readonly string[] = text.match(/[A-Za-z0-9_]+/g) ?? [];
  return words.includes(name);
}

/** The variables a value reads that none of `texts` names as a whole word. */
function unnamedEnv(value: unknown, texts: readonly string[]): string[] {
  return envNamesIn(value).filter((name) => !texts.some((text) => namesVariable(text, name)));
}

/**
 * The authored texts that may name a variable for one step.
 *
 * Replay substitutes `{{env.NAME}}` in two places only, and the rule follows
 * them:
 *
 * - A value a gesture types into the application — a `fill` value, a `select`
 *   option (`valueOf`) — is named only by the step's intent on the platform:
 *   an edited resolution cannot make a step type a variable of the CI that the
 *   step does not ask for.
 * - A check's value and locator, a capture's locator, are compared inside the
 *   engine and never sent; they are named by any text of the scenario. « the
 *   header shows the signed-in email » after « sign in with QAI_EMAIL »
 *   asserts `{{env.QAI_EMAIL}}`; QAI 0.6.0 writes it, and checked only `fill`
 *   values and `select` options. The other strings of a check or a capture —
 *   a capture's bounds, an `allow` fragment — are matched literally, braces
 *   included, yet judged the same way: the whole check or capture is, so the
 *   rule never depends on which of its fields replay substitutes.
 *
 * Anywhere else — a gesture's target or address, a dialog's prompt text, a
 * key, a file — a template is passed on literally, never substituted, so the
 * rule does not judge it. (Replay still learns the value of every template of
 * the file, to mask it in reports: it is never typed, sent or compared.)
 *
 * Only what the author wrote counts: an assertion key the scenario does not
 * hold is written in the same file as the template.
 */
export interface EnvNamers {
  readonly intent: string;
  readonly authored: readonly string[];
}

export function envNamers(scenario: Scenario, step: Step, platform: Platform): EnvNamers {
  return { intent: intentFor(step, platform), authored: authoredTexts(scenario, platform) };
}

function unnamedIn(value: unknown, texts: readonly string[], where: string, reason: string): string[] {
  return unnamedEnv(value, texts).map(
    (name) => `${where}: {{env.${name}}} — ${reason}, so it is not the value being asked for; read it off the screen or use the scenario's own data`,
  );
}

/**
 * The refusal of every variable a gesture types that the step's intent does
 * not name, prefixed by `where`. The one rule, applied by generation to the
 * model, and by `qai check` and replay to the file.
 */
export function actionEnvIssues(action: unknown, where: string, namers: EnvNamers): string[] {
  if (!isRecord(action)) return [];
  return unnamedIn(valueOf(action as unknown as Action), [namers.intent], where, 'the intent does not name this variable');
}

/** The same rule for a check or a capture: any text of the scenario names its variables. */
export function checkEnvIssues(check: unknown, where: string, namers: EnvNamers): string[] {
  return unnamedIn(check, namers.authored, where, 'the scenario does not name this variable');
}

/**
 * Every `{{env.NAME}}` of a step's resolution that the scenario does not
 * allow there (see `EnvNamers`), each prefixed by its field path.
 *
 * An assertion the scenario no longer holds is skipped: replay never
 * evaluates it, so it reads nothing. Every capture is judged, since replay
 * reads them all.
 */
export function stepEnvIssues(step: Step, resolved: StepResolution, namers: EnvNamers): string[] {
  const issues: string[] = [];
  for (const [index, action] of (resolved.actions ?? []).entries()) {
    issues.push(...actionEnvIssues(action, `actions[${index}]`, namers));
  }
  for (const key of expectationsOf(step)) {
    const check = ownEntry(resolved.assertions, key);
    if (check !== undefined) issues.push(...checkEnvIssues(check, `assertions${field(key)}`, namers));
  }
  for (const [name, spec] of Object.entries(resolved.captures ?? {})) {
    issues.push(...checkEnvIssues(spec, `captures${field(name)}`, namers));
  }
  return issues;
}

/**
 * `stepEnvIssues` for every step of the journey played on `platform`, each
 * prefixed by `step "<id>": `. Shared by `qai check` (through
 * `checkConsistency`), replay and the conformance wrapper of generation.
 */
export function scenarioEnvIssues(scenario: Scenario, platform: Platform, resolution: Pick<Resolution, 'steps'>): string[] {
  return scenario.steps
    .filter((step) => appliesTo(step, platform))
    .flatMap((step) => {
      const cached = ownEntry(resolution.steps, step.id);
      return cached === undefined
        ? []
        : stepEnvIssues(step, cached, envNamers(scenario, step, platform)).map((issue) => `step "${step.id}": ${issue}`);
    });
}
