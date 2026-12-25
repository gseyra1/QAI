import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { capabilitiesProblem } from './driver/ios/capabilities.ts';
import { isAppPath } from './driver/ios/entry.ts';
import type { WatchdogLevel, Watchdogs } from './engine/run.ts';
import { nearestKey, unknownKey } from './keys.ts';

/** Les plateformes que la ligne de commande sait piloter. */
export type CliPlatform = 'web' | 'ios';
export const CLI_PLATFORMS: ReadonlySet<string> = new Set<CliPlatform>(['web', 'ios']);

export interface QaiConfig {
  scenarios?: string[];
  /** Ne jouer que les parcours portant au moins un de ces tags. */
  tags?: string[];
  baseUrl?: string;
  states?: string;
  provider?: string;
  workers?: number;
  maxCost?: number;
  attempts?: number;
  assertTimeout?: number;
  artifacts?: string;
  strict?: boolean;
  /** Garde-fous réseau et console. Absent = tout à « off ». */
  watchdogs?: Watchdogs;
  /** `web` par défaut. `ios` est expérimental. */
  platform?: CliPlatform;
  /** L'application iOS : identifiant de bundle, ou chemin d'un `.app`/`.ipa`. */
  app?: string;
  /** UDID ou nom de l'appareil iOS. */
  device?: string;
  /** Serveur Appium, pour `ios`. */
  appiumUrl?: string;
  /** Version d'iOS demandée à Appium (`appium:platformVersion`). */
  platformVersion?: string;
  /**
   * Capacités de session ajoutées sur iOS (`appium:noReset`, signature de
   * WebDriverAgent…). `--capabilities` les complète clé par clé.
   */
  capabilities?: Record<string, unknown>;
}

/**
 * Every key the file may hold: those of `QaiConfig`, plus `$schema`, which
 * editors add and QAI ignores.
 *
 * A configuration key is three things, added together or not at all: its
 * name here (and in `QaiConfig`), its typed reader in `parse()`, and its
 * paragraph in docs/configuration.md. A key outside this list stops the
 * command: read in silence, `"stict": true` left strict mode off in a project
 * that believed it on.
 */
export const CONFIG_KEYS = [
  '$schema',
  'scenarios',
  'tags',
  'baseUrl',
  'states',
  'provider',
  'workers',
  'maxCost',
  'attempts',
  'assertTimeout',
  'artifacts',
  'strict',
  'watchdogs',
  'platform',
  'app',
  'device',
  'appiumUrl',
  'platformVersion',
  'capabilities',
] as const satisfies readonly (keyof QaiConfig | '$schema')[];

/**
 * Does not compile, naming the key, when `QaiConfig` gains one that
 * `CONFIG_KEYS` lacks: the file would refuse a setting the type promises.
 */
const UNLISTED: Record<Exclude<keyof QaiConfig, (typeof CONFIG_KEYS)[number]>, never> = {};
void UNLISTED;

const FILE = 'qai.config.json';
const PATH_KEYS = ['states', 'provider', 'artifacts'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Les chemins d'un fichier de configuration se lisent **relativement à ce
 * fichier**, pas au répertoire courant. Sans ça, lancer QAI depuis un
 * sous-dossier casserait silencieusement la résolution des modules.
 */
function absolutize(config: QaiConfig, base: string): QaiConfig {
  const out: QaiConfig = { ...config };
  for (const key of PATH_KEYS) {
    const value = out[key];
    if (value !== undefined && !isAbsolute(value)) out[key] = resolve(base, value);
  }
  if (out.scenarios !== undefined) {
    out.scenarios = out.scenarios.map((path) => (isAbsolute(path) ? path : resolve(base, path)));
  }
  // `app` n'est un chemin que s'il désigne un bundle : un identifiant
  // « com.example.app » absolutisé deviendrait un fichier inexistant.
  const app = out.app;
  if (app !== undefined && isAppPath(app) && !isAbsolute(app) && !/^https?:\/\//i.test(app)) {
    out.app = resolve(base, app);
  }
  return out;
}

const LEVELS: ReadonlySet<string> = new Set(['off', 'warn', 'fail']);

/**
 * Un niveau inconnu arrête le chargement.
 *
 * L'ignorer retombait sur `off`, donc une faute de frappe sur « fail »
 * **désarmait** le garde-fou que l'utilisateur croyait armer, et la suite
 * passait au vert sans qu'il l'ait demandé — exactement le résultat que le
 * silence prétendait éviter. C'est déjà le traitement réservé à un réglage
 * numérique illisible : « --workers abc » arrête la commande plutôt que de se
 * dissoudre. Un garde-fou mérite la même rigueur : sa raison d'être est
 * d'être armé.
 *
 * `allow` est validé pour la même raison : une entrée non textuelle ne se
 * verrait qu'au moment d'appeler `includes` dessus, six étapes plus loin.
 */
const WATCHDOG_KEYS: ReadonlySet<string> = new Set(['consoleErrors', 'requestFailures', 'allow']);

function parseWatchdogs(raw: Record<string, unknown>, path: string): Watchdogs {
  const watchdogs: Watchdogs = {};
  const attendus = [...LEVELS].map((level) => `"${level}"`).join(', ');

  // Une clé inconnue est presque toujours une faute de frappe sur une clé
  // connue — « requestFailure » sans « s » — et l'ignorer désarme le garde-fou
  // que l'utilisateur croit armer, exactement le silence que ce module refuse
  // pour une valeur illisible.
  for (const key of Object.keys(raw)) {
    if (!WATCHDOG_KEYS.has(key)) {
      const near = nearestKey(key, [...WATCHDOG_KEYS]);
      throw new Error(
        `${path}: unknown watchdogs key "${key}"${near === undefined ? '' : ` — did you mean "${near}"?`} (expected: ${[...WATCHDOG_KEYS].join(', ')})`,
      );
    }
  }

  for (const key of ['consoleErrors', 'requestFailures'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !LEVELS.has(value)) {
      throw new Error(`${path}: watchdogs.${key} must be one of ${attendus}`);
    }
    watchdogs[key] = value as WatchdogLevel;
  }

  const allow = raw['allow'];
  if (allow !== undefined) {
    if (!Array.isArray(allow) || allow.some((item) => typeof item !== 'string')) {
      throw new Error(`${path}: watchdogs.allow must be an array of strings`);
    }
    watchdogs.allow = allow as string[];
  }

  return watchdogs;
}

/**
 * What a value is, in the words of the message. Never the value itself: a
 * file may hold a secret under the wrong key.
 */
function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return value.trim() === '' ? 'an empty string' : 'a string';
  if (typeof value === 'number') return 'a number';
  if (typeof value === 'boolean') return 'a boolean';
  return 'an object';
}

/**
 * The typed readers. Each returns `undefined` for an absent key and throws,
 * naming the file and the key, for anything that is not what the key holds.
 *
 * Dropping a mistyped value instead is what this file used to do, and it
 * turned `"maxCost": "0.50"` into no spend cap and `"strict": "true"` into no
 * strict mode: the setting was written, reviewed, committed, and off.
 */
function stringOf(document: Record<string, unknown>, key: string, path: string): string | undefined {
  const value = document[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${path}: ${key} must be a non-empty string, got ${kindOf(value)}`);
  }
  return value;
}

/** One string, or an array of them. Every item is looked at: `[42]` is not a list of paths. */
function listOf(document: Record<string, unknown>, key: string, path: string): string[] | undefined {
  const value = document[key];
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value.trim() !== '') return [value];
  if (!Array.isArray(value)) {
    throw new Error(
      `${path}: ${key} must be a non-empty string or an array of non-empty strings, got ${kindOf(value)}`,
    );
  }
  value.forEach((item: unknown, index) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`${path}: ${key}[${index}] must be a non-empty string, got ${kindOf(item)}`);
    }
  });
  return value as string[];
}

/**
 * The bounds of the numeric keys: the ones their flags apply, so that a value
 * means the same thing wherever it is written. The message names the key of
 * the file, never the flag: `--workers requires…` sends the reader to a
 * command line that holds no such flag.
 */
const NUMBERS = {
  workers: { expected: 'an integer ≥ 1', holds: (value: number) => Number.isInteger(value) && value >= 1 },
  maxCost: { expected: 'a number > 0', holds: (value: number) => Number.isFinite(value) && value > 0 },
  attempts: { expected: 'an integer ≥ 1', holds: (value: number) => Number.isInteger(value) && value >= 1 },
  assertTimeout: {
    expected: 'a number of milliseconds ≥ 0',
    holds: (value: number) => Number.isFinite(value) && value >= 0,
  },
} as const;

function numberOf(
  document: Record<string, unknown>,
  key: keyof typeof NUMBERS,
  path: string,
): number | undefined {
  const value = document[key];
  if (value === undefined) return undefined;
  const { expected, holds } = NUMBERS[key];
  if (typeof value !== 'number') {
    throw new Error(`${path}: ${key} must be ${expected}, got ${kindOf(value)}`);
  }
  // A number is never a secret, and the one written is what explains the
  // refusal. JSON reads 1e999 as Infinity: it is out of range like any other.
  if (!holds(value)) throw new Error(`${path}: ${key} must be ${expected}, got ${value}`);
  return value;
}

function booleanOf(document: Record<string, unknown>, key: string, path: string): boolean | undefined {
  const value = document[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`${path}: ${key} must be true or false, got ${kindOf(value)}`);
  }
  return value;
}

function parse(raw: string, path: string): QaiConfig {
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : 'unreadable JSON'}`);
  }
  if (!isRecord(document)) throw new Error(`${path}: the document is not an object`);

  // Before any value is read: a key that is not one of ours is a setting its
  // author believes in and that does nothing.
  const unknown = unknownKey(document, CONFIG_KEYS);
  if (unknown !== null) {
    throw new Error(
      `${path}: unknown key "${unknown.key}"${unknown.near === undefined ? '' : ` — did you mean "${unknown.near}"?`} (allowed: ${CONFIG_KEYS.join(', ')})`,
    );
  }

  const config: QaiConfig = {};
  // Read for its type only: it names a schema for the editor, not a setting.
  stringOf(document, '$schema', path);

  const scenarios = listOf(document, 'scenarios', path);
  if (scenarios !== undefined) config.scenarios = scenarios;

  // Tags are not paths: they do not go through absolutize().
  const tags = listOf(document, 'tags', path);
  if (tags !== undefined) config.tags = tags;

  for (const key of ['baseUrl', 'states', 'provider', 'artifacts', 'app', 'device', 'appiumUrl', 'platformVersion'] as const) {
    const value = stringOf(document, key, path);
    if (value !== undefined) config[key] = value;
  }
  for (const key of ['workers', 'maxCost', 'attempts', 'assertTimeout'] as const) {
    const value = numberOf(document, key, path);
    if (value !== undefined) config[key] = value;
  }
  const strict = booleanOf(document, 'strict', path);
  if (strict !== undefined) config.strict = strict;

  // Une plateforme inconnue arrête le chargement : « iso » retombant sur le
  // web ferait passer une suite mobile pour verte sans avoir touché l'appareil.
  const platform = document['platform'];
  if (platform !== undefined) {
    if (typeof platform !== 'string' || !CLI_PLATFORMS.has(platform)) {
      throw new Error(`${path}: platform must be "web" or "ios"`);
    }
    config.platform = platform as CliPlatform;
  }

  // Refusées au chargement, comme sur la ligne de commande : une capacité qui
  // remplace ce que QAI pose ne doit pas attendre la création de session.
  const capabilities = document['capabilities'];
  if (capabilities !== undefined) {
    const problem = capabilitiesProblem(capabilities);
    if (problem !== undefined) throw new Error(`${path}: capabilities ${problem}`);
    config.capabilities = capabilities as Record<string, unknown>;
  }

  const watchdogs = document['watchdogs'];
  if (watchdogs !== undefined) {
    // Présent mais pas un objet — « watchdogs: "fail" » — est une erreur, pas
    // un no-op : le laisser passer désarmerait le garde-fou en silence.
    if (!isRecord(watchdogs)) throw new Error(`${path}: watchdogs must be an object`);
    config.watchdogs = parseWatchdogs(watchdogs, path);
  }

  return absolutize(config, dirname(resolve(path)));
}

/**
 * Cherche `qai.config.json` en remontant depuis le répertoire courant, comme le
 * font les outils de la chaîne Node — une équipe lance ses tests depuis
 * n'importe où dans le dépôt.
 */
export async function loadConfig(explicit?: string): Promise<{ config: QaiConfig; path: string | null }> {
  if (explicit !== undefined) {
    return { config: parse(await readFile(explicit, 'utf8'), explicit), path: explicit };
  }

  let dir = process.cwd();
  for (;;) {
    const candidate = resolve(dir, FILE);
    try {
      return { config: parse(await readFile(candidate, 'utf8'), candidate), path: candidate };
    } catch (error) {
      // Un fichier présent mais invalide doit crier, pas être ignoré : le
      // silence ferait tourner la suite avec des réglages que personne n'a
      // voulus.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = dirname(dir);
    if (parent === dir) return { config: {}, path: null };
    dir = parent;
  }
}
