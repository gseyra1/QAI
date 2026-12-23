import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, CDPSession, ConsoleMessage, Locator as PWLocator, Page, Request } from 'playwright';
import type {
  Action,
  Capabilities,
  ConsoleEntry,
  Driver,
  LaunchTarget,
  NetworkEntry,
  Observations,
  ObserveOptions,
  Platform,
  PreparedState,
  ResolvedTarget,
  ResolveOutcome,
  UINode,
  UISnapshot,
} from '../types.ts';
import { prunesLikeBuiltIns } from '../prune.ts';
import { buildFallback, buildLocator } from './locator.ts';
import { collectTree } from './observe-script.ts';
import { webNavigationIssue } from '../../resolution/validate.ts';

export type DriverErrorCode = 'not-launched' | 'unsupported' | 'unresolved';

/**
 * Bornes des tampons d'observation.
 *
 * Une application moderne émet des centaines de requêtes ; tout garder ferait
 * grossir le rapport jusqu'à l'illisible, et la mémoire avec. Les entrées les
 * plus anciennes cèdent la place : ce qui compte, à l'échec, est ce qui vient
 * de se passer.
 */
const BUFFER = 200;

/**
 * Bruit connu, jamais imputable à l'application testée.
 *
 * Un favicon manquant en développement ferait échouer un garde-fou réseau et
 * apprendrait à l'équipe à le désactiver — ce qui coûte plus cher que de ne
 * jamais l'avoir posé.
 */
const IGNORED = [/^data:/, /^blob:/, /favicon\.ico(\?|$)/];

/**
 * How long the page must stay quiet — no request in flight, none started or
 * finished — before `settle` lets the engine observe. Long enough for the
 * request event of a fetch the gesture fired to reach us, and for a chained
 * request to start; short enough to stay under one poll of a page that polls
 * every few hundred milliseconds.
 */
const QUIET_MS = 150;

/**
 * The quiet window after a new document: the 500 ms `networkidle` demanded,
 * the first time, in 0.6.0. A freshly loaded application starts its requests
 * from scripts, with gaps a 150 ms window could fall into; a settle after a
 * page load never observes earlier than 0.6.0 did.
 */
const DOCUMENT_QUIET_MS = 500;

/**
 * Age past which a request in flight is no longer awaited (see `settle`): the
 * default bound, so no single request costs more than one settle ever did.
 */
const LONG_LIVED_MS = 5000;

/** Age past which a request whose end was never reported is dropped. */
const FORGOTTEN_MS = 10 * 60_000;

/** How often `settle` looks at the requests in flight. */
const SETTLE_POLL_MS = 25;

/**
 * Requests no gesture waits for: an EventSource stream never finishes, and
 * waiting for it would cost the whole bound on every step. WebSockets are not
 * requests and never reach the listeners.
 */
const ENDLESS = new Set(['eventsource']);

export class DriverError extends Error {
  readonly code: DriverErrorCode;

  constructor(message: string, code: DriverErrorCode) {
    super(message);
    this.name = 'DriverError';
    this.code = code;
  }
}

interface CollectOptions {
  interactiveOnly: boolean;
  maxDepth?: number;
  action?: boolean;
  zones?: boolean;
}

/** At most this many characters of a reason read from the page or from Chromium. */
const REASON_MAX = 200;

/**
 * An address as a zone reason shows it: origin and path, without the query or
 * the fragment, where signed tokens and OAuth codes travel.
 */
function addressOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === 'null' ? `${parsed.protocol}${parsed.pathname}` : `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function clipped(text: string): string {
  return text.length <= REASON_MAX ? text : `${text.slice(0, REASON_MAX)}…`;
}

interface PageGlobals {
  __qaiCollect?: typeof collectTree;
  __qaiClosedHosts?: WeakSet<Element>;
}

/**
 * Le collecteur est injecté sous forme de source plutôt qu'importé : il
 * s'exécute dans la page, où aucun module du projet n'existe et où aucune
 * fonction du contexte Node ne peut être transmise.
 */
const COLLECTOR_SOURCE = `(() => { globalThis.__qaiCollect = ${collectTree.toString()}; globalThis.__qaiClosedHosts ??= new WeakSet(); })()`;

/**
 * Range les éléments parmi les hôtes de racine fermée de la page, y laisse la
 * marque de ceux qu'on sait rangés ; rend le nombre de nouveaux.
 */
const MARK_CLOSED_HOSTS =
  'function (mark, ...hosts) { const known = (globalThis.__qaiClosedHosts ??= new WeakSet()); const added = hosts.filter((host) => !known.has(host)); added.forEach((host) => known.add(host)); globalThis.__qaiClosedMark = mark; return added.length; }';

/** Ce que `DOM.describeNode` dit d'un nœud, réduit à ce qu'on en lit. */
interface DomNode {
  backendNodeId: number;
  children?: DomNode[];
  shadowRoots?: DomNode[];
  shadowRootType?: string;
}

/** Les hôtes déjà rangés, par leur identifiant Chromium, et la marque laissée avec eux dans la page. */
export interface MarkedHosts {
  mark?: string;
  hosts: Set<number>;
}

/**
 * Une racine shadow fermée ne se voit pas de la page, déclarative ou non :
 * Chromium seul la liste. Chaque hôte est rangé dans `__qaiClosedHosts`, que
 * le collecteur reçoit : ce qu'il slotte passe une frontière, et garde le
 * jugement de 0.5.0. Vrai si un hôte s'y ajoute. Un hôte déjà rangé (`marked`)
 * n'est pas relu tant que la page porte la marque laissée avec lui : la liste
 * coûte un parcours du DOM, pas un aller-retour par hôte.
 */
export async function markClosedHosts(session: CDPSession, marked: MarkedHosts = { hosts: new Set() }): Promise<boolean> {
  const objectGroup = 'qai-closed-hosts';
  const idOf = (remote: { objectId?: string }): string => {
    if (remote.objectId === undefined) throw new Error('Chromium returned no object');
    return remote.objectId;
  };
  try {
    const { result } = await session.send('Runtime.evaluate', { expression: 'document', objectGroup });
    const { node } = await session.send('DOM.describeNode', { objectId: idOf(result), depth: -1, pierce: true });
    // Un identifiant ne vaut que dans son processus : un autre document peut
    // réemployer ceux du précédent. Seule la marque dit que la page a reçu ces hôtes.
    const seen = await session.send('Runtime.evaluate', { expression: 'globalThis.__qaiClosedMark', returnByValue: true });
    if (marked.mark === undefined || seen.result.value !== marked.mark) {
      marked.mark = randomUUID();
      marked.hosts.clear();
    }
    const hosts: number[] = [];
    const visit = (each: DomNode): void => {
      if (each.shadowRoots?.some((shadow) => shadow.shadowRootType === 'closed') === true && !marked.hosts.has(each.backendNodeId)) {
        hosts.push(each.backendNodeId);
      }
      each.children?.forEach(visit);
      each.shadowRoots?.forEach(visit);
    };
    visit(node);
    if (hosts.length === 0) return false;
    const objects = await Promise.all(hosts.map((backendNodeId) => session.send('DOM.resolveNode', { backendNodeId, objectGroup })));
    const added = await session.send('Runtime.callFunctionOn', {
      objectId: idOf(result),
      functionDeclaration: MARK_CLOSED_HOSTS,
      arguments: [{ value: marked.mark }, ...objects.map(({ object }) => ({ objectId: idOf(object) }))],
      returnByValue: true,
    });
    for (const host of hosts) marked.hosts.add(host);
    return added.result.value !== 0;
  } finally {
    await session.send('Runtime.releaseObjectGroup', { objectGroup });
  }
}

/** Ce que rend une lecture : l'arbre, et si un verdict y diffère de celui de 0.5.0. */
interface Read {
  value: UINode;
  changed: boolean;
}

/**
 * Whether the document element holds rendered content besides its head and
 * body: the walk starts at the body, so such content is in no node.
 */
function contentOutsideBody(): boolean {
  const SKIPPED = new Set(['HEAD', 'BODY', 'SCRIPT', 'STYLE', 'LINK', 'META', 'TEMPLATE', 'NOSCRIPT', 'TITLE', 'BASE']);
  for (const child of Array.from(globalThis.document.documentElement.children)) {
    if (SKIPPED.has(child.tagName)) continue;
    if (globalThis.getComputedStyle(child).display !== 'none') return true;
  }
  return false;
}

/** The origin of an address, `null` for one that has none (`about:blank`, `data:`). */
function originOf(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** Voir `launch` : sans barre finale, une base à préfixe perd son préfixe. */
function withTrailingSlash(entry: string): string {
  try {
    const url = new URL(entry);
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
    return url.toString();
  } catch {
    return entry;
  }
}

/**
 * The directory a base that is not http(s) confines a `navigate` to, without
 * query or hash.
 *
 * A build opened from disk is entered by its page (`file:///…/dist/index.html`:
 * Chromium lists a bare directory instead of showing the app), so the scope is
 * the directory holding that page, where its sibling pages live. An entry that
 * names a directory, with or without the final slash, is its own scope. When
 * the entry cannot be read as a file — another scheme, a missing path —, the
 * narrowest reading is kept: the entry itself, as a directory. A file URL
 * Node cannot turn into a path (one with a host, an encoded slash) makes
 * `launch` reject here, as navigating to it would.
 */
async function scopeOf(entry: string): Promise<string> {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return entry;
  }
  url.search = '';
  url.hash = '';
  if (url.protocol === 'file:' && !url.pathname.endsWith('/')) {
    const isFile = await stat(fileURLToPath(url)).then(
      (found) => found.isFile(),
      () => false,
    );
    if (isFile) return new URL('./', url).href;
  }
  return withTrailingSlash(url.href);
}

export class PlaywrightWebDriver implements Driver {
  // `collectTree` élague comme `pruneInteractive` : la génération lit une fois.
  static {
    prunesLikeBuiltIns(PlaywrightWebDriver.prototype.observe);
  }

  readonly platform: Platform = 'web';
  readonly capabilities: Capabilities = {
    hover: true,
    swipe: false,
    navigateByUrl: true,
    deepLink: true,
    dialogs: true,
  };

  readonly #launch: () => Promise<Browser>;
  #browser: Browser | null = null;
  /** The page under test: the one opened at launch. Popups and new tabs are not followed. */
  #page: Page | null = null;
  /** Pages whose own listeners are installed. */
  readonly #adopted = new WeakSet<Page>();
  /**
   * Other pages opened, or whose main frame started navigating to a new
   * document while a gesture that can reach another window ran (see
   * `#reaching`), since the current step began (see `#stepBegins`), with the
   * time they did: the pages of the current step. `settle` awaits each for
   * at most `LONG_LIVED_MS` from that time, and only their requests, console
   * messages, uncaught errors and dialogs are recorded (`#observed`). A tab
   * an earlier step left open is still a zone, but no longer awaited nor
   * recorded: a page that polls, or never finishes loading, would otherwise
   * cost every later settle its whole bound, and a third-party page's own
   * failures would fail steps that never touched it.
   */
  readonly #recent = new Map<Page, number>();
  /**
   * The current step's gestures are done: the next resolution or gesture
   * begins a new step. During a replay the engine calls `takePendingDialogs`
   * at most once per step, after the settle that follows its gestures and
   * before the looks of its assertion phase, so that call marks it; `qai
   * resolve` calls it once per step too, after the same settle. A look does
   * not: the engine also looks between two gestures of one step (a target
   * reached through its fallback, a repair, a healer's own look), and a popup an earlier gesture of the step opened
   * must stay awaited and recorded. Nor does a settle: the settle that
   * confirms a negative check comes later within the same step. A step
   * without gestures keeps the pages of the step before it, each awaited
   * within its `LONG_LIVED_MS`.
   */
  #stepEnded = false;
  /** Gestures running: a dialog that comes while none runs came after the gesture returned. */
  #acting = 0;
  /**
   * Gestures running that can make the page under test navigate another
   * window: every kind but `navigate` (a `goto` of the page under test, which
   * waits for its load), `expectDialog` and `scrollTo`. A tab an earlier step
   * left open that reloads itself during a `navigate` must not become a page
   * of the step.
   */
  #reaching = 0;
  #baseUrl = '';
  /** See `scopeOf`: where a `navigate` may lead under a base that is not http(s). */
  #scope = '';
  /** File des politiques armées par `expectDialog`, consommées dans l'ordre. */
  readonly #dialogs: { response: 'accept' | 'dismiss'; promptText?: string }[] = [];
  #network: NetworkEntry[] = [];
  #console: ConsoleEntry[] = [];
  /** Requests started by the page and not finished yet, with their start time. */
  readonly #inflight = new Map<Request, number>();
  /** Last time a request started, finished or failed. */
  #lastActivity = 0;
  /** A new document loaded since the last settle returned. */
  #freshDocument = true;
  /** La session qui liste les racines fermées ; `null` hors de Chromium. */
  #cdp: Promise<CDPSession | null> | null = null;
  #marked: MarkedHosts = { hosts: new Set() };

  constructor(launcher: () => Promise<Browser>) {
    this.#launch = launcher;
  }

  get #activePage(): Page {
    if (this.#page === null) {
      throw new DriverError('launch() must be called before any other operation', 'not-launched');
    }
    return this.#page;
  }

  async launch(target: LaunchTarget): Promise<void> {
    this.#browser = await this.#launch();
    const context = await this.#browser.newContext(
      target.viewport ? { viewport: target.viewport } : {},
    );
    /**
     * Sans écouteur, Playwright refuse automatiquement tout dialogue natif.
     * Le poser rend la décision au scénario — et le défaut reste le refus,
     * pour qu'un parcours qui n'a rien déclaré se comporte comme avant. On the
     * context: a dialog a popup opens consumes the armed policy too.
     */
    context.on('dialog', (dialog) => {
      // An alert has nothing to accept or decline. Once the gestures have
      // returned, it leaves a policy armed for a confirmation in place: an
      // informational alert after a server's answer must not hide that the
      // confirmation itself disappeared. A tab an earlier step left open
      // consumes no policy either: it is dismissed, as 0.6.0 dismissed every
      // dialog outside the page under test.
      const late = this.#acting === 0 && dialog.type() === 'alert';
      const page = dialog.page();
      const policy = late || (page !== null && !this.#observed(page)) ? undefined : this.#dialogs.shift();
      void (policy?.response === 'accept' ? dialog.accept(policy.promptText) : dialog.dismiss());
    });

    this.#watch(context);
    // Every page of the context, popups included, gets the collector.
    await context.addInitScript({ content: COLLECTOR_SOURCE });
    const page = await context.newPage();
    this.#page = page;
    this.#adopt(page);
    // The page under test's console is read from the page, as in 0.6.0: a
    // service worker's message reaches every page in its scope that way, and
    // the context hands it over with no page at all.
    page.on('console', (message) => this.#recordConsole(message, page));

    /**
     * La base est mémorisée avec une barre finale.
     *
     * `new URL('eleves', 'https://x/ecole')` rend `https://x/eleves` : sans la
     * barre, le dernier segment passe pour un fichier et le préfixe de montage
     * disparaît. Une application servie sous un chemin — et un chemin de
     * résolution relatif à cette base — en dépend.
     */
    this.#baseUrl = withTrailingSlash(target.entry);
    this.#scope = await scopeOf(target.entry);
    await this.#page.goto(target.entry);
  }

  /**
   * What only a page reports: a new document. Every page of the context is
   * adopted, popups included: a popup that loads asks for the longer quiet
   * window too. A page that closes takes its requests in flight with it:
   * Chromium may never report their end. A new tab whose navigation turned
   * into a download is left without a document (`url() === ''`): it makes no
   * request, and the filters on that address keep it out of the load wait
   * and out of the zones. A page that still shows its document and starts a
   * download stays a page of the step.
   */
  #adopt(page: Page): void {
    if (this.#adopted.has(page)) return;
    this.#adopted.add(page);
    // The page under test is adopted while `newPage` runs, before it is known.
    const other = (): boolean => this.#page !== null && page !== this.#page;
    if (other()) this.#recent.set(page, Date.now());
    // A new document, not a same-document route change: those keep the
    // ordinary quiet window, as `networkidle` kept its state across them.
    page.on('domcontentloaded', () => {
      if (!this.#awaited(page)) return;
      this.#freshDocument = true;
      this.#lastActivity = Date.now();
    });
    page.once('close', () => {
      this.#lastActivity = Date.now();
      this.#recent.delete(page);
      for (const request of [...this.#inflight.keys()]) {
        if (this.#pageOf(request) === page) this.#inflight.delete(request);
      }
    });
  }

  /**
   * Whether `settle` waits for what `page` does: the page under test, a page
   * of the current step (`#recent`) for at most `LONG_LIVED_MS` since it
   * opened or navigated, as a request is awaited at most that long since it
   * started, or no page yet (a popup's own navigation, before Chromium
   * creates its page).
   */
  #awaited(page: Page | null): boolean {
    if (page === null || page === this.#page) return true;
    const since = this.#recent.get(page);
    return since !== undefined && Date.now() - since < LONG_LIVED_MS;
  }

  /**
   * Whether what `page` requests, logs, throws or asks is recorded: the page
   * under test, a page of the current step, or no page yet (a popup's own
   * navigation).
   */
  #observed(page: Page | null): boolean {
    return page === null || page === this.#page || this.#recent.has(page);
  }

  /** A new step begins at the first resolution or gesture after the previous step's gestures ended. */
  #stepBegins(): void {
    if (!this.#stepEnded) return;
    this.#stepEnded = false;
    this.#recent.clear();
  }

  /**
   * The page a request belongs to, `null` when Playwright cannot tell. The
   * navigation request of a popup has no frame yet: `frame()` throws until
   * the popup's first response, and must never be called unguarded.
   */
  #pageOf(request: Request): Page | null {
    try {
      return request.frame().page();
    } catch {
      return null;
    }
  }

  /** Where an entry comes from, when it is not the page under test. */
  #provenance(page: Page | null, request?: Request): { page?: string } {
    if (page === this.#page) return {};
    if (page !== null) return { page: page.url() };
    // A popup's own navigation, before the popup exists.
    return request?.isNavigationRequest() === true ? { page: request.url() } : {};
  }

  /**
   * Past `BUFFER`, the oldest entry that no verdict reads gives way first (a
   * successful response, a console warning): a burst of hundreds of requests
   * after a failure must not evict that failure before the step drains it.
   * Only a buffer full of failures drops a failure, and the newest still
   * fail the step.
   */
  #push<T>(buffer: T[], entry: T, benign: (each: T) => boolean): void {
    buffer.push(entry);
    if (buffer.length <= BUFFER) return;
    const oldest = buffer.findIndex(benign);
    buffer.splice(oldest === -1 ? 0 : oldest, 1);
  }

  /**
   * Écoute passive : rien n'est bloqué, rien n'est modifié.
   *
   * Sans ces observations, un écran vide parce qu'un appel a rendu 500 est
   * indiscernable d'un écran vide parce qu'il n'y a rien à montrer — et le
   * rapport d'échec dit « élément introuvable » là où la cause est ailleurs.
   *
   * On the context, not on the page under test: what a popup or a new tab
   * requests, logs or throws while it is a page of the current step
   * (`#observed`) counts for the step during which it happens, and the
   * requests in flight of a page of the current step are awaited by
   * `settle`. The requests a service worker makes itself are skipped, as
   * 0.6.0 never saw them; its console messages reach the page under test
   * (see `launch`), as in 0.6.0.
   */
  #watch(context: BrowserContext): void {
    const started = new WeakMap<object, number>();
    const ignored = (url: string): boolean => IGNORED.some((motif) => motif.test(url));
    const succeeded = (entry: NetworkEntry): boolean => entry.status !== null && entry.status < 400;
    const warning = (entry: ConsoleEntry): boolean => entry.level !== 'error';
    const fromWorker = (request: Request): boolean => request.serviceWorker() !== null;

    context.on('page', (page) => this.#adopt(page));

    // Every request is recorded; only those of an awaited page (`#awaited`)
    // keep `settle` waiting.
    context.on('request', (request) => {
      if (fromWorker(request)) return;
      const now = Date.now();
      started.set(request, now);
      const page = this.#pageOf(request);
      // A named window or tab that a gesture navigates again opens no new
      // page: its main frame's navigation request, started while the gesture
      // runs (see `#reaching`), makes it a page of the current step again. A
      // navigation that starts once the gesture returned (a form submitted
      // into it, a `window.open` after an answer) does not, nor does a reload
      // or redirect an earlier step's tab starts outside such a gesture (a
      // meta refresh, a timer), nor a same-document route change.
      if (
        this.#reaching > 0 &&
        page !== null &&
        page !== this.#page &&
        request.isNavigationRequest() &&
        request.frame() === page.mainFrame()
      ) {
        this.#recent.set(page, now);
      }
      if (this.#awaited(page)) this.#lastActivity = now;
      if (ignored(request.url()) || ENDLESS.has(request.resourceType())) return;
      this.#inflight.set(request, now);
    });

    // A request ends once, by one of these two: its response body fully
    // received, or its failure. `response` alone only says the headers came.
    const ended = (request: Request): void => {
      if (this.#awaited(this.#pageOf(request))) this.#lastActivity = Date.now();
      this.#inflight.delete(request);
    };
    context.on('requestfinished', (request) => {
      if (!fromWorker(request)) ended(request);
    });

    context.on('response', (response) => {
      const request = response.request();
      const url = request.url();
      if (fromWorker(request) || ignored(url)) return;
      const page = this.#pageOf(request);
      if (!this.#observed(page)) return;
      this.#push(
        this.#network,
        {
          method: request.method(),
          url,
          status: response.status(),
          durationMs: Date.now() - (started.get(request) ?? Date.now()),
          at: new Date().toISOString(),
          ...this.#provenance(page, request),
        },
        succeeded,
      );
    });

    context.on('requestfailed', (request) => {
      if (fromWorker(request)) return;
      ended(request);
      const url = request.url();
      if (ignored(url)) return;
      // Outside the page under test, a request the browser cancelled is not
      // a failure of the application: a new tab's navigation that turned into
      // a download, a popup that closed itself with a request in flight. What
      // the server refused, or a network error, still counts.
      const page = this.#pageOf(request);
      if (!this.#observed(page)) return;
      if (page !== this.#page && request.failure()?.errorText === 'net::ERR_ABORTED') return;
      // `status: null` : la requête n'a jamais abouti. Ce n'est pas la même
      // panne qu'un 500, et le rapport doit pouvoir les distinguer.
      this.#push(
        this.#network,
        {
          method: request.method(),
          url,
          status: null,
          durationMs: Date.now() - (started.get(request) ?? Date.now()),
          at: new Date().toISOString(),
          ...this.#provenance(page, request),
        },
        succeeded,
      );
    });

    // The page under test's messages are read from the page itself (see
    // `launch`). A message with no page comes from a service worker: the
    // page under test already received it if it is in the worker's scope.
    context.on('console', (message) => {
      const page = message.page();
      if (page === null || page === this.#page || !this.#observed(page)) return;
      this.#recordConsole(message, page);
    });

    // Une exception non rattrapée ne passe pas par console.error : sans cette
    // écoute, le symptôme le plus grave serait le seul à ne pas être vu.
    context.on('weberror', (error) => {
      const page = error.page();
      if (page === null || !this.#observed(page)) return;
      this.#push(
        this.#console,
        {
          level: 'error',
          text: error.error().message,
          at: new Date().toISOString(),
          ...this.#provenance(page),
        },
        warning,
      );
    });
  }

  #recordConsole(message: ConsoleMessage, page: Page): void {
    const level = message.type();
    if (level !== 'error' && level !== 'warning') return;
    this.#push(
      this.#console,
      { level, text: message.text(), at: new Date().toISOString(), ...this.#provenance(page) },
      (each) => each.level !== 'error',
    );
  }

  drainObservations(): Observations {
    const observations = { network: this.#network, console: this.#console };
    this.#network = [];
    this.#console = [];
    return observations;
  }

  async applyState(state: PreparedState): Promise<void> {
    const page = this.#activePage;
    const context = page.context();

    if (state.cookies !== undefined && state.cookies.length > 0) {
      const origin = new URL(this.#baseUrl);
      await context.addCookies(
        state.cookies.map((cookie) => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain ?? origin.hostname,
          path: cookie.path ?? '/',
          // Omis plutot que rendus explicites : laisser le navigateur appliquer
          // ses propres defauts quand l'appelant ne se prononce pas.
          ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
          ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
        })),
      );
    }

    if (state.storage !== undefined && Object.keys(state.storage).length > 0) {
      const entries = JSON.stringify(Object.entries(state.storage));
      // The init script covers the navigations to come; the direct write
      // covers the page already open. Both are needed. The script runs in
      // every frame and page of the context: only a document of the
      // application's origins receives the values, never a third-party frame
      // or another site opened in a tab. Those origins are the base URL's,
      // the one launch landed on, and the state's entry's. A base URL that
      // redirects (http to https, apex to www) lands elsewhere; the landed
      // origin is taken whatever it is, a sign-in page on another site
      // included: telling a sibling subdomain from another site would take
      // the public suffix list.
      const origins = new Set<string>();
      for (const url of [this.#baseUrl, page.url(), ...(state.entry !== undefined ? [new URL(state.entry, this.#baseUrl).toString()] : [])]) {
        const origin = originOf(url);
        if (origin !== null) origins.add(origin);
      }
      const allowed = JSON.stringify([...origins]);
      const script = `if (${allowed}.includes(location.origin)) for (const [k, v] of ${entries}) localStorage.setItem(k, v);`;
      await context.addInitScript({ content: script });
      await page.evaluate(script);
    }

    if (state.entry !== undefined) {
      await page.goto(new URL(state.entry, this.#baseUrl).toString());
      return;
    }

    // La page a été chargée par launch(), AVANT la pose de l'état : le code
    // d'amorçage de l'application a déjà lu des cookies et un storage absents.
    // Sans point d'entrée demandé, on recharge pour que l'application démarre
    // avec l'état réellement installé — sinon elle resterait rendue
    // « déconnectée » pour toute la durée du parcours.
    const applied =
      (state.cookies !== undefined && state.cookies.length > 0) ||
      (state.storage !== undefined && Object.keys(state.storage).length > 0);
    if (applied) await page.reload();
  }

  async #ensureCollector(): Promise<void> {
    const page = this.#activePage;
    const present = await page.evaluate(
      () => typeof (globalThis as PageGlobals).__qaiCollect === 'function',
    );
    if (!present) await page.evaluate(COLLECTOR_SOURCE);
  }

  async observe(options: ObserveOptions = {}): Promise<UISnapshot> {
    const page = this.#activePage;
    await this.#ensureCollector();

    const zones = options.zones === true;
    const opts: CollectOptions = { interactiveOnly: options.interactiveOnly ?? false, ...(zones ? { zones: true } : {}) };
    const unobserved: string[] = [];
    const root = await this.#read((known) =>
      page.evaluate(({ opts, known }): Read => {
        const globals = globalThis as PageGlobals;
        const collect = globals.__qaiCollect;
        if (collect === undefined) throw new Error('QAI collector missing from the page');
        const report = { changed: false };
        const closed = known ? { closed: globals.__qaiClosedHosts ?? new WeakSet<Element>() } : {};
        const value = collect(globalThis.document.body, { ...opts, ...closed, report });
        return { value, changed: report.changed };
      }, { opts, known }),
      zones ? unobserved : undefined,
    );

    const viewport = page.viewportSize() ?? { width: 0, height: 0 };
    const snapshot: UISnapshot = {
      platform: 'web',
      at: new Date().toISOString(),
      location: page.url(),
      viewport: { x: 0, y: 0, width: viewport.width, height: viewport.height },
      root,
    };
    if (zones) {
      if (await page.evaluate(contentOutsideBody)) unobserved.push('content outside the body element');
      unobserved.push(...this.#otherPages());
      if (unobserved.length > 0) snapshot.unobserved = unobserved;
    }

    if (options.screenshot === true) snapshot.screenshot = await page.screenshot();
    return snapshot;
  }

  /**
   * La cascade primary → repli, définie une seule fois.
   *
   * `resolve()` et `act()` doivent appliquer exactement les mêmes règles :
   * deux implémentations parallèles finiraient par diverger, et le moteur
   * agirait alors sur un élément différent de celui qu'il a validé.
   */
  async #pick(
    target: ResolvedTarget,
  ): Promise<{ locator: PWLocator | null; usedFallback: boolean; matches: number }> {
    const page = this.#activePage;
    const base = buildLocator(page, target.primary, false);
    const matches = await base.count();

    if (matches > 1 && target.primary.nth === undefined) {
      return { locator: null, usedFallback: false, matches };
    }

    if (matches >= 1) {
      const locator =
        target.primary.nth !== undefined ? base.nth(target.primary.nth) : base.first();
      return { locator, usedFallback: false, matches };
    }

    const fallback = target.fallback ? buildFallback(page, target.fallback) : null;
    if (fallback !== null && (await fallback.count()) >= 1) {
      return { locator: fallback.first(), usedFallback: true, matches: 0 };
    }

    return { locator: null, usedFallback: false, matches: 0 };
  }

  async resolve(target: ResolvedTarget): Promise<ResolveOutcome> {
    // Looking for the step's first target begins the step, as its first
    // gesture does: the engine resolves, settles and retries before it acts.
    this.#stepBegins();
    await this.#ensureCollector();
    const { locator, usedFallback, matches } = await this.#pick(target);

    if (locator === null) {
      return matches > 1
        ? { found: false, reason: 'ambiguous', matches }
        : { found: false, reason: 'no-match', matches: 0 };
    }

    const node = await this.#describe(locator);
    if (!node.state.visible) return { found: false, reason: 'not-visible', matches };
    return { found: true, node, usedFallback };
  }

  /**
   * La cible d'un geste, jugée comme Playwright agit (`action`) : il la survole
   * d'abord, et un script peut alors lever l'opacité d'un ancêtre — les
   * actions d'une ligne révélées par une classe posée au survol, un bandeau
   * qu'une minuterie fait apparaître. Sous un ancêtre transparent, le jugement
   * de 0.5.0 ; `observe`, que lisent les assertions, ne change pas.
   */
  async #describe(locator: PWLocator): Promise<UINode> {
    const opts: CollectOptions = { interactiveOnly: false, maxDepth: 0, action: true };
    return this.#read((known) =>
      locator.evaluate((el: Element, { opts, known }): Read => {
        const globals = globalThis as PageGlobals;
        const collect = globals.__qaiCollect;
        if (collect === undefined) throw new Error('QAI collector missing from the page');
        const report = { changed: false };
        const closed = known ? { closed: globals.__qaiClosedHosts ?? new WeakSet<Element>() } : {};
        const value = collect(el, { ...opts, ...closed, report });
        return { value, changed: report.changed };
      }, { opts, known }),
    );
  }

  /**
   * Une lecture qui connaît les racines fermées de la page.
   *
   * Les lister coûte un parcours de tout le DOM par Chromium : on ne le fait
   * que si un verdict diffère de celui de 0.5.0. Connaître un hôte de plus ne
   * peut que ramener des verdicts à celui de 0.5.0 — un chemin qui le traverse
   * n'est plus simple —, donc une lecture sans écart reste exacte. Sans
   * Chromium, ou si la liste échoue, le collecteur tient pour hôte tout élément
   * qui peut en porter une.
   */
  async #read(read: (known: boolean) => Promise<Read>, zones?: string[]): Promise<UINode> {
    const page = this.#activePage;
    this.#cdp ??= page
      .context()
      .newCDPSession(page)
      .catch(() => null);
    const session = await this.#cdp;
    if (zones !== undefined) {
      // Zones need every closed host, so the listing comes first. When it
      // fails, no closed host is marked: the whole screen says so instead.
      if (session === null) {
        zones.push('closed shadow roots not enumerable: no Chromium DevTools session');
        return (await read(false)).value;
      }
      const listed = await markClosedHosts(session, this.#marked).then(
        () => true,
        (error: unknown) => {
          zones.push(`closed shadow roots not enumerable: ${clipped(error instanceof Error ? error.message : String(error))}`);
          return false;
        },
      );
      return (await read(listed)).value;
    }
    const first = await read(session !== null);
    if (!first.changed || session === null) return first.value;
    const added = await markClosedHosts(session, this.#marked).catch(() => null);
    if (added === false) return first.value;
    return (await read(added === true)).value;
  }

  /**
   * Choisir par **libellé** d'abord, par valeur ensuite.
   *
   * `selectOption(string)` de Playwright apparie la *value* de l'option, qui
   * est un détail technique invisible de l'utilisateur — un outil d'intention
   * doit viser ce qui est affiché. L'ordre est donc libellé puis valeur : les
   * résolutions produites par le modèle décrivent ce qu'il a lu à l'écran, et
   * les anciennes, écrites par valeur, passent par le repli.
   *
   * Les options sont lues d'un coup avant de choisir. Tenter le libellé puis
   * rattraper l'erreur consommerait un délai d'attente complet — trente
   * secondes par `select` sur les résolutions existantes.
   */
  async #select(locator: PWLocator, option: string): Promise<void> {
    const labels = await locator.evaluate((element) =>
      element instanceof HTMLSelectElement
        ? Array.from(element.options).map((one) => (one.label || one.textContent) ?? '')
        : [],
    );

    const known = labels.some((label) => label.trim() === option);
    await locator.selectOption(known ? { label: option } : option);
  }

  async #locatorFor(target: ResolvedTarget): Promise<PWLocator> {
    const { locator, matches } = await this.#pick(target);
    if (locator !== null) return locator;
    throw new DriverError(
      matches > 1 ? `ambiguous target: ${matches} elements` : 'target not found, even via the fallback',
      'unresolved',
    );
  }

  /**
   * The zones no node anchors: each other page of the context still open and
   * holding a document, whenever it was opened (a tab an earlier step opened,
   * a named window a gesture navigated again), and each popup whose first
   * response has not come yet (its navigation request has no frame). The
   * page under test stays the launch page: what another page shows is not
   * observed. A page with no document (`url()` empty: a new tab whose
   * navigation turned into a download) shows nothing.
   */
  #otherPages(): string[] {
    const out: string[] = [];
    const page = this.#activePage;
    for (const other of page.context().pages()) {
      if (other === page || other.isClosed() || other.url() === '') continue;
      out.push(`other page open: ${clipped(addressOf(other.url()))}`);
    }
    for (const request of this.#inflight.keys()) {
      if (request.isNavigationRequest() && this.#pageOf(request) === null) {
        out.push(`a page is still opening: ${clipped(addressOf(request.url()))}`);
      }
    }
    return out;
  }

  async act(action: Action): Promise<void> {
    const page = this.#activePage;
    this.#stepBegins();
    const reaching = action.kind !== 'navigate' && action.kind !== 'expectDialog' && action.kind !== 'scrollTo';
    this.#acting += 1;
    if (reaching) this.#reaching += 1;
    try {
      await this.#perform(page, action);
    } finally {
      this.#acting -= 1;
      if (reaching) this.#reaching -= 1;
    }
  }

  async #perform(page: Page, action: Action): Promise<void> {
    switch (action.kind) {
      case 'navigate': {
        // The scheme of the written address, judged as the loader judges it:
        // the net for a resolution built in code.
        const refused = webNavigationIssue(action.to, 'navigate');
        if (refused !== null) throw new DriverError(refused, 'unsupported');
        const address = new URL(action.to, this.#baseUrl);
        // The base URL is the user's own choice, whatever its scheme. Under a
        // base that is not http(s) — a build opened from disk —, a path that
        // leaves the directory of the entry (`/etc/passwd`, `../..`) would
        // open another local file: only what stays under it is replayed.
        const web = address.protocol === 'http:' || address.protocol === 'https:' || address.href === 'about:blank';
        if (!web && !address.href.startsWith(this.#scope)) {
          throw new DriverError(
            `navigate "${action.to}" leaves the base URL ${this.#scope}: under a base that is not http(s), only a path that stays under the directory of the entry is replayed`,
            'unsupported',
          );
        }
        await page.goto(address.toString());
        return;
      }
      case 'press':
        await page.keyboard.press(action.key);
        return;
      case 'swipe':
        throw new DriverError('swipe does not exist on the web driver', 'unsupported');
      case 'expectDialog':
        // Rien n'est exécuté : on arme, le geste suivant déclenchera.
        this.#dialogs.push({
          response: action.response,
          ...(action.promptText !== undefined ? { promptText: action.promptText } : {}),
        });
        return;
      case 'click':
        await (await this.#locatorFor(action.target)).click();
        return;
      case 'fill':
        await (await this.#locatorFor(action.target)).fill(action.value);
        return;
      case 'select':
        await this.#select(await this.#locatorFor(action.target), action.option);
        return;
      case 'hover':
        await (await this.#locatorFor(action.target)).hover();
        return;
      case 'upload':
        // Le champ est très souvent masqué derrière un bouton stylé :
        // `setInputFiles` accepte l'élément invisible, contrairement à un clic.
        await (await this.#locatorFor(action.target)).setInputFiles(action.files);
        return;
      case 'scrollTo':
        await (await this.#locatorFor(action.target)).scrollIntoViewIfNeeded();
        return;
      default:
        // The type says this cannot happen; a resolution read from JSON can
        // say otherwise. A gesture skipped in silence would let the step go
        // on green: it raises.
        throw new DriverError(
          `unsupported action kind "${String((action as { kind?: unknown }).kind)}" on the web driver`,
          'unsupported',
        );
    }
  }

  /**
   * Wait until what the page started has finished, then a quiet window.
   *
   * Requests are those of the page under test and of the other pages of the
   * current step (`#recent`): a popup a gesture of the step opened is awaited
   * from its navigation request on, before its page even exists (Chromium
   * creates it at its first response), and its document must load as the
   * page under test's must. A tab an earlier step opened is not awaited.
   *
   * Settled means no request in flight and nothing started or finished for
   * `QUIET_MS` (`DOCUMENT_QUIET_MS` after a new document), counted from this
   * call at the earliest: the request event of a fetch the gesture fired may
   * still be on its way. What counts is the gap between the end of one
   * request and the start of the next: a page that polls settles between two
   * polls only if they leave that window empty. Bounded by `timeoutMs`; at
   * the bound we go on without throwing — the failure that follows is a more
   * reliable signal than a wait that never ends.
   *
   * Each request is awaited for at most `timeoutMs` (5 s at least) from its
   * own start, not from this call: a long-poll opened at page load, or any
   * request older than the bound, is not something the last gesture started,
   * and waiting for it again would cost the whole bound on every step.
   * Streams (`eventsource`) and the known noise in `IGNORED` are never
   * awaited.
   *
   * Then the browser's `networkidle` is awaited too, on the page under test
   * and within the same bound, as every settle did in 0.6.0: it returns at
   * once on a page that reached it since its document loaded, and costs the
   * bound on one that never does (a long-poll, dense polling, a request left
   * hanging). Such a page may still be delivering the outcome of the
   * gesture through a channel the gesture did not open — a status poll, an
   * answer pushed through a long-poll — so no look follows a settle earlier
   * than 0.6.0's did.
   */
  async settle(timeoutMs = 5000): Promise<void> {
    const page = this.#activePage;
    const started = Date.now();
    // A bound that is not a number (an unset variable read with `Number`)
    // counts as 0, never as no limit.
    const bound = Math.max(0, timeoutMs) || 0;
    const deadline = started + bound;
    // Never below the default bound: a short call (the engine's stability
    // check near the end of its window) must not disown a request that a
    // full settle would still await.
    const longLived = Math.max(bound, LONG_LIVED_MS);
    const quiet = async (): Promise<void> => {
      for (;;) {
        const now = Date.now();
        // Older than the bound: no longer awaited. Forgotten after a while, so a
        // request whose end Chromium never reports does not pile up.
        let pending = 0;
        for (const [request, since] of this.#inflight) {
          if (now - since < longLived) {
            if (this.#awaited(this.#pageOf(request))) pending += 1;
          } else if (now - since > FORGOTTEN_MS) this.#inflight.delete(request);
        }
        const quietSince = Math.max(this.#lastActivity, started);
        const needed = this.#freshDocument ? DOCUMENT_QUIET_MS : QUIET_MS;
        if (pending === 0 && now - quietSince >= needed) return;
        if (now >= deadline) return;
        await new Promise((resolve) => setTimeout(resolve, Math.min(SETTLE_POLL_MS, deadline - now)));
      }
    };
    await quiet();
    const left = deadline - Date.now();
    if (left > 0) {
      // A document committed during the wait may still be loading: its
      // subresources are requests, but its own parsing is not. A popup's of
      // the current step too; a page with no document (a download) never loads.
      const open = page
        .context()
        .pages()
        .filter((each) => !each.isClosed() && this.#awaited(each) && (each === page || each.url() !== ''));
      await Promise.all(
        open.map((each) =>
          each.waitForLoadState('load', { timeout: left }).catch(() => {
            // Bound reached, or the page closed: go on, as above.
          }),
        ),
      );
      // A document that loaded meanwhile asks for its longer window.
      if (this.#freshDocument) await quiet();
    }
    const rest = deadline - Date.now();
    if (rest > 0) {
      try {
        await page.waitForLoadState('networkidle', { timeout: rest });
      } catch {
        // Bound reached: go on, as above.
      }
    }
    this.#freshDocument = false;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
  }

  takePendingDialogs(): number {
    // Called at most once per step, by a replay and by `qai resolve`, after
    // the settle that follows its gestures.
    this.#stepEnded = true;
    const pending = this.#dialogs.length;
    this.#dialogs.length = 0;
    return pending;
  }

  async dispose(): Promise<void> {
    await this.#page?.context().close();
    await this.#browser?.close();
    this.#page = null;
    this.#browser = null;
    this.#cdp = null;
    this.#marked = { hosts: new Set() };
    this.#inflight.clear();
    this.#recent.clear();
    this.#stepEnded = false;
    this.#acting = 0;
    this.#reaching = 0;
    this.#freshDocument = true;
  }
}
