import { availableParallelism } from 'node:os';
import type { Driver } from '../driver/types.ts';
import type { Resolution } from '../resolution/types.ts';
import type { Scenario } from '../scenario/types.ts';
import type { StateProvider } from '../state/types.ts';
import type { Healer, ScenarioReport, Watchdogs } from './run.ts';
import { runScenario } from './run.ts';

export interface SuiteItem {
  scenario: Scenario;
  resolution: Resolution;
  /** Où réécrire la résolution si le parcours est réparé. */
  resolutionPath: string;
  /** Dossier du fichier scénario : racine des chemins relatifs d'un upload. */
  baseDir?: string;
}

export interface SuiteInput {
  items: SuiteItem[];
  baseUrl: string;
  /** Un driver neuf par scénario : l'isolement prime sur le temps de démarrage. */
  createDriver: () => Driver;
  viewport?: { width: number; height: number };
  /** Le réparateur a besoin du driver du worker, d'où la fabrique. */
  createHealer?: (driver: Driver) => Healer;
  states?: StateProvider;
  workers?: number;
  healBudget?: number;
  /** Fenêtre de réévaluation d'une assertion encore fausse. Voir RunInput. */
  assertTimeoutMs?: number;
  /** Range une capture d'échec et rend son identifiant. Voir RunInput. */
  captureArtifact?: (name: string, bytes: Uint8Array) => Promise<string>;
  /** Garde-fous réseau et console, communs à toute la suite. */
  watchdogs?: Watchdogs;
  /** Strict mode for every scenario. See `RunInput.strict`. */
  strict?: boolean;
}

export interface SuiteEntry {
  scenarioId: string;
  resolutionPath: string;
  report: ScenarioReport | null;
  error?: string;
}

export interface SuiteReport {
  status: 'passed' | 'healed' | 'failed';
  entries: SuiteEntry[];
  durationMs: number;
}

/**
 * Combien d'avertissements la suite a produits, toutes étapes confondues.
 *
 * Un avertissement ne change pas le statut — c'est ce qui distingue `warn` de
 * `fail` — donc un parcours entièrement vert peut en porter plusieurs. Compter
 * ici plutôt que dans chaque format évite ce qui vient de se produire : JUnit
 * les rendait, le texte et le markdown les taisaient, et le niveau `warn`
 * n'était donc observable que par la moitié des sorties.
 */
export function warningCount(report: SuiteReport): number {
  return report.entries.reduce(
    (total, entry) =>
      total +
      (entry.report?.steps ?? []).reduce((count, step) => count + (step.warnings?.length ?? 0), 0),
    0,
  );
}

/**
 * How many repairs these journeys made, told apart by what `qai run --heal`
 * does with them (see `repairsToWrite`): `written` are the repairs of the
 * journeys that ended healed, which it writes to their resolution files;
 * `unwritten` are the repairs made in the journeys that failed, which it does
 * not write. Counted here rather than in each format, so that no report says
 * a repair was written when its journey failed.
 *
 * Both are read from `healCount`. A journey that failed counts every repair
 * it made, those of a step that then gave up on a later gesture included,
 * which `heals` does not list: they were all tried, and paid. A journey that
 * ended healed has as many `heals` as its `healCount` in every report the
 * engine produces; a report built by hand that states a count without the
 * list still gets its review line, as it did before the two were told apart,
 * rather than none.
 */
export function repairCounts(reports: readonly (ScenarioReport | null)[]): { written: number; unwritten: number } {
  let written = 0;
  let unwritten = 0;
  for (const report of reports) {
    if (report === null) continue;
    if (report.status === 'healed') written += report.healCount;
    else if (report.status === 'failed') unwritten += report.healCount;
  }
  return { written, unwritten };
}

/** A step warning left by an `absent` check that could not see everything (see `unprovenAbsence`). */
const UNPROVEN = /^assertion ".*": cannot prove absence: \d+ unobserved zone\(s\): /s;

/**
 * How many of the warnings `warningCount` counts come from `absent` checks
 * over unobserved zones: a report explains them apart from the watchdogs'.
 */
export function unprovenAbsenceCount(report: SuiteReport): number {
  return report.entries.reduce(
    (total, entry) =>
      total +
      (entry.report?.steps ?? []).reduce(
        (count, step) => count + (step.warnings ?? []).filter((warning) => UNPROVEN.test(warning)).length,
        0,
      ),
    0,
  );
}

/**
 * Les garde-fous n'existent que là où le pilote observe réseau et console :
 * le web. Sur une suite jouée ailleurs, attribuer les avertissements à un
 * garde-fou « warn » parlerait d'un réglage que la ligne de commande refuse.
 */
export function watchdogsApply(report: SuiteReport): boolean {
  return report.entries.some((entry) => entry.report?.platform === 'web');
}

async function runOne(item: SuiteItem, input: SuiteInput, knownSecrets: Set<string>): Promise<SuiteEntry> {
  // Rejouer sans l'état déclaré ferait démarrer le parcours anonyme et le
  // verdict ne prouverait rien — vert compris. Le refus doit être explicite,
  // comme il l'est déjà à la génération.
  if (item.scenario.given !== undefined && input.states === undefined) {
    return {
      scenarioId: item.scenario.id,
      resolutionPath: item.resolutionPath,
      report: null,
      error: 'the scenario declares "given": a StateProvider is required (--states)',
    };
  }

  const driver = input.createDriver();
  const entry: SuiteEntry = {
    scenarioId: item.scenario.id,
    resolutionPath: item.resolutionPath,
    report: null,
  };

  try {
    await driver.launch({
      entry: input.baseUrl,
      ...(input.viewport !== undefined ? { viewport: input.viewport } : {}),
    });

    if (item.scenario.given !== undefined && input.states !== undefined) {
      const prepared = await input.states.prepare({
        scenarioId: item.scenario.id,
        baseUrl: input.baseUrl,
        given: item.scenario.given,
      });
      await driver.applyState(prepared);
    }

    const healer = input.createHealer?.(driver);
    entry.report = await runScenario({
      knownSecrets,
      scenario: item.scenario,
      resolution: item.resolution,
      driver,
      ...(healer !== undefined ? { healer } : {}),
      ...(input.healBudget !== undefined ? { healBudget: input.healBudget } : {}),
      ...(input.assertTimeoutMs !== undefined ? { assertTimeoutMs: input.assertTimeoutMs } : {}),
      ...(input.captureArtifact !== undefined ? { captureArtifact: input.captureArtifact } : {}),
      ...(item.baseDir !== undefined ? { baseDir: item.baseDir } : {}),
      ...(input.watchdogs !== undefined ? { watchdogs: input.watchdogs } : {}),
      ...(input.strict === true ? { strict: true } : {}),
      // La base de lancement est aussi celle des vérifications d'URL relatives.
      baseUrl: input.baseUrl,
    });
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error);
  } finally {
    await driver.dispose();
  }

  return entry;
}

/**
 * Exécute une suite en parallèle.
 *
 * Chaque scénario obtient un driver neuf. Partager un navigateur entre parcours
 * ferait fuiter cookies et stockage de l'un à l'autre : le coût de démarrage
 * est le prix de l'isolement, et il n'est pas négociable pour un outil de test.
 */
export async function runSuite(input: SuiteInput): Promise<SuiteReport> {
  const started = Date.now();
  const workers = Math.max(1, input.workers ?? Math.min(4, availableParallelism()));
  const entries: SuiteEntry[] = new Array<SuiteEntry>(input.items.length);
  // Un seul pour toute la suite : voir `SecretRegistry`.
  const knownSecrets = new Set<string>();

  let next = 0;
  const pull = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const item = input.items[index];
      if (item === undefined) return;
      entries[index] = await runOne(item, input, knownSecrets);
    }
  };

  await Promise.all(Array.from({ length: Math.min(workers, input.items.length) }, pull));

  const settled = entries.filter((entry): entry is SuiteEntry => entry !== undefined);
  const failed = settled.some(
    (entry) => entry.error !== undefined || entry.report?.status === 'failed',
  );
  const healed = settled.some((entry) => entry.report?.status === 'healed');

  return {
    status: failed ? 'failed' : healed ? 'healed' : 'passed',
    entries: settled,
    durationMs: Date.now() - started,
  };
}
