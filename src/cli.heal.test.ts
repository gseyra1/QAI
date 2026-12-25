import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OBSERVATION_VERSION } from './resolution/types.ts';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));

interface Written {
  steps: Record<string, { actions: unknown[]; assertions?: Record<string, unknown>; healedAt: string | null; healNote?: string }>;
}

/**
 * A repair is a diff a developer reviews in a versioned file. Written from
 * another journey's resolution, it replaces that file's steps with steps the
 * journey never had: the review diff shows a rewrite nobody asked for, and
 * the next replay runs the wrong journey.
 */
describe('qai run --heal on several journeys', () => {
  let dir: string;
  let server: Server;
  let baseUrl: string;

  const qai = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { cwd: dir });
      return { code: 0, out: stdout, err: stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? -1, out: failed.stdout ?? '', err: failed.stderr ?? '' };
    }
  };

  /** One journey per directory, all under the same id: one step, a stale button name. */
  const journey = (folder: string, stale: string, expectation: string, shown: string): string => {
    mkdirSync(join(dir, folder, '.qai', 'resolutions'), { recursive: true });
    writeFileSync(
      join(dir, folder, 'x.qai.yaml'),
      `id: x\ntitle: Journey of ${folder}\nsteps:\n  - id: act\n    do: press the button\n    expect: ${expectation}\n`,
    );
    const path = join(dir, folder, '.qai', 'resolutions', 'x.web.json');
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        observation: OBSERVATION_VERSION,
        scenario: 'x',
        platform: 'web',
        recordedAt: '2026-01-01T00:00:00Z',
        steps: {
          act: {
            actions: [
              { kind: 'navigate', to: '/' },
              { kind: 'click', target: { primary: { role: 'button', name: stale } } },
            ],
            assertions: { [expectation]: { check: 'visible', target: { role: 'button', name: shown } } },
            healedAt: null,
          },
        },
      }),
    );
    return path;
  };

  const read = (path: string): Written => JSON.parse(readFileSync(path, 'utf8')) as Written;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'qai-heal-journeys-'));
    // A scripted provider, no network: it relocates the target it is shown as failing.
    writeFileSync(
      join(dir, 'provider.mjs'),
      `const RENAMED = { 'Old save': 'Save draft', 'Old send': 'Send message' };
export default { name: 'scripted', async complete(request) {
  const text = request.messages[0].content[0].text;
  const failing = JSON.parse(/^Target that no longer works: (.*)$/m.exec(text)[1]);
  return { output: { target: { primary: { role: 'button', name: RENAMED[failing.name] } }, note: 'renamed from ' + failing.name },
    usage: { inputTokens: 1, outputTokens: 1 } };
} };\n`,
    );
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(
        '<!doctype html><html lang="en"><body>' +
          '<button type="button">Save draft</button><button type="button">Send message</button>' +
          '</body></html>',
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('two journeys with one id, in two directories, are each repaired from their own file', async () => {
    const a = journey('a', 'Old save', 'the draft can be saved', 'Save draft');
    const b = journey('b', 'Old send', 'the message can be sent', 'Send message');

    const { code, out, err } = await qai([
      'run', 'a', 'b', '--base-url', baseUrl, '--heal', '--provider', './provider.mjs', '--workers', '1',
    ]);
    assert.equal(code, 0, `${out}\n${err}`);

    const writtenA = read(a).steps;
    const writtenB = read(b).steps;

    // Each file keeps its own step: its own check, and its own repaired target.
    assert.deepEqual(Object.keys(writtenB), ['act']);
    assert.deepEqual(writtenB['act']?.assertions, {
      'the message can be sent': { check: 'visible', target: { role: 'button', name: 'Send message' } },
    });
    assert.deepEqual(writtenB['act']?.actions, [
      { kind: 'navigate', to: '/' },
      { kind: 'click', target: { primary: { role: 'button', name: 'Send message' } } },
    ]);
    assert.equal(writtenB['act']?.healNote, 'renamed from Old send');

    assert.deepEqual(Object.keys(writtenA), ['act']);
    assert.deepEqual(writtenA['act']?.assertions, {
      'the draft can be saved': { check: 'visible', target: { role: 'button', name: 'Save draft' } },
    });
    assert.deepEqual(writtenA['act']?.actions, [
      { kind: 'navigate', to: '/' },
      { kind: 'click', target: { primary: { role: 'button', name: 'Save draft' } } },
    ]);
    assert.equal(writtenA['act']?.healNote, 'renamed from Old save');

    // What the repairs wrote still matches each scenario, and replays without a model.
    const checked = await qai(['check', 'a', 'b']);
    assert.equal(checked.code, 0, checked.err);
    const replayed = await qai(['run', 'a', 'b', '--base-url', baseUrl, '--workers', '1']);
    assert.equal(replayed.code, 0, `${replayed.out}\n${replayed.err}`);
    assert.doesNotMatch(replayed.out, /healed/i);
  });

  /**
   * A journey is given three repairs. One that needs a fourth stops on the
   * budget and ends failed, so nothing is written, and the next run starts
   * from the same file: it makes the same three repairs and stops at the same
   * place. Running again does not get it through; the journey has to be
   * regenerated. This pins that consequence of writing only a healed journey.
   */
  it('a journey that needs more repairs than its budget writes nothing, run after run', async () => {
    mkdirSync(join(dir, 'four', '.qai', 'resolutions'), { recursive: true });
    const names = ['Old save', 'Old send', 'Old save', 'Old send'];
    writeFileSync(
      join(dir, 'four', 'four.qai.yaml'),
      `id: four\ntitle: Four stale buttons\nsteps:\n${names.map((_name, index) => `  - id: s${index + 1}\n    do: press the button\n`).join('')}`,
    );
    const path = join(dir, 'four', '.qai', 'resolutions', 'four.web.json');
    const before = JSON.stringify({
      version: 2,
      observation: OBSERVATION_VERSION,
      scenario: 'four',
      platform: 'web',
      recordedAt: '2026-01-01T00:00:00Z',
      steps: Object.fromEntries(
        names.map((name, index) => [
          `s${index + 1}`,
          {
            actions: [
              ...(index === 0 ? [{ kind: 'navigate', to: '/' }] : []),
              { kind: 'click', target: { primary: { role: 'button', name } } },
            ],
            healedAt: null,
          },
        ]),
      ),
    });
    writeFileSync(path, before);

    for (const attempt of ['first run', 'second run']) {
      const { code, out, err } = await qai([
        'run', 'four', '--base-url', baseUrl, '--heal', '--provider', './provider.mjs', '--workers', '1',
      ]);
      assert.equal(code, 1, `${attempt}\n${out}\n${err}`);
      assert.match(out, /✖ s4 .*\n +target not found.* — heal budget exhausted \(3\)$/m, attempt);
      assert.match(out, /^3 repair\(s\) tried in a journey that failed: not written\.$/m, attempt);
      assert.doesNotMatch(out, /review the resolution diff/, attempt);
      assert.doesNotMatch(err, /repair not written/, attempt);
      assert.equal(readFileSync(path, 'utf8'), before, `${attempt}: the resolution file is untouched`);
    }
  });
});

/**
 * A provider that fails during a repair ends the journey red, with exit 1 as
 * before. The journey keeps its report, which holds what it repaired before
 * the failure; its resolution file is left untouched, like the file of any
 * journey that ends failed.
 */
describe('qai run --heal when the provider fails', () => {
  let dir: string;
  let server: Server;
  let baseUrl: string;
  let resolutionPath: string;

  const qai = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { cwd: dir });
      return { code: 0, out: stdout, err: stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? -1, out: failed.stdout ?? '', err: failed.stderr ?? '' };
    }
  };

  /** Two steps, each on a button whose name is stale. */
  const stale = (): string => {
    const written = JSON.stringify({
      version: 2,
      observation: OBSERVATION_VERSION,
      scenario: 'x',
      platform: 'web',
      recordedAt: '2026-01-01T00:00:00Z',
      steps: {
        save: {
          actions: [
            { kind: 'navigate', to: '/' },
            { kind: 'click', target: { primary: { role: 'button', name: 'Old save' } } },
          ],
          healedAt: null,
        },
        send: {
          actions: [{ kind: 'click', target: { primary: { role: 'button', name: 'Old send' } } }],
          healedAt: null,
        },
      },
    });
    writeFileSync(resolutionPath, written);
    return written;
  };

  /** A scripted provider that relocates the target for its first `answers` calls, then fails. */
  const provider = (name: string, answers: number): string => {
    writeFileSync(
      join(dir, name),
      `const RENAMED = { 'Old save': 'Save draft', 'Old send': 'Send message' };
let calls = 0;
export default { name: 'scripted', async complete(request) {
  calls += 1;
  if (calls > ${answers}) throw new Error('503 Service Unavailable');
  const text = request.messages[0].content[0].text;
  const failing = JSON.parse(/^Target that no longer works: (.*)$/m.exec(text)[1]);
  return { output: { target: { primary: { role: 'button', name: RENAMED[failing.name] } }, note: 'renamed from ' + failing.name },
    usage: { inputTokens: 1, outputTokens: 1 } };
} };\n`,
    );
    return `./${name}`;
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'qai-heal-outage-'));
    mkdirSync(join(dir, '.qai', 'resolutions'), { recursive: true });
    writeFileSync(
      join(dir, 'x.qai.yaml'),
      'id: x\ntitle: Two stale buttons\nsteps:\n  - id: save\n    do: save the draft\n  - id: send\n    do: send the message\n',
    );
    resolutionPath = join(dir, '.qai', 'resolutions', 'x.web.json');
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(
        '<!doctype html><html lang="en"><body>' +
          '<button type="button" data-testid="save">Save draft</button>' +
          '<button type="button" data-testid="send">Send message</button>' +
          '</body></html>',
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  interface Reported {
    status: string;
    entries: {
      scenarioId: string;
      error?: string;
      report: { status: string; heals: { stepId: string }[]; steps: { stepId: string; status: string; error?: string }[] } | null;
    }[];
  }

  it('exits 1 with the journey reported, and writes nothing when nothing was repaired', async () => {
    for (const strict of [[], ['--strict']]) {
      const before = stale();
      const { code, out, err } = await qai([
        'run', 'x.qai.yaml', '--base-url', baseUrl, '--heal', '--provider', provider('down.mjs', 0),
        '--format', 'json', '--out', 'down.json', ...strict,
      ]);
      assert.equal(code, 1, `${out}\n${err}`);

      const report = JSON.parse(readFileSync(join(dir, 'down.json'), 'utf8')) as Reported;
      assert.equal(report.status, 'failed');
      assert.equal(report.entries[0]?.error, undefined);
      assert.deepEqual(
        report.entries[0]?.report?.steps.map((step) => [step.stepId, step.status]),
        [['save', 'failed'], ['send', 'skipped']],
      );
      assert.match(report.entries[0]?.report?.steps[0]?.error ?? '', /^target not found.* — could not repair: 503 Service Unavailable$/);
      assert.match(out, /could not repair: 503 Service Unavailable/);
      assert.equal(readFileSync(resolutionPath, 'utf8'), before, 'the resolution file is untouched');
    }
  });

  it('exits 1, reports the repair made before the provider failed, and writes nothing', async () => {
    for (const strict of [[], ['--strict']]) {
      const before = stale();
      const { code, out, err } = await qai([
        'run', 'x.qai.yaml', '--base-url', baseUrl, '--heal', '--provider', provider('half.mjs', 1),
        '--format', 'json', '--out', 'half.json', ...strict,
      ]);
      assert.equal(code, 1, `${out}\n${err}`);

      const report = JSON.parse(readFileSync(join(dir, 'half.json'), 'utf8')) as Reported;
      assert.equal(report.status, 'failed');
      assert.deepEqual(
        report.entries[0]?.report?.steps.map((step) => [step.stepId, step.status]),
        [['save', 'healed'], ['send', 'failed']],
      );
      // The repair of the first step is in the report, and nowhere else.
      assert.deepEqual(report.entries[0]?.report?.heals.map((heal) => heal.stepId), ['save']);
      assert.match(out, /healed: renamed from Old save/);
      assert.match(out, /^1 repair\(s\) tried in a journey that failed: not written\.$/m);
      assert.doesNotMatch(out, /review the resolution diff/);

      assert.equal(readFileSync(resolutionPath, 'utf8'), before, 'the resolution file is untouched');
    }
  });

  /**
   * The second button is named by a stale label and still reached through
   * its test id: the repair is opportunistic there. The provider fails once
   * and would answer the next call: it is not called again, and the journey
   * that 0.6.0 ended with an error ends failed, never repaired.
   */
  it('exits 1 on a target its test id still reaches, after one provider call', async () => {
    const reached = (): string => {
      const written = JSON.stringify({
        version: 2,
        observation: OBSERVATION_VERSION,
        scenario: 'x',
        platform: 'web',
        recordedAt: '2026-01-01T00:00:00Z',
        steps: {
          save: {
            actions: [
              { kind: 'navigate', to: '/' },
              { kind: 'click', target: { primary: { role: 'button', name: 'Save draft' } } },
            ],
            healedAt: null,
          },
          send: {
            actions: [
              { kind: 'click', target: { primary: { role: 'button', name: 'Old send' }, fallback: { testId: 'send' } } },
            ],
            healedAt: null,
          },
        },
      });
      writeFileSync(resolutionPath, written);
      return written;
    };
    writeFileSync(
      join(dir, 'once.mjs'),
      `import { appendFileSync } from 'node:fs';
let calls = 0;
export default { name: 'scripted', async complete() {
  calls += 1;
  appendFileSync(new URL('./once.calls', import.meta.url), 'x');
  if (calls === 1) throw new Error('503 Service Unavailable');
  return { output: { target: { primary: { role: 'button', name: 'Send message' } }, note: 'renamed' },
    usage: { inputTokens: 1, outputTokens: 1 } };
} };\n`,
    );
    const FAILURE = '"Old send" is only reached through its technical fallback — could not repair: 503 Service Unavailable';

    for (const strict of [[], ['--strict']]) {
      const before = reached();
      rmSync(join(dir, 'once.calls'), { force: true });
      const { code, out, err } = await qai([
        'run', 'x.qai.yaml', '--base-url', baseUrl, '--heal', '--provider', './once.mjs',
        '--format', 'json', '--out', 'once.json', ...strict,
      ]);
      assert.equal(code, 1, `${out}\n${err}`);

      const report = JSON.parse(readFileSync(join(dir, 'once.json'), 'utf8')) as Reported;
      assert.equal(report.status, 'failed');
      assert.equal(report.entries[0]?.error, undefined);
      assert.deepEqual(
        report.entries[0]?.report?.steps.map((step) => [step.stepId, step.status]),
        [['save', 'passed'], ['send', 'failed']],
      );
      assert.equal(report.entries[0]?.report?.steps[1]?.error, FAILURE);
      assert.deepEqual(report.entries[0]?.report?.heals, []);
      assert.equal(readFileSync(join(dir, 'once.calls'), 'utf8'), 'x', 'exactly one provider call');
      assert.equal(readFileSync(resolutionPath, 'utf8'), before, 'the resolution file is untouched');
    }

    // JUnit lists the journey step by step, where it had one case holding the error.
    reached();
    const { code, out, err } = await qai([
      'run', 'x.qai.yaml', '--base-url', baseUrl, '--heal', '--provider', './once.mjs',
      '--format', 'junit', '--out', 'once.xml',
    ]);
    assert.equal(code, 1, `${out}\n${err}`);
    const xml = readFileSync(join(dir, 'once.xml'), 'utf8');
    assert.equal(xml.match(/<testcase /g)?.length, 2, xml);
    assert.equal(xml.match(/<failure /g)?.length, 1, xml);
    assert.match(xml, /<failure message="[^"]*could not repair: 503 Service Unavailable" type="assertion">/);
    assert.doesNotMatch(xml, /type="error"/);
  });

  /**
   * A spend cap reached is not one step's failure: every later repair of the
   * command fails on it, each in the report of its own journey, and a
   * journey that needs no repair still replays.
   */
  it('exits 1 when the spend cap is reached, with each journey reported', async () => {
    writeFileSync(
      join(dir, 'priced.mjs'),
      `const RENAMED = { 'Old save': 'Save draft', 'Old send': 'Send message' };
export const pricing = { inputPerMTok: 1_000_000, outputPerMTok: 0 };
export default { name: 'scripted', async complete(request) {
  const text = request.messages[0].content[0].text;
  const failing = JSON.parse(/^Target that no longer works: (.*)$/m.exec(text)[1]);
  return { output: { target: { primary: { role: 'button', name: RENAMED[failing.name] } }, note: 'renamed from ' + failing.name },
    usage: { inputTokens: 1, outputTokens: 0 } };
} };\n`,
    );
    const journey = (id: string, name: string): string => {
      mkdirSync(join(dir, 'cap', id, '.qai', 'resolutions'), { recursive: true });
      writeFileSync(
        join(dir, 'cap', id, `${id}.qai.yaml`),
        `id: ${id}\ntitle: Journey ${id}\nsteps:\n  - id: act\n    do: press the button\n`,
      );
      const path = join(dir, 'cap', id, '.qai', 'resolutions', `${id}.web.json`);
      writeFileSync(
        path,
        JSON.stringify({
          version: 2,
          observation: OBSERVATION_VERSION,
          scenario: id,
          platform: 'web',
          recordedAt: '2026-01-01T00:00:00Z',
          steps: {
            act: {
              actions: [
                { kind: 'navigate', to: '/' },
                { kind: 'click', target: { primary: { role: 'button', name } } },
              ],
              healedAt: null,
            },
          },
        }),
      );
      return path;
    };

    for (const strict of [[], ['--strict']]) {
      const first = journey('first', 'Old save');
      const second = journey('second', 'Old send');
      journey('third', 'Save draft');
      const untouched = readFileSync(second, 'utf8');

      const { code, out, err } = await qai([
        'run', 'cap/first', 'cap/second', 'cap/third', '--base-url', baseUrl, '--workers', '1',
        '--heal', '--provider', './priced.mjs', '--max-cost', '1', '--format', 'json', '--out', 'cap.json', ...strict,
      ]);
      assert.equal(code, 1, `${out}\n${err}`);

      const report = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8')) as Reported;
      const journeys = new Map(report.entries.map((entry) => [entry.scenarioId, entry]));
      assert.equal(report.status, 'failed');
      assert.deepEqual(
        ['first', 'second', 'third'].map((id) => [id, journeys.get(id)?.error, journeys.get(id)?.report?.status]),
        [['first', undefined, 'healed'], ['second', undefined, 'failed'], ['third', undefined, 'passed']],
      );
      assert.match(
        journeys.get('second')?.report?.steps[0]?.error ?? '',
        /^target not found.* — could not repair: budget exhausted \(maxCost\) — 1 calls, cost 1\.0000$/,
      );
      assert.equal(readFileSync(second, 'utf8'), untouched, 'the journey whose repair failed keeps its file');

      // The rule is per journey, not per command: the command is red, and the
      // journey that ended healed is written all the same.
      const written = JSON.parse(readFileSync(first, 'utf8')) as Written & { observation?: number };
      assert.deepEqual(written.steps['act']?.actions, [
        { kind: 'navigate', to: '/' },
        { kind: 'click', target: { primary: { role: 'button', name: 'Save draft' } } },
      ]);
      assert.notEqual(written.steps['act']?.healedAt, null);
      assert.equal(written.steps['act']?.healNote, 'renamed from Old save');
      assert.equal(written.observation, OBSERVATION_VERSION);
      assert.doesNotMatch(err, /repair not written/);
    }
  });
});
