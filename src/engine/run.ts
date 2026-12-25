import type {
  Action,
  ConsoleEntry,
  Driver,
  NetworkEntry,
  Observations,
  Platform,
  ResolvedTarget,
  ResolveOutcome,
  UINode,
  UISnapshot,
} from '../driver/types.ts';
import type { Check, Resolution } from '../resolution/types.ts';
import { isObservationCheck, targetOf, valueOf, withTarget, withValue } from '../resolution/types.ts';
import { checkBaseFor } from '../resolution/url.ts';
import type { Scenario } from '../scenario/types.ts';
import { appliesTo, authoredTexts, expectationsOf, intentFor } from '../scenario/types.ts';
import { ACTION_KINDS, ownEntry, scenarioEnvIssues, universalFragment } from '../resolution/validate.ts';
import { assertValidResolution, ResolutionError } from '../resolution/load.ts';
import {
  evaluateCheck,
  captureSource,
  readCapture,
  interpolate,
  isFailed,
  InterpolationError,
  interpolateLocator,
  MASK,
  SecretRegistry,
  usesEnv,
  envValuesIn,
  learnDerived,
  namedEnvValues,
  readsZones,
} from './assert.ts';
import { actionsIssue, formatIssue, platformIssue } from './consistency.ts';
import { resolveUpload } from './files.ts';
import { matchOne, refuseRootMatch } from './match.ts';
import { suggestNearest } from './nearest.ts';

export interface AssertionFailure {
  assertion: string;
  reason: string;
}

export type StepStatus = 'passed' | 'healed' | 'failed' | 'skipped';

/**
 * Une réparation appliquée, sous une forme réinjectable dans le fichier de
 * résolution. Sans ça, la réparation ne serait qu'une ligne de rapport : le
 * diff relu en revue — l'argument de confiance du produit — n'existerait pas.
 */
export interface AppliedHeal {
  stepId: string;
  actionIndex: number;
  target: ResolvedTarget;
  note: string;
  /** Le ciblage sémantique a échoué ; seul le repli technique a fonctionné. */
  degraded: boolean;
}

export interface StepReport {
  stepId: string;
  intent: string;
  status: StepStatus;
  failures: AssertionFailure[];
  error?: string;
  healNotes?: string[];
  /** N'empêche pas le succès, mais doit remonter au client. */
  warnings?: string[];
  /** Identifiant rendu par `captureArtifact`, pour l'échec de cette étape. */
  screenshot?: string;
  /**
   * Requêtes en échec et erreurs console de l'étape.
   *
   * Attachées **uniquement quand l'étape échoue ou qu'un garde-fou se
   * déclenche** : le rapport d'une suite de cinquante parcours deviendrait
   * sinon illisible, et le diagnostic n'a d'intérêt que là où quelque chose a
   * cassé.
   */
  network?: NetworkEntry[];
  consoleErrors?: string[];
  durationMs: number;
}

/** Ce qu'un garde-fou fait de ce qu'il voit. `off` par défaut. */
export type WatchdogLevel = 'off' | 'warn' | 'fail';

/**
 * Garde-fous de suite : ce qu'aucune assertion ne déclare mais que personne
 * n'accepte vraiment.
 *
 * Le défaut est `off` sur les deux, et ce n'est pas de la timidité : les
 * poser d'emblée en `fail` ferait échouer des suites entières le jour de la
 * mise à jour, sur des erreurs préexistantes. La montée se fait en deux temps,
 * `warn` puis `fail`, une fois le bruit connu inscrit dans `allow`.
 */
export interface Watchdogs {
  consoleErrors?: WatchdogLevel;
  requestFailures?: WatchdogLevel;
  /**
   * Fragments tolérés, **partagés par les deux sentinelles**.
   *
   * Un fragment est cherché dans l'URL pour `requestFailures` et dans le texte
   * pour `consoleErrors` : une seule liste couvre donc les deux, et un
   * fragment écrit pour l'une taira aussi l'autre s'il s'y retrouve. C'est
   * voulu — le même tiers bruyant produit d'ordinaire les deux bruits — mais
   * il faut le savoir pour ne pas élargir la liste plus qu'on ne croit.
   *
   * A fragment every entry holds is ignored: a blank one for both watchdogs,
   * a piece of the scheme (`/`, `http`, `https://`…) for the requests. It
   * would tolerate everything under a level that still reads `fail`.
   */
  allow?: string[];
}

/** Trois états, pas deux : « réparé » n'est pas un succès silencieux. */
export type ScenarioStatus = 'passed' | 'healed' | 'failed';

export interface ScenarioReport {
  scenarioId: string;
  title: string;
  platform: Platform;
  status: ScenarioStatus;
  steps: StepReport[];
  captures: Record<string, string>;
  heals: AppliedHeal[];
  healCount: number;
  startedAt: string;
  durationMs: number;
}

export interface HealRequest {
  stepId: string;
  actionIndex: number;
  intent: string;
  target: ResolvedTarget;
  outcome: Extract<ResolveOutcome, { found: false }>;
  snapshot: UISnapshot;
  /**
   * Masque les secrets connus de l'exécution. `snapshot` n'est pas masqué : un
   * réparateur en a besoin tel quel pour agir, mais tout ce qu'il envoie à un
   * tiers doit passer par ici.
   */
  redact: (text: string) => string;
}

export type HealResult =
  | { healed: true; target: ResolvedTarget; note: string; degraded?: boolean }
  | { healed: false; reason: string };

/**
 * Point d'entrée de l'étage 2. Le moteur ne l'appelle que sur un échec de
 * *résolution de cible* — jamais sur une assertion fausse. Cette restriction
 * est structurelle et non configurable : un réparateur autorisé à retoucher les
 * assertions apprendrait à faire passer les régressions.
 *
 * A repair that cannot be made is `{ healed: false, reason }`. A healer that
 * rejects instead, or resolves to something that is not a result, does not
 * reject `runScenario`: the step that needed the repair fails with the
 * error's message, and the journey keeps its report.
 */
export interface Healer {
  heal(request: HealRequest): Promise<HealResult>;
}

export interface RunInput {
  scenario: Scenario;
  resolution: Resolution;
  driver: Driver;
  /** Les secrets déjà appris par les parcours précédents de la commande. */
  knownSecrets?: Set<string>;
  healer?: Healer;
  /** Au-delà, on s'arrête : une dérive massive n'est pas un test périmé. */
  healBudget?: number;
  /**
   * Fenêtre pendant laquelle une assertion encore fausse est réévaluée.
   *
   * Le repos réseau ne signe pas la fin du rendu : une scène 3D, une animation
   * d'entrée ou un module chargé à la demande arrivent après. Sans cette
   * fenêtre, une application de ce type ne peut affirmer aucun écran.
   *
   * It does not bound the confirmation of a negative check: the confirming
   * settle gets what is left of 5 s since the step's settle began, or half of
   * what is left of this window up to 1 s, whichever is longer, and runs even
   * at 0.
   */
  assertTimeoutMs?: number;
  /**
   * How long a cached target that is missing or hidden is looked for again,
   * after the settle that follows the first miss, before suggesting, healing
   * or failing (2000 ms by default). Only the failure path pays it. Never
   * applied to an ambiguous target.
   */
  resolveTimeoutMs?: number;
  /**
   * Range une capture d'écran et rend son identifiant.
   *
   * Le moteur n'écrit pas sur disque : il rend les octets, l'appelant décide
   * où ils vont. Une capture n'est prise qu'à l'échec — 300 Kio par étape
   * rendraient une suite de cinquante parcours ingérable.
   */
  captureArtifact?: (name: string, bytes: Uint8Array) => Promise<string>;
  /**
   * Dossier de référence des chemins relatifs — celui du fichier scénario.
   *
   * Seul `upload` s'en sert aujourd'hui. Les chemins restent relatifs dans le
   * fichier de résolution, qui est versionné : les absolutiser à l'écriture
   * produirait un cache qui ne rejoue que sur la machine qui l'a écrit.
   */
  baseDir?: string;
  /** Garde-fous réseau et console. Tout à `off` par défaut. */
  watchdogs?: Watchdogs;
  /**
   * Racine de l'application, celle passée au lancement du driver.
   *
   * Un `urlEquals` relatif s'y résout : sans elle, il est comparé tel quel et
   * ne peut pas passer. La résolution ne porte pas l'hôte, justement pour
   * rejouer ailleurs que sur la machine qui l'a écrite.
   */
  baseUrl?: string;
  /**
   * Strict mode (`--strict`, or `strict` in qai.config.json): an `absent`
   * check that sees nothing but has unobserved zones in its scope fails with
   * `cannot prove absence: …` and is looked at again until the assertion
   * window closes. Without it, the check passes and the step carries that
   * text as a warning. Drivers that report no zones are unaffected.
   */
  strict?: boolean;
}

/**
 * Partagé avec la génération, qui refuse au modèle ce que le rejeu refuserait.
 *
 * An allowlist: a gesture kind this engine does not know is unsupported, never
 * handed to a driver that might ignore it in silence.
 */
export function supports(driver: Driver, action: Action): boolean {
  if (!ACTION_KINDS.has(action.kind)) return false;
  switch (action.kind) {
    case 'hover':
      return driver.capabilities.hover;
    case 'swipe':
      return driver.capabilities.swipe;
    case 'navigate':
      return driver.capabilities.navigateByUrl;
    // Absent vaut non : un pilote antérieur à `expectDialog` ne déclare rien, et
    // le laisser passer rendrait vert un « supprimer puis confirmer » où rien
    // n'a été supprimé.
    case 'expectDialog':
      return driver.capabilities.dialogs === true;
    default:
      return true;
  }
}

/**
 * Default for `RunInput.resolveTimeoutMs`.
 *
 * The settle before it already waits for the requests the previous gesture
 * started: what is left is what no request announces — a timer, a transition,
 * an animation, a long render. Two seconds cover the usual durations of those
 * with room to spare, while a target that is really gone (a regression, a
 * stale cache) delays its failure or its heal by two seconds only.
 */
const RESOLVE_TIMEOUT_MS = 2000;

/** Interval between two lookups of a missing target. */
const RESOLVE_POLL_MS = 100;

/**
 * How long a negative verdict that holds must keep holding before the step
 * closes: the engine waits this long, settles again (the confirming settle),
 * and looks at the negative checks again.
 *
 * A negative check (`absent`, `noFailedRequests`, `noConsoleErrors`) is true
 * on a screen where the application has not reacted yet: one passing
 * observation proves nothing. 500 ms is the quiet period `networkidle`
 * requires. The interval itself proves no calm; the confirming settle that
 * follows waits again for what the page started.
 */
const STABILITY_MS = 500;

/**
 * The bound of a settle called without one: the web driver's default, and
 * what 0.6.0 waited at most after every gesture. The confirming settle is
 * given what is left of it since the step's own settle began: a request the
 * gesture or a timer started is awaited as long as the step's settle would
 * have awaited it.
 */
const SETTLE_BOUND_MS = 5000;

/**
 * Beyond `SETTLE_BOUND_MS`, the most the confirming settle takes from the
 * assertion window: half of what is left of it, and at most this. On a page
 * that never reaches network idle the confirming settle runs to its bound, so
 * this, with `STABILITY_MS`, is what a passing step with a negative check
 * costs there over 0.6.0; the other half of the window stays for
 * re-evaluating a negative check that fails on the confirming look, as 0.6.0
 * re-evaluated one that failed on its only look.
 */
const CONFIRM_MAX_MS = 1000;

/**
 * Checks whose truth can come from the application not having reacted yet:
 * nothing shown, nothing failed, nothing logged.
 *
 * A positive check (an element, a text, a URL) cannot pass on a screen the
 * gesture did not change unless it was already true before. Generation
 * questions such a check and may keep it as a deliberate invariant ("stays on
 * the login page"): replay does not know which checks those are, and judges
 * them as positives, on their first passing look.
 */
function isNegativeCheck(check: Check): boolean {
  return check.check === 'absent' || isObservationCheck(check);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Agir sur un élément désactivé n'a pas de sens ; le survol et le défilement, si. */
const NEEDS_ENABLED = new Set(['click', 'fill', 'select']);

/**
 * Le seul geste qui vise légitimement un élément invisible.
 *
 * Un `input[type=file]` est presque toujours masqué derrière un bouton stylé —
 * c'est le rendu par défaut de toutes les bibliothèques de composants. Le
 * dépôt de fichier ne passe pas par un clic : il écrit directement dans le
 * champ, ce que le navigateur autorise sur un élément masqué. Exiger la
 * visibilité ici rendrait `upload` inutilisable partout où il sert.
 */
const ALLOWS_INVISIBLE = new Set(['upload']);

function describeTarget(target: ResolvedTarget): string {
  const { name, role } = target.primary;
  if (typeof name === 'string') return name;
  if (name !== undefined) return name.contains;
  return role ?? 'the target';
}

function describeOutcome(outcome: Extract<ResolveOutcome, { found: false }>): string {
  if (outcome.reason === 'ambiguous') {
    return `ambiguous target: ${outcome.matches} elements match, the cache must be regenerated`;
  }
  if (outcome.reason === 'not-visible') return 'target found but not visible';
  return 'target not found';
}

/**
 * What a repair came to, as the engine reads it. `errored` tells a repair an
 * error got in the way of (the healer rejected, or resolved to something that
 * is not a result) from one the healer answered with "nothing found". It
 * never leaves this file and is never read from a healer's result: a wrapper
 * around a healer cannot drop it.
 */
type Repair =
  | { healed: true; target: ResolvedTarget; note: string; degraded: boolean }
  | { healed: false; reason: string; errored: boolean };

/** In code points. A gateway answers an outage with a whole HTML page. */
const REPAIR_ERROR_LENGTH = 300;

/**
 * In UTF-16 units. A message is redacted whole before it is cut, and
 * redacting costs time and memory in proportion to the text: several
 * megabytes of it took the process down, and every journey's report with it.
 * Past this size the message is not shown at all, rather than cut first.
 */
const REPAIR_ERROR_READ = 256 * 1024;

function isBlank(text: string): boolean {
  return text.replace(/[\s\p{Cc}]+/gu, '') === '';
}

/**
 * The message a thrown value carries, '' when it carries none. May throw.
 *
 * Not every error is an `Error` of this realm: an SDK may throw an object of
 * its own, or a string. An object without a `message` speaks through its own
 * `toString`, when it has one that says more than `[object Object]`.
 */
function messageOf(thrown: unknown): string {
  if (typeof thrown === 'string') return thrown;
  if (thrown === undefined || thrown === null) return '';
  if (typeof thrown !== 'object') return String(thrown);
  if ('message' in thrown) {
    const message: unknown = thrown.message;
    return typeof message === 'string' ? message : message === undefined || message === null ? '' : String(message);
  }
  const written = String(thrown);
  return /^\[object [^\]]*\]$/.test(written) ? '' : written;
}

/** How many of the errors an `AggregateError` holds are looked at for a message. */
const INNER_ERRORS_READ = 8;

/**
 * What a thrown value says of itself: its message, and when that is empty,
 * what it still carries. Node rejects a refused connection to a host that has
 * two addresses with an `AggregateError` whose message is empty: its `code`
 * and the errors it holds are all there is to read. May throw.
 */
function describeThrown(thrown: unknown): string {
  const message = messageOf(thrown);
  if (!isBlank(message) || typeof thrown !== 'object' || thrown === null) return message;

  const record = thrown as Record<string, unknown>;
  const name = record['name'];
  const code = record['code'];
  const errors = record['errors'];
  const kind = typeof name === 'string' && name !== 'Error' && !isBlank(name) ? name : '';
  const coded =
    (typeof code === 'string' && !isBlank(code)) || (typeof code === 'number' && Number.isFinite(code)) ? String(code) : '';
  const identity = kind !== '' && coded !== '' ? `${kind} (${coded})` : `${kind}${coded}`;

  let inner = '';
  for (const held of [...(Array.isArray(errors) ? errors.slice(0, INNER_ERRORS_READ) : []), record['cause']]) {
    inner = messageOf(held);
    if (!isBlank(inner)) break;
    inner = '';
  }
  return identity !== '' && inner !== '' ? `${identity}: ${inner}` : `${identity}${inner}`;
}

/**
 * What was thrown, fit for a step's error: redacted, on one line, bounded,
 * never empty. `subject` names what failed, in the wording that stands for a
 * message that cannot be shown. Never throws.
 *
 * Redacted BEFORE it is cut: a secret cut in two would leave a prefix that no
 * later redaction recognises. And once more on the line, since removing the
 * control characters can join what they kept apart.
 */
function thrownLine(error: unknown, secrets: SecretRegistry, subject: string): string {
  let line = '';
  try {
    const text = describeThrown(error);
    if (text.length > REPAIR_ERROR_READ) {
      return `${subject} failed with a message of ${text.length} characters, too long to be redacted and shown`;
    }
    line = secrets.redact(secrets.redact(text).replace(/[\s\p{Cc}]+/gu, ' ').trim());
  } catch {
    // A message that cannot be read or converted: the fixed wording below.
  }
  if (line === '') return `${subject} failed without a readable message`;

  let end = 0;
  for (let points = 0; end < line.length && points < REPAIR_ERROR_LENGTH; points += 1) {
    end += (line.codePointAt(end) as number) > 0xffff ? 2 : 1;
  }
  // Never inside a mask: "[secr…" no longer says a secret stood there, and
  // the report would mask "[secret" again when a value is the word "secret".
  for (let at = Math.max(0, end - MASK.length + 1); at < end && end < line.length; at += 1) {
    if (line.startsWith(MASK, at)) {
      end = at + MASK.length;
      break;
    }
  }
  return end < line.length ? `${line.slice(0, end)}…` : line;
}

/** What a healer threw, fit for a step's error. */
function repairError(error: unknown, secrets: SecretRegistry): string {
  return thrownLine(error, secrets, 'the healer');
}

/**
 * Asks the healer, and never rejects.
 *
 * A healer calls a model provider, and may be written by a third party. When
 * it rejects (provider down, spend cap reached, timeout, a bug), the repair
 * failed, not the run: letting the error through rejected `runScenario`, the
 * steps already played and the repairs already made were lost with the
 * journey's report, and the suite was left with the error alone.
 *
 * The type promises a result, a healer written in plain JavaScript does not.
 * Whatever is not a usable result is a repair that failed on an error, never
 * one that held. The fields are read here, once, inside the protection: a
 * getter that throws is a healer that throws.
 */
async function repair(healer: Healer, request: HealRequest, secrets: SecretRegistry): Promise<Repair> {
  let unusable: string;
  try {
    const result: unknown = await healer.heal(request);
    if (typeof result !== 'object' || result === null) {
      unusable = 'the healer returned no result';
    } else {
      const record = result as Record<string, unknown>;
      const healed = record['healed'];
      if (healed === true) {
        const target = record['target'];
        const note = record['note'];
        if (typeof target === 'object' && target !== null && !Array.isArray(target) && typeof note === 'string') {
          return { healed: true, target: target as ResolvedTarget, note, degraded: record['degraded'] === true };
        }
        unusable = 'the healer returned a repair without a target object and a note string';
      } else if (healed === false) {
        const reason = record['reason'];
        if (typeof reason === 'string') return { healed: false, reason, errored: false };
        unusable = 'the healer returned a failed repair whose reason is not a string';
      } else {
        unusable = 'the healer returned a result that says neither healed nor not healed';
      }
    }
  } catch (error) {
    return { healed: false, reason: repairError(error, secrets), errored: true };
  }
  return { healed: false, reason: unusable, errored: true };
}

type ActionsOutcome =
  | { ok: true; heals: AppliedHeal[]; warnings: string[] }
  | { ok: false; error: string };

interface ActionsContext {
  driver: Driver;
  baseDir: string;
  healer: Healer | undefined;
  healBudget: number;
  healCount: number;
  stepId: string;
  intent: string;
  bag: Readonly<Record<string, string>>;
  /** Le registre de secrets de l'exécution, partagé par toutes les étapes. */
  secrets: SecretRegistry;
  resolveTimeoutMs: number;
}

async function performActions(actions: Action[], context: ActionsContext): Promise<ActionsOutcome> {
  const { driver, healer, secrets } = context;
  const heals: AppliedHeal[] = [];
  const warnings: string[] = [];

  for (const [index, original] of actions.entries()) {
    if (!supports(driver, original)) {
      return { ok: false, error: `action "${original.kind}" not supported on ${driver.platform}` };
    }

    let action = original;
    const target = targetOf(action);

    if (target !== null) {
      let outcome = await driver.resolve(target);

      if (!outcome.found && outcome.reason !== 'ambiguous') {
        // Le réessai après repos écarte l'instabilité de rendu avant d'engager
        // un appel de modèle. Une cible ambiguë, elle, ne se stabilisera pas.
        await driver.settle();
        outcome = await driver.resolve(target);
        // Then look again for a while: an element mounted by a timer or at the
        // end of a transition announces itself by no request. Stops at once
        // on an ambiguous target, and on a hidden one the gesture accepts.
        const until = Date.now() + context.resolveTimeoutMs;
        while (
          !outcome.found &&
          outcome.reason !== 'ambiguous' &&
          !(outcome.reason === 'not-visible' && ALLOWS_INVISIBLE.has(action.kind)) &&
          Date.now() < until
        ) {
          await sleep(Math.min(RESOLVE_POLL_MS, Math.max(0, until - Date.now())));
          outcome = await driver.resolve(target);
        }
      }

      // Cible trouvée mais masquée, et le geste l'accepte : on continue. Le
      // pilote sait agir dessus, seule la porte de visibilité s'y opposait.
      const masqueMaisAcceptable =
        !outcome.found && outcome.reason === 'not-visible' && ALLOWS_INVISIBLE.has(action.kind);

      if (!outcome.found && !masqueMaisAcceptable) {
        const repairable = healer !== undefined && context.healCount < context.healBudget;

        /**
         * Un seul instantané sert les deux usages : suggérer les libellés
         * proches, et alimenter le réparateur. Observer deux fois doublerait le
         * coût du chemin d'échec sans rien apprendre de plus.
         *
         * Sur une cible ambiguë, il n'y a rien à suggérer : le nom correspond
         * déjà, trop bien même.
         */
        const snapshot =
          outcome.reason === 'no-match' || repairable
            ? await driver.observe({ screenshot: repairable })
            : null;

        const failure =
          describeOutcome(outcome) +
          (snapshot !== null && outcome.reason === 'no-match'
            ? suggestNearest(snapshot.root, target.primary)
            : '');

        if (healer === undefined) return { ok: false, error: failure };
        if (!repairable) {
          return {
            ok: false,
            error: `${failure} — heal budget exhausted (${context.healBudget})`,
          };
        }

        const healed = await repair(
          healer,
          {
            stepId: context.stepId,
            actionIndex: index,
            intent: context.intent,
            target,
            outcome,
            snapshot: snapshot ?? (await driver.observe({ screenshot: true })),
            redact: (text) => secrets.redact(text),
          },
          secrets,
        );

        if (!healed.healed) {
          return { ok: false, error: `${failure} — could not repair: ${healed.reason}` };
        }

        action = withTarget(action, healed.target);
        heals.push({
          stepId: context.stepId,
          actionIndex: index,
          target: healed.target,
          note: healed.note,
          degraded: healed.degraded,
        });
        context.healCount += 1;
      } else if (!outcome.found) {
        // Masqué mais accepté par le geste : rien à vérifier de plus, le
        // pilote agira directement sur le champ.
      } else if (NEEDS_ENABLED.has(action.kind) && outcome.node.state.disabled === true) {
        // Trouvé mais inerte : c'est l'application qui est en cause, pas le
        // cache. Aucune réparation n'a de sens, et le message doit le dire
        // plutôt que de laisser remonter un délai d'attente du driver.
        return { ok: false, error: `"${describeTarget(target)}" is present but disabled` };
      } else if (outcome.usedFallback) {
        // Le ciblage sémantique est mort, seul le repli technique tient. Le
        // parcours fonctionne, donc échouer serait crier au loup — mais se
        // taire laisserait chaque locator dégrader vers un identifiant de test,
        // et la portabilité mobile mourir en silence. On répare tant qu'on peut.
        const label = describeTarget(target);
        const restored: Repair =
          healer !== undefined && context.healCount < context.healBudget
            ? await repair(
                healer,
                {
                  stepId: context.stepId,
                  actionIndex: index,
                  intent: context.intent,
                  target,
                  outcome: { found: false, reason: 'no-match', matches: 0 },
                  snapshot: await driver.observe({ screenshot: true }),
                  redact: (text) => secrets.redact(text),
                },
                secrets,
              )
            : { healed: false, reason: 'no healer available', errored: false };

        if (restored.healed) {
          action = withTarget(action, restored.target);
          heals.push({
            stepId: context.stepId,
            actionIndex: index,
            target: restored.target,
            note: restored.note,
            degraded: restored.degraded,
          });
          context.healCount += 1;
        } else if (restored.errored) {
          // The healer did not answer "nothing better": it could not be asked.
          // Its error used to reject the run here, and the journey ended red.
          // It still does, on this step and before its gesture: a provider
          // that is down must not turn into the warning of a healer that
          // looked and found nothing, on a journey that then passes.
          return {
            ok: false,
            error: `"${label}" is only reached through its technical fallback — could not repair: ${restored.reason}`,
          };
        } else {
          // La portabilité mobile n'est une menace que vue du web : sur un
          // appareil, annoncer qu'un ciblage « ne survivra pas au portage
          // mobile » parle d'un portage déjà fait.
          const consequence =
            driver.platform === 'web'
              ? 'this targeting will not survive the mobile port'
              : 'this targeting now rests on a technical identifier alone';
          warnings.push(
            `"${label}" was only reached through its technical fallback: the application's accessibility has degraded and ${consequence}`,
          );
        }
      }
    }

    /**
     * La valeur est interpolée juste avant d'agir, jamais à l'écriture.
     *
     * C'est ce qui permet à `{{env.MOT_DE_PASSE}}` de ne jamais exister
     * ailleurs que dans la mémoire du processus : le fichier de résolution vit
     * dans git, et un secret recopié dedans y resterait pour toujours. Le même
     * mécanisme rend `{{capture}}` utilisable dans une saisie — saisir dans un
     * champ ce qu'on vient de lire à l'écran précédent.
     */
    if (action.kind === 'upload') {
      try {
        action = {
          ...action,
          files: action.files.map((file) => resolveUpload(context.baseDir, file)),
        };
      } catch (error) {
        // Un refus de cadrage est une erreur d'étape, pas une exception qui
        // remonte : le parcours doit s'arrêter en le disant, comme pour une
        // variable manquante.
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    const template = valueOf(action);
    if (template !== null) {
      try {
        const resolved = interpolate(template, context.bag);
        // Une valeur trop courte pour être masquée sans effacer du texte
        // ordinaire n'est PAS protégée : le dire vaut mieux que de laisser
        // croire à une protection qui n'existe pas.
        if (usesEnv(template) && !secrets.add(resolved)) {
          warnings.push(
            `an environment value used here is too short (${resolved.length} chars) to be redacted safely: it will appear as-is in reports`,
          );
        }
        action = withValue(action, resolved);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    try {
      await driver.act(action);
    } catch (error) {
      // Un message de driver peut recopier ce qui a été saisi ; un rapport
      // d'échec, lui, finit dans les journaux d'une CI.
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: secrets.redact(message) };
    }
  }

  return { ok: true, heals, warnings };
}

const NO_OBSERVATIONS: Observations = { network: [], console: [] };

/**
 * N'attache au rapport que ce qui explique quelque chose.
 *
 * Recopier toutes les requêtes d'une étape rendrait le rapport d'une suite de
 * cinquante parcours illisible et lourd ; les requêtes en échec et les erreurs
 * console sont ce qu'on relit vraiment à côté de la capture d'écran.
 */
function attachObservations(
  report: StepReport,
  observations: Observations | undefined,
  secrets: SecretRegistry,
): void {
  if (observations === undefined) return;

  // Une URL de requête porte sa query string, un message de console recopie ce
  // que l'application a logué : l'un comme l'autre peut contenir un secret déjà
  // connu du registre. On masque avant que ça n'entre dans le rapport.
  const failed = observations.network
    .filter(isFailed)
    .map((entry) => ({
      ...entry,
      url: secrets.redact(entry.url),
      ...(entry.page !== undefined ? { page: secrets.redact(entry.page) } : {}),
    }));
  if (failed.length > 0) report.network = failed;

  const errors = observations.console
    .filter((entry) => entry.level === 'error')
    .map((entry) => secrets.redact(entry.text));
  if (errors.length > 0) report.consoleErrors = errors;
}

/**
 * Les garde-fous de suite, évalués une seule fois par étape.
 *
 * Ils ne rejoignent pas la fenêtre de réévaluation : une erreur console ne
 * devient pas fausse en attendant, et l'y mettre ferait patienter chaque étape
 * bruyante pendant tout le délai d'assertion.
 */
function runWatchdogs(
  watchdogs: Watchdogs | undefined,
  observations: Observations | null,
  secrets: SecretRegistry,
  platform: string,
): { failures: string[]; warnings: string[] } {
  const failures: string[] = [];
  const warnings: string[] = [];
  if (watchdogs === undefined) return { failures, warnings };

  /**
   * Un pilote qui n'observe rien ne peut rien garder.
   *
   * Évaluer le garde-fou sur une liste vide le ferait passer à chaque étape :
   * « aucune requête en échec » serait vrai faute d'avoir regardé. Le niveau
   * demandé décide seulement de la gravité de cet aveu.
   */
  if (observations === null) {
    for (const [name, level] of [
      ['requestFailures', watchdogs.requestFailures ?? 'off'],
      ['consoleErrors', watchdogs.consoleErrors ?? 'off'],
    ] as const) {
      if (level === 'off') continue;
      const message = `watchdog ${name} cannot run on ${platform}: this driver does not observe network or console activity`;
      (level === 'fail' ? failures : warnings).push(message);
    }
    return { failures, warnings };
  }

  // A fragment every entry holds would tolerate them all and leave a
  // watchdog that reads "fail" unable to fail. The configuration loader
  // refuses it; ignored here for a `Watchdogs` object built in code, as the
  // `allow` of a step's own check is. So is an item that is not a text: it
  // names nothing, and must not stop the run either.
  const tolerated = (kind: 'noFailedRequests' | 'noConsoleErrors', text: string): boolean =>
    watchdogs.allow?.some(
      (pattern) => typeof pattern === 'string' && !universalFragment(kind, pattern) && text.includes(pattern),
    ) === true;

  const requests = watchdogs.requestFailures ?? 'off';
  if (requests !== 'off') {
    const failed = observations.network.filter(
      (entry) => isFailed(entry) && !tolerated('noFailedRequests', entry.url),
    );
    if (failed.length > 0) {
      const first = failed[0] as NetworkEntry;
      const message = secrets.redact(
        `${failed.length} failed request(s), including ${first.method} ${first.url} → ${first.status ?? 'network failure'}`,
      );
      (requests === 'fail' ? failures : warnings).push(message);
    }
  }

  const console_ = watchdogs.consoleErrors ?? 'off';
  if (console_ !== 'off') {
    const errors = observations.console.filter(
      (entry) => entry.level === 'error' && !tolerated('noConsoleErrors', entry.text),
    );
    if (errors.length > 0) {
      const message = secrets.redact(
        `${errors.length} console error(s), including "${(errors[0] as ConsoleEntry).text}"`,
      );
      (console_ === 'fail' ? failures : warnings).push(message);
    }
  }

  return { failures, warnings };
}

export async function runScenario(input: RunInput): Promise<ScenarioReport> {
  const { scenario, resolution, driver, healer } = input;
  const healBudget = input.healBudget ?? 3;
  const platform = driver.platform;

  /**
   * Refusé avant tout geste, comme un cache incohérent : rejouée sur un autre
   * pilote, une résolution web serait réparée avec des cibles iOS puis
   * réécrite encore marquée « web » ; un parcours sans étape ici finirait vert
   * sans avoir rien joué. La suite en fait l'erreur du parcours.
   */
  const refused = platformIssue(scenario, platform, resolution);
  if (refused !== null) throw new Error(formatIssue(refused));

  /**
   * Refused before any gesture, like the loader refuses the file: a harness
   * may build the resolution in code, or skip `checkConsistency`. A malformed
   * entry would replay a field the engine ignores, and a `{{env.NAME}}` the
   * scenario does not name there would be read from the environment of the
   * run, and typed into the application or compared.
   */
  assertValidResolution(resolution);
  const unnamed = scenarioEnvIssues(scenario, platform, resolution);
  if (unnamed.length > 0) {
    throw new ResolutionError(
      `${unnamed.length} {{env.NAME}} the scenario does not name where the resolution reads it — fix each one below:\n${unnamed.map((issue) => `  • ${issue}`).join('\n')}`,
      '<inline>',
      unnamed,
    );
  }

  const startedAt = new Date().toISOString();
  const started = Date.now();

  const bag: Record<string, string> = {};
  const steps: StepReport[] = [];
  const applied: AppliedHeal[] = [];
  // Un seul registre pour toute l'exécution : un secret saisi tôt reste masqué
  // dans les rapports des étapes suivantes, où il pourrait revenir par capture.
  const authored = authoredTexts(scenario, platform);
  const secrets = new SecretRegistry(authored, input.knownSecrets);
  // Avant le premier geste : une réparation à l'étape 2 envoie un écran qui
  // peut déjà afficher ce que l'étape 5 saisira.
  secrets.addAll(namedEnvValues(authored));
  secrets.addAll(envValuesIn(JSON.stringify(resolution)));
  const baseUrl = checkBaseFor(platform, input.baseUrl);
  const context: ActionsContext = {
    driver,
    baseDir: input.baseDir ?? process.cwd(),
    healer,
    healBudget,
    healCount: 0,
    stepId: '',
    intent: '',
    bag,
    secrets,
    resolveTimeoutMs: Math.max(0, input.resolveTimeoutMs ?? RESOLVE_TIMEOUT_MS),
  };
  let aborted = false;
  /**
   * What the application did since the last gesture. A verification-only step
   * has no gesture of its own: its observation checks read what the previous
   * gesture caused, which that step's drain already took from the buffer.
   * Reading only its own buffer, "no request failed" would pass for having
   * looked at nothing.
   */
  let sinceGesture: Observations = NO_OBSERVATIONS;

  /**
   * What the step being played had already read when it could not be
   * completed: the observations it drained inside its assertion window and
   * the warnings of its gestures. Reset before each step.
   */
  let stepSoFar: { observed: Observations; warnings: string[] } = { observed: NO_OBSERVATIONS, warnings: [] };

  /**
   * Attaches what the driver's buffer still holds, after what the step had
   * already drained (`before`), to the report of a step that failed. Never
   * throws: the driver may be what just broke, and a diagnostic that cannot
   * be read must not take the step's report with it.
   */
  const attachDrained = (report: StepReport, before: Observations = NO_OBSERVATIONS): void => {
    let more: Observations | undefined;
    try {
      more = driver.drainObservations?.();
    } catch {
      // Nothing more to read: what the step had drained is still attached.
    }
    try {
      attachObservations(
        report,
        more === undefined && before === NO_OBSERVATIONS
          ? undefined
          : {
              network: [...before.network, ...(more?.network ?? [])],
              console: [...before.console, ...(more?.console ?? [])],
            },
        secrets,
      );
    } catch {
      // No diagnostic: the report says what failed without it.
    }
  };

  const playStep = async (step: Scenario['steps'][number]): Promise<void> => {
    const intent = intentFor(step, platform);
    const stepStarted = Date.now();

    /**
     * Une capture n'est prise qu'à l'échec, et son absence ne doit jamais
     * transformer un échec de test en erreur d'outil : le diagnostic est un
     * bonus, le verdict est l'essentiel.
     */
    const shoot = async (): Promise<string | undefined> => {
      if (input.captureArtifact === undefined) return undefined;
      try {
        const snapshot = await driver.observe({ screenshot: true });
        if (snapshot.screenshot === undefined) return undefined;
        return await input.captureArtifact(`${scenario.id}-${step.id}.png`, snapshot.screenshot);
      } catch {
        return undefined;
      }
    };

    const fail = async (error: string): Promise<void> => {
      const screenshot = await shoot();
      const report: StepReport = {
        stepId: step.id,
        intent,
        status: 'failed',
        failures: [],
        error,
        ...(screenshot !== undefined ? { screenshot } : {}),
        durationMs: Date.now() - stepStarted,
      };
      // Une action qui échoue est précisément le moment où le réseau explique
      // souvent tout : la cible n'est pas apparue parce que l'appel a rendu 500.
      attachDrained(report);
      steps.push(report);
      aborted = true;
    };

    if (aborted || !appliesTo(step, platform)) {
      steps.push({ stepId: step.id, intent, status: 'skipped', failures: [], durationMs: 0 });
      return;
    }

    const cached = ownEntry(resolution.steps, step.id);
    if (cached === undefined) {
      await fail('no cached resolution for this step');
      return;
    }

    /**
     * Le rejeu refuse lui-même un cache dont les gestes contredisent l'étape,
     * sans compter sur un `checkConsistency` préalable : un harnais qui
     * l'oublie rejouerait en silence les gestes d'une version antérieure de
     * l'étape, ou compterait comme vert une intention jamais accomplie.
     */
    const shape = actionsIssue(step, platform, cached.actions.length);
    if (shape !== null) {
      await fail(formatIssue(shape));
      return;
    }

    context.stepId = step.id;
    context.intent = intent;
    // Une étape qui ne fait que vérifier n'a aucune action : aucun geste, puis
    // le même repos, la même fenêtre d'assertion et les mêmes captures.
    const outcome = await performActions(cached.actions, context);
    if (!outcome.ok) {
      // Le message peut porter un nom d'écran (suggestNearest) ou une note de
      // réparation venue du modèle : un secret déjà connu y est masqué.
      await fail(secrets.redact(outcome.error));
      return;
    }
    stepSoFar.warnings = outcome.warnings;

    const settleStarted = Date.now();
    await driver.settle();

    /**
     * Une politique armée que personne n'a consommée signale presque toujours
     * que le bouton de confirmation a disparu de l'application : le clic a
     * réussi, mais sans le dialogue attendu. Le parcours ne prouve alors plus ce
     * qu'il croit prouver, et se taire laisserait passer la régression. Read
     * once the gesture's effects have settled: a dialog that a fetch answer or
     * a popup opens comes after the click returns, and consumes the policy.
     * Called at most once per step, before the looks of its assertion phase
     * (never for a step whose gestures failed: the scenario stops there): the
     * web driver takes it as the end of the step's gestures (see `Driver`).
     */
    const pending = driver.takePendingDialogs?.() ?? 0;
    if (pending > 0) {
      outcome.warnings.push(
        `${pending} expected dialog(s) never appeared: the native confirmation may have disappeared from the application`,
      );
    }

    /**
     * Captures puis assertions, sur un écran donné.
     *
     * Les deux vivent dans la même passe parce qu'une assertion peut référencer
     * une capture : les relire ensemble garantit qu'elles parlent du même
     * instant, ce qui serait faux si on rejouait les unes sans les autres.
     */
    const evaluate = (
      seen: UISnapshot,
      negativesOnly = false,
    ): { captureErrors: string[]; failures: AssertionFailure[]; warnings: string[] } => {
      const { root, location } = seen;
      // Une capture qui échoue n'interrompt pas l'étape : c'est le plus souvent
      // le symptôme d'une assertion fausse, et masquer celle-ci priverait le
      // rapport de son information la plus utile.
      const captureErrors: string[] = [];
      // Once captures and positive checks held together, they are settled
      // (see the window below): only the negative checks are looked at again.
      for (const [name, spec] of negativesOnly ? [] : Object.entries(cached.captures ?? {})) {
        try {
          const from = interpolateLocator(spec.from, bag);
          const node = matchOne(root, from);
          if (node !== null) refuseRootMatch(root, [node], from, true);
          if (node === null) {
            captureErrors.push(`capture "${name}": target not found or ambiguous`);
            continue;
          }
          const value = readCapture(node, spec);
          if (value === null) {
            captureErrors.push(
              secrets.redact(
                spec.after === undefined && spec.before === undefined
                  ? `capture "${name}": unreadable value`
                  : `capture "${name}": nothing readable between "after" and "before" in ${JSON.stringify(captureSource(node, spec))}`,
              ),
            );
            continue;
          }
          learnDerived(secrets, node, value);
          bag[name] = value;
        } catch (error) {
          captureErrors.push(
            secrets.redact(`capture "${name}": ${error instanceof Error ? error.message : String(error)}`),
          );
        }
      }

      // À partir d'ici, plus aucune réparation n'est possible : une assertion
      // qui échoue est une régression de l'application, pas un test périmé.
      const failures: AssertionFailure[] = [];
      const warnings: string[] = [];
      for (const assertion of expectationsOf(step)) {
        const check = ownEntry(cached.assertions, assertion);
        if (check === undefined) {
          failures.push({ assertion, reason: 'no machine form in cache' });
          continue;
        }
        if (negativesOnly && !isNegativeCheck(check)) continue;
        // Les vérifications d'observation sortent de la fenêtre de
        // réévaluation : une erreur console ne devient pas fausse en
        // attendant, et les y laisser ferait patienter chaque étape bruyante
        // pendant tout le délai d'assertion.
        if (isObservationCheck(check)) continue;
        try {
          const result = evaluateCheck(check, {
            root,
            location,
            bag,
            secrets,
            ...(baseUrl !== undefined ? { baseUrl } : {}),
            ...(seen.unobserved !== undefined ? { unobserved: seen.unobserved } : {}),
            ...(input.strict === true ? { strict: true } : {}),
          });
          if (!result.ok) failures.push({ assertion, reason: result.reason });
          else if (result.warning !== undefined) warnings.push(`assertion "${assertion}": ${result.warning}`);
        } catch (error) {
          failures.push({
            assertion,
            reason: secrets.redact(
              error instanceof InterpolationError ? error.message : String(error),
            ),
          });
        }
      }

      return { captureErrors, failures, warnings };
    };

    /**
     * Réévaluer tant que quelque chose est faux, dans une fenêtre bornée.
     *
     * Ce n'est pas une tolérance sur ce qui est affirmé : l'assertion n'est ni
     * réécrite ni assouplie, on lui laisse seulement le temps d'être vraie.
     * Sans ça, tout écran dont le rendu se termine après le repos réseau — une
     * scène 3D, un module chargé à la demande — serait indémontrable.
     *
     * A step with a negative check does not close on its first passing
     * observation: a negative is also true before the application reacts.
     * The captures and positive checks are judged there, once — a
     * short-lived confirmation ("Saved") was shown, and its value is
     * captured. That look follows the step's settle, which comes no earlier
     * than 0.6.0's only look: on the web it awaits `networkidle` within its
     * bound, as 0.6.0 did. The negative checks must then hold again after
     * `STABILITY_MS`, a confirming settle and a new observation. When that
     * confirmation fails, the step goes back to re-evaluating the negative
     * checks, and the next passing observation is confirmed in turn.
     *
     * A watchdog at `fail` is a negative check on every step: it gets the
     * same confirming settle, so what the gesture caused late is charged to
     * its own step.
     */
    const assertTimeoutMs = input.assertTimeoutMs ?? 5000;
    const watched =
      driver.drainObservations !== undefined &&
      (input.watchdogs?.requestFailures === 'fail' || input.watchdogs?.consoleErrors === 'fail');
    const negative =
      watched ||
      expectationsOf(step).some((assertion) => {
        const check = ownEntry(cached.assertions, assertion);
        return check !== undefined && isNegativeCheck(check);
      });
    /**
     * What the step observed, drained into one list: the buffer may be read
     * before the window closes (below), and nothing read early may be lost.
     * `null` when the driver does not observe.
     */
    let observed: Observations | null = driver.drainObservations === undefined ? null : { network: [], console: [] };
    const drain = (): void => {
      const more = driver.drainObservations?.();
      if (more === undefined || observed === null) return;
      observed = { network: [...observed.network, ...more.network], console: [...observed.console, ...more.console] };
      stepSoFar.observed = observed;
    };
    /**
     * What observation checks read: the step's own observations, plus, for a
     * verification-only step, everything since the last gesture.
     */
    const sinceLastGesture = (): Observations => {
      if (observed === null) return NO_OBSERVATIONS;
      if (cached.actions.length > 0) return observed;
      return {
        network: [...sinceGesture.network, ...observed.network],
        console: [...sinceGesture.console, ...observed.console],
      };
    };
    const observationFailures = (root: UINode, location: string): AssertionFailure[] => {
      const found: AssertionFailure[] = [];
      for (const assertion of expectationsOf(step)) {
        const check = ownEntry(cached.assertions, assertion);
        if (check === undefined || !isObservationCheck(check)) continue;
        // Sans observation, « aucune requête en échec » serait vrai faute
        // d'avoir regardé : un vert qui ne prouve rien. L'assertion échoue en
        // le disant.
        if (observed === null) {
          found.push({
            assertion,
            reason: `not observable on ${platform}: this driver does not report network or console activity`,
          });
          continue;
        }
        const result = evaluateCheck(check, {
          root,
          location,
          bag,
          observations: sinceLastGesture(),
          secrets,
          ...(baseUrl !== undefined ? { baseUrl } : {}),
        });
        if (!result.ok) found.push({ assertion, reason: result.reason });
      }
      return found;
    };

    /**
     * Zones are asked for only in a step holding a check that reads them:
     * finding them may cost more than the look itself. `absent` proves nothing
     * over one, and `countAtLeast` counts the anchor of one (`counted`), as
     * the tree shown to the model does: read without zones, the count would
     * leave out an element `qai resolve` counted on the same screen, and its
     * verdict would depend on the checks that share its step. Every other
     * positive check reads the same with or without them; its failure
     * mentions them when they are known.
     */
    const zones = expectationsOf(step).some((assertion) => {
      const check = ownEntry(cached.assertions, assertion);
      return check !== undefined && readsZones(check);
    });
    const look = (): Promise<UISnapshot> => (zones ? driver.observe({ zones: true }) : driver.observe());
    let snapshot = await look();
    let { captureErrors, failures, warnings: checkWarnings } = evaluate(snapshot);
    const deadline = Date.now() + assertTimeoutMs;
    // A window that is not a number (`Number` of an unset variable) acts as
    // no window, as in 0.6.0, never as an endless one.
    const left = (): number => Math.max(0, deadline - Date.now()) || 0;
    let confirmed = !negative;
    /** Captures and positive checks held together on one look. */
    let positivesHeld = false;

    for (;;) {
      const holds = captureErrors.length === 0 && failures.length === 0;
      if (holds) positivesHeld = true;
      if (holds && confirmed) break;
      if (holds) {
        // A failed request or a console error stays failed: entries only
        // accumulate within the step. Waiting cannot turn such a step green,
        // so it ends now instead of spending the stability interval.
        drain();
        if (observationFailures(snapshot.root, snapshot.location).length > 0) break;
        if (runWatchdogs(input.watchdogs, observed, secrets, platform).failures.length > 0) break;
        await sleep(Math.min(STABILITY_MS, left()));
        // At least 1 ms: some wait APIs read 0 as "no limit".
        const bound = Math.max(
          1,
          settleStarted + SETTLE_BOUND_MS - Date.now(),
          Math.min(left() / 2, CONFIRM_MAX_MS),
        );
        await driver.settle(bound);
        snapshot = await look();
        ({ captureErrors, failures, warnings: checkWarnings } = evaluate(snapshot, true));
        confirmed = captureErrors.length === 0 && failures.length === 0;
        continue;
      }
      if (!(Date.now() < deadline)) break;
      await sleep(250);
      // Ré-observer rend aussi l'URL courante : une redirection qui arrive
      // après le repos réseau est ainsi vue par les vérifications d'URL.
      snapshot = await look();
      ({ captureErrors, failures, warnings: checkWarnings } = evaluate(snapshot, positivesHeld));
    }

    /**
     * Observation checks are judged on what was drained once the window
     * closed. The window only reads them early, to end a step that already
     * failed: a console error does not turn false by waiting. A step with an
     * observation check is negative, so its confirming settle came right
     * before this drain: a request that settle still awaited is in it. That
     * settle lasts until at least 5 s after the step's settle began, and the
     * web driver awaits a request for at most 5 s (or the settle's bound, if
     * longer) from its own start, so a request that ends later than either,
     * or that a timer fires after that settle returned, belongs to the next
     * step.
     */
    drain();
    failures.push(...observationFailures(snapshot.root, snapshot.location));
    const observations = sinceLastGesture();
    if (observed !== null) sinceGesture = observations;

    const watch = runWatchdogs(input.watchdogs, observed, secrets, platform);
    // The checks' warnings come from the look that closed the step: a zone
    // that cleared before it (a popup that closed) leaves none.
    const warnings = [...outcome.warnings, ...checkWarnings, ...watch.warnings];

    const broken = failures.length > 0 || captureErrors.length > 0 || watch.failures.length > 0;
    const report: StepReport = {
      stepId: step.id,
      intent,
      status: broken ? 'failed' : outcome.heals.length > 0 ? 'healed' : 'passed',
      failures,
      durationMs: Date.now() - stepStarted,
    };
    const errors = [...captureErrors, ...watch.failures];
    if (errors.length > 0) report.error = errors.join('; ');
    if (outcome.heals.length > 0) {
      report.healNotes = outcome.heals.map((heal) => secrets.redact(heal.note));
      applied.push(...outcome.heals);
    }
    if (warnings.length > 0) report.warnings = warnings.map((warning) => secrets.redact(warning));
    if (broken) {
      const screenshot = await shoot();
      if (screenshot !== undefined) report.screenshot = screenshot;
    }
    // Le diagnostic n'accompagne que ce qui a cassé, ou ce qu'un garde-fou a
    // relevé : partout ailleurs il gonflerait le rapport sans rien apprendre.
    if (broken || warnings.length > 0) attachObservations(report, observations, secrets);
    steps.push(report);

    if (broken) aborted = true;
  };

  /**
   * A step ends with a report, whatever happens while it is played. An
   * exception thrown there (the driver crashed or lost its connection during
   * a lookup, a settle or a look; an error of the engine itself) is the
   * failure of that step, not of the run: letting it through rejected
   * `runScenario`, and the steps already played, their warnings and the
   * repairs already made were lost with the journey's report. What is refused
   * before the first step still throws, above: it describes no step.
   *
   * No screenshot is attempted: the driver just failed. A repair made in that
   * step is dropped from `heals` with it; it stays counted in `healCount`,
   * like any repair tried in a journey that failed, which writes none.
   */
  for (const step of scenario.steps) {
    const began = Date.now();
    const reported = steps.length;
    const appliedBefore = applied.length;
    stepSoFar = { observed: NO_OBSERVATIONS, warnings: [] };
    try {
      await playStep(step);
    } catch (error) {
      // The fixed wording is not redacted: consumers match it, and a value
      // used by the journey may be one of its words. The message is.
      const failure = `the step could not be completed: ${thrownLine(error, secrets, 'the driver or the engine')}`;
      const own = steps[reported];
      if (own === undefined) {
        applied.length = appliedBefore;
        const report: StepReport = {
          stepId: step.id,
          intent: intentFor(step, platform),
          status: 'failed',
          failures: [],
          error: failure,
          durationMs: Date.now() - began,
        };
        const { warnings } = stepSoFar;
        if (warnings.length > 0) report.warnings = warnings.map((warning) => secrets.redact(warning));
        attachDrained(report, stepSoFar.observed);
        steps.push(report);
      } else {
        // The step had reported itself before the error: it is not reported
        // twice, and whatever it said of itself, it did not complete.
        own.status = 'failed';
        own.error = own.error === undefined ? failure : `${own.error}; ${failure}`;
      }
      aborted = true;
    }
  }

  const failed = steps.some((step) => step.status === 'failed');
  const healed = steps.some((step) => step.status === 'healed');

  // `bag` garde les valeurs brutes tant que l'exécution tourne — un secret
  // capturé doit pouvoir être saisi tel quel à l'étape suivante. Mais le
  // rapport, lui, part dans les journaux : on n'y publie qu'une copie masquée.
  const captures: Record<string, string> = {};
  for (const [name, value] of Object.entries(bag)) captures[name] = secrets.redact(value);

  return {
    scenarioId: scenario.id,
    title: scenario.title,
    platform,
    status: failed ? 'failed' : healed ? 'healed' : 'passed',
    steps,
    captures,
    heals: applied,
    healCount: context.healCount,
    startedAt,
    durationMs: Date.now() - started,
  };
}
