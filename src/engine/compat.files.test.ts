import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, relative, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import states from '../../examples/states-example.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import { loadResolution, ResolutionError } from '../resolution/load.ts';
import { serializeResolution, serializeResolutionUnder } from '../resolution/save.ts';
import { OBSERVATION_VERSION } from '../resolution/types.ts';
import type { Resolution } from '../resolution/types.ts';
import { loadScenario, ScenarioError } from '../scenario/load.ts';
import type { Scenario } from '../scenario/types.ts';
import { checkConsistency, formatIssue } from './consistency.ts';
import type { SuiteEntry } from './suite.ts';
import { runSuite } from './suite.ts';

/**
 * Files published with earlier releases, replayed by the engine of today.
 *
 * `fixtures/compat/<version>/` holds the scenarios and the resolutions of the
 * example journeys as they were at the tag of that release, byte for byte.
 * The examples of the repository are regenerated as the format moves; these
 * are not, so a change that alters what an old file means, or the verdict it
 * gets, shows up here instead of in a user's CI.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CORPUS = join(ROOT, 'fixtures/compat');
const SERVE = join(ROOT, 'fixtures/serve.mjs');
const CLI = join(ROOT, 'src/cli.ts');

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

/** Where an old file stops: the loader, the consistency check, or the replay. */
type Stage = 'load' | 'check' | 'replay';

interface ListedShape {
  /** The frozen file that carries the shape, relative to `fixtures/compat`. */
  file: string;
  stage: Stage;
  /** What the refusal has to say: the error, the issues, or the red steps. */
  refusal: RegExp;
}

/**
 * The shapes of old files that this QAI refuses on purpose. Empty: every file
 * published with 0.5.0 and 0.6.0 loads, checks consistent and replays green.
 *
 * This list is the only admitted way for a frozen file to be refused or to go
 * red. A change that stops accepting a shape adds its case here — the file,
 * the stage that refuses it, what the refusal says — and never edits the
 * frozen file or loosens an assertion below. The entry is then the reviewed
 * record of a compatibility break, and the tests hold the rest of the file's
 * journey to it: a listed file that is refused elsewhere, with other words,
 * or not at all, is red too.
 */
const LISTED_SHAPES: readonly ListedShape[] = [];

function listedFor(version: Version, journey: Journey): ListedShape | undefined {
  const files = [`${version}/${journey.scenario}`, `${version}/${journey.resolution}`];
  return LISTED_SHAPES.find((shape) => files.includes(shape.file));
}

interface Pair {
  scenario: Scenario;
  resolution: Resolution;
  scenarioPath: string;
  resolutionPath: string;
}

async function loadPair(version: Version, journey: Journey): Promise<Pair> {
  const scenarioPath = join(CORPUS, version, journey.scenario);
  const scenario = await loadScenario(scenarioPath);
  // Where `qai check` and `qai run` look for it: next to the scenario, named
  // after its id. The frozen layout has to keep answering that lookup.
  const resolutionPath = join(dirname(scenarioPath), '.qai', 'resolutions', `${scenario.id}.web.json`);
  assert.equal(resolutionPath, join(CORPUS, version, journey.resolution));
  return { scenario, resolution: await loadResolution(resolutionPath), scenarioPath, resolutionPath };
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
let lastStart: Promise<unknown> = Promise.resolve();

/**
 * The server of `npm run demo`, as it is: one process per application and
 * injected regression, shared by the replays. They start one after the other,
 * so that a port found free is bound before the next one is looked for.
 */
function demo(app: Journey['app'], bug?: string): Promise<string> {
  const key = `${app} ${bug ?? ''}`;
  let url = demos.get(key);
  if (url === undefined) {
    url = lastStart.then(async () => {
      const port = await freePort();
      const args = [SERVE, '--app', app, '--port', String(port), ...(bug !== undefined ? ['--bug', bug] : [])];
      const child = spawn(process.execPath, args, { cwd: ROOT });
      servers.push(child);
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`demo ${key} exited with ${code}`)));
        child.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('http://')) resolve();
        });
      });
      return `http://127.0.0.1:${port}/`;
    });
    lastStart = url.catch(() => undefined);
    demos.set(key, url);
  }
  return url;
}

/** `qai <args>` from the repository root: exit code and both outputs. */
function qai(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...args], { cwd: ROOT }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== 'number') reject(error);
      else resolve({ code: error === null ? 0 : (error.code as number), stdout, stderr });
    });
  });
}

after(() => {
  for (const child of servers) child.kill();
});

/**
 * What `qai run` does with one journey, with its defaults: a fresh browser,
 * the declared state installed, no healer, no watchdog, no strict mode.
 */
async function replay(pair: Pair, baseUrl: string): Promise<SuiteEntry> {
  const report = await runSuite({
    items: [
      {
        scenario: pair.scenario,
        resolution: pair.resolution,
        resolutionPath: pair.resolutionPath,
        baseDir: dirname(pair.scenarioPath),
      },
    ],
    baseUrl,
    createDriver: () => new PlaywrightWebDriver(() => chromium.launch()),
    viewport: { width: 1280, height: 800 },
    states,
  });
  const entry = report.entries[0];
  assert.ok(entry !== undefined, 'the suite reported nothing for the journey');
  return entry;
}

/** Everything that makes a replay other than fully green, or `null`. */
function redOf(entry: SuiteEntry, journey: Journey): string | null {
  if (entry.error !== undefined) return `the journey did not run: ${entry.error}`;
  const report = entry.report;
  if (report === null) return 'the journey produced no report';

  const lines: string[] = [];
  if (report.status !== 'passed') lines.push(`journey ${report.status}`);
  if (report.healCount !== 0) lines.push(`${report.healCount} repair(s), with no healer`);
  if (report.steps.length !== journey.steps) {
    lines.push(`${report.steps.length} step(s) played, the file declares ${journey.steps}`);
  }
  for (const step of report.steps) {
    if (step.status === 'passed') continue;
    lines.push(`step "${step.stepId}" ${step.status}${step.error !== undefined ? `: ${step.error}` : ''}`);
    for (const failure of step.failures) lines.push(`  "${failure.assertion}": ${failure.reason}`);
  }
  return lines.length === 0 ? null : lines.join('\n');
}

interface Refusal {
  stage: Stage;
  text: string;
}

/** The first stage at which this QAI turns the journey down, or `null`: it replays green. */
async function refusalOf(version: Version, journey: Journey): Promise<Refusal | null> {
  let pair: Pair;
  try {
    pair = await loadPair(version, journey);
  } catch (error) {
    // Only a refusal of the content counts: a file that cannot be read is a
    // broken corpus, not a shape this QAI turns down.
    if (!(error instanceof ScenarioError) && !(error instanceof ResolutionError)) throw error;
    return { stage: 'load', text: error.message };
  }

  assert.equal(pair.scenario.steps.length, journey.steps, 'the loader no longer reads every step of the file');

  // The control `qai check` runs, and `qai run` before it plays anything.
  const issues = checkConsistency(pair.scenario, pair.resolution, 'web');
  if (issues.length > 0) return { stage: 'check', text: issues.map(formatIssue).join('\n') };

  const red = redOf(await replay(pair, await demo(journey.app)), journey);
  return red === null ? null : { stage: 'replay', text: red };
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
 * The regressions the demo shop can inject, and where each old file has to
 * catch them. A corpus that only replays green would stay green under an
 * engine that has become more permissive, which is the change it exists to
 * catch: the red verdicts are frozen with the green ones. A change that makes
 * a file redder on a broken application edits this table, where it is
 * reviewed; one that makes it greener is the defect.
 */
const REGRESSIONS: readonly { scenario: string; bug: string; step: string; assertions: string[] }[] = [
  {
    scenario: 'checkout-guest.qai.yaml',
    bug: 'guest-confirm',
    step: 's8',
    assertions: ['la commande est confirmée', 'un numéro de commande est affiché'],
  },
  {
    scenario: 'cart-confirmation.qai.yaml',
    bug: 'reco-500',
    step: 's4',
    assertions: ['no network call fails', 'the console stays clean'],
  },
];

/**
 * Each replay owns its browser, so they run side by side like the journeys of
 * a `qai run`, four at a time at most there too. No verdict depends on a
 * duration measured here: the timeout of a test only stops a hang.
 */
const REPLAYS = { concurrency: 4 };

describe('files published with earlier releases', () => {
  it('are the ones extracted from the tags, all of them, untouched', async () => {
    const entries = await readdir(CORPUS, { recursive: true, withFileTypes: true });
    const found: Record<string, string> = {};
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const name = relative(CORPUS, path).split(sep).join('/');
      if (name === 'README.md') continue;
      found[name] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
    assert.deepEqual(
      found,
      FROZEN,
      'a frozen file was edited, added or removed: restore it from its tag (see fixtures/compat/README.md)',
    );

    // Every journey of every version is replayed, and nothing else is frozen.
    const replayed = VERSIONS.flatMap((version) =>
      JOURNEYS.flatMap((journey) => [`${version}/${journey.scenario}`, `${version}/${journey.resolution}`]),
    );
    assert.deepEqual(replayed.sort(), Object.keys(FROZEN).sort());

    // A listed shape names one of these files, once.
    for (const shape of LISTED_SHAPES) {
      assert.ok(shape.file in FROZEN, `LISTED_SHAPES names "${shape.file}", which is not a frozen file`);
    }
    assert.equal(new Set(LISTED_SHAPES.map((shape) => shape.file)).size, LISTED_SHAPES.length);
  });

  describe('files written by 0.5.0 and 0.6.0 load, check consistent and replay green', REPLAYS, () => {
    for (const version of VERSIONS) {
      for (const journey of JOURNEYS) {
        it(`${version}/${journey.scenario}`, { timeout: 120_000 }, async () => {
          const listed = listedFor(version, journey);
          const refusal = await refusalOf(version, journey);

          if (listed === undefined) {
            assert.equal(
              refusal,
              null,
              refusal === null
                ? undefined
                : `a file published with ${version} is refused at "${refusal.stage}":\n${refusal.text}\n` +
                    'If this QAI refuses the shape on purpose, list it in LISTED_SHAPES; otherwise it is a regression.',
            );
            return;
          }

          assert.ok(
            refusal !== null,
            `${listed.file} is listed as refused at "${listed.stage}", and replays green: remove its entry`,
          );
          assert.equal(refusal.stage, listed.stage, refusal.text);
          assert.match(refusal.text, listed.refusal);
        });
      }
    }
  });

  /**
   * The command itself, on the folders as a user would have them: `run` goes
   * through the same loading and the same control before it plays anything,
   * so a refusal added there, and not in the functions above, shows up here.
   */
  describe('qai check accepts the folders of 0.5.0 and 0.6.0', REPLAYS, () => {
    // A folder stands for the scenarios it holds, not for those of its subfolders.
    const folders = [...new Set(JOURNEYS.map((journey) => dirname(journey.scenario)))];

    for (const version of VERSIONS) {
      it(version, { timeout: 120_000 }, async () => {
        const refused = JOURNEYS.map((journey) => listedFor(version, journey)).filter(
          (shape): shape is ListedShape => shape !== undefined && shape.stage !== 'replay',
        );
        const paths = folders.map((folder) => join('fixtures/compat', version, folder));
        const { code, stdout, stderr } = await qai(['check', ...paths]);

        if (refused.length === 0) {
          assert.equal(code, 0, `${stdout}${stderr}`);
          assert.equal(stdout, `${JOURNEYS.length} journey(s) consistent.\n`);
          return;
        }
        assert.equal(code, 1, `${stdout}${stderr}`);
        for (const shape of refused) assert.match(stderr, shape.refusal);
      });
    }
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

  describe('the same files still catch the regressions the demo shop can inject', REPLAYS, () => {
    for (const version of VERSIONS) {
      for (const regression of REGRESSIONS) {
        const journey = JOURNEYS.find((candidate) => candidate.scenario === regression.scenario);
        if (journey === undefined) throw new Error(`no journey "${regression.scenario}"`);

        it(`${version}/${journey.scenario} with "${regression.bug}"`, { timeout: 120_000 }, async (t) => {
          if (listedFor(version, journey) !== undefined) {
            t.skip('listed in LISTED_SHAPES: already refused on the healthy application');
            return;
          }

          const pair = await loadPair(version, journey);
          const entry = await replay(pair, await demo(journey.app, regression.bug));

          assert.equal(entry.error, undefined);
          assert.equal(entry.report?.status, 'failed');
          assert.equal(entry.report?.healCount, 0);
          assert.deepEqual(
            entry.report?.steps
              .filter((step) => step.status === 'failed')
              .map((step) => [step.stepId, step.failures.map((failure) => failure.assertion)]),
            [[regression.step, regression.assertions]],
          );
        });
      }
    }
  });
});
