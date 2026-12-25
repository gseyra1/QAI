import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import type { Driver } from '../driver/types.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import { ModelHealer } from '../heal/ModelHealer.ts';
import { BudgetedProvider } from '../model/budget.ts';
import type { ModelProvider } from '../model/types.ts';
import { loadResolution } from '../resolution/load.ts';
import { loadScenario } from '../scenario/load.ts';
import type { StateProvider, StateRequest } from '../state/types.ts';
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
