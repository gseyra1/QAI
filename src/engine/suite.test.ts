import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'playwright';
import type { Driver } from '../driver/types.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import { ModelHealer } from '../heal/ModelHealer.ts';
import { BudgetedProvider } from '../model/budget.ts';
import type { ModelProvider } from '../model/types.ts';
import { loadResolution } from '../resolution/load.ts';
import { loadScenario } from '../scenario/load.ts';
import type { StateProvider, StateRequest } from '../state/types.ts';
import { formatJUnit } from '../report/junit.ts';
import { formatMarkdown } from '../report/markdown.ts';
import { formatSuite } from '../report/text.ts';
import type { Healer } from './run.ts';
import type { SuiteItem, SuiteReport } from './suite.ts';
import { runSuite } from './suite.ts';

const SCENARIOS = [
  'examples/checkout-guest.qai.yaml',
  'examples/compte-connecte.qai.yaml',
] as const;

/** Traduit un état nommé en session installée. Ici en dur ; chez un client,
 *  un appel à son API d'amorçage. */
class DemoStates implements StateProvider {
  readonly seen: StateRequest[] = [];

  async prepare(request: StateRequest) {
    this.seen.push(request);
    return request.given.state === 'client-connecte'
      ? { storage: { qai_user: 'Alice' } }
      : {};
  }
}

async function loadItems(): Promise<SuiteItem[]> {
  const items: SuiteItem[] = [];
  for (const path of SCENARIOS) {
    const scenario = await loadScenario(path);
    const resolutionPath = `examples/.qai/resolutions/${scenario.id}.web.json`;
    items.push({ scenario, resolution: await loadResolution(resolutionPath), resolutionPath });
  }
  return items;
}

describe('exécution d\'une suite', () => {
  let server: Server;
  let baseUrl: string;
  let items: SuiteItem[];

  before(async () => {
    const html = await readFile('fixtures/shop/index.html', 'utf8');
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    items = await loadItems();
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const createDriver = (): Driver => new PlaywrightWebDriver(() => chromium.launch());

  it('joue plusieurs parcours en parallèle et agrège le verdict', async () => {
    const states = new DemoStates();
    const report = await runSuite({ items, baseUrl, createDriver, states, workers: 2 });

    assert.equal(report.status, 'passed');
    assert.equal(report.entries.length, 2);
    assert.deepEqual(
      report.entries.map((entry) => [entry.scenarioId, entry.report?.status]).sort(),
      [
        ['checkout-guest', 'passed'],
        ['compte-connecte', 'passed'],
      ],
    );
  });

  it('installe l\'état déclaré par « given » avant la première étape', async () => {
    const states = new DemoStates();
    await runSuite({ items, baseUrl, createDriver, states, workers: 2 });

    assert.deepEqual(
      states.seen.map((request) => request.given.state).sort(),
      ['client-connecte', 'visiteur-anonyme'],
    );
  });

  it('sans fournisseur d\'état, tout parcours déclarant « given » est refusé explicitement', async () => {
    const report = await runSuite({ items, baseUrl, createDriver, workers: 2 });

    // Refusés avant de démarrer, pas exécutés anonymes : un parcours joué sans
    // son état pourrait sortir vert et ne prouverait rien. Les deux scénarios
    // d'exemple déclarent « given » — la même règle que « resolve » s'applique.
    assert.equal(report.status, 'failed');
    for (const entry of report.entries) {
      assert.equal(entry.report, null);
      assert.match(entry.error ?? '', /StateProvider/);
    }
  });

  it('un parcours sans « given » se joue sans fournisseur d\'état', async () => {
    const sansEtat = items
      .filter((item) => item.scenario.id === 'checkout-guest')
      .map((item) => ({
        ...item,
        scenario: (({ given: _given, ...rest }) => rest)(item.scenario),
      }));
    const report = await runSuite({ items: sansEtat, baseUrl, createDriver, workers: 1 });

    assert.equal(report.status, 'passed');
  });

  /**
   * `qai run` passe par la suite, pas par `runScenario` directement : c'est
   * elle qui doit transmettre la base aux vérifications d'adresse. Sans elle,
   * tout urlEquals relatif écrit par la génération v3 échouerait au rejeu.
   */
  it('résout un urlEquals relatif contre la base de la suite', async () => {
    const key = "on est sur la page d'accueil";
    const item: SuiteItem = {
      scenario: { id: 'accueil', title: 'Accueil', steps: [{ id: 's1', expect: key }] },
      resolution: {
        version: 3,
        scenario: 'accueil',
        platform: 'web',
        recordedAt: '2026-01-01T00:00:00Z',
        steps: { s1: { actions: [], assertions: { [key]: { check: 'urlEquals', value: '.' } } } },
      },
      resolutionPath: 'accueil.web.json',
    };
    const report = await runSuite({ items: [item], baseUrl, createDriver, workers: 1 });

    assert.equal(
      report.entries[0]?.report?.status,
      'passed',
      JSON.stringify(report.entries[0]?.report?.steps ?? report.entries[0]?.error),
    );
  });

  it('isole les parcours : aucun état ne fuit d\'un scénario à l\'autre', async () => {
    const states = new DemoStates();
    // Deux fois le parcours connecté et deux fois le parcours invité, mélangés :
    // si le stockage fuyait, l'invité verrait la salutation d'Alice.
    const mixed = [items[0], items[1], items[0], items[1]].filter(
      (item): item is SuiteItem => item !== undefined,
    );
    const report = await runSuite({ items: mixed, baseUrl, createDriver, states, workers: 4 });

    assert.equal(report.status, 'passed');
    assert.equal(report.entries.length, 4);
  });

  /**
   * The guest checkout against the shop in a broken mode, with the real
   * healer and a provider that fails. `rename-guest` renames the guest
   * checkout button of step s6, which has no fallback: the repair is
   * mandatory. `rename-add` renames the add-to-cart button of step s4, which
   * its test id still reaches: the repair is opportunistic.
   */
  async function guestCheckoutWith(
    mode: string,
    provider: ModelProvider,
    wrap: (healer: Healer) => Healer = (healer) => healer,
  ): Promise<SuiteReport> {
    const broken = (await readFile('fixtures/shop/index.html', 'utf8')).replace(
      '<head>',
      `<head><script>window.__QAI_BUG=${JSON.stringify(mode)}</script>`,
    );
    const shop = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(broken);
    });
    await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));

    try {
      return await runSuite({
        items: items.filter((item) => item.scenario.id === 'checkout-guest'),
        baseUrl: `http://127.0.0.1:${(shop.address() as AddressInfo).port}/`,
        createDriver,
        createHealer: (driver) => wrap(new ModelHealer({ driver, provider })),
        states: new DemoStates(),
        workers: 1,
      });
    } finally {
      await new Promise<void>((resolve) => shop.close(() => resolve()));
    }
  }

  const SITES = [
    { mode: 'rename-guest', stepId: 's6', renamed: 'Continuer sans compte', error: /^target not found.* — could not repair: / },
    {
      mode: 'rename-add',
      stepId: 's4',
      renamed: 'Ajouter',
      error: /^"Ajouter au panier" is only reached through its technical fallback — could not repair: /,
    },
  ];

  /** The journey is red on the step that needed the repair, and its report is whole. */
  function assertFailedOn(report: SuiteReport, stepId: string, error: RegExp, reason: RegExp, label: string): void {
    const [entry] = report.entries;
    assert.equal(report.status, 'failed', label);
    assert.equal(entry?.error, undefined, label);
    assert.notEqual(entry?.report ?? null, null, `${label}: the journey report is kept`);
    assert.equal(entry?.report?.status, 'failed', label);
    assert.deepEqual(entry?.report?.heals, [], label);

    const steps = entry?.report?.steps ?? [];
    const failed = steps.findIndex((step) => step.status === 'failed');
    assert.equal(steps[failed]?.stepId, stepId, label);
    assert.match(steps[failed]?.error ?? '', error, label);
    assert.match(steps[failed]?.error ?? '', reason, label);
    assert.ok(failed > 0, label);
    assert.deepEqual(
      steps.map((step) => step.status),
      steps.map((_step, index) => (index < failed ? 'passed' : index === failed ? 'failed' : 'skipped')),
      `${label}: the steps played before are reported, the ones after are skipped`,
    );
  }

  it('keeps the journey report when the model provider fails during a repair', async () => {
    for (const { mode, stepId, error } of SITES) {
      let calls = 0;
      const report = await guestCheckoutWith(mode, {
        name: 'down',
        async complete() {
          calls += 1;
          throw new Error('503 Service Unavailable');
        },
      });

      assertFailedOn(report, stepId, error, /could not repair: 503 Service Unavailable$/, mode);
      assert.equal(calls, 1, `${mode}: the journey ends on the first call that fails`);
    }
  });

  /**
   * A healer wrapped by a third party, which rebuilds the result it passes
   * on. The run reads nothing from a result to know that a repair failed on
   * an error: there is no field for a wrapper to drop, and the outage stays
   * a failed step where the target is still reached through its fallback.
   */
  it('keeps the journey failed when a wrapper rebuilds the result of a healer whose provider fails', async () => {
    for (const { mode, stepId, error } of SITES) {
      const report = await guestCheckoutWith(
        mode,
        {
          name: 'down',
          async complete() {
            throw new Error('503 Service Unavailable');
          },
        },
        (inner) => ({ heal: async (request) => ({ ...(await inner.heal(request)) }) }),
      );

      assertFailedOn(report, stepId, error, /could not repair: 503 Service Unavailable$/, mode);
    }
  });

  /**
   * No retry: a provider that fails once ends the repair and the journey,
   * even when its next answer would have repaired the target. A journey that
   * 0.6.0 ends red must not end repaired here.
   */
  it('does not call the provider again after a failed call, even when its next answer would repair', async () => {
    for (const { mode, stepId, renamed, error } of SITES) {
      let calls = 0;
      const report = await guestCheckoutWith(mode, {
        name: 'flaky',
        async complete() {
          calls += 1;
          if (calls === 1) throw new Error('503 Service Unavailable');
          return {
            output: { target: { primary: { role: 'button', name: renamed } }, note: 'The label changed.' },
            usage: { inputTokens: 800, outputTokens: 60 },
          };
        },
      });

      assertFailedOn(report, stepId, error, /could not repair: 503 Service Unavailable$/, mode);
      assert.equal(calls, 1, `${mode}: exactly one provider call`);
    }
  });

  it('keeps the journey report when the spend cap is reached during a repair', async () => {
    for (const { mode, stepId, renamed, error } of SITES) {
      let calls = 0;
      const provider = new BudgetedProvider(
        {
          name: 'capped',
          async complete() {
            calls += 1;
            return {
              output: { target: { primary: { role: 'button', name: renamed } }, note: 'The label changed.' },
              usage: { inputTokens: 800, outputTokens: 60 },
            };
          },
        },
        { inputPerMTok: 1, outputPerMTok: 1 },
        { maxCalls: 0 },
      );
      const report = await guestCheckoutWith(mode, provider);

      assertFailedOn(report, stepId, error, /could not repair: budget exhausted \(maxCalls\) — 0 calls, cost 0\.0000$/, mode);
      assert.equal(calls, 0, `${mode}: the provider behind the cap is not called`);
    }
  });

  it('remonte une erreur de driver sans faire tomber la suite', async () => {
    const report = await runSuite({
      items,
      baseUrl: 'http://127.0.0.1:1/',
      createDriver,
      states: new DemoStates(),
      workers: 2,
    });

    assert.equal(report.status, 'failed');
    assert.ok(report.entries.every((entry) => entry.error !== undefined));
  });

  /**
   * A browser that dies in the middle of a journey: every call to its driver
   * throws from there on. The journey ends red on the step it was playing,
   * with the steps played before it, and the suite goes on. The rejection
   * used to cross the journey, whose entry was left with the error alone.
   */
  it('keeps the journey report when the browser dies in the middle of a journey, and runs the others', async () => {
    let created = 0;
    const report = await runSuite({
      items,
      baseUrl,
      states: new DemoStates(),
      workers: 1,
      createDriver: () => {
        created += 1;
        if (created > 1) return createDriver();

        // The first journey's browser is closed under its driver, at its third target lookup.
        let browser: Browser | undefined;
        const driver = new PlaywrightWebDriver(async () => (browser = await chromium.launch()));
        const resolve = driver.resolve.bind(driver);
        let lookups = 0;
        driver.resolve = async (target) => {
          lookups += 1;
          if (lookups === 3) await browser?.close();
          return resolve(target);
        };
        return driver;
      },
    });

    assert.equal(created, 2);
    assert.equal(report.status, 'failed');
    assert.deepEqual(
      report.entries.map((entry) => [entry.scenarioId, entry.error, entry.report?.status]),
      [
        ['checkout-guest', undefined, 'failed'],
        ['compte-connecte', undefined, 'passed'],
      ],
    );

    const steps = report.entries[0]?.report?.steps ?? [];
    const failed = steps.findIndex((step) => step.status === 'failed');
    assert.ok(failed > 0, 'steps were played before the browser died');
    assert.deepEqual(
      steps.map((step) => step.status),
      steps.map((_step, index) => (index < failed ? 'passed' : index === failed ? 'failed' : 'skipped')),
    );
    assert.equal(steps.length, items[0]?.scenario.steps.length);
    assert.match(steps[failed]?.error ?? '', /^the step could not be completed: .*closed/);
    assert.deepEqual(steps[failed]?.failures, []);
  });
});

/**
 * A caller pairs `entries[i]` with `items[i]`: that is how a repair is written
 * to the file of the journey it repaired. So the order of the entries is the
 * order of the items, whichever journey finishes first.
 */
describe('runSuite entry order', () => {
  it('keeps the order of its items when a later journey finishes before an earlier one', async () => {
    // No browser: each journey stops while its state is prepared. The first
    // one is held there until the two others are over and their driver is
    // disposed, so it is the last to finish, on any machine.
    let disposed = 0;
    let release: () => void = () => {};
    const othersDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const createDriver = (): Driver =>
      ({
        launch: async () => {},
        applyState: async () => {},
        dispose: async () => {
          disposed += 1;
          // Released on a later turn of the loop: the entry of the journey
          // being disposed is settled before the first one resumes.
          if (disposed === 2) setImmediate(release);
        },
      }) as unknown as Driver;

    const finished: string[] = [];
    const states: StateProvider = {
      async prepare(request) {
        const state = request.given.state ?? '';
        if (state === 'first') await othersDone;
        finished.push(state);
        throw new Error(`stopped at ${state}`);
      },
    };

    // One scenario id in three directories: only the path tells the journeys apart.
    const journey = (folder: string, state: string): SuiteItem => ({
      scenario: { id: 'x', title: 'Journey', given: { state }, steps: [{ id: 'act', do: 'press the button' }] },
      resolution: {
        version: 2,
        scenario: 'x',
        platform: 'web',
        recordedAt: '2026-01-01T00:00:00Z',
        steps: { act: { actions: [], healedAt: null } },
      },
      resolutionPath: `${folder}/x.web.json`,
    });
    const ordered = [journey('a', 'first'), journey('b', 'second'), journey('c', 'third')];

    const report = await runSuite({ items: ordered, baseUrl: 'http://127.0.0.1:1/', createDriver, states, workers: 2 });

    assert.deepEqual(finished, ['second', 'third', 'first']);
    assert.deepEqual(
      report.entries.map((entry) => [entry.resolutionPath, entry.error]),
      [
        ['a/x.web.json', 'stopped at first'],
        ['b/x.web.json', 'stopped at second'],
        ['c/x.web.json', 'stopped at third'],
      ],
    );
  });
});

/**
 * A journey that cannot start has no step to carry its error: the suite keeps
 * the message of what `launch` or the state provider threw, and every report
 * renders it. Such a message can copy what the journey was given to sign in
 * with, and a report ends in a pull request comment, a CI log, an artifact.
 */
describe('the error of a journey that could not start', () => {
  const PASSWORD = 'hunter2-s3cret';
  const TOKEN = 'tok-9f3a61c7';
  const saved: Record<string, string | undefined> = {};

  before(() => {
    for (const [name, value] of [['QAI_PASS', PASSWORD], ['QAI_TOKEN', TOKEN]] as const) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });

  after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // No browser: a journey stops at its launch or while its state is prepared.
  const double = (launch: () => Promise<void> = async () => {}, platform = 'web'): (() => Driver) => () =>
    ({ platform, launch, applyState: async () => {}, dispose: async () => {} }) as unknown as Driver;

  const journey = (id: string, intent: string, actions: unknown[] = []): SuiteItem => ({
    scenario: { id, title: 'Journey', given: { state: id }, steps: [{ id: 'act', do: intent }] },
    resolution: {
      version: 2,
      scenario: id,
      platform: 'web',
      recordedAt: '2026-01-01T00:00:00Z',
      steps: { act: { actions, healedAt: null } },
    } as SuiteItem['resolution'],
    resolutionPath: `${id}.web.json`,
  });

  /** A state provider that fails with what each journey's `given.state` maps to. */
  const failing = (messages: Record<string, string>): StateProvider => ({
    async prepare(request) {
      throw new Error(messages[request.given.state ?? ''] ?? 'no such state');
    },
  });

  /** The entry, and every rendering of the report, hold the mask and never the value. */
  function assertMasked(report: SuiteReport, value: string, label: string): void {
    assert.equal(report.status, 'failed', label);
    for (const entry of report.entries) assert.equal(entry.report, null, label);

    const renderings = {
      json: JSON.stringify(report),
      text: formatSuite(report),
      markdown: formatMarkdown(report),
      junit: formatJUnit(report),
    };
    for (const [format, rendered] of Object.entries(renderings)) {
      assert.ok(!rendered.includes(value), `${label}: ${format} holds the value`);
      assert.ok(rendered.includes('[secret]'), `${label}: ${format} holds the mask`);
    }
  }

  it('masks an environment value the scenario names in a state provider error', async () => {
    const report = await runSuite({
      items: [journey('login', 'sign in with QAI_PASS')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: failing({ login: `login failed for ${process.env['QAI_PASS']}` }),
      workers: 1,
    });

    assert.equal(report.entries[0]?.error, 'login failed for [secret]');
    assertMasked(report, PASSWORD, 'state provider');
  });

  it('masks an environment value the scenario names in a launch error', async () => {
    const report = await runSuite({
      items: [journey('login', 'sign in with QAI_PASS')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(async () => {
        throw new Error(`cannot open the session of ${process.env['QAI_PASS']}`);
      }),
      states: failing({}),
      workers: 1,
    });

    assert.equal(report.entries[0]?.error, 'cannot open the session of [secret]');
    assertMasked(report, PASSWORD, 'launch');
  });

  it('masks an environment value only the resolution names', async () => {
    // In a target the template is passed on literally: the replay does not
    // read the variable, and still learns its value to mask it.
    const report = await runSuite({
      items: [
        journey('open', 'open the account menu', [
          { kind: 'click', target: { primary: { role: 'button', name: '{{env.QAI_TOKEN}}' } } },
        ]),
      ],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: failing({ open: `seeding refused the token ${TOKEN}` }),
      workers: 1,
    });

    assert.equal(report.entries[0]?.error, 'seeding refused the token [secret]');
    assertMasked(report, TOKEN, 'resolution');
  });

  it('keeps the report of a suite whose error builds its message in a getter that throws', async () => {
    // An error class that builds its message from a response body: the body
    // is not JSON, and the parser's own error quotes it, password included.
    class SeedError extends Error {
      readonly body: string;
      constructor(body: string) {
        super();
        this.body = body;
      }
      override get message(): string {
        return `seeding failed: ${String((JSON.parse(this.body) as { detail?: unknown }).detail)}`;
      }
      override set message(_value: string) {}
    }
    const report = await runSuite({
      items: [journey('login', 'sign in with QAI_PASS')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: {
        async prepare() {
          throw new SeedError(PASSWORD);
        },
      },
      workers: 1,
    });

    assert.equal(report.entries[0]?.error, 'an error whose message cannot be read');
    assert.equal(report.status, 'failed');
    for (const rendered of [JSON.stringify(report), formatSuite(report), formatMarkdown(report), formatJUnit(report)]) {
      assert.ok(!rendered.includes(PASSWORD));
    }
  });

  it("masks a value learned by an earlier journey in a later journey's error", async () => {
    // One worker, so the journeys run in the order of the items: the second
    // one names no variable, and its error repeats what the first one named.
    const learned = new Set<string>();
    const report = await runSuite({
      items: [journey('first', 'sign in with QAI_PASS'), journey('second', 'open the account page')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: failing({ first: 'stopped at first', second: `no session left for ${PASSWORD}` }),
      workers: 1,
      knownSecrets: learned,
    });

    assert.deepEqual(
      report.entries.map((entry) => entry.error),
      ['stopped at first', 'no session left for [secret]'],
    );
    assertMasked(report, PASSWORD, 'later journey');
    assert.ok(learned.has(PASSWORD), 'the set the caller passed holds what the suite learned');
  });

  it('masks with the values the caller already knows', async () => {
    const report = await runSuite({
      items: [journey('plain', 'open the account page')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: failing({ plain: `no session left for ${PASSWORD}` }),
      workers: 1,
      knownSecrets: new Set([PASSWORD]),
    });

    assert.equal(report.entries[0]?.error, 'no session left for [secret]');
  });

  it('does not show an error too long to be redacted, and says how long it was', async () => {
    const long = `${'<p>503 Service Unavailable</p>'.repeat(9000)} ${PASSWORD}`;
    assert.ok(long.length > 256 * 1024);
    const report = await runSuite({
      items: [journey('login', 'sign in with QAI_PASS')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: failing({ login: long }),
      workers: 1,
    });

    assert.equal(
      report.entries[0]?.error,
      `an error message of ${long.length} characters, too long to be redacted and shown`,
    );
    assert.equal(report.status, 'failed');
  });

  it('leaves the error of a suite that knows no value as it was raised', async () => {
    const long = '<p>503 Service Unavailable</p>'.repeat(9000);
    const report = await runSuite({
      items: [journey('plain', 'open the account page'), journey('other', 'open the cart')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: failing({ plain: `no session left for ${PASSWORD}`, other: long }),
      workers: 1,
    });

    // Nothing names QAI_PASS here: QAI cannot know that this text is a secret.
    assert.deepEqual(
      report.entries.map((entry) => entry.error),
      [`no session left for ${PASSWORD}`, long],
    );
  });

  /** A state provider that throws what each journey's `given.state` maps to. */
  const throwing = (errors: Record<string, () => unknown>): StateProvider => ({
    async prepare(request) {
      throw (errors[request.given.state ?? ''] ?? (() => new Error('no such state')))();
    },
  });

  it('masks a named value in an error whose message is a list, as the body of a response may set it', async () => {
    const report = await runSuite({
      items: [journey('login', 'sign in with QAI_PASS')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: throwing({
        login: () => Object.assign(new Error('seeding failed'), { message: [`login failed for ${PASSWORD}`] }),
      }),
      workers: 1,
    });

    assert.equal(report.entries[0]?.error, 'login failed for [secret]');
    assertMasked(report, PASSWORD, 'list message');
  });

  it('keeps every journey when an error message is an object and a value is known', async () => {
    const report = await runSuite({
      items: [journey('login', 'sign in with QAI_PASS'), journey('cart', 'open the cart')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: throwing({
        login: () => Object.assign(new Error('seeding failed'), { message: { code: 'E_LOGIN' } }),
        cart: () => new Error(`no cart for ${PASSWORD}`),
      }),
      workers: 1,
    });

    assert.deepEqual(
      report.entries.map((entry) => entry.error),
      ['[object Object]', 'no cart for [secret]'],
    );
    assert.equal(report.status, 'failed');
  });

  it('fails a journey whose error carries no message, whether or not a value is known', async () => {
    for (const intent of ['open the account page', 'sign in with QAI_PASS']) {
      const report = await runSuite({
        items: [journey('login', intent)],
        baseUrl: 'http://127.0.0.1:1/',
        createDriver: double(),
        states: throwing({ login: () => Object.assign(new Error('seeding failed'), { message: undefined }) }),
        workers: 1,
      });

      assert.equal(report.status, 'failed', intent);
      assert.equal(typeof report.entries[0]?.error, 'string', intent);
    }
  });

  it('masks a value a control character splits, which the markdown report would join again', async () => {
    const split = `${PASSWORD.slice(0, 8)}\u0000${PASSWORD.slice(8)}`;
    const report = await runSuite({
      items: [journey('login', 'sign in with QAI_PASS')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: failing({ login: `login failed for ${split}` }),
      workers: 1,
    });

    assert.equal(report.entries[0]?.error, 'login failed for [secret]');
    assertMasked(report, PASSWORD, 'split value');
  });

  it('drops an empty or short entry a caller seeds, and masks with the others', async () => {
    const seeded = new Set(['', 'ab', PASSWORD]);
    const report = await runSuite({
      items: [journey('plain', 'open the account page')],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(),
      states: failing({ plain: `cannot reach the lab: login failed for ${PASSWORD}` }),
      workers: 1,
      knownSecrets: seeded,
    });

    assert.equal(report.entries[0]?.error, 'cannot reach the lab: login failed for [secret]');
    assert.ok(!seeded.has('') && !seeded.has('ab'), 'the set still holds an entry no registry accepts');
  });

  it('masks a value the scenario names on the platform it plays, and only there', async () => {
    const item = journey('login', 'sign in');
    const scenario = {
      ...item.scenario,
      steps: [{ id: 'act', do: 'sign in', per_platform: { ios: 'sign in with QAI_PASS' } }],
    } as SuiteItem['scenario'];
    const errors = [];
    for (const platform of ['ios', 'web']) {
      const report = await runSuite({
        items: [{ ...item, scenario }],
        baseUrl: 'http://127.0.0.1:1/',
        createDriver: double(async () => {}, platform),
        states: failing({ login: `login failed for ${PASSWORD}` }),
        workers: 1,
      });
      errors.push(report.entries[0]?.error);
    }

    // On the web the replay plays "sign in", which names nothing: QAI cannot
    // know the text is a secret there.
    assert.deepEqual(errors, ['login failed for [secret]', `login failed for ${PASSWORD}`]);
  });

  it('lets the engine refuse a hand-built resolution it cannot read, after the launch, in its own words', async () => {
    const cyclic: Record<string, unknown> = { ...journey('cyclic', 'sign in with QAI_PASS').resolution };
    cyclic['self'] = cyclic;
    let launches = 0;
    const report = await runSuite({
      items: [
        { ...journey('missing', 'sign in with QAI_PASS'), resolution: undefined as never },
        { ...journey('cyclic', 'sign in with QAI_PASS'), resolution: cyclic as never },
        journey('cart', 'open the cart'),
      ],
      baseUrl: 'http://127.0.0.1:1/',
      createDriver: double(async () => {
        launches += 1;
      }),
      states: { prepare: async () => ({}) as never },
      workers: 1,
    });

    assert.equal(launches, 3);
    assert.equal(report.entries.length, 3);
    assert.match(report.entries[0]?.error ?? '', /the document is not an object/);
    assert.match(report.entries[1]?.error ?? '', /invalid resolution/);
    assert.equal(report.status, 'failed');
  });
});
