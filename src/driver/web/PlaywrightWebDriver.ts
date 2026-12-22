import { randomUUID } from 'node:crypto';
import type { Browser, CDPSession, Locator as PWLocator, Page, Request } from 'playwright';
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
  #page: Page | null = null;
  #baseUrl = '';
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
    this.#page = await context.newPage();
    /**
     * Sans écouteur, Playwright refuse automatiquement tout dialogue natif.
     * Le poser rend la décision au scénario — et le défaut reste le refus,
     * pour qu'un parcours qui n'a rien déclaré se comporte comme avant.
     */
    this.#page.on('dialog', (dialog) => {
      const policy = this.#dialogs.shift();
      void (policy?.response === 'accept' ? dialog.accept(policy.promptText) : dialog.dismiss());
    });

    this.#watch(this.#page);

    /**
     * La base est mémorisée avec une barre finale.
     *
     * `new URL('eleves', 'https://x/ecole')` rend `https://x/eleves` : sans la
     * barre, le dernier segment passe pour un fichier et le préfixe de montage
     * disparaît. Une application servie sous un chemin — et un chemin de
     * résolution relatif à cette base — en dépend.
     */
    this.#baseUrl = withTrailingSlash(target.entry);
    await this.#page.addInitScript({ content: COLLECTOR_SOURCE });
    await this.#page.goto(target.entry);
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
   */
  #watch(page: Page): void {
    const started = new WeakMap<object, number>();
    const ignored = (url: string): boolean => IGNORED.some((motif) => motif.test(url));
    const succeeded = (entry: NetworkEntry): boolean => entry.status !== null && entry.status < 400;
    const warning = (entry: ConsoleEntry): boolean => entry.level !== 'error';

    page.on('request', (request) => {
      const now = Date.now();
      started.set(request, now);
      this.#lastActivity = now;
      if (ignored(request.url()) || ENDLESS.has(request.resourceType())) return;
      this.#inflight.set(request, now);
    });

    // A request ends once, by one of these two: its response body fully
    // received, or its failure. `response` alone only says the headers came.
    const ended = (request: Request): void => {
      this.#lastActivity = Date.now();
      this.#inflight.delete(request);
    };
    page.on('requestfinished', ended);

    // A new document, not a same-document route change: those keep the
    // ordinary quiet window, as `networkidle` kept its state across them.
    page.on('domcontentloaded', () => {
      this.#freshDocument = true;
      this.#lastActivity = Date.now();
    });

    page.on('response', (response) => {
      const request = response.request();
      const url = request.url();
      if (ignored(url)) return;
      this.#push(
        this.#network,
        {
          method: request.method(),
          url,
          status: response.status(),
          durationMs: Date.now() - (started.get(request) ?? Date.now()),
          at: new Date().toISOString(),
        },
        succeeded,
      );
    });

    page.on('requestfailed', (request) => {
      ended(request);
      const url = request.url();
      if (ignored(url)) return;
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
        },
        succeeded,
      );
    });

    page.on('console', (message) => {
      const level = message.type();
      if (level !== 'error' && level !== 'warning') return;
      this.#push(this.#console, { level, text: message.text(), at: new Date().toISOString() }, warning);
    });

    // Une exception non rattrapée ne passe pas par console.error : sans cette
    // écoute, le symptôme le plus grave serait le seul à ne pas être vu.
    page.on('pageerror', (error) => {
      this.#push(
        this.#console,
        {
          level: 'error',
          text: error.message,
          at: new Date().toISOString(),
        },
        warning,
      );
    });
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
      // Le script d'initialisation couvre les navigations à venir ; l'écriture
      // directe couvre la page déjà ouverte. Les deux sont nécessaires.
      const script = `for (const [k, v] of ${entries}) localStorage.setItem(k, v);`;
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

    const opts: CollectOptions = { interactiveOnly: options.interactiveOnly ?? false };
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
    );

    const viewport = page.viewportSize() ?? { width: 0, height: 0 };
    const snapshot: UISnapshot = {
      platform: 'web',
      at: new Date().toISOString(),
      location: page.url(),
      viewport: { x: 0, y: 0, width: viewport.width, height: viewport.height },
      root,
    };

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
  async #read(read: (known: boolean) => Promise<Read>): Promise<UINode> {
    const page = this.#activePage;
    this.#cdp ??= page
      .context()
      .newCDPSession(page)
      .catch(() => null);
    const session = await this.#cdp;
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

  async act(action: Action): Promise<void> {
    const page = this.#activePage;

    switch (action.kind) {
      case 'navigate':
        await page.goto(new URL(action.to, this.#baseUrl).toString());
        return;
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
    }
  }

  /**
   * Wait until what the page started has finished, then a quiet window.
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
   * Then the browser's `networkidle` is awaited too, within the same bound,
   * as every settle did in 0.6.0: it returns at once on a page that reached
   * it since its document loaded, and costs the bound on one that never does
   * (a long-poll, dense polling, a request left hanging). Such a page may
   * still be delivering the outcome of the gesture through a channel the
   * gesture did not open — a status poll, an answer pushed through a
   * long-poll — so no look follows a settle earlier than 0.6.0's did.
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
          if (now - since < longLived) pending += 1;
          else if (now - since > FORGOTTEN_MS) this.#inflight.delete(request);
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
      try {
        // A document committed during the wait may still be loading: its
        // subresources are requests, but its own parsing is not.
        await page.waitForLoadState('load', { timeout: left });
      } catch {
        // Bound reached: go on, as above.
      }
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
    this.#freshDocument = true;
  }
}
