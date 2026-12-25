import { perceptible } from '../driver/prune.ts';
import type { ConsoleEntry, Locator, NetworkEntry, Observations, UINode } from '../driver/types.ts';
import type { CaptureSpec, Check, ExtractKind } from '../resolution/types.ts';
import { hasScheme, isDegenerateUrlValue, resolveAgainstBase } from '../resolution/url.ts';
import { ENV_NAME, LOCATOR_KEYS, TARGET_CHECK_KINDS, universalFragment } from '../resolution/validate.ts';
import { matchNodes, refuseRootMatch } from './match.ts';

export class InterpolationError extends Error {
  /** Les noms non résolus, préfixe `env.` compris. */
  readonly missing: string[];

  constructor(missing: string[]) {
    const captures = missing.filter((name) => !name.startsWith(ENV_PREFIX));
    const variables = missing
      .filter((name) => name.startsWith(ENV_PREFIX))
      .map((name) => name.slice(ENV_PREFIX.length));

    const parts: string[] = [];
    if (captures.length > 0) parts.push(`unknown capture(s): ${captures.join(', ')}`);
    if (variables.length > 0) {
      parts.push(`undefined environment variable(s): ${variables.join(', ')}`);
    }

    super(parts.join(' ; '));
    this.name = 'InterpolationError';
    this.missing = missing;
  }
}

const ENV_PREFIX = 'env.';
// The variable name is the validator's own (`ENV_NAME`): the env rule sees
// every variable this pattern reads.
const PLACEHOLDER = new RegExp(`\\{\\{(env\\.${ENV_NAME}|\\w+)\\}\\}`, 'g');

/**
 * Un template puise-t-il dans l'environnement ?
 *
 * Sert au masquage : ce qui vient de `env.` est un secret par hypothèse, et un
 * rapport de test finit dans les journaux d'une CI, c'est-à-dire à peu près
 * partout.
 */
export function usesEnv(template: string): boolean {
  // Même garde que `interpolate` : le schéma de sortie autorise une valeur
  // numérique (countAtLeast l'exige), donc ce qui arrive ici n'est pas
  // toujours une chaîne malgré le type.
  PLACEHOLDER.lastIndex = 0;
  for (const match of String(template).matchAll(PLACEHOLDER)) {
    if ((match[1] as string).startsWith(ENV_PREFIX)) return true;
  }
  return false;
}

/**
 * Les valeurs que les gabarits `{{env.NOM}}` d'un texte désignent.
 *
 * Connues avant le premier geste, elles sont masquées même sur un écran qui les
 * affiche avant l'étape qui les saisit. Une variable absente n'a rien à masquer.
 */
export function envValuesIn(text: string): string[] {
  const values: string[] = [];
  PLACEHOLDER.lastIndex = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    const name = match[1] as string;
    if (!name.startsWith(ENV_PREFIX)) continue;
    const value = process.env[name.slice(ENV_PREFIX.length)];
    if (value !== undefined) values.push(value);
  }
  return values;
}

/**
 * Les valeurs d'environnement que des textes désignent par leur nom.
 *
 * À masquer dès le premier écran : un compte déjà affiché au chargement partait
 * en clair, avant l'étape qui le saisit. Le nom s'écrit en capitales (voir la
 * consigne) avec un soulignement : `CI`, `API` ou `DEBUG` dans une intention sont
 * des mots, et `DEBUG=true` masquerait « true » sur tous les écrans. Saisie, une
 * telle variable reste enregistrée, et `{{env.CI}}` la désigne sans doute.
 */
export function namedEnvValues(texts: readonly string[]): string[] {
  const names = new Set(
    texts.flatMap((text) => text.match(/[A-Za-z0-9_]+/g) ?? []).filter((word) => /^_*[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(word)),
  );
  return [
    ...[...names].flatMap((name) => process.env[name] ?? []),
    ...texts.flatMap((text) => envValuesIn(text)),
  ];
}

/**
 * Substitue les captures et les variables d'environnement.
 *
 * `{{env.NOM}}` est résolu **à l'exécution**, jamais à l'écriture : le fichier
 * de résolution vit dans git, et un mot de passe recopié dedans y resterait
 * pour toujours. C'est ce qui rend un parcours de connexion écrivable — sans
 * quoi aucune application authentifiée n'est testable de bout en bout.
 *
 * Une variable absente lève, elle ne produit pas une chaîne vide : un champ
 * mot de passe rempli avec du vide échouerait six étapes plus loin, sur un
 * message qui ne dirait rien de la cause.
 */
export function interpolate(template: string, bag: Readonly<Record<string, string>>): string {
  const missing: string[] = [];
  // Une résolution vient d'un fichier ou d'un modèle : le schéma de sortie
  // autorise une valeur numérique (countAtLeast l'exige), donc ce qui arrive
  // ici n'est pas toujours une chaîne malgré le type. Planter sur .replace
  // transformerait une valeur légitime en TypeError cryptique.
  const out = String(template).replace(PLACEHOLDER, (_match, name: string) => {
    // Own entries only: a capture named `constructor` must not read
    // `Object.prototype.constructor` before it is captured.
    const value = name.startsWith(ENV_PREFIX)
      ? process.env[name.slice(ENV_PREFIX.length)]
      : Object.hasOwn(bag, name)
        ? bag[name]
        : undefined;
    if (value === undefined) {
      missing.push(name);
      return '';
    }
    return value;
  });
  if (missing.length > 0) throw new InterpolationError(missing);
  return out;
}

/**
 * Ce que rapports et modèle lisent à la place d'un secret.
 *
 * Pas `***` : une application affiche « Carte **** 4242 », et le masque ne se
 * distinguait plus du vrai texte. Recopié par le modèle, il ne pouvait donc pas
 * être refusé sans se tromper dans un sens ou dans l'autre.
 */
export const MASK = '[secret]';

/** Un texte réécrit, et d'où vient chaque unité dans le texte d'origine. */
interface View {
  text: string;
  starts: number[];
  ends: number[];
}

/** Une séquence UTF-8 complète à partir de `at`, ou un octet seul dans le jeu d'une ancienne page. */
function decodeSequence(bytes: readonly number[], at: number): { chars: string; length: number } {
  const lead = bytes[at] as number;
  const length = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc2 ? 2 : 0;
  if (length > 0 && at + length <= bytes.length) {
    try {
      const sequence = Uint8Array.from(bytes.slice(at, at + length));
      return { chars: new TextDecoder('utf-8', { fatal: true }).decode(sequence), length };
    } catch {
      // Séquence invalide : l'octet seul, ci-dessous.
    }
  }
  return { chars: new TextDecoder('windows-1252').decode(Uint8Array.of(lead)), length: 1 };
}

function emptyView(): View {
  return { text: '', starts: [], ends: [] };
}

function rawView(text: string): View {
  return {
    text,
    starts: Array.from({ length: text.length }, (_, index) => index),
    ends: Array.from({ length: text.length }, (_, index) => index + 1),
  };
}

function emit(out: View, chars: string, start: number, end: number): void {
  for (let unit = 0; unit < chars.length; unit += 1) {
    out.starts.push(start);
    out.ends.push(end);
  }
  out.text += chars;
}

/** Un tour de décodage d'URL. */
function percentDecoded(view: View): View {
  const { text, starts, ends } = view;
  const out = emptyView();
  for (let at = 0; at < text.length; ) {
    const bytes: number[] = [];
    let next = at;
    while (text[next] === '%' && /^[0-9a-fA-F]{2}$/.test(text.slice(next + 1, next + 3))) {
      bytes.push(Number.parseInt(text.slice(next + 1, next + 3), 16));
      next += 3;
    }
    if (bytes.length === 0) {
      emit(out, text[at] as string, starts[at] as number, ends[at] as number);
      at += 1;
      continue;
    }
    for (let index = 0; index < bytes.length; ) {
      const { chars, length } = decodeSequence(bytes, index);
      emit(out, chars, starts[at + index * 3] as number, ends[at + (index + length) * 3 - 1] as number);
      index += length;
    }
    at = next;
  }
  return out;
}

const JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

/** Les échappements d'une chaîne JSON : une cible part sérialisée, une adresse en porte. */
function jsonUnescaped(view: View): View {
  const { text, starts, ends } = view;
  const out = emptyView();
  for (let at = 0; at < text.length; ) {
    const escaped = text[at] === '\\' ? text[at + 1] : undefined;
    const known = escaped === undefined ? undefined : JSON_ESCAPES[escaped];
    if (known !== undefined) {
      emit(out, known, starts[at] as number, ends[at + 1] as number);
      at += 2;
    } else if (escaped === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(at + 2, at + 6))) {
      const char = String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 6), 16));
      emit(out, char, starts[at] as number, ends[at + 5] as number);
      at += 6;
    } else {
      emit(out, text[at] as string, starts[at] as number, ends[at] as number);
      at += 1;
    }
  }
  return out;
}

/** Les espaces réduits comme l'observation les réduit. */
function collapsed(view: View): View {
  const { text, starts, ends } = view;
  const out = emptyView();
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string;
    if (!/\s/.test(char)) emit(out, char, starts[at] as number, ends[at] as number);
    else if (at > 0 && !/\s/.test(text[at - 1] as string)) emit(out, ' ', starts[at] as number, ends[at] as number);
  }
  return out;
}

/** Au-delà, ce n'est plus une application qui encode. */
const MAX_ENCODINGS = 3;

/**
 * Le texte tel qu'il est, et tel qu'il se lit une fois décodé.
 *
 * Plusieurs lectures côte à côte, jamais une seule à force de réécritures : dans
 * « Remise 20% 4242 », le décodage lit `%20` et `% 42`, et une forme unique perdait
 * la valeur écrite en clair. Chaque lecture est cherchée pour elle-même, à coût
 * linéaire et borné. Une expression construite sur le secret faisait déborder la
 * pile à partir de quelques kilo-octets, et l'erreur recopiait le secret.
 */
function readings(text: string): View[] {
  const decoded = [rawView(text)];
  for (let round = 0; round < MAX_ENCODINGS && (decoded.at(-1) as View).text.includes('%'); round += 1) {
    decoded.push(percentDecoded(decoded.at(-1) as View));
  }
  const all = decoded.flatMap((view) => (view.text.includes('\\') ? [view, jsonUnescaped(view)] : [view]));
  return all.map(collapsed);
}

/**
 * Les écritures d'une valeur à chercher dans ces lectures.
 *
 * L'analyseur d'URL change `\\` en `/` et retire tabulations et retours, un
 * formulaire écrit l'espace `+`, et une valeur peut porter elle-même un `%xx`. Les
 * espaces ne sont retirés que des valeurs qui en ont : les retirer du texte collait
 * les mots voisins, et `test` sortait de « the exit code ».
 */
function writings(value: string): string[] {
  const written = collapsed(rawView(value)).text.trim();
  const forms = [
    written,
    written.replaceAll('\\', '/'),
    written.replaceAll(/\s/g, ''),
    value.trim().replaceAll(/\s/g, '+'),
    written.length === 0 ? '' : collapsed(rawView(value.trim().replaceAll(' ', '+'))).text,
    percentDecoded(rawView(written)).text,
  ];
  return [...new Set(forms)].filter((form) => form !== '');
}

/** Vrai quand `value`, encodée ou non, porte le masque. */
export function holdsMask(value: unknown): boolean {
  return readings(JSON.stringify(value) ?? '').some((view) => view.text.includes(MASK));
}

/**
 * Remplace par positions, pas par substitutions successives : deux secrets qui
 * se chevauchent ou s'emboîtent laissaient la fin de l'un en clair.
 *
 * `keep` protège des passages entiers : une occurrence entièrement à l'intérieur
 * reste telle quelle. Le masque en fait toujours partie : `secret` comme mot de
 * passe de test le remasquait à chaque passage.
 */
function maskSpans(text: string, secrets: Iterable<string>, keep: readonly string[]): string {
  const kept: [number, number][] = [];
  for (const passage of [...keep, MASK]) {
    if (passage === '') continue;
    for (let at = text.indexOf(passage); at >= 0; at = text.indexOf(passage, at + 1)) {
      kept.push([at, at + passage.length]);
    }
  }
  const spans: [number, number][] = [];
  const forms = [...secrets];
  for (const view of readings(text)) {
    for (const secret of forms) {
      // An empty needle is found at every position, forever: a set a caller
      // seeds by hand may hold one.
      if (secret === '') continue;
      for (let at = view.text.indexOf(secret); at >= 0; at = view.text.indexOf(secret, at + 1)) {
        spans.push([view.starts[at] as number, view.ends[at + secret.length - 1] as number]);
      }
    }
  }
  const visible = spans
    .filter(([start, end]) => !kept.some(([from, to]) => from <= start && end <= to))
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of visible) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let out = '';
  let from = 0;
  for (const [start, end] of merged) {
    out += text.slice(from, start) + MASK;
    from = end;
  }
  return out + text.slice(from);
}

/** Le texte d'un rapport, débarrassé des valeurs venues de l'environnement. */
export function redact(text: string, secrets: readonly string[]): string {
  return maskSpans(text, secrets.flatMap(writings), []);
}

/**
 * Le registre des secrets d'une exécution.
 *
 * Le masquage par vérification ne suffit pas, parce qu'un secret est un *flux*,
 * pas une valeur locale : `{{env.MOT_DE_PASSE}}` saisi à l'étape 1, ré-affiché
 * par l'application, capturé, puis comparé à l'étape 5 — à ce moment la
 * vérification ne voit qu'une capture ordinaire, sans marqueur d'origine. Une
 * URL de requête ou un message de console peuvent porter le même secret sans
 * qu'aucun `value` ne le déclare.
 *
 * On enregistre donc la valeur résolue **à sa source** (la saisie, l'assertion
 * qui puise dans l'environnement) une fois pour toute l'exécution, et on masque
 * par sous-chaîne toute sortie visible : raison d'échec, capture rapportée, URL
 * réseau, texte console. Le registre ne peut masquer que ce que QAI sait être
 * un secret — une valeur venue de l'environnement ; un jeton que l'application
 * expose de son propre chef, sans passer par `{{env.X}}`, reste hors de portée.
 */
export class SecretRegistry {
  readonly #values: Set<string>;
  readonly #authored: readonly string[];

  /**
   * `authored` : ce que l'auteur a écrit, rendu tel quel. Une attente qui nomme
   * une valeur doit revenir mot pour mot, c'est sa clé ; et ce texte est déjà
   * versionné en clair. La valeur reste masquée partout ailleurs, à l'écran
   * comme dans l'adresse.
   *
   * `known` : les valeurs déjà apprises par les parcours précédents de la même
   * commande. Un compte saisi par le parcours de connexion s'affiche dans le
   * suivant, qui ne nomme aucune variable.
   */
  constructor(authored: readonly string[] = [], known: Set<string> = new Set()) {
    this.#authored = authored;
    this.#values = known;
  }

  /**
   * Rend `false` quand la valeur est trop courte pour être masquée sans dégât.
   *
   * Le masquage par sous-chaîne a deux angles morts symétriques : une valeur
   * trop **transformée** par l'application n'est plus reconnue (« 1000 »
   * réaffiché « 1 000 »), et une valeur trop **courte** ne se distingue plus
   * du texte ordinaire — enregistrer « ab » effacerait ce fragment dans tout
   * le rapport. On refuse donc les valeurs de deux caractères ou moins, et on
   * le dit à l'appelant plutôt que de le taire : le silence laisserait croire
   * à une protection qui n'existe pas.
   */
  add(value: string): boolean {
    // Sans ses espaces : « a b » peut se lire « ab » dans une adresse.
    if (value.replaceAll(/\s/g, '').length <= 2) return false;
    for (const form of writings(value)) this.#values.add(form);
    return true;
  }

  addAll(values: Iterable<string>): void {
    for (const value of values) this.add(value);
  }

  redact(text: string): string {
    return this.#values.size === 0 ? text : maskSpans(text, this.#values, this.#authored);
  }

  get size(): number {
    return this.#values.size;
  }
}

/**
 * In UTF-16 units: the longest error message `redactError` redacts and shows.
 * A message is redacted whole, and redacting costs time and memory in
 * proportion to the text: a few megabytes take gigabytes, and the process
 * down with every journey's report. The bound a healer's error already has.
 */
const ERROR_READ = 256 * 1024;

/**
 * What a report drops when it renders a message: a terminal sequence, and the
 * controls the markdown formatter removes (every C0 control but the line
 * feed, DEL, C1, the bidirectional marks). Dropping them joins what they kept
 * apart, so `hunter2-\u0000s3cret` reads as the value once rendered.
 */
const ERROR_JOINERS =
  /\u001B\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * The message of an error raised outside a step (a launch, a state provider,
 * a command that ends on an exception), with the values `secrets` knows
 * masked. Always a string, never a throw.
 *
 * `message` is what the error carries, typed or not: an error class may set
 * it to the parsed body of a response, a list or an object. It is read as a
 * template literal reads it (`String`), and a value that cannot even be
 * converted gives a fixed sentence.
 *
 * With nothing to mask the text is returned as it is, whatever its length.
 * As soon as `secrets` knows one value, a message longer than the bound is not
 * shown at all, whether or not it holds that value, rather than cut first: a
 * secret cut in two would leave a prefix that no redaction recognises. A value
 * a control character splits is masked in the text without those characters,
 * the way the reports render it.
 */
export function redactError(thrown: unknown, secrets: SecretRegistry): string {
  let text: string;
  try {
    // Read here, under the guard: a `message` getter can throw, and quote in
    // its own error what it was building.
    const message = thrown instanceof Error ? thrown.message : thrown;
    text = typeof message === 'string' ? message : String(message);
  } catch {
    return 'an error whose message cannot be read';
  }
  if (secrets.size === 0) return text;
  if (text.length > ERROR_READ) {
    return `an error message of ${text.length} characters, too long to be redacted and shown`;
  }
  const once = secrets.redact(text);
  const joined = once.replace(ERROR_JOINERS, '');
  if (joined === once) return once;
  const twice = secrets.redact(joined);
  return twice === joined ? once : twice;
}

/**
 * Substitue les captures jusque dans les noms ciblés.
 *
 * Sans ça, « le panier contient {{article}} » ne serait pas exprimable : le nom
 * accessible d'une liste étiquetée vaut son `aria-label`, pas le texte de ses
 * items, donc la seule formulation correcte est de cibler l'item par son nom —
 * lequel n'est connu qu'à l'exécution.
 */
export function interpolateLocator(locator: Locator, bag: Readonly<Record<string, string>>): Locator {
  // Copied key by key, so an unknown key would vanish here and the locator
  // would match more than it says: it raises instead, like `matchNodes`.
  const extra = Object.keys(locator).find((key) => !LOCATOR_KEYS.includes(key));
  if (extra !== undefined) {
    throw new Error(`locator has an unknown key "${extra}" (a locator only takes ${LOCATOR_KEYS.join(', ')})`);
  }
  const out: Locator = {};
  if (locator.role !== undefined) out.role = locator.role;
  if (locator.nth !== undefined) out.nth = locator.nth;
  if (locator.name !== undefined) {
    const name = typeof locator.name === 'string' ? locator.name : locator.name.contains;
    const resolved = interpolate(name, bag);
    // Un nom vidé par une capture vide désignerait tout, ou les nœuds sans nom, et
    // `absent` passerait sans rien prouver. L'échec dit la cause. Un nom écrit vide
    // n'est pas concerné : il a son sens dans une résolution existante.
    if (name.trim() !== '' && resolved.trim() === '') {
      throw new Error(`the target name "${name}" is empty: the capture it uses read nothing`);
    }
    out.name = typeof locator.name === 'string' ? resolved : { contains: resolved };
  }
  if (locator.within !== undefined) out.within = interpolateLocator(locator.within, bag);
  return out;
}

/**
 * Lecture d'un nombre affiché, tolérante aux formats français et anglais.
 *
 * Quand les deux séparateurs sont présents, le dernier est le séparateur
 * décimal. Un point suivi de trois chiffres est traité comme séparateur de
 * milliers : c'est le pari juste sur des montants affichés, qui sont le cas
 * dominant dans une interface.
 */
export function toNumber(text: string): number | null {
  const cleaned = text.replace(/[^\d.,-]/g, '');
  if (cleaned === '') return null;

  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');

  let normalized: string;
  if (lastComma >= 0 && lastDot >= 0) {
    const decimal = lastComma > lastDot ? ',' : '.';
    const thousands = decimal === ',' ? '.' : ',';
    normalized = cleaned.split(thousands).join('').replace(decimal, '.');
  } else if (lastComma >= 0) {
    normalized = /,\d{1,2}$/.test(cleaned) ? cleaned.replace(',', '.') : cleaned.split(',').join('');
  } else if (lastDot >= 0) {
    normalized = /\.\d{1,2}$/.test(cleaned) ? cleaned : cleaned.split('.').join('');
  } else {
    normalized = cleaned;
  }

  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Un champ de saisie porte son contenu dans `value`, tout le reste dans `name`. */
export function textOf(node: UINode): string {
  return node.value !== undefined && node.value !== '' ? node.value : node.name;
}

export function extractValue(node: UINode, kind: ExtractKind): string | null {
  if (kind === 'text') return node.name;
  if (kind === 'value') return node.value ?? '';
  const parsed = toNumber(textOf(node));
  return parsed === null ? null : String(parsed);
}

/**
 * Une valeur lue sur un nœud qui porte un secret en dérive.
 *
 * `extract: number` retire zéros et séparateurs : le masque ne reconnaît plus le
 * résultat, et la capture partait en clair.
 */
export function learnDerived(secrets: SecretRegistry, node: UINode, read: string): void {
  const sources = [node.name, node.value ?? ''];
  if (sources.some((source) => secrets.redact(source) !== source)) secrets.add(read);
}

/** Ce qui se trouve entre les deux bornes, ou `null` si l'une manque. */
function between(text: string, after: string | undefined, before: string | undefined): string | null {
  let rest = text;
  if (after !== undefined) {
    const start = rest.indexOf(after);
    if (start === -1) return null;
    rest = rest.slice(start + after.length);
  }
  if (before !== undefined) {
    const end = rest.indexOf(before);
    if (end === -1) return null;
    rest = rest.slice(0, end);
  }
  const part = rest.trim();
  return part === '' ? null : part;
}

/** Le texte où une capture est lue, avant bornes et conversion. */
export function captureSource(node: UINode, spec: CaptureSpec): string {
  if (spec.extract === 'number') return textOf(node);
  return spec.extract === 'value' ? (node.value ?? '') : node.name;
}

/** Un tiret après une lettre est celui d'une référence (`CMD-1042`), pas un signe. */
const NUMBER_TOKEN = /(?<![\p{L}\p{N}])[-+]\d[\d.,'\s]*|\d[\d.,'\s]*/gu;

/** Les nombres d'un texte, dans leur écriture affichée. */
export function numberTokens(text: string): string[] {
  return text.match(NUMBER_TOKEN) ?? [];
}

/**
 * La valeur d'une capture, bornée quand la spécification le demande.
 *
 * Une borne absente rend `null` plutôt que le texte entier : lire toute la
 * phrase à la place de la référence ferait échouer une comparaison bien plus
 * loin, sur un message qui ne dirait rien de la cause. Après bornes, un nombre
 * est le premier du passage : `toNumber` sur « 129,00 € pour 3 articles »
 * soudait les chiffres en 129003, sans erreur.
 */
export function readCapture(node: UINode, spec: CaptureSpec): string | null {
  if (spec.after === undefined && spec.before === undefined) return extractValue(node, spec.extract);
  const part = between(captureSource(node, spec), spec.after, spec.before);
  if (part === null || spec.extract !== 'number') return part;
  const parsed = toNumber(numberTokens(part)[0] ?? '');
  return parsed === null ? null : String(parsed);
}

/**
 * A check that holds may still carry a warning: an `absent` that saw nothing,
 * but could not see everything (unobserved zones, without strict mode).
 */
export type CheckResult = { ok: true; warning?: string } | { ok: false; reason: string };

/**
 * The unobserved zones that count for a check on `target`: the anchors inside
 * the scope it searches, plus every zone of the screen as a whole (`global`,
 * `UISnapshot.unobserved`). The scope is each match of `within`, the container
 * included (its own zone is inside it); with no `within`, or a `within` that
 * matches nothing (the container may sit inside a zone), the whole tree.
 * Each entry is the driver's reason, one per zone.
 */
export function zonesInScope(root: UINode, target: Locator, global: readonly string[] = []): string[] {
  const containers = target.within === undefined ? [] : matchNodes(root, target.within);
  const scopes = containers.length === 0 ? [root] : containers;
  const seen = new Set<string>();
  const found: string[] = [];
  const visit = (node: UINode): void => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    if (node.unobserved !== undefined) found.push(node.unobserved);
    node.children.forEach(visit);
  };
  scopes.forEach(visit);
  return [...found, ...global];
}

/** At most this many distinct reasons are spelled out. */
const ZONES_SHOWN = 5;

/** The zones, each distinct reason once with its count. */
export function describeZones(zones: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const zone of zones) counts.set(zone, (counts.get(zone) ?? 0) + 1);
  const parts = [...counts].map(([zone, count]) => (count === 1 ? zone : `${zone} (×${count})`));
  const shown = parts.slice(0, ZONES_SHOWN).join('; ');
  return parts.length <= ZONES_SHOWN ? shown : `${shown}; and ${parts.length - ZONES_SHOWN} more`;
}

/** Why an `absent` that saw nothing proves nothing. */
export function unprovenAbsence(zones: readonly string[]): string {
  return `cannot prove absence: ${zones.length} unobserved zone(s): ${describeZones(zones)}`;
}

/**
 * The matches a count counts: those that show something (`perceptible`).
 *
 * A locator matches every node of the full tree, an empty one included: a
 * list left with one item and an empty placeholder held two list items, and
 * "at least two" stayed green on it. Generation judges a count on the tree
 * shown to the model, where an element that shows nothing is not: the rule
 * here is the one that tree is pruned by, plus the value and minus a name
 * made of invisible characters, so a count accepted on the pruned tree holds
 * on the full tree of the same screen.
 *
 * The anchor of an unobserved zone counts, and a tree carries that mark only
 * when the look asked for zones: a count must be judged on such a look
 * (`readsZones`), as generation does on every look.
 *
 * Only `countAtLeast` reads through this: the other checks read an element,
 * they do not count.
 */
export function counted(matched: readonly UINode[]): UINode[] {
  const seen = new Map<UINode, boolean>();
  return matched.filter((node) => perceptible(node, seen));
}

/**
 * Does the verdict of this check depend on the zones a look reports?
 *
 * `absent` proves nothing over one; `countAtLeast` counts the anchor of one.
 * A replay step holding either asks the driver for zones on each of its
 * looks. Every other check reads the same tree with or without them.
 */
export function readsZones(check: Check): boolean {
  return check.check === 'absent' || check.check === 'countAtLeast';
}

/** Why a match is left out of a count, for the reader of the failure. */
const SHOWS_NOTHING = 'no name, no value, no named content, or hidden; a group counts only by its content';

const STATE_LABEL = { checked: 'checked', disabled: 'disabled', selected: 'selected' } as const;

/**
 * Tout ce sur quoi une assertion peut porter, à un instant donné.
 *
 * Un objet plutôt que des paramètres : ce contexte s'élargira — le réseau et
 * la console observés pendant l'étape doivent pouvoir devenir assertables sans
 * changer la signature à chaque fois, ni obliger chaque appelant à réordonner
 * ses arguments.
 */
export interface CheckContext {
  root: UINode;
  /** URL sur le web, identifiant d'écran ou d'activité sur mobile. */
  location: string;
  bag: Readonly<Record<string, string>>;
  /** Ce que l'application a fait pendant l'étape. Vide si le driver ne sait pas observer. */
  observations?: Observations;
  /**
   * Le registre de l'exécution. Quand il est fourni, la raison d'échec est
   * masquée contre **tous** les secrets connus — pas seulement ceux que le
   * `value` de cette vérification déclare — ce qui rattrape un secret arrivé
   * par une capture ou une observation.
   */
  secrets?: SecretRegistry;
  /**
   * La base de l'exécution, contre laquelle se résout un `urlEquals` relatif.
   * Absente — sur mobile, ou pour un harnais qui ne la donne pas — la
   * comparaison reste brute.
   */
  baseUrl?: string;
  /**
   * The zones of the screen as a whole (`UISnapshot.unobserved`); the zones
   * anchored in the tree are read from `root`.
   */
  unobserved?: readonly string[];
  /**
   * An `absent` that sees nothing but has unobserved zones in its scope fails
   * (`cannot prove absence: …`). Without it, it passes with that warning.
   */
  strict?: boolean;
}

/** Une requête est en échec si elle n'a pas abouti, ou si le serveur a refusé. */
export function isFailed(entry: NetworkEntry): boolean {
  return entry.status === null || entry.status >= 400;
}

function allowed(kind: string, text: string, patterns: readonly string[] | undefined): boolean {
  // A fragment every entry holds would tolerate everything. The loader
  // refuses it; ignored here for a resolution built in code.
  return patterns?.some((pattern) => !universalFragment(kind, pattern) && text.includes(pattern)) === true;
}

/**
 * Les valeurs venues de l'environnement, résolues, pour le filet de sécurité.
 *
 * `countAtLeast` porte un nombre et `stateIs` un littéral : seule une valeur
 * de type chaîne peut contenir un gabarit, d'où le test de type plutôt qu'une
 * confiance dans la déclaration.
 */
export function envSecrets(check: Check, bag: Readonly<Record<string, string>>): string[] {
  const template: unknown = (check as { value?: unknown }).value;
  if (typeof template !== 'string' || !usesEnv(template)) return [];
  try {
    // La variable seule aussi : « Bearer {{env.X}} » ne s'affiche pas toujours
    // avec son préfixe.
    return [interpolate(template, bag), ...envValuesIn(template)];
  } catch {
    // Une variable absente n'a aucune valeur à masquer. L'échec est signalé
    // ailleurs, par le nom de la variable — qui n'est pas le secret.
    return [];
  }
}

/**
 * Masque, à l'unique sortie, ce qu'une branche aurait laissé passer.
 *
 * Chaque vérification calcule déjà son propre `shown`, mais ce masquage est à
 * refaire à la main dans chaque nouvelle branche — et `numberEquals` l'avait
 * oublié dans ses deux messages, ce qui recopiait un secret en clair dans un
 * rapport, donc dans les journaux d'une CI. Corriger la branche ne corrige que
 * cette branche ; le filet, lui, retire la classe entière du bug : une
 * vérification future qui oublie `shown` ne peut plus rien divulguer.
 */
export function evaluateCheck(check: Check, context: CheckContext): CheckResult {
  // Ce que cette vérification puise elle-même dans l'environnement rejoint le
  // registre : une assertion sur `{{env.X}}` enseigne le secret aux étapes
  // suivantes, qui pourraient sinon le laisser fuir par une capture.
  const own = envSecrets(check, context.bag);
  context.secrets?.addAll(own);

  let result = evaluate(check, context);
  // A positive check does not look into zones (a count only counts their
  // anchors), but the reader of its failure should know where the target may be.
  if (!result.ok && check.check !== 'absent' && 'target' in check) {
    const zones = zonesInScope(context.root, interpolateLocator(check.target, context.bag), context.unobserved);
    if (zones.length > 0) {
      result = { ok: false, reason: `${result.reason}; the target may be inside an unobserved zone: ${describeZones(zones)}` };
    }
  }
  if (result.ok) {
    if (result.warning === undefined) return result;
    const warning =
      context.secrets !== undefined ? context.secrets.redact(result.warning) : own.length === 0 ? result.warning : redact(result.warning, own);
    return { ok: true, warning };
  }

  // Le registre, quand il existe, masque contre tous les secrets connus — pas
  // seulement `own` — ce qui rattrape la fuite par capture ou par observation.
  if (context.secrets !== undefined) return { ok: false, reason: context.secrets.redact(result.reason) };
  return own.length === 0 ? result : { ok: false, reason: redact(result.reason, own) };
}

function evaluate(check: Check, context: CheckContext): CheckResult {
  const { root, bag } = context;

  /**
   * Les vérifications d'URL passent avant toute recherche dans l'arbre : une
   * URL n'est pas un nœud, elle n'a donc pas de cible à résoudre.
   *
   * La comparaison est brute, sans normalisation. Une barre finale, un
   * paramètre de requête ou un fragment font partie de ce qui est affirmé —
   * les effacer ferait passer une redirection vers « /connexion?next=/admin »
   * pour une redirection vers « /connexion », alors que la différence est
   * précisément ce qu'un parcours de droits d'accès cherche à prouver.
   *
   * Seule la base est résolue, pas la comparaison assouplie : un `urlEquals`
   * relatif devient l'adresse complète sous la base de l'exécution, puis est
   * comparé strictement. C'est ce qui le rend rejouable sur un autre port sans
   * rien céder sur ce qu'il affirme. `urlContains`, lui, reste une sous-chaîne
   * brute : un fragment n'a pas de base.
   */
  if (check.check === 'urlContains' || check.check === 'urlEquals') {
    const interpolated = interpolate(check.value, bag);
    const observed = context.location;
    if (check.check === 'urlContains') {
      // Toute adresse contient la chaîne vide : une capture revenue vide au
      // rejeu ferait de cette vérification un vert inconditionnel.
      if (interpolated.trim() === '') {
        return { ok: false, reason: 'urlContains value is empty: every URL contains it, so it proves nothing' };
      }
      const shown = usesEnv(check.value) ? MASK : interpolated;
      return observed.includes(interpolated)
        ? { ok: true }
        : { ok: false, reason: `"${shown}" not found in URL "${observed}"` };
    }
    const expected = resolveAgainstBase(interpolated, context.baseUrl);
    if (observed === expected) return { ok: true };
    const shown = usesEnv(check.value) ? MASK : expected;
    // Une valeur relative sans base, ou vide, ne peut jamais passer : le dire
    // évite de chercher la régression dans l'application.
    const unresolved = isDegenerateUrlValue(interpolated)
      ? ' (empty value, or surrounding blanks: not resolved against the base)'
      : context.baseUrl === undefined && !hasScheme(interpolated)
        ? ' (relative value, but no base URL is known to resolve it)'
        : '';
    return { ok: false, reason: `expected URL "${shown}", observed "${observed}"${unresolved}` };
  }

  /**
   * Les garde-fous d'observation passent aussi avant l'arbre : ils ne parlent
   * pas d'un élément mais de ce que l'application a fait pour l'afficher.
   */
  if (check.check === 'noFailedRequests') {
    const failed = (context.observations?.network ?? [])
      .filter(isFailed)
      .filter((entry) => !allowed(check.check, entry.url, check.allow));
    if (failed.length === 0) return { ok: true };
    const first = failed[0] as NetworkEntry;
    return {
      ok: false,
      reason: `${failed.length} failed request(s), including ${first.method} ${first.url} → ${first.status ?? 'network failure'}`,
    };
  }

  if (check.check === 'noConsoleErrors') {
    const errors = (context.observations?.console ?? [])
      .filter((entry) => entry.level === 'error')
      .filter((entry) => !allowed(check.check, entry.text, check.allow));
    if (errors.length === 0) return { ok: true };
    return {
      ok: false,
      reason: `${errors.length} console error(s), including "${(errors[0] as ConsoleEntry).text}"`,
    };
  }

  // A check this engine does not know can only fail: evaluated loosely, it
  // would reach the numeric comparison below, and could pass.
  if (!TARGET_CHECK_KINDS.has((check as { check: unknown }).check as string)) {
    return { ok: false, reason: `unknown check "${String((check as { check: unknown }).check)}": regenerate with "qai resolve"` };
  }

  const target = interpolateLocator(check.target, bag);
  const matched = matchNodes(root, target);
  refuseRootMatch(root, matched, target, check.check === 'visible' || check.check === 'absent' || check.check === 'countAtLeast');

  if (check.check === 'absent') {
    const visible = matched.filter((node) => node.state.visible);
    if (visible.length > 0) return { ok: false, reason: `${visible.length} element(s) still present` };
    // Nothing seen proves nothing where something is not seen.
    const zones = zonesInScope(root, target, context.unobserved);
    if (zones.length === 0) return { ok: true };
    const unproven = unprovenAbsence(zones);
    return context.strict === true ? { ok: false, reason: unproven } : { ok: true, warning: unproven };
  }

  if (check.check === 'countAtLeast') {
    const shown = counted(matched);
    if (shown.length >= check.value) return { ok: true };
    const silent = matched.length - shown.length;
    return {
      ok: false,
      reason:
        `expected at least ${check.value}, observed ${shown.length}` +
        (silent > 0 ? `; ${silent} more match but show nothing (${SHOWS_NOTHING})` : ''),
    };
  }

  if (matched.length === 0) return { ok: false, reason: 'no element matches the target' };

  if (check.check === 'visible') {
    return matched.some((node) => node.state.visible)
      ? { ok: true }
      : { ok: false, reason: 'element present but not visible' };
  }

  if (check.check === 'stateIs') {
    const node = matched[0] as UINode;
    return node.state[check.value] === true
      ? { ok: true }
      : { ok: false, reason: `element is not ${STATE_LABEL[check.value]}` };
  }

  const expected = interpolate(check.value, bag);
  // Ce qui vient de l'environnement est un secret par hypothèse, et un rapport
  // d'échec finit dans les journaux d'une CI.
  const secret = usesEnv(check.value);
  const shown = secret ? MASK : expected;

  if (check.check === 'textContains') {
    // Même garde que pour urlContains : tout texte contient la chaîne vide, et
    // une capture revenue vide au rejeu ferait de « contient {{x}} » un vert
    // inconditionnel.
    if (expected.trim() === '') {
      return { ok: false, reason: 'textContains value is empty: every text contains it, so it proves nothing' };
    }
    return matched.some((node) => textOf(node).includes(expected))
      ? { ok: true }
      : { ok: false, reason: `"${shown}" not found in "${textOf(matched[0] as UINode)}"` };
  }

  const observed = textOf(matched[0] as UINode);

  if (check.check === 'textEquals') {
    return observed === expected
      ? { ok: true }
      : { ok: false, reason: `expected "${shown}", observed "${observed}"` };
  }

  const left = toNumber(observed);
  const right = toNumber(expected);
  // La conversion réécrit le texte : « 00738291 » devient 738291, que le masque
  // ne reconnaît plus. Le masque se décide donc sur le texte lu.
  const masked = (text: string): boolean => context.secrets !== undefined && context.secrets.redact(text) !== text;
  const read = masked(observed) ? MASK : left;
  if (left === null || right === null) {
    return { ok: false, reason: `non-numeric value: "${observed}" vs "${shown}"` };
  }
  // `right` est la valeur attendue reconvertie : la masquer aussi, sans quoi un
  // secret qui se trouve être numérique — un code, un matricule — ressortirait
  // par le message d'inégalité au lieu du message de format.
  return left === right
    ? { ok: true }
    : { ok: false, reason: `expected ${secret || masked(expected) ? MASK : right}, observed ${read}` };
}
