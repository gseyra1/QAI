import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import type {
  Action,
  Capabilities,
  Driver,
  Locator,
  Platform,
  ResolvedTarget,
  ResolveOutcome,
  UINode,
  UISnapshot,
} from '../driver/types.ts';
import { evaluateCheck, interpolate, InterpolationError, interpolateLocator } from '../engine/assert.ts';
import { checkConsistency, formatIssue } from '../engine/consistency.ts';
import { node } from '../engine/fixtures.ts';
import { runScenario, supports } from '../engine/run.ts';
import * as proposal from '../generate/proposal.ts';
import { checksProposalSchema, stepProposalSchema } from '../generate/schema.ts';
import { loadScenario, parseScenario, ScenarioError } from '../scenario/load.ts';
import type { Scenario } from '../scenario/types.ts';
import { loadResolution, parseResolution, ResolutionError } from './load.ts';
import { serializeResolution } from './save.ts';
import type { Check, Resolution } from './types.ts';
import * as validate from './validate.ts';
import { envNamers, namesVariable, scenarioEnvIssues, stepEnvIssues, validateResolution } from './validate.ts';

const FILE = 'journeys/.qai/resolutions/t.web.json';

function doc(steps: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ scenario: 't', platform: 'web', recordedAt: '2026-01-01T00:00:00Z', steps, ...extra });
}

const NAV = { kind: 'navigate', to: '/' };
const ITEM = { role: 'listitem' };

/** The refusal of a document, as `qai run`, `qai check` and the library see it. */
function refusal(raw: string): ResolutionError {
  try {
    parseResolution(raw, FILE);
  } catch (error) {
    assert.ok(error instanceof ResolutionError, String(error));
    return error;
  }
  assert.fail('the resolution was accepted');
}

describe('load-time validation of a resolution', () => {
  it('refuses an unknown gesture and an unknown locator key, naming the file, the step and the field', () => {
    // Ignored, either would let the step replay green under run --strict.
    const error = refusal(
      doc({
        s1: {
          actions: [{ kind: 'clik', target: { primary: { role: 'button', name: 'Go' } } }],
          assertions: { 'the list holds an item': { check: 'visible', target: { rol: 'listitem' } } },
        },
      }),
    );
    assert.ok(error.message.startsWith(`${FILE}: invalid resolution, 2 problem(s)`), error.message);
    assert.match(error.message, /re-run "qai resolve"/);
    assert.equal(error.issues.length, 2);
    assert.match(error.issues[0] ?? '', /^step "s1": actions\[0\]: unknown gesture "clik"/);
    assert.match(error.issues[1] ?? '', /^step "s1": assertions\["the list holds an item"\]: target has an unknown key "rol"/);
  });

  it('refuses countAtLeast 0, "0" and -3, true on any screen', () => {
    for (const value of [0, '0', -3, 1.5, '{{n}}']) {
      const error = refusal(
        doc({ s1: { actions: [NAV], assertions: { a: { check: 'countAtLeast', target: ITEM, value } } } }),
      );
      assert.match(error.message, /countAtLeast needs an integer "value" ≥ 1/, JSON.stringify(value));
    }
    assert.doesNotThrow(() =>
      parseResolution(doc({ s1: { actions: [NAV], assertions: { a: { check: 'countAtLeast', target: ITEM, value: 1 } } } })),
    );
  });

  it('refuses a locator without a role or a non-empty name anywhere in its chain', () => {
    // `visible {}` matches the root, so it is always true.
    for (const target of [{}, { nth: 0 }, { name: '' }, { name: { contains: '  ' } }, { nth: 2, within: { name: '' } }]) {
      const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check: 'visible', target } } } }));
      assert.match(error.message, /designates nothing in particular/, JSON.stringify(target));
    }
    for (const where of [
      { actions: [{ kind: 'click', target: { primary: {} } }] },
      { actions: [NAV], captures: { c: { from: { nth: 0 }, extract: 'text' } } },
    ]) {
      assert.match(refusal(doc({ s1: where })).message, /designates nothing in particular/);
    }
    // A role or a name anywhere in the chain is enough, as generation writes.
    assert.doesNotThrow(() =>
      parseResolution(
        doc({
          s1: {
            actions: [{ kind: 'click', target: { primary: { nth: 0, within: { role: 'list', name: 'Results' } } } }],
            assertions: { a: { check: 'visible', target: { role: 'textbox', name: '' } } },
          },
        }),
      ),
    );
  });

  it('refuses an unknown check kind', () => {
    const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check: 'isVisible', target: ITEM } } } }));
    assert.match(error.message, /unknown check "isVisible"/);
  });

  it('refuses file:, data: and other schemes in a web navigation, and keeps relative paths and http(s)', () => {
    for (const to of [
      'file:///etc/hosts',
      'data:text/html,<h1>Order confirmed</h1>',
      'javascript:alert(1)',
      ' file:///etc/hosts',
      'fi\tle:///etc/hosts',
      'localhost:3000/cart',
    ]) {
      const error = refusal(doc({ s1: { actions: [{ kind: 'navigate', to }] } }));
      assert.match(error.message, /scheme — on the web, only a path relative to the base URL/, to);
    }
    for (const to of ['/', '.', 'cart?x=1', './a:b', 'https://auth.example.com/login', 'http://127.0.0.1:5173/x', '//cdn.example/x', 'about:blank']) {
      assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [{ kind: 'navigate', to }] } })), to);
    }
    // Off the web, a navigation is a deep link: its scheme is the app's own.
    assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [{ kind: 'navigate', to: 'acme://orders/1' }] } }, { platform: 'ios' })));
  });

  it('refuses "__proto__" as a step id or a capture name, which hid the entry from every enumeration', () => {
    const steps = JSON.parse(`{"s1": {"actions": [${JSON.stringify(NAV)}]}, "__proto__": {"actions": [${JSON.stringify(NAV)}]}}`) as Record<string, unknown>;
    assert.match(refusal(doc(steps)).message, /step "__proto__": "__proto__" is a reserved key/);
    const captures = JSON.parse(`{"__proto__": {"from": {"role": "text"}, "extract": "text"}}`) as unknown;
    assert.match(refusal(doc({ s1: { actions: [NAV], captures } })).message, /captures\.__proto__: "__proto__" is a reserved key/);
  });

  it('refuses structural garbage: unknown keys, wrong types, a non-list actions field', () => {
    const cases: [Record<string, unknown>, Record<string, unknown>, RegExp][] = [
      [{ s1: { actions: [NAV], assertion: {} } }, {}, /step "s1": unknown key "assertion"/],
      [{ s1: { actions: {} } }, {}, /step "s1": missing actions field/],
      [{ s1: 'navigate' }, {}, /step "s1": the step entry must be an object/],
      [{ s1: { actions: [NAV], assertions: [] } }, {}, /step "s1": assertions must be an object/],
      [{ s1: { actions: [NAV], healedAt: 3 } }, {}, /healedAt must be a timestamp or null/],
      [{ s1: { actions: [NAV] } }, { step: {} }, /unknown top-level key "step"/],
      [{ s1: { actions: [NAV] } }, { appVersion: 3 }, /appVersion must be a string/],
      [{ s1: { actions: [{ kind: 'constructor' }] } }, {}, /unknown gesture "constructor"/],
    ];
    for (const [steps, extra, expected] of cases) assert.match(refusal(doc(steps, extra)).message, expected);
  });

  it('keeps the document-level messages of earlier versions as a prefix, followed by the fix', () => {
    assert.equal(refusal(doc({}, { version: 99 })).message, `${FILE}: resolution is v99, this QAI reads up to v4 — upgrade QAI or regenerate the resolution`);
    assert.equal(
      refusal('{"platform": "web"}').message,
      `${FILE}: missing scenario field — correct the field, or re-run "qai resolve" to regenerate the file`,
    );
    assert.deepEqual(refusal('{"platform": "web"}').issues, ['missing scenario field']);
    assert.match(refusal('{"steps": ').message, /^journeys\/.*: .+ — correct the field, or re-run "qai resolve"/);
    assert.deepEqual(validateResolution([]), ['the document is not an object']);
  });

  it('refuses a locator that can match the root of the screen, in a check or a capture', () => {
    // The root is an unnamed group on the web (<body>), and a group named
    // after the app on iOS: a group locator that names nothing matches either,
    // and `visible { role: group }` holds on a page showing only "Error 500".
    for (const target of [{ role: 'group' }, { role: 'group', nth: 0 }, { role: 'group', name: '' }, { role: 'group', name: { contains: ' ' } }]) {
      for (const check of ['visible', 'countAtLeast', 'textEquals', 'textContains']) {
        const value = check === 'countAtLeast' ? 1 : check === 'visible' ? undefined : '';
        const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check, target, value } } } }));
        assert.match(error.message, /can match the root of the screen/, `${check} ${JSON.stringify(target)}`);
      }
    }
    const capture = refusal(doc({ s1: { actions: [NAV], captures: { c: { from: { role: 'group' }, extract: 'text' } } } }));
    assert.match(capture.message, /captures\.c: from can match the root of the screen/);
    // A gesture's target is resolved by the driver, where the page is no group.
    assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [{ kind: 'click', target: { primary: { role: 'group' } } }] } })));
  });

  it('refuses a presence check or a capture on layout wrappers only, and steers to what the user sees', () => {
    // `{ role: group, nth: 1 }` is the first wrapper under the page — of an
    // error page as well — on the web, and the window of every screen on iOS.
    const layout = [
      { role: 'group', nth: 1 },
      { role: 'group', within: { role: 'group' } },
      { nth: 2, within: { role: 'group', nth: 1 } },
      { role: 'group', name: { contains: '' }, within: { role: 'group', name: ' ' } },
    ];
    for (const target of layout) {
      for (const check of ['visible', 'absent', 'countAtLeast']) {
        const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check, target, ...(check === 'countAtLeast' ? { value: 1 } : {}) } } } }));
        assert.match(error.message, /designates only unnamed "group" containers/, `${check} ${JSON.stringify(target)}`);
        assert.match(error.message, /by its role and its visible name/);
        assert.doesNotMatch(error.message, /nth|within/, 'the fix never suggests another anonymous node');
      }
      const capture = refusal(doc({ s1: { actions: [NAV], captures: { c: { from: target, extract: 'text' } } } }));
      assert.match(capture.message, /captures\.c: from designates only unnamed "group" containers/, JSON.stringify(target));
      // A capture reads a value that changes: the fix never asks to name it by that value.
      assert.match(capture.message, /never by the value it reads/);
      assert.doesNotMatch(capture.message, /by its role and its visible name/);
      // A textContains with words to find reads what the screen shows.
      assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [NAV], assertions: { a: { check: 'textContains', target, value: 'Order 42' } } } })));
    }
    // A name or another role anywhere in the chain designates content.
    for (const target of [
      { role: 'group', name: 'Shipping' },
      { role: 'group', within: { role: 'dialog' } },
      { role: 'group', nth: 1, within: { role: 'list', name: 'Orders' } },
      { nth: 0, within: { role: 'list' } },
      { role: 'button', within: { role: 'group' } },
    ]) {
      assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [NAV], assertions: { a: { check: 'visible', target } } } })), JSON.stringify(target));
    }
  });

  it('refuses an "allow" fragment every entry holds, which tolerates every failed request or console error', () => {
    for (const check of ['noFailedRequests', 'noConsoleErrors']) {
      for (const allow of [[''], ['/health', '  ']]) {
        const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check, allow } } } }));
        assert.match(error.message, /"allow" holds an empty fragment/, `${check} ${JSON.stringify(allow)}`);
      }
      assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [NAV], assertions: { a: { check, allow: ['/health'] } } } })));
    }
    // Matched against the address: every http(s) address holds these.
    for (const fragment of ['/', '//', ':', '://', 'http', 'tp']) {
      const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check: 'noFailedRequests', allow: ['/health', fragment] } } } }));
      assert.match(error.message, /a piece of the scheme every http\(s\) address carries/, fragment);
    }
    // Every address of a deployment served over https holds these.
    for (const fragment of ['https', 'https://', 's://', 'tps:']) {
      const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check: 'noFailedRequests', allow: [fragment] } } } }));
      assert.match(error.message, /a piece of the scheme every http\(s\) address carries/, fragment);
    }
    for (const allow of [['/api/'], ['http://cdn.'], ['https://cdn.example.com/']]) {
      assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [NAV], assertions: { a: { check: 'noFailedRequests', allow } } } })), allow[0]);
    }
    // A console message is no address.
    assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [NAV], assertions: { a: { check: 'noConsoleErrors', allow: ['/'] } } } })));
  });

  it('refuses a urlContains every address holds, and a blank textContains', () => {
    for (const value of ['/', '//', ':', 'http', 'https://', '', ' ']) {
      const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check: 'urlContains', value } } } }));
      assert.match(error.message, /is in every address of the application/, JSON.stringify(value));
    }
    for (const value of ['/orders', 'checkout', '{{orderId}}']) {
      assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [NAV], assertions: { a: { check: 'urlContains', value } } } })), value);
    }
    for (const value of ['', ' ', '\t ']) {
      const error = refusal(doc({ s1: { actions: [NAV], assertions: { a: { check: 'textContains', target: { role: 'heading' }, value } } } }));
      assert.match(error.message, /textContains ".*" is blank/s, JSON.stringify(value));
    }
    // At replay too, for a value that only becomes blank once interpolated.
    const page = node('group', '', [node('heading', '502 Bad Gateway')]);
    const blank = evaluateCheck({ check: 'textContains', target: { role: 'heading' }, value: '{{x}}' } as Check, { root: page, location: 'http://x/', bag: { x: ' ' } });
    assert.equal(blank.ok, false);
    const url = evaluateCheck({ check: 'urlContains', value: '{{x}}' } as Check, { root: page, location: 'http://x/', bag: { x: ' ' } });
    assert.equal(url.ok, false);
  });

  it('refuses a "within" chain deeper than 32 levels with a message, not a stack overflow', () => {
    // Written as text: JSON.stringify of so deep an object overflows the stack of the test itself.
    const depth = 20_000;
    const target = '{"within":'.repeat(depth) + '{"role":"button","name":"Go"}' + '}'.repeat(depth);
    const raw = doc({ s1: { actions: [NAV], assertions: { a: { check: 'visible', target: 'DEEP' } } } }).replace('"DEEP"', target);
    const error = refusal(raw);
    assert.match(error.message, /nests more than 32 "within" containers/);
    let shallow: Record<string, unknown> = { role: 'button', name: 'Go' };
    for (let level = 0; level < 32; level++) shallow = { role: 'group', within: shallow };
    assert.doesNotThrow(() => parseResolution(doc({ s1: { actions: [NAV], assertions: { a: { check: 'visible', target: shallow } } } })));
  });

  it('accepts the shapes of every format version: v1 to v4, with or without observation', () => {
    const from = { role: 'text' };
    const written: [number | undefined, Record<string, unknown>][] = [
      [undefined, { s1: { actions: [NAV], assertions: { a: { check: 'visible', target: from } } } }],
      [2, { s1: { actions: [NAV], healedAt: '2026-01-02T00:00:00Z', healNote: 'renamed' } }],
      [3, { s1: { actions: [] }, s2: { actions: [NAV], assertions: { a: { check: 'urlEquals', value: 'orders' } } } }],
      [4, { s1: { actions: [NAV], captures: { c: { from, extract: 'text', after: 'Ref ', before: ' ok' } } } }],
    ];
    for (const [version, steps] of written) {
      for (const observation of [undefined, 5, 9]) {
        const raw = doc(steps, { $comment: 'File generated by QAI.', version, observation, appVersion: '1.2.3' });
        assert.deepEqual(validateResolution(JSON.parse(raw)), [], raw);
      }
    }
  });
});

/**
 * The repository's own resolutions, written by QAI: each loads, is consistent
 * with its scenario, names every variable it reads, and survives a rewrite.
 */
describe('resolutions of the repository', () => {
  const REPO = fileURLToPath(new URL('../..', import.meta.url));

  /** The versioned ones only: another branch's worktree under the checkout is not this branch's. */
  async function find(): Promise<string[]> {
    const { stdout } = await promisify(execFile)('git', ['ls-files', '-z', '--', '*.json'], { cwd: REPO });
    return stdout
      .split('\0')
      .filter((path) => path !== '' && basename(dirname(path)) === 'resolutions')
      .map((path) => join(REPO, path));
  }

  it('all load, stay consistent, and round-trip unchanged', async () => {
    const paths = await find();
    assert.ok(paths.length >= 4, paths.join(', '));
    for (const path of paths) {
      const resolution = await loadResolution(path);
      const root = dirname(dirname(dirname(path)));
      const scenarios = await Promise.all(
        (await readdir(root)).filter((name) => name.endsWith('.qai.yaml')).map((name) => loadScenario(join(root, name))),
      );
      const scenario = scenarios.find((each) => each.id === resolution.scenario);
      assert.ok(scenario !== undefined, `${path}: no scenario "${resolution.scenario}" in ${root}`);
      assert.deepEqual(checkConsistency(scenario, resolution, resolution.platform).map(formatIssue), [], path);
      const rewritten = parseResolution(serializeResolution(resolution), path);
      assert.deepEqual(rewritten.steps, resolution.steps, path);
    }
  });
});

describe('the env rule: a variable is read only where the scenario names it', () => {
  const fill = (value: string): Action => ({ kind: 'fill', target: { primary: { role: 'textbox', name: 'Field' } }, value });
  const journey = (yaml: string): Scenario => parseScenario(`id: t\ntitle: t\nsteps:\n${yaml}`);
  const issuesOf = (scenario: Scenario, resolved: Resolution['steps'], platform: Platform = 'web'): string[] =>
    scenarioEnvIssues(scenario, platform, { steps: resolved });

  it('refuses a typed variable the intent does not name', () => {
    // Typed, the value would reach the server under test while the step passes.
    const issues = issuesOf(journey('  - id: s1\n    do: fill in the comment\n'), { s1: { actions: [fill('{{env.FAKE_DEPLOY_TOKEN}}')] } });
    assert.deepEqual(issues, [
      'step "s1": actions[0]: {{env.FAKE_DEPLOY_TOKEN}} — the intent does not name this variable, so it is not the value being asked for; read it off the screen or use the scenario\'s own data',
    ]);
  });

  it('matches whole words: QAI_API_KEY in the intent does not name API_KEY', () => {
    const issues = issuesOf(journey('  - id: s1\n    do: sign in with QAI_API_KEY\n'), { s1: { actions: [fill('{{env.API_KEY}}')] } });
    assert.equal(issues.length, 1);
    assert.equal(namesVariable('sign in with QAI_API_KEY', 'API_KEY'), false);
    assert.equal(namesVariable('sign in with QAI_API_KEY', 'QAI_API_KEY'), true);
    assert.equal(namesVariable('sign in with $QAI_API_KEY/QAI_PASS.', 'QAI_PASS'), true);
    assert.equal(namesVariable('type {{env.QAI_PASS}}', 'QAI_PASS'), true);
  });

  it('lets only the intent of the step, on the platform, name what a gesture types', () => {
    const scenario = journey(
      '  - id: s0\n    do: sign in with QAI_PASS\n' +
        '  - id: s1\n    do: open the account\n    per_platform:\n      web: type QAI_USER\n    expect: the banner greets QAI_NAME\n',
    );
    assert.deepEqual(issuesOf(scenario, { s1: { actions: [fill('{{env.QAI_USER}}')] } }), []);
    // On iOS the generic intent applies, and it does not name it.
    assert.equal(issuesOf(scenario, { s1: { actions: [fill('{{env.QAI_USER}}')] } }, 'ios').length, 1);
    // Another step's intent, or an expectation, never names what this step types.
    for (const value of ['{{env.QAI_PASS}}', '{{env.QAI_NAME}}']) {
      assert.equal(issuesOf(scenario, { s1: { actions: [fill(value)] } }).length, 1, value);
    }
    assert.equal(
      issuesOf(scenario, { s1: { actions: [{ kind: 'select', target: { primary: { role: 'combobox' } }, option: '{{env.QAI_PASS}}' }] } }).length,
      1,
    );
  });

  it('does not judge a template where replay never reads one, as QAI 0.6.0 did not', () => {
    // A target, an address, a prompt text, a key or a file is passed on
    // literally: no variable is read through it, so nothing can leak.
    const scenario = journey('  - id: s0\n    do: sign in with QAI_PASS\n  - id: s1\n    do: delete the account and confirm\n');
    const literal: Action[] = [
      { kind: 'navigate', to: '/orders/{{env.DEPLOY_TOKEN}}' },
      { kind: 'expectDialog', response: 'accept', promptText: '{{env.QAI_PASS}}' },
      { kind: 'press', key: '{{env.QAI_PASS}}' },
      { kind: 'click', target: { primary: { role: 'link', name: '{{env.DEPLOY_TOKEN}}' }, fallback: { selector: '#{{env.DEPLOY_TOKEN}}' } } },
      { kind: 'upload', target: { primary: { role: 'button', name: 'Attach' } }, files: ['{{env.DEPLOY_TOKEN}}.pdf'] },
    ];
    assert.deepEqual(issuesOf(scenario, { s1: { actions: literal } }), []);
  });

  it('lets any text of the scenario name what a check or a capture compares, as QAI 0.6.0 writes', () => {
    // « the header shows the signed-in email »: the screen shows [secret] where
    // the email is, so the template is the only way to assert it.
    const scenario = journey(
      '  - id: s0\n    do: sign in with QAI_EMAIL and QAI_PASSWORD\n' +
        '  - id: s1\n    expect:\n      - the email shown is QAI_USER\n      - the header shows the same email\n      - the header shows the signed-in email\n' +
        '    capture:\n      badge: the badge of QAI_BADGE\n',
    );
    const resolved: Resolution['steps'] = {
      s1: {
        actions: [],
        assertions: {
          'the email shown is QAI_USER': { check: 'textContains', target: { role: 'text' }, value: '{{env.QAI_USER}}' },
          'the header shows the same email': { check: 'textContains', target: { role: 'heading' }, value: '{{env.QAI_USER}}' },
          'the header shows the signed-in email': { check: 'textContains', target: { role: 'heading' }, value: '{{env.QAI_EMAIL}}' },
        },
        captures: { badge: { from: { role: 'text', name: { contains: '{{env.QAI_BADGE}}' } }, extract: 'text' } },
      },
    };
    assert.deepEqual(issuesOf(scenario, resolved), []);
    // A variable the scenario never names stays refused in a check or a capture, even in a bound,
    // which replay matches literally: every string of the check or capture is judged.
    const unnamed = issuesOf(scenario, {
      s1: {
        actions: [],
        assertions: {
          'the header shows the signed-in email': { check: 'urlContains', value: '{{env.DEPLOY_TOKEN}}' },
          'the header shows the same email': { check: 'visible', target: { role: 'heading', name: { contains: '{{env.DEPLOY_TOKEN}}' } } },
        },
        captures: { badge: { from: { role: 'text' }, extract: 'text', after: '{{env.DEPLOY_TOKEN}}' } },
      },
    });
    assert.equal(unnamed.length, 3);
    for (const issue of unnamed) assert.match(issue, /the scenario does not name this variable/);
  });

  it('does not let an assertion key the scenario does not hold name a variable, and skips that assertion, which replay never reads', () => {
    const scenario = journey('  - id: s1\n    do: open the page\n    expect: the title shows\n');
    const orphan: Check = { check: 'textEquals', target: { role: 'text' }, value: '{{env.QAI_SECRET}}' };
    // Never evaluated: nothing is read through it, and 0.6.0 replays the file.
    assert.deepEqual(issuesOf(scenario, { s1: { actions: [NAV as Action], assertions: { 'shows QAI_SECRET': orphan } } }), []);
    // Held by the scenario, its own key names nothing: the scenario's texts do.
    const held = journey('  - id: s1\n    do: open the page\n    expect: shows the secret\n');
    assert.equal(issuesOf(held, { s1: { actions: [NAV as Action], assertions: { 'shows the secret': orphan } } }).length, 1);
  });

  it('is the same function for one step and for the journey', () => {
    const scenario = journey('  - id: s1\n    do: fill in the comment\n');
    const step = scenario.steps[0]!;
    const resolved = { actions: [fill('{{env.FAKE_DEPLOY_TOKEN}}')] };
    assert.deepEqual(
      stepEnvIssues(step, resolved, envNamers(scenario, step, 'web')).map((issue) => `step "s1": ${issue}`),
      issuesOf(scenario, { s1: resolved }),
    );
  });

  it('is reported by checkConsistency, in its normal output', () => {
    const scenario = journey('  - id: s1\n    do: fill in the comment\n');
    const resolution = parseResolution(doc({ s1: { actions: [fill('{{env.FAKE_DEPLOY_TOKEN}}')] } }));
    const issues = checkConsistency(scenario, resolution, 'web');
    assert.equal(issues.length, 1);
    assert.equal(issues[0]?.kind, 'unnamed-env');
    assert.match(formatIssue(issues[0]!), /^step "s1": actions\[0\]: \{\{env\.FAKE_DEPLOY_TOKEN\}\} — the intent does not name/);
  });

  it('is refused by replay before any gesture, even without a prior check', async () => {
    process.env['FAKE_DEPLOY_TOKEN'] = 'tok-123';
    try {
      const driver = new RecordingDriver();
      await assert.rejects(
        runScenario({
          driver,
          scenario: journey('  - id: s0\n    do: open the page\n  - id: s1\n    do: fill in the comment\n'),
          resolution: resolution({
            s0: { actions: [{ kind: 'navigate', to: '/' }] },
            s1: { actions: [fill('{{env.FAKE_DEPLOY_TOKEN}}')] },
          }),
        }),
        (error: unknown) =>
          error instanceof ResolutionError &&
          error.path === '<inline>' &&
          error.issues.length === 1 &&
          /step "s1": actions\[0\]: \{\{env\.FAKE_DEPLOY_TOKEN\}\}/.test(error.message),
      );
      assert.deepEqual(driver.acted, [], 'nothing is played, not even the steps before');
    } finally {
      delete process.env['FAKE_DEPLOY_TOKEN'];
    }
  });
});

describe('a step id that Object.prototype also holds', () => {
  it('reports a missing "constructor" step instead of crashing', () => {
    // An inherited member is no resolution: `steps["constructor"]` must read as missing.
    const scenario = parseScenario('id: t\ntitle: t\nsteps:\n  - id: constructor\n    do: go\n');
    const issues = checkConsistency(scenario, parseResolution(doc({ s1: { actions: [NAV] } })), 'web');
    assert.deepEqual(issues.map((issue) => issue.kind), ['missing-step', 'orphan-step']);
  });

  it('still loads and replays a "constructor" step, which QAI 0.6.0 writes', async () => {
    const scenario = parseScenario('id: t\ntitle: t\nsteps:\n  - id: constructor\n    do: go\n    capture:\n      toString: the price\n');
    const loaded = parseResolution(
      doc({ constructor: { actions: [NAV], captures: { toString: { from: { role: 'text', name: '129' }, extract: 'text' } } } }),
    );
    assert.deepEqual(checkConsistency(scenario, loaded, 'web'), []);
    const report = await runScenario({ driver: new RecordingDriver(), scenario, resolution: loaded, assertTimeoutMs: 0 });
    assert.equal(report.status, 'passed', JSON.stringify(report.steps));
  });

  it('refuses "__proto__" as a step id in a scenario: its resolution could never be kept', () => {
    assert.throws(() => parseScenario('id: t\ntitle: t\nsteps:\n  - id: __proto__\n    do: go\n'), (error: unknown) =>
      error instanceof ScenarioError && /"__proto__" is a reserved id/.test(error.message),
    );
  });

  it('refuses "__proto__" as an expectation or a capture name in a scenario, for the same reason', () => {
    for (const extra of ['    expect: __proto__\n', '    capture:\n      __proto__: the price\n']) {
      assert.throws(() => parseScenario(`id: t\ntitle: t\nsteps:\n  - id: s1\n    do: go\n${extra}`), (error: unknown) =>
        error instanceof ScenarioError && /"__proto__" is reserved, it cannot be an expectation or a capture name/.test(error.message),
      extra);
    }
  });

  it('never reads a capture named like an Object.prototype member before it is captured', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty']) {
      assert.throws(() => interpolate(`{{${name}}}`, {}), InterpolationError, name);
    }
    assert.equal(interpolate('{{toString}}', { toString: 'captured' }), 'captured');
  });
});

describe('defense in depth, for a resolution built in code', () => {
  const root = node('group', 'page', [node('list', 'Results', [node('listitem', 'One')])]);

  it('an unknown check kind can only fail', () => {
    // Evaluated loosely, both would reach the numeric comparison and could pass.
    const numbered = node('group', 'page', [node('text', '42')]);
    for (const check of [
      { check: 'numberAtMost', target: { role: 'text', name: '42' }, value: '42' },
      { check: 'countAtMost', target: { role: 'text' }, value: 42 },
    ]) {
      const result = evaluateCheck(check as unknown as Check, { root: numbered, location: 'http://x/', bag: {} });
      assert.equal(result.ok, false, JSON.stringify(check));
    }
    for (const check of [{ check: 'textNotEquals', target: ITEM, value: 'One' }]) {
      const result = evaluateCheck(check as unknown as Check, { root, location: 'http://x/', bag: {} });
      assert.equal(result.ok, false, JSON.stringify(check));
    }
  });

  it('an unknown locator key raises instead of matching every node', () => {
    assert.throws(() => interpolateLocator({ rol: 'listitem' } as never, {}), /unknown key "rol"/);
    assert.throws(
      () => evaluateCheck({ check: 'visible', target: { rol: 'listitem' } } as never, { root, location: 'http://x/', bag: {} }),
      /unknown key "rol"/,
    );
  });

  it('supports() is an allowlist', () => {
    const driver = new RecordingDriver();
    assert.equal(supports(driver, { kind: 'longPress' } as unknown as Action), false);
    assert.equal(supports(driver, { kind: 'click', target: { primary: ITEM } } as Action), true);
  });

  it('replay refuses a resolution built in code as the loader refuses a file, before any gesture', async () => {
    const cases: [Resolution['steps'], RegExp][] = [
      [{ s1: { actions: [{ kind: 'longPress' } as unknown as Action] } }, /unknown gesture "longPress"/],
      // `matched.length >= 0`: true on any screen.
      [{ s1: { actions: [NAV as Action], assertions: { 'the button shows': { check: 'countAtLeast', target: { role: 'button', name: 'Nope' }, value: 0 } } } }, /countAtLeast needs an integer "value" ≥ 1/],
      [{ s1: { actions: [NAV as Action], assertions: { 'the button shows': { check: 'visible', target: { role: 'group' } } } } }, /can match the root of the screen/],
    ];
    for (const [steps, expected] of cases) {
      const driver = new RecordingDriver();
      await assert.rejects(
        runScenario({
          driver,
          scenario: parseScenario('id: t\ntitle: t\nsteps:\n  - id: s1\n    do: press long\n    expect: the button shows\n'),
          resolution: resolution(steps),
        }),
        (error: unknown) => error instanceof ResolutionError && expected.test(error.message),
      );
      assert.deepEqual(driver.acted, []);
    }
  });

  it('a check that reaches the root of the screen raises, even past the loader, even when it names the root', () => {
    // The page itself: an unnamed group, visible on any screen.
    const page = node('group', '', [node('text', 'Error 500')]);
    for (const check of [
      { check: 'visible', target: { role: 'group' } },
      { check: 'countAtLeast', target: { role: 'group', nth: 0 }, value: 1 },
      { check: 'textEquals', target: { role: 'group', name: '' }, value: '' },
    ]) {
      assert.throws(() => evaluateCheck(check as Check, { root: page, location: 'http://x/', bag: {} }), /matches the root of the screen/, JSON.stringify(check));
    }
    // The iOS app node is named after the app, the same on every screen.
    const app = node('group', 'Acme', [node('text', 'Welcome')]);
    for (const target of [{ role: 'group', name: 'Acme' }, { name: { contains: 'Ac' } }] as Locator[]) {
      assert.throws(() => evaluateCheck({ check: 'visible', target } as Check, { root: app, location: 'http://x/', bag: {} }), /matches the root of the screen/, JSON.stringify(target));
    }
    assert.equal(evaluateCheck({ check: 'visible', target: { role: 'text', name: 'Welcome' } }, { root: app, location: 'http://x/', bag: {} }).ok, true);
  });

  it('on iOS, a layout chain under a container that names the app node raises for a presence check, past the loader', () => {
    // The app node, its window, then an error screen: the window is under the app on every screen.
    const app = node('group', 'Shop', [node('group', '', [node('group', '', [node('text', 'Something went wrong')])])]);
    const context = { root: app, location: 'app://', bag: {} };
    for (const check of [
      { check: 'visible', target: { role: 'group', within: { role: 'group', name: 'Shop' } } },
      { check: 'countAtLeast', target: { role: 'group', within: { name: 'Shop' } }, value: 1 },
      { check: 'absent', target: { role: 'group', nth: 1, within: { name: { contains: 'Sh' } } } },
    ]) {
      assert.equal(validateResolution(resolution({ s1: { actions: [NAV as Action], assertions: { x: check } } } as never)).length, 0, JSON.stringify(check));
      assert.throws(() => evaluateCheck(check as Check, context), /layout wrapper under the root of the screen/, JSON.stringify(check));
    }
    // Something the screen shows, under the app node, is read as before.
    assert.equal(evaluateCheck({ check: 'visible', target: { role: 'text', within: { name: 'Shop' } } }, context).ok, true);
  });

  it('a page whose body holds only text is the content itself: a locator that names it reads it, an unnamed one raises', () => {
    // `res.status(403).send('Forbidden')`: the observer makes such a body a text node.
    const forbidden = node('text', 'Forbidden');
    const context = (root: UINode) => ({ root, location: 'http://x/admin', bag: {} });
    for (const check of [
      { check: 'visible', target: { role: 'text', name: 'Forbidden' } },
      { check: 'textEquals', target: { role: 'text', name: { contains: 'Forbid' } }, value: 'Forbidden' },
    ]) {
      assert.equal(evaluateCheck(check as Check, context(forbidden)).ok, true, JSON.stringify(check));
      assert.equal(evaluateCheck(check as Check, context(node('text', 'Welcome'))).ok, false, JSON.stringify(check));
    }
    for (const check of [
      { check: 'visible', target: { role: 'text' } },
      { check: 'countAtLeast', target: { role: 'text', nth: 0 }, value: 1 },
    ]) {
      assert.throws(() => evaluateCheck(check as Check, context(forbidden)), /matches the root of the screen/, JSON.stringify(check));
    }
  });

  it('a capture that reaches the root of the screen fails its step, even past the loader', async () => {
    // A body that holds only text is a text root: no shape the loader refuses
    // reaches it. Unnamed, the locator reads whatever text such a page shows.
    const scenario = parseScenario('id: t\ntitle: t\nsteps:\n  - id: s1\n    do: open the order\n    capture:\n      ref: the order reference\n');
    const steps = (from: Locator): Resolution['steps'] => ({ s1: { actions: [NAV as Action], captures: { ref: { from, extract: 'number' } } } });
    const root = node('text', 'Order 42 confirmed');
    const report = await runScenario({ driver: new RecordingDriver(root), scenario, resolution: resolution(steps({ role: 'text' })) });
    assert.equal(report.status, 'failed');
    assert.match(JSON.stringify(report.steps), /capture \\"ref\\": locator matches the root of the screen/);
    const named = await runScenario({ driver: new RecordingDriver(root), scenario, resolution: resolution(steps({ role: 'text', name: { contains: 'Order' } })) });
    assert.equal(named.status, 'passed');
    assert.equal(named.captures['ref'], '42');
  });

  it('an "allow" fragment every entry holds tolerates nothing at replay', () => {
    const observations = {
      network: [{ method: 'POST', url: 'http://x/api', status: 500 }],
      console: [{ level: 'error', text: 'Uncaught TypeError' }],
    };
    for (const check of [
      { check: 'noFailedRequests', allow: [''] },
      { check: 'noFailedRequests', allow: ['/', 'http', '://'] },
      { check: 'noConsoleErrors', allow: [' '] },
    ]) {
      const result = evaluateCheck(check as Check, { root, location: 'http://x/', bag: {}, observations } as never);
      assert.equal(result.ok, false, JSON.stringify(check));
    }
  });

  it('the vocabularies match the schema of the file and the schema given to the model', async () => {
    const schema = JSON.parse(await readFile(new URL('../../schema/resolution.schema.json', import.meta.url), 'utf8')) as {
      $defs: { role: { enum: string[] } };
    };
    const collect = (value: unknown, property: string, out = new Set<string>()): Set<string> => {
      if (Array.isArray(value)) for (const each of value) collect(each, property, out);
      else if (typeof value === 'object' && value !== null) {
        for (const [key, child] of Object.entries(value)) {
          if (key === 'if') continue;
          if (key === property && typeof child === 'object' && child !== null) {
            const { enum: listed, const: single } = child as { enum?: unknown; const?: unknown };
            for (const each of Array.isArray(listed) ? listed : single === undefined ? [] : [single]) out.add(String(each));
          }
          collect(child, property, out);
        }
      }
      return out;
    };
    const sorted = (values: Iterable<string>): string[] => [...values].sort();
    assert.deepEqual(sorted(validate.ROLES), sorted(schema.$defs.role.enum));
    assert.deepEqual(sorted(validate.ACTION_KINDS), sorted(collect(schema, 'kind')));
    assert.deepEqual(sorted(validate.CHECK_KINDS), sorted(collect(schema, 'check')));
    for (const platform of ['web', 'ios'] as const) {
      const model = [stepProposalSchema(platform), checksProposalSchema(platform)];
      // The model is never offered « unknown »: it is what the driver writes for what it cannot name.
      assert.deepEqual(sorted(collect(model, 'role')), sorted([...validate.ROLES].filter((role) => role !== 'unknown')), platform);
      assert.deepEqual(sorted(collect(model, 'check')), sorted(validate.CHECK_KINDS), platform);
      for (const kind of collect(model, 'kind')) assert.ok(validate.ACTION_KINDS.has(kind), `${platform}: ${kind}`);
    }
  });

  it('generation shares its validators with the loader, function for function', () => {
    for (const name of ['locatorIssue', 'targetIssue', 'actionIssue', 'checkIssue', 'captureIssue'] as const) {
      assert.equal(proposal[name], validate[name], name);
    }
  });
});

/** `qai check` and `qai run` report a refused file in their normal output, and fail. */
describe('the CLI on a refused resolution', () => {
  const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));
  const run = promisify(execFile);

  async function qai(args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
    try {
      const { stdout } = await run(process.execPath, [CLI, ...args], { cwd });
      return { code: 0, out: stdout, err: '' };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? -1, out: failed.stdout ?? '', err: failed.stderr ?? '' };
    }
  }

  it('lists every problem, goes on with the other journeys, and exits non-zero', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qai-validate-'));
    try {
      await mkdir(join(dir, '.qai', 'resolutions'), { recursive: true });
      const journey = (id: string): string => `id: ${id}\ntitle: ${id}\nsteps:\n  - id: s1\n    do: search\n    expect: the list holds an item\n`;
      await writeFile(join(dir, 'bad.qai.yaml'), journey('bad'));
      await writeFile(join(dir, 'worse.qai.yaml'), journey('worse'));
      await writeFile(join(dir, 'good.qai.yaml'), journey('good'));
      const steps = (action: unknown, target: unknown): unknown => ({
        s1: { actions: [action], assertions: { 'the list holds an item': { check: 'visible', target } } },
      });
      const file = (id: string, body: unknown): string =>
        JSON.stringify({ scenario: id, platform: 'web', recordedAt: '2026-01-01T00:00:00Z', steps: body });
      await writeFile(join(dir, '.qai', 'resolutions', 'bad.web.json'), file('bad', steps({ kind: 'clik', target: { primary: { role: 'button', name: 'Go' } } }, { rol: 'listitem' })));
      await writeFile(join(dir, '.qai', 'resolutions', 'worse.web.json'), file('worse', steps({ kind: 'navigate', to: 'file:///etc/hosts' }, { role: 'group' })));
      await writeFile(join(dir, '.qai', 'resolutions', 'good.web.json'), file('good', steps(NAV, ITEM)));

      const check = await qai(['check', '.'], dir);
      assert.equal(check.code, 1, check.err);
      assert.match(check.err, /bad: .*bad\.web\.json: invalid resolution, 2 problem\(s\)/);
      assert.match(check.err, /• step "s1": actions\[0\]: unknown gesture "clik"/);
      assert.match(check.err, /• step "s1": assertions\["the list holds an item"\]: target has an unknown key "rol"/);
      assert.match(check.err, /re-run "qai resolve"/);
      // Whatever the order the journeys come in, the second refused file is reported too.
      assert.match(check.err, /worse: .*worse\.web\.json: invalid resolution, 2 problem\(s\)/);
      assert.match(check.err, /• step "s1": actions\[0\]: navigate "file:\/\/\/etc\/hosts" uses the "file:" scheme/);
      assert.match(check.err, /• step "s1": assertions\["the list holds an item"\]: target can match the root of the screen/);
      assert.doesNotMatch(check.err, /good: .*invalid resolution/);

      const replay = await qai(['run', '.', '--strict', '--base-url', 'http://127.0.0.1:9/'], dir);
      assert.equal(replay.code, 1, replay.out);
      assert.match(replay.err, /bad: .*invalid resolution/);
      assert.match(replay.err, /worse: .*invalid resolution/);
      assert.doesNotMatch(replay.out, /green/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function resolution(steps: Resolution['steps']): Resolution {
  return { scenario: 't', platform: 'web', recordedAt: '2026-01-01T00:00:00Z', steps };
}

class RecordingDriver implements Driver {
  readonly platform: Platform = 'web';
  readonly capabilities: Capabilities = { hover: true, swipe: false, navigateByUrl: true, deepLink: false, dialogs: true };
  readonly acted: Action[] = [];

  readonly root: UINode;

  constructor(root: UINode = node('group', 'page', [node('text', '129'), node('textbox', 'Field')])) {
    this.root = root;
  }

  async launch(): Promise<void> {}
  async applyState(): Promise<void> {}
  async dispose(): Promise<void> {}
  async settle(): Promise<void> {}

  async observe(): Promise<UISnapshot> {
    const root = this.root;
    return { platform: 'web', at: '', location: 'http://test/', viewport: { x: 0, y: 0, width: 800, height: 600 }, root };
  }

  async resolve(_target: ResolvedTarget): Promise<ResolveOutcome> {
    return { found: true, node: node('textbox', 'Field'), usedFallback: false };
  }

  async act(action: Action): Promise<void> {
    this.acted.push(action);
  }
}
