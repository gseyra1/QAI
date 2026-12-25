import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadResolution, ResolutionError } from '../resolution/load.ts';
import { serializeResolution, serializeResolutionUnder } from '../resolution/save.ts';
import { OBSERVATION_VERSION } from '../resolution/types.ts';
import type { Resolution } from '../resolution/types.ts';
import { loadScenario, ScenarioError } from '../scenario/load.ts';
import type { Scenario } from '../scenario/types.ts';
import { checkConsistency, formatIssue } from './consistency.ts';
import type { SuiteReport } from './suite.ts';

/**
 * Files published with earlier releases, replayed by the QAI of today.
 *
 * `fixtures/compat/<version>/` holds the scenarios and the resolutions of the
 * example journeys as they were at the tag of that release, byte for byte.
 * The examples of the repository are regenerated as the format moves; these
 * are not, so a change that alters what an old file means, or the verdict it
 * gets, shows up here instead of in a user's CI.
 *
 * Every replay goes through `qai run`, the command a user's CI calls: a
 * refusal, a default or an exit code that changes anywhere between the
 * arguments and the report changes what is compared here.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CORPUS = join(ROOT, 'fixtures/compat');
const SERVE = join(ROOT, 'fixtures/serve.mjs');
const CLI = join(ROOT, 'src/cli.ts');

/**
 * The state provider of the examples, the one these journeys were published
 * with. It is not frozen: it has to keep the states the frozen scenarios name
 * (`client-connecte`, `visiteur-anonyme`), whatever the examples become.
 */
const STATES = './examples/states-example.ts';

const VERSIONS = ['0.5.0', '0.6.0'] as const;
type Version = (typeof VERSIONS)[number];

interface Journey {
  /** Relative to the folder of the version, like the resolution. */
  scenario: string;
  resolution: string;
  /** The demo application the journey was written against. */
  app: 'shop' | 'library';
  /** A replay that plays fewer steps than the file declares proves less. */
  steps: number;
}

const JOURNEYS: readonly Journey[] = [
  {
    scenario: 'cart-confirmation.qai.yaml',
    resolution: '.qai/resolutions/cart-confirmation.web.json',
    app: 'shop',
    steps: 5,
  },
  {
    scenario: 'checkout-guest.qai.yaml',
    resolution: '.qai/resolutions/checkout-guest.web.json',
    app: 'shop',
    steps: 9,
  },
  {
    scenario: 'compte-connecte.qai.yaml',
    resolution: '.qai/resolutions/compte-connecte.web.json',
    app: 'shop',
    steps: 1,
  },
  {
    scenario: 'library/library-loan.qai.yaml',
    resolution: 'library/.qai/resolutions/library-loan.web.json',
    app: 'library',
    steps: 5,
  },
];

/**
 * SHA-256 of every frozen file, as extracted from the tags. "Never edit" is
 * only a sentence in a README unless something fails when it is ignored: a
 * frozen file that changes, appears or disappears turns this test red, and
 * the only way back to green is a line of this table in the review diff.
 */
const FROZEN: Readonly<Record<string, string>> = {
  '0.5.0/.qai/resolutions/cart-confirmation.web.json': 'afe84b48ec94fff2b66dd154714b08e9d9dbaa829911dcf29ec8a77d7ca7985b',
  '0.5.0/.qai/resolutions/checkout-guest.web.json': '394a4483146c13175544727e5adefb4741613b9b0d3af8ed9ab8fc4f275cfb5f',
  '0.5.0/.qai/resolutions/compte-connecte.web.json': '1f6d47a2942328c15f7907f1e7d714cf17011b2b01a83fb5945f9cfe1f2d1c9f',
  '0.5.0/cart-confirmation.qai.yaml': 'e4067254f17ffc31d31b4742792146dfde2f518861e9a063af07ead92b621158',
  '0.5.0/checkout-guest.qai.yaml': '52ba34193d2c5d0e0239918d27df8bab461df3c24627a9ccad581261a1de1b8e',
  '0.5.0/compte-connecte.qai.yaml': '81b5d5c380b426ed5aa50ba335201e6c5e40cb95015556e3f0527c9e138d8415',
  '0.5.0/library/.qai/resolutions/library-loan.web.json': '067bda739461e649e107f1343f10f6e63897a274cfed7b3a90222fc721cc5e96',
  '0.5.0/library/library-loan.qai.yaml': '37321c420bd51460bb268d7dbd24fb1c62f45f8ea20f5470f08fd2184fa609a1',
  '0.6.0/.qai/resolutions/cart-confirmation.web.json': '681fc3893067e869566b1303b97b5f64bdb3a65067cf53543d9634142dc45dfc',
  '0.6.0/.qai/resolutions/checkout-guest.web.json': '6a0a6bebb12c8592f691fa8ce6a4368eba9a39acf05617f08914c3db7e71f0ca',
  '0.6.0/.qai/resolutions/compte-connecte.web.json': 'ec057b179d9ee485657dfe7a99f58bb5013cad74afeae6c0fd052fac199ae979',
  '0.6.0/cart-confirmation.qai.yaml': 'e4067254f17ffc31d31b4742792146dfde2f518861e9a063af07ead92b621158',
  '0.6.0/checkout-guest.qai.yaml': '52ba34193d2c5d0e0239918d27df8bab461df3c24627a9ccad581261a1de1b8e',
  '0.6.0/compte-connecte.qai.yaml': '81b5d5c380b426ed5aa50ba335201e6c5e40cb95015556e3f0527c9e138d8415',
  '0.6.0/library/.qai/resolutions/library-loan.web.json': '1fa0706444d1079ed59e8b6a04038f3cec9a715a56f9abee75c1743f2ab3d8e1',
  '0.6.0/library/library-loan.qai.yaml': '37321c420bd51460bb268d7dbd24fb1c62f45f8ea20f5470f08fd2184fa609a1',
};

/** Files an operating system drops into a folder that was only looked at. */
const OS_METADATA: ReadonlySet<string> = new Set(['.DS_Store', 'Thumbs.db']);

/** SHA-256 of everything under `fixtures/compat`, its README aside. */
async function inventory(): Promise<Record<string, string>> {
  const entries = await readdir(CORPUS, { recursive: true, withFileTypes: true });
  const found: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile() || OS_METADATA.has(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const name = relative(CORPUS, path).split(sep).join('/');
    if (name === 'README.md') continue;
    found[name] = createHash('sha256').update(await readFile(path)).digest('hex');
  }
  return found;
}

/**
 * The page a journey of this version is replayed against: the demo
 * application of today, unless the page of the tag was frozen with the files
 * (`<version>/app/<application>/index.html`, declared in `FROZEN`). None is
 * today: both applications are what they were at 0.5.0 and 0.6.0.
 */
function pageOf(version: Version, app: Journey['app']): string {
  return `${version}/app/${app}/index.html` in FROZEN ? `compat/${version}/app/${app}` : app;
}

/**
 * Where an old file stops: the loader, the consistency check, the command
 * that refuses to play it, or the replay.
 */
type Stage = 'load' | 'check' | 'run' | 'replay';

interface ListedShape {
  /** The frozen file that carries the shape, relative to `fixtures/compat`. */
  file: string;
  stage: Stage;
  /**
   * The whole refusal, word for word, paths relative to the repository root:
   * the error of the loader, the issues of the check one per line, what
   * `qai run` writes on its error output, or the outline of the red replay
   * (the lines `outlineOf` gives).
   */
  refusal: string;
}

/**
 * The shapes of old files that this QAI refuses on purpose. Empty: every file
 * published with 0.5.0 and 0.6.0 loads, checks consistent and replays green.
 *
 * This list is the only admitted way for a frozen file to be refused or to go
 * red on the healthy application. A change that stops accepting a shape adds
 * its case here — the file, the stage that refuses it, what the refusal says —
 * and never edits the frozen file or loosens an assertion below. The entry is
 * then the reviewed record of a compatibility break, one per journey, and the
 * tests hold the journey to it: a listed file that is refused elsewhere, with
 * any other word, or not at all, is red too.
 *
 * It is not the answer to a demo application that changed: that one is the
 * page of the tag, frozen next to the files (see `pageOf` and the README).
 *
 * A journey listed before its replay is no longer played at all, so it loses
 * its rows of `CHANGED_APPLICATION`. One listed at `replay` keeps them: when
 * the listed refusal comes before the step a row holds, that row is rewritten
 * in the same change, where the lost verdict is seen.
 */
const LISTED_SHAPES: readonly ListedShape[] = [];

function listedFor(version: Version, journey: Journey): ListedShape[] {
  const files = [`${version}/${journey.scenario}`, `${version}/${journey.resolution}`];
  return LISTED_SHAPES.filter((shape) => files.includes(shape.file));
}

/** A text of this machine, as it reads on any other: no checkout path, one separator. */
function portable(text: string): string {
  const local = text.split(ROOT).join('');
  return sep === '/' ? local : local.split(sep).join('/');
}

interface Pair {
  scenario: Scenario;
  resolution: Resolution;
  /** Both relative to the repository root, as the command is given and prints them. */
  scenarioPath: string;
  resolutionPath: string;
}

async function loadPair(version: Version, journey: Journey): Promise<Pair> {
  const scenarioPath = join('fixtures/compat', version, journey.scenario);
  const scenario = await loadScenario(join(ROOT, scenarioPath));
  // Where `qai check` and `qai run` look for it: next to the scenario, named
  // after its id. The frozen layout has to keep answering that lookup.
  const resolutionPath = join(dirname(scenarioPath), '.qai', 'resolutions', `${scenario.id}.web.json`);
  assert.equal(resolutionPath, join('fixtures/compat', version, journey.resolution));
  return { scenario, resolution: await loadResolution(join(ROOT, resolutionPath)), scenarioPath, resolutionPath };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const servers: ChildProcess[] = [];
const demos = new Map<string, Promise<string>>();

/**
 * One server process. The port is found free, then bound by the child: another
 * server of this file or another test file can take it in between, so a
 * server that exits before it listens is started again on another port, and
 * the last failure says why.
 */
async function serve(page: string, bug: string | undefined): Promise<string> {
  let said = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const port = await freePort();
    const args = [SERVE, '--app', page, '--port', String(port), ...(bug !== undefined ? ['--bug', bug] : [])];
    const child = spawn(process.execPath, args, { cwd: ROOT });
    servers.push(child);
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const listening = await new Promise<boolean>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => resolve(false));
      child.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('http://')) resolve(true);
      });
    });
    if (listening) return `http://127.0.0.1:${port}/`;
    said = stderr.trim();
  }
  const what = bug === undefined ? `"${page}"` : `"${page}" with "${bug}"`;
  throw new Error(`the demo ${what} did not start, three ports in a row:\n${said}`);
}

/**
 * The server of `npm run demo`, as it is: one process per page and injected
 * regression, shared by the replays. One that failed to start is not kept:
 * the next replay starts it again.
 */
function demo(page: string, bug?: string): Promise<string> {
  const key = bug === undefined ? page : `${page} with ${bug}`;
  let url = demos.get(key);
  if (url === undefined) {
    url = serve(page, bug);
    demos.set(key, url);
    url.catch(() => demos.delete(key));
  }
  return url;
}

/**
 * Each command starts its own browsers. They run side by side, this many at a
 * time, whatever group of tests asks; the failing replays spend most of their
 * time waiting for an assertion to become true, not computing.
 */
const SLOTS = 8;
let free = SLOTS;
const queue: (() => void)[] = [];

async function slot<T>(task: () => Promise<T>): Promise<T> {
  if (free > 0) free -= 1;
  else await new Promise<void>((resolve) => queue.push(resolve));
  try {
    return await task();
  } finally {
    const next = queue.shift();
    if (next !== undefined) next();
    else free += 1;
  }
}

/**
 * No verdict depends on a duration measured here. A command that hangs is
 * stopped after 110 s, so that the run ends red instead of never; the timeout
 * of a test only has to outlast that and the wait for a slot.
 */
const COMMAND_TIMEOUT = 110_000;
const PATIENT = { timeout: 600_000 };

interface Output {
  code: number;
  stdout: string;
  stderr: string;
}

/** `qai <args>` from the repository root: exit code and both outputs. */
function qai(args: string[]): Promise<Output> {
  return slot(
    () =>
      new Promise((resolve, reject) => {
        const options = { cwd: ROOT, timeout: COMMAND_TIMEOUT, maxBuffer: 64 * 1024 * 1024 };
        execFile(process.execPath, [CLI, ...args], options, (error, stdout, stderr) => {
          if (error !== null && typeof error.code !== 'number') {
            reject(new Error(`qai ${args.join(' ')}: ${error.message}\n${stdout}${stderr}`));
          } else resolve({ code: error === null ? 0 : (error.code as number), stdout, stderr });
        });
      }),
  );
}

/** Failure captures and the provider below go here, never into the repository. */
let scratch: Promise<string> | undefined;

function scratchDir(): Promise<string> {
  scratch ??= mkdtemp(join(tmpdir(), 'qai-compat-'));
  return scratch;
}

let provider: Promise<string> | undefined;

/** A provider that knows every state and installs nothing: the session is not there. */
function sessionless(): Promise<string> {
  provider ??= scratchDir().then(async (dir) => {
    const path = join(dir, 'no-session.mjs');
    await writeFile(path, 'export default { async prepare() { return {}; } };\n', 'utf8');
    return path;
  });
  return provider;
}

after(async () => {
  for (const child of servers) child.kill();
  if (scratch !== undefined) await rm(await scratch, { recursive: true, force: true });
});

/** What the application is when a file is replayed; `{}` is the healthy one. */
interface Application {
  /** A regression `fixtures/serve.mjs` injects with `--bug`. */
  bug?: string;
  /** The declared state is prepared, and installs no session. */
  sessionless?: true;
}

interface Played extends Output {
  /** The report `--json` prints, or `null`: the command played nothing. */
  report: SuiteReport | null;
}

const commands = new Map<string, Promise<Played>>();

/**
 * `qai run <scenarios> --base-url <demo> --states <provider> --json`: frozen
 * journeys through the command, with its defaults, as a user's CI runs it.
 * Once per set of journeys and application, whoever asks.
 */
function run(version: Version, journeys: readonly Journey[], application: Application): Promise<Played> {
  const [first] = journeys;
  if (first === undefined) throw new Error('no journey to play');
  const scenarios = journeys.map((journey) => join('fixtures/compat', version, journey.scenario));
  const key = JSON.stringify([scenarios, application]);
  let played = commands.get(key);
  if (played === undefined) {
    played = (async () => {
      const output = await qai([
        'run',
        ...scenarios,
        '--base-url',
        await demo(pageOf(version, first.app), application.bug),
        '--states',
        application.sessionless === true ? await sessionless() : STATES,
        '--artifacts',
        join(await scratchDir(), 'artifacts'),
        '--json',
      ]);
      let report: SuiteReport | null = null;
      try {
        report = JSON.parse(output.stdout) as SuiteReport;
      } catch {
        // No report: the command refused before it played anything.
      }
      return { ...output, report };
    })();
    commands.set(key, played);
  }
  return played;
}

/**
 * What the command gives for one journey. The journeys of the same
 * application that are expected to replay alike go through one command, the
 * way a folder does; `together` names them. A journey of `LISTED_SHAPES` is
 * played alone, and so is each journey of a command that did not end with a
 * report and the exit code 0: the verdict then says which one it is about.
 */
async function play(
  version: Version,
  journey: Journey,
  application: Application = {},
  together: readonly Journey[] = JOURNEYS,
): Promise<Played> {
  const unlisted = (candidate: Journey): boolean => listedFor(version, candidate).length === 0;
  const group = unlisted(journey)
    ? together.filter((candidate) => candidate.app === journey.app && unlisted(candidate))
    : [journey];

  let played = await run(version, group, application);
  if (group.length > 1 && (played.report === null || played.code !== 0)) {
    played = await run(version, [journey], application);
  }
  if (played.report === null) return played;

  const resolutionPath = join('fixtures/compat', version, journey.resolution);
  const entries = played.report.entries.filter((entry) => entry.resolutionPath === resolutionPath);
  return { ...played, report: { ...played.report, entries } };
}

/**
 * The verdict of one replay, a line per fact: the exit code, the status of
 * the journey, then each step that did anything but pass in silence, with the
 * assertions it fails and the warnings it carries. `reasons` adds why each
 * assertion fails, for a message; the wording of a reason is not a verdict.
 */
function outlineOf(played: Played, journey: Journey, reasons = false): string[] {
  const lines = [`exit ${played.code}`];
  const entries = played.report?.entries ?? [];
  const entry = entries[0];
  if (entry === undefined || entries.length !== 1) return [...lines, `${entries.length} journey(s) reported`];
  if (entry.error !== undefined) return [...lines, `the journey did not run: ${entry.error}`];
  const report = entry.report;
  if (report === null) return [...lines, 'the journey produced no report'];

  lines.push(`journey ${report.status}`);
  if (report.healCount !== 0) lines.push(`${report.healCount} repair(s), with no healer`);
  if (report.steps.length !== journey.steps) {
    lines.push(`${report.steps.length} step(s) played, the file declares ${journey.steps}`);
  }
  for (const step of report.steps) {
    const warnings = step.warnings ?? [];
    if (step.status === 'passed' && step.failures.length === 0 && warnings.length === 0) continue;
    lines.push(`${step.stepId} ${step.status}${step.error !== undefined ? `: ${step.error}` : ''}`);
    for (const failure of step.failures) {
      lines.push(`  fails "${failure.assertion}"${reasons ? `: ${failure.reason}` : ''}`);
    }
    // A warning is what strict mode turns into a failure: a green replay
    // that starts to warn has changed verdict for whoever runs `--strict`.
    for (const warning of warnings) lines.push(`  warning: ${warning}`);
  }
  return lines;
}

/** Every step played and passed, nothing warned, nothing repaired, exit code 0. */
const GREEN: readonly string[] = ['exit 0', 'journey passed'];

/** A line that has to be the one given, or to match. */
type Expected = readonly (string | RegExp)[];

function holds(outline: readonly string[], expected: Expected): boolean {
  return (
    outline.length === expected.length &&
    expected.every((line, index) => {
      const played = outline[index] ?? '';
      return typeof line === 'string' ? line === played : line.test(played);
    })
  );
}

/**
 * The line `check` and `run` print about a resolution observed under an older
 * engine than this one. It is the only thing either command may say about a
 * frozen journey that it accepts.
 */
function isStaleNotice(line: string, pair: Pair): boolean {
  return line.startsWith(`${pair.scenario.id}: resolution `) && line.endsWith(`(${pair.resolutionPath})`);
}

/** What a command wrote on its error output about one journey. */
function saidAbout(stderr: string, pair: Pair): string[] {
  return stderr.split('\n').filter((line) => line.startsWith(`${pair.scenario.id}: `));
}

/** Whether the frozen file itself says it was observed under an older engine. */
async function isStale(pair: Pair): Promise<boolean> {
  const document = JSON.parse(await readFile(join(ROOT, pair.resolutionPath), 'utf8')) as {
    version?: number;
    observation?: number;
  };
  return (document.observation ?? document.version ?? 1) < OBSERVATION_VERSION;
}

interface Refusal {
  stage: Stage;
  text: string;
  /** The same, with what helps to read a failure. */
  detail: string;
}

/** The first stage at which the journey stops being accepted and green, or `null`: it replays green. */
async function refusalOf(version: Version, journey: Journey): Promise<Refusal | null> {
  let pair: Pair;
  try {
    pair = await loadPair(version, journey);
  } catch (error) {
    // Only a refusal of the content counts: a file that cannot be read is a
    // broken corpus, not a shape this QAI turns down.
    if (!(error instanceof ScenarioError) && !(error instanceof ResolutionError)) throw error;
    const text = portable(error.message);
    return { stage: 'load', text, detail: text };
  }

  assert.equal(pair.scenario.steps.length, journey.steps, 'the loader no longer reads every step of the file');

  // The control `qai check` runs, and `qai run` before it plays anything.
  const issues = checkConsistency(pair.scenario, pair.resolution, 'web');
  if (issues.length > 0) {
    const text = issues.map(formatIssue).join('\n');
    return { stage: 'check', text, detail: text };
  }

  const played = await play(version, journey);
  if (played.report === null) {
    const lines = played.stderr.split('\n').filter((line) => !isStaleNotice(line, pair));
    const text = portable(lines.join('\n').trim());
    return { stage: 'run', text, detail: `${text}\n(exit ${played.code}, no report printed)` };
  }

  // Played: the command has nothing to say about the journey, but that its
  // resolution was observed under an older engine when the file says so.
  const said = saidAbout(played.stderr, pair);
  assert.equal(said.length, (await isStale(pair)) ? 1 : 0, `qai run says about the journey:\n${played.stderr}`);
  for (const line of said) assert.ok(isStaleNotice(line, pair), line);

  const outline = outlineOf(played, journey);
  if (holds(outline, GREEN)) return null;
  return { stage: 'replay', text: outline.join('\n'), detail: outlineOf(played, journey, true).join('\n') };
}

/**
 * The two 0.5.0 examples that end with an empty line. No writer produced it —
 * the one of 0.5.0 does not write it back either — so it is the single
 * difference admitted below, on these two files only.
 */
const TRAILING_EMPTY_LINE: ReadonlySet<string> = new Set([
  '0.5.0/.qai/resolutions/cart-confirmation.web.json',
  '0.5.0/.qai/resolutions/compte-connecte.web.json',
]);

const OBSERVATION_LINE = /^ {2}"observation": \d+,\n/m;
const VERSION_LINE = /^ {2}"version": \d+,\n/m;

/** The same text, stamped with the observation of this engine and nothing else. */
function observedToday(text: string): string {
  return text
    .replace(OBSERVATION_LINE, '')
    .replace(VERSION_LINE, (line) => `${line}  "observation": ${OBSERVATION_VERSION},\n`);
}

/** Where two texts part, for a failure that can be read without a diff tool. */
function firstDifference(expected: string, actual: string): string {
  const [was, is] = [expected.split('\n'), actual.split('\n')];
  const at = was.findIndex((line, index) => line !== is[index]);
  const line = at === -1 ? was.length : at;
  return `line ${line + 1} was ${JSON.stringify(was[line] ?? null)}, is ${JSON.stringify(is[line] ?? null)}`;
}

/**
 * The verdict each old file gets when the application is not the healthy one.
 *
 * A corpus that only replays green stays green under an engine that has
 * become more permissive, which is the change it exists to catch. So some
 * verdicts on a changed application are frozen with the green ones, each as
 * the whole outline of the replay (`outlineOf`), exit code included:
 *
 * - two regressions the shop can inject, each caught at one step: a capture
 *   and two `visible` checks on an element that is no longer there, and the
 *   two observation checks (`noFailedRequests`, `noConsoleErrors`);
 * - a renamed button, still reached through the technical fallback the file
 *   carries: green, with the warning that says so;
 * - a renamed link the file has no fallback for: the step fails and nothing
 *   after it is played;
 * - a session that is not installed: the greeting the journey reads is not
 *   on the page, and its `textContains` fails for want of it.
 *
 * That is all, and every red above is an element that is missing or an
 * observed failure. No comparison of a value (`textContains`, `textEquals`,
 * `numberEquals`, `countAtLeast`), no `absent`, no element that is there but
 * hidden, and nothing in the journey of the library has a red verdict here:
 * a check that became permissive in one of those ways leaves this file
 * green, and is left to the tests of the checks themselves.
 *
 * A change that makes a file redder on a changed application edits this
 * table, where it is reviewed; one that makes it greener is the defect.
 */
const CHANGED_APPLICATION: readonly {
  scenario: string;
  /** How the test is named. */
  change: string;
  application: Application;
  verdict: Expected;
}[] = [
  {
    scenario: 'checkout-guest.qai.yaml',
    change: 'the regression "guest-confirm"',
    application: { bug: 'guest-confirm' },
    verdict: [
      'exit 1',
      'journey failed',
      's8 failed: capture "commande": target not found or ambiguous',
      '  fails "la commande est confirmée"',
      '  fails "un numéro de commande est affiché"',
      's9 skipped',
    ],
  },
  {
    scenario: 'cart-confirmation.qai.yaml',
    change: 'the regression "reco-500"',
    application: { bug: 'reco-500' },
    verdict: [
      'exit 1',
      'journey failed',
      's4 failed',
      '  fails "no network call fails"',
      '  fails "the console stays clean"',
      's5 skipped',
    ],
  },
  {
    scenario: 'checkout-guest.qai.yaml',
    change: 'the button renamed by "rename-add"',
    application: { bug: 'rename-add' },
    verdict: ['exit 0', 'journey passed', 's4 passed', /^ {2}warning: .*technical fallback/],
  },
  {
    scenario: 'cart-confirmation.qai.yaml',
    change: 'the button renamed by "rename-add"',
    application: { bug: 'rename-add' },
    verdict: ['exit 0', 'journey passed', 's3 passed', /^ {2}warning: .*technical fallback/],
  },
  {
    scenario: 'checkout-guest.qai.yaml',
    change: 'the link renamed by "rename-guest"',
    application: { bug: 'rename-guest' },
    verdict: ['exit 1', 'journey failed', 's6 failed: target not found', 's7 skipped', 's8 skipped', 's9 skipped'],
  },
  {
    scenario: 'compte-connecte.qai.yaml',
    change: 'no session installed',
    application: { sessionless: true },
    verdict: ['exit 1', 'journey failed', 's1 failed', '  fails "l\'en-tête salue le client par son nom"'],
  },
];

/** The groups below start together; `slot` decides how many commands run at once. */
const TOGETHER = { concurrency: true };

describe('files published with earlier releases', () => {
  it('are the ones extracted from the tags, all of them, untouched', async () => {
    assert.deepEqual(
      await inventory(),
      FROZEN,
      'a frozen file was edited, added or removed: restore it from its tag (see fixtures/compat/README.md)',
    );

    // Every journey of every version is replayed, and nothing else is frozen
    // but the page of an application as it was at a tag (see `pageOf`).
    const replayed = VERSIONS.flatMap((version) =>
      JOURNEYS.flatMap((journey) => [`${version}/${journey.scenario}`, `${version}/${journey.resolution}`]),
    );
    const pages = VERSIONS.flatMap((version) =>
      [...new Set(JOURNEYS.map((journey) => `${version}/app/${journey.app}/index.html`))].filter(
        (page) => page in FROZEN,
      ),
    );
    assert.deepEqual([...replayed, ...pages].sort(), Object.keys(FROZEN).sort());

    // A listed shape names one of these files, and a journey has one entry at most.
    for (const shape of LISTED_SHAPES) {
      assert.ok(replayed.includes(shape.file), `LISTED_SHAPES names "${shape.file}", which is not a frozen file`);
    }
    for (const version of VERSIONS) {
      for (const journey of JOURNEYS) {
        const entries = listedFor(version, journey).length;
        assert.ok(entries <= 1, `${entries} entries of LISTED_SHAPES for ${version}/${journey.scenario}`);
      }
    }
  });

  describe('through the commands', TOGETHER, () => {
    describe('files written by 0.5.0 and 0.6.0 load, check consistent and replay green', TOGETHER, () => {
      for (const version of VERSIONS) {
        for (const journey of JOURNEYS) {
          it(`${version}/${journey.scenario}`, PATIENT, async () => {
            const [listed] = listedFor(version, journey);
            const refusal = await refusalOf(version, journey);

            if (listed === undefined) {
              assert.equal(
                refusal,
                null,
                refusal === null
                  ? undefined
                  : `a file published with ${version} stops at "${refusal.stage}":\n${refusal.detail}\n` +
                      'If this QAI refuses the shape on purpose, list it in LISTED_SHAPES. Otherwise something ' +
                      'regressed: this QAI, or what the replay stands on (the demo application, the states of ' +
                      `${STATES}; see fixtures/compat/README.md).`,
              );
              return;
            }

            assert.ok(
              refusal !== null,
              `${listed.file} is listed as refused at "${listed.stage}", and replays green: remove its entry`,
            );
            assert.equal(refusal.stage, listed.stage, refusal.detail);
            assert.equal(refusal.text, listed.refusal);
          });
        }
      }
    });

    /**
     * `qai check` on the folders, as a user would have them: the lookup of
     * the scenarios of a folder, the loading and the control, with nothing
     * said about a journey but that its resolution was observed under an
     * older engine.
     */
    describe('qai check accepts the folders of 0.5.0 and 0.6.0', TOGETHER, () => {
      // A folder stands for the scenarios it holds, not for those of its subfolders.
      const folders = [...new Set(JOURNEYS.map((journey) => dirname(journey.scenario)))];

      for (const version of VERSIONS) {
        it(version, PATIENT, async () => {
          const refused = JOURNEYS.flatMap((journey) => listedFor(version, journey)).filter(
            (shape) => shape.stage === 'load' || shape.stage === 'check',
          );
          const paths = folders.map((folder) => join('fixtures/compat', version, folder));
          const { code, stdout, stderr } = await qai(['check', ...paths]);

          if (refused.length > 0) {
            assert.equal(code, 1, `${stdout}${stderr}`);
            for (const shape of refused) {
              for (const line of shape.refusal.split('\n')) assert.ok(stderr.includes(line), `${line}\n${stderr}`);
            }
            return;
          }

          assert.equal(code, 0, `${stdout}${stderr}`);
          assert.equal(stdout, `${JOURNEYS.length} journey(s) consistent.\n`);
          for (const journey of JOURNEYS) {
            const pair = await loadPair(version, journey);
            const said = saidAbout(stderr, pair);
            assert.equal(said.length, (await isStale(pair)) ? 1 : 0, stderr);
            for (const line of said) assert.ok(isStaleNotice(line, pair), line);
          }
        });
      }
    });

    describe('the same files keep their verdict on a changed application', TOGETHER, () => {
      for (const version of VERSIONS) {
        for (const row of CHANGED_APPLICATION) {
          const journey = JOURNEYS.find((candidate) => candidate.scenario === row.scenario);
          if (journey === undefined) throw new Error(`no journey "${row.scenario}"`);

          it(`${version}/${journey.scenario} with ${row.change}`, PATIENT, async (t) => {
            const [listed] = listedFor(version, journey);
            if (listed !== undefined && listed.stage !== 'replay') {
              t.skip(`listed in LISTED_SHAPES at "${listed.stage}": the file is no longer played at all`);
              return;
            }

            const alike = CHANGED_APPLICATION.filter((other) => other.change === row.change).map((other) =>
              JOURNEYS.find((candidate) => candidate.scenario === other.scenario),
            );
            const played = await play(
              version,
              journey,
              row.application,
              alike.filter((candidate) => candidate !== undefined),
            );
            assert.ok(played.report !== null, `qai run printed no report (exit ${played.code}):\n${played.stderr}`);
            assert.ok(
              holds(outlineOf(played, journey), row.verdict),
              `the verdict changed. It was:\n${row.verdict.map(String).join('\n')}\n` +
                `It is:\n${outlineOf(played, journey, true).join('\n')}`,
            );
          });
        }
      }
    });
  });

  it('re-serialised, each file is byte for byte what it was', async () => {
    const differences: string[] = [];

    for (const version of VERSIONS) {
      for (const journey of JOURNEYS) {
        const name = `${version}/${journey.resolution}`;
        const frozen = await readFile(join(CORPUS, name), 'utf8');

        let resolution: Resolution;
        try {
          resolution = await loadResolution(join(CORPUS, name));
        } catch (error) {
          // A file refused by the loader has nothing to write back; the
          // refusal itself is held to its entry by the replay test.
          const listed = LISTED_SHAPES.find((shape) => shape.file === name && shape.stage === 'load');
          if (listed !== undefined && error instanceof ResolutionError) continue;
          throw error;
        }

        // What the loader read is what the file says, not what this engine writes.
        const document = JSON.parse(frozen) as { version?: number; observation?: number };
        if (resolution.version !== (document.version ?? 1) || resolution.observation !== document.observation) {
          differences.push(`${name}: loaded under another version or observation than the file states`);
        }

        // Written back under the observation the file carries — what a repair
        // that leaves a step red does — the text is the frozen one.
        const kept = serializeResolutionUnder(resolution, resolution.observation ?? null);
        const expected = TRAILING_EMPTY_LINE.has(name) ? `${kept}\n` : kept;
        if (expected !== frozen) {
          differences.push(`${name}: written back, ${firstDifference(frozen, expected)}`);
        }

        // The public writer stamps the observation of this engine: that line
        // is all it may add or change.
        const stamped = serializeResolution(resolution);
        if (stamped !== observedToday(kept)) {
          differences.push(`${name}: serializeResolution, ${firstDifference(observedToday(kept), stamped)}`);
        }
      }
    }

    assert.deepEqual(differences, []);
  });

  // The commands ran on the frozen folders themselves: none may write there.
  it('are still untouched once the commands have run on them', async () => {
    assert.deepEqual(await inventory(), FROZEN, 'a command changed, added or removed a file under fixtures/compat');
  });
});
