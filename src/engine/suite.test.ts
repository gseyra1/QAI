import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import type { Driver } from '../driver/types.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import { loadResolution } from '../resolution/load.ts';
import { loadScenario } from '../scenario/load.ts';
import type { StateProvider, StateRequest } from '../state/types.ts';
import type { SuiteItem } from './suite.ts';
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
