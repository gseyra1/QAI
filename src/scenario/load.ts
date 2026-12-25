import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import type { Given, Scenario, Step, TargetPlatform } from './types.ts';
import { expectationsOf, verifies } from './types.ts';
import { unknownKey } from '../keys.ts';
import { RESERVED_KEYS } from '../resolution/validate.ts';

export class ScenarioError extends Error {
  readonly path: string;

  constructor(message: string, path: string) {
    super(`${path}: ${message}`);
    this.name = 'ScenarioError';
    this.path = path;
  }
}

/**
 * Clés interdites parce que YAML 1.1 les interprète comme des booléens. Un
 * scénario qui en contiendrait verrait la clé disparaître silencieusement — on
 * refuse plutôt que de laisser passer un bloc invisible.
 */
const YAML_BOOLEAN_KEYS = new Set(['true', 'false', 'on', 'off', 'yes', 'no', 'y', 'n']);

/**
 * A map as YAML writes one: a plain object. A collection written with an
 * explicit tag (`!!omap`, `!!set`) or a `!!timestamp` is an object too, but
 * none of its entries is an own key: read as a map, `given: !!omap [state: x]`
 * would pass every check as an empty block and lose its state.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Un texte qui dit quelque chose : ni vide, ni fait que de blancs. */
function isIntent(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** The platforms a scenario can name: the `platform` enumeration of the published schema. */
const TARGET_PLATFORMS: readonly TargetPlatform[] = ['web', 'mobile', 'ios', 'android'];

function isPlatform(value: unknown): value is TargetPlatform {
  return (TARGET_PLATFORMS as readonly unknown[]).includes(value);
}

/**
 * Les seules clés admises, à chaque niveau — celles du schéma publié.
 *
 * Une clé inconnue n'est pas ignorée : depuis qu'une étape peut ne faire que
 * vérifier, `Do:` ou `does:` à côté d'un `expect` ne laisse pas une étape
 * invalide, mais une étape valide SANS son geste. Le geste disparaît sans un
 * mot, et la vérification passe sur l'écran laissé par l'étape précédente.
 * Le schéma le refusait déjà ; le chargeur doit dire la même chose que lui.
 */
const SCENARIO_KEYS = ['id', 'title', 'tags', 'platforms', 'given', 'steps'];
const STEP_KEYS = ['id', 'do', 'per_platform', 'only', 'expect', 'capture'];
const GIVEN_KEYS = ['fixtures', 'state'];

/** A capture name, as the published schema spells it. `{{name}}` reads no dash and no accented letter. */
const CAPTURE_NAME = /^[a-zA-Z][a-zA-Z0-9_]*$/;

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  path: string,
): void {
  const unknown = unknownKey(value, allowed);
  if (unknown === null) return;
  throw new ScenarioError(
    `${where}: unknown key "${unknown.key}"${unknown.near === undefined ? '' : ` — did you mean "${unknown.near}"?`} (allowed: ${allowed.join(', ')})`,
    path,
  );
}

/**
 * Typed readers, one per shape the format holds.
 *
 * The rule of this file: a field that is present with the wrong type, an
 * unknown value or an empty container is an error, never a field to leave
 * out. Left out, the journey still loads and is played without it: a
 * misspelled platform in `only` takes the step off every platform, a `given`
 * written as a string plays the journey without its state, `tags` written as
 * a string is never selected by `--tags`. Each reader returns the value it
 * was given, untouched, once it is known to have the shape.
 */

/** The longest text a message quotes, in characters. */
const LONGEST_SHOWN = 80;

/**
 * Characters a terminal does not draw, or draws as a change of direction or a
 * line break, and that JSON leaves as they are: DEL and the C1 controls, the
 * soft hyphen, zero-width characters, line and paragraph separators, the
 * bidirectional controls.
 */
const UNSEEN = /[\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/**
 * What a message says it found.
 *
 * A scalar is shown as JSON writes it, since it is the diagnosis (`"wbe"`
 * where `web` was meant); a text is cut on a whole character and stays on one
 * line. A list or a map is only named: its content is not what is wrong, a
 * file may hold under the wrong key something that has no place in a log,
 * and a YAML alias can make it contain itself.
 */
function shown(value: unknown): string {
  if (typeof value === 'string') {
    const characters = [...value];
    const kept = characters.length > LONGEST_SHOWN ? `${characters.slice(0, LONGEST_SHOWN).join('')}…` : value;
    return JSON.stringify(kept).replace(UNSEEN, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return value.length === 0 ? 'an empty list' : 'a list';
  if (isRecord(value)) return Object.keys(value).length === 0 ? 'an empty map' : 'a map';
  return 'a value written with a YAML tag';
}

/**
 * The same, where a text was expected. YAML reads `2026`, `1.0` or `true` as
 * a number or a boolean, and the value shown is the one it read, not the one
 * that was written: the message says which, and what to do about it.
 */
function shownInsteadOfText(value: unknown): string {
  if (typeof value !== 'number' && typeof value !== 'boolean') return shown(value);
  return `${shown(value)}, a ${typeof value}: quote it to write a string`;
}

/**
 * What a message says it got in place of a list: the value that is not one,
 * or its first item that does not belong. `null` when every item belongs.
 */
function offending(value: unknown, belongs: (item: unknown) => boolean, items: 'text' | 'names'): string | null {
  if (!Array.isArray(value)) {
    return typeof value === 'string' ? `got ${shown(value)}, which is not a list` : `got ${shown(value)}`;
  }
  const index = value.findIndex((item) => !belongs(item));
  if (index === -1) return null;
  const item: unknown = value[index];
  // Said to be an item: "must be a list — got a list" would contradict itself.
  if (typeof item === 'object' && item !== null) return `got an item that is ${shown(item)}`;
  return `got ${items === 'text' ? shownInsteadOfText(item) : shown(item)}`;
}

function stringList(value: unknown, where: string, field: string, path: string): string[] {
  const got = offending(value, (item) => typeof item === 'string', 'text');
  if (got !== null) {
    throw new ScenarioError(`${where}: "${field}" must be a list of strings — ${got}`, path);
  }
  return value as string[];
}

function platformList(
  value: unknown,
  where: string,
  field: string,
  path: string,
  size: 'non-empty' | 'any',
): TargetPlatform[] {
  const got =
    offending(value, isPlatform, 'names') ??
    (size === 'non-empty' && (value as unknown[]).length === 0 ? `got ${shown(value)}` : null);
  if (got !== null) {
    throw new ScenarioError(
      `${where}: "${field}" must be a ${size === 'non-empty' ? 'non-empty ' : ''}list of ${TARGET_PLATFORMS.join(', ')} — ${got}`,
      path,
    );
  }
  return value as TargetPlatform[];
}

function reservedName(id: string, name: string, path: string): ScenarioError {
  return new ScenarioError(
    `step "${id}": "${name}" is reserved, it cannot be an expectation or a capture name — rename it`,
    path,
  );
}

function captureMap(value: unknown, id: string, path: string): Record<string, string> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new ScenarioError(
      `step "${id}": "capture" must map at least one name to the description of what to read — got ${shown(value)}`,
      path,
    );
  }
  for (const [name, description] of Object.entries(value)) {
    // A capture name keys its capture in the resolution, which refuses these
    // keys: the step could never be resolved.
    if (RESERVED_KEYS.has(name)) throw reservedName(id, name, path);
    if (!CAPTURE_NAME.test(name)) {
      throw new ScenarioError(
        `step "${id}": capture name ${shown(name)} must start with a letter and hold only unaccented letters, digits and underscores`,
        path,
      );
    }
    if (typeof description !== 'string') {
      throw new ScenarioError(
        `step "${id}": capture.${name} must be a string — got ${shownInsteadOfText(description)}`,
        path,
      );
    }
  }
  return value as Record<string, string>;
}

function givenBlock(value: unknown, path: string): Given {
  if (!isRecord(value)) {
    throw new ScenarioError(`scenario: "given" must be a map of fixtures and state — got ${shown(value)}`, path);
  }
  assertKnownKeys(value, GIVEN_KEYS, 'given', path);
  if (value['fixtures'] !== undefined) stringList(value['fixtures'], 'given', 'fixtures', path);
  if (value['state'] !== undefined && typeof value['state'] !== 'string') {
    throw new ScenarioError(`given: "state" must be a string — got ${shownInsteadOfText(value['state'])}`, path);
  }
  return value as Given;
}

function assertNoBooleanKeys(raw: string, path: string): void {
  for (const match of raw.matchAll(/^\s*([A-Za-z_]+)\s*:/gm)) {
    const key = match[1];
    if (key !== undefined && YAML_BOOLEAN_KEYS.has(key.toLowerCase())) {
      throw new ScenarioError(
        `the key "${key}" is forbidden: YAML 1.1 converts it to a boolean. Use per_platform.`,
        path,
      );
    }
  }
}

function parseStep(value: unknown, index: number, path: string): Step {
  if (!isRecord(value)) throw new ScenarioError(`step ${index} is not an object`, path);

  const id = value['id'];
  // Avant l'id : « Id: » mal orthographié doit être nommé, pas rapporté comme
  // un id absent.
  assertKnownKeys(
    value,
    STEP_KEYS,
    typeof id === 'string' && id.length > 0 ? `step "${id}"` : `step ${index}`,
    path,
  );
  // An id of another type is not an absent id: `- id: 1` is a number to YAML.
  if (id !== undefined && typeof id !== 'string') {
    throw new ScenarioError(`step ${index}: "id" must be a string — got ${shownInsteadOfText(id)}`, path);
  }
  if (id === undefined || id.length === 0) {
    throw new ScenarioError(`step ${index} has no id`, path);
  }
  // The step id keys its resolution, and a resolution refuses this key: the
  // journey could never be resolved.
  if (RESERVED_KEYS.has(id)) {
    throw new ScenarioError(`step ${index}: "${id}" is a reserved id — rename the step`, path);
  }

  const step: Step = { id };

  /**
   * Une intention présente mais vide n'est pas une intention absente qu'on
   * aurait mal écrite : ignorée, elle ferait de l'étape une simple
   * vérification, et son geste disparaîtrait sans un mot. `do:` sans valeur
   * (null en YAML), `do: ""`, `per_platform: {}` ou une plateforme mal
   * orthographiée sont donc refusés, comme le fait le schéma.
   */
  if (value['do'] !== undefined) {
    if (!isIntent(value['do'])) {
      throw new ScenarioError(`step "${id}": "do" must be a non-empty string`, path);
    }
    step.do = value['do'];
  }
  if (value['per_platform'] !== undefined) {
    const perPlatform = value['per_platform'];
    if (!isRecord(perPlatform) || Object.keys(perPlatform).length === 0) {
      throw new ScenarioError(
        `step "${id}": "per_platform" must map at least one platform to an intent`,
        path,
      );
    }
    for (const [platform, intent] of Object.entries(perPlatform)) {
      if (!isPlatform(platform)) {
        throw new ScenarioError(
          `step "${id}": unknown platform "${platform}" in per_platform (web, mobile, ios, android)`,
          path,
        );
      }
      if (!isIntent(intent)) {
        throw new ScenarioError(
          `step "${id}": per_platform.${platform} must be a non-empty string`,
          path,
        );
      }
    }
    step.per_platform = perPlatform as NonNullable<Step['per_platform']>;
  }
  if (value['only'] !== undefined) step.only = platformList(value['only'], `step "${id}"`, 'only', path, 'non-empty');
  if (value['expect'] !== undefined) {
    const expect = value['expect'];
    // Une assertion vide n'affirme rien, et une liste vide non plus : la
    // compter comme une vérification laisserait passer une étape qui ne prouve
    // rien.
    const valid = Array.isArray(expect)
      ? expect.length > 0 && expect.every(isIntent)
      : isIntent(expect);
    if (!valid) {
      throw new ScenarioError(
        `step "${id}": "expect" must be a non-empty string or a non-empty list of them`,
        path,
      );
    }
    step.expect = expect as NonNullable<Step['expect']>;
  }
  // An expectation keys its assertion in the resolution, which refuses these
  // keys: the step could never be resolved.
  const reserved = expectationsOf(step).find((key) => RESERVED_KEYS.has(key));
  if (reserved !== undefined) throw reservedName(id, reserved, path);
  if (value['capture'] !== undefined) step.capture = captureMap(value['capture'], id, path);

  /**
   * Une étape agit, vérifie, ou les deux. Sans intention, elle ne fait que
   * vérifier l'écran laissé par la précédente — « la commande figure dans
   * l'historique » quand l'historique est déjà affiché. L'exiger obligeait à
   * inventer un geste, qui était ensuite joué et versionné comme s'il
   * prouvait quelque chose.
   *
   * Ni l'un ni l'autre, en revanche, n'est pas une étape : on refuse plutôt
   * que de laisser passer un bloc vide qui serait compté comme vert.
   */
  if (step.do === undefined && step.per_platform === undefined && !verifies(step)) {
    throw new ScenarioError(
      `step "${id}" has neither do nor per_platform, nor expect or capture — a step must act, verify, or both`,
      path,
    );
  }

  return step;
}

export function parseScenario(raw: string, path = '<inline>'): Scenario {
  assertNoBooleanKeys(raw, path);

  /**
   * What the YAML parser refuses is a refusal of the file like any other, and
   * is reported the same way, with the file: a key written twice in one map
   * (neither wins: the second `expect` would replace the first without a
   * word), a second document after `---`, a tab as indentation.
   */
  let doc: unknown;
  try {
    doc = parse(raw);
  } catch (error) {
    throw new ScenarioError((error instanceof Error ? error.message : String(error)).trimEnd(), path);
  }
  if (!isRecord(doc)) throw new ScenarioError('the document is empty or malformed', path);
  assertKnownKeys(doc, SCENARIO_KEYS, 'scenario', path);
  const given = doc['given'] === undefined ? undefined : givenBlock(doc['given'], path);

  const id = doc['id'];
  const title = doc['title'];
  const steps = doc['steps'];

  if (id === undefined) throw new ScenarioError('missing id', path);
  if (typeof id !== 'string') {
    throw new ScenarioError(`scenario: "id" must be a string — got ${shownInsteadOfText(id)}`, path);
  }
  if (title === undefined) throw new ScenarioError('missing title', path);
  if (typeof title !== 'string' || title === '') {
    throw new ScenarioError(`scenario: "title" must be a non-empty string — got ${shownInsteadOfText(title)}`, path);
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new ScenarioError('missing or empty steps', path);
  }

  const parsed = steps.map((step, index) => parseStep(step, index, path));

  const seen = new Set<string>();
  for (const step of parsed) {
    if (seen.has(step.id)) {
      throw new ScenarioError(
        `duplicate step id "${step.id}" — it is the anchor of the resolution cache`,
        path,
      );
    }
    seen.add(step.id);
  }

  const scenario: Scenario = { id, title, steps: parsed };
  if (doc['tags'] !== undefined) scenario.tags = stringList(doc['tags'], 'scenario', 'tags', path);
  if (doc['platforms'] !== undefined) {
    scenario.platforms = platformList(doc['platforms'], 'scenario', 'platforms', path, 'any');
  }
  if (given !== undefined) scenario.given = given;

  return scenario;
}

export async function loadScenario(path: string): Promise<Scenario> {
  return parseScenario(await readFile(path, 'utf8'), path);
}
