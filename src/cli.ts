import { spawn } from 'node:child_process';
import { readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { constants } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { capabilitiesProblem } from './driver/ios/capabilities.ts';
import { isAppPath, isBundleId } from './driver/ios/entry.ts';
import { IosDriver } from './driver/ios/IosDriver.ts';
import type { Driver, Platform } from './driver/types.ts';
import { PlaywrightWebDriver } from './driver/web/PlaywrightWebDriver.ts';
import { SecretRegistry, namedEnvValues, redactError } from './engine/assert.ts';
import { checkConsistency, formatIssue } from './engine/consistency.ts';
import { generateResolution } from './generate/generate.ts';
import type { SuiteItem } from './engine/suite.ts';
import { runSuite } from './engine/suite.ts';
import { ModelHealer } from './heal/ModelHealer.ts';
import { BudgetedProvider } from './model/budget.ts';
import type { ModelProvider, Pricing } from './model/types.ts';
import { CLI_PLATFORMS, loadConfig } from './config.ts';
import type { CliPlatform } from './config.ts';
import { artifactWriter } from './report/artifacts.ts';
import { formatJUnit } from './report/junit.ts';
import { formatMarkdown, linkableRunUrl } from './report/markdown.ts';
import { formatSuite, intentLabel } from './report/text.ts';
import { repairsToWrite } from './resolution/apply.ts';
import { loadResolution, ResolutionError } from './resolution/load.ts';
import { OBSERVATION_VERSION, observedUnder } from './resolution/types.ts';
import { saveResolution, saveResolutionUnder } from './resolution/save.ts';
import { loadScenario } from './scenario/load.ts';
import type { Scenario } from './scenario/types.ts';
import { authoredTexts, matchesTags, parseTags, runsOn } from './scenario/types.ts';
import type { StateProvider } from './state/types.ts';

const USAGE = `qai — QA agent

  qai run     <scenarios…> --base-url <url> [--heal --provider <module>]
  qai check   <scenarios…>
  qai resolve <scenarios…> --base-url <url> --provider <module>
  qai install-browser [--with-deps]   Chromium for the Playwright QAI runs

  iOS (experimental): --platform ios --app <bundle-id|path.app> instead of --base-url

<scenarios…> accepts files, directories, or a shell pattern.

Options
  --base-url <url>      root of the application under test
  --platform <p>        web (default) or ios (experimental, needs Appium)
  --app <id|path>       iOS app under test: bundle id, or a .app/.ipa path
  --device <udid|name>  iOS device or simulator (default: Appium's choice)
  --appium-url <url>    Appium server (default http://127.0.0.1:4723)
  --platform-version <v> iOS version to run on (appium:platformVersion)
  --capabilities <json> extra Appium session capabilities, as a JSON object
                        (e.g. '{"appium:noReset": true}'); merged over the
                        "capabilities" of qai.config.json, key by key
  --states <module>     module default-exporting a StateProvider, used to
                        install the state declared by "given"
  --provider <module>   module default-exporting a ModelProvider, and
                        optionally a "pricing" constant
  --tags <a,b>          run only the journeys carrying one of these tags
  --workers <n>         journeys in parallel (default: 4)
  --heal                repair stale targets; rewrite the resolution of each
                        journey that ends healed
  --max-cost <n>        model spend cap
  --attempts <n>        attempts per step during generation (default 5)
  --assert-timeout <ms> re-evaluation window for an assertion still false,
                        for rendering that finishes after the network is
                        quiet (default 5000); a passing absent,
                        noFailedRequests or noConsoleErrors is confirmed
                        after a second settle, even past the window
  --resolution <path>   force the resolution path (single scenario only)
  --config <path>       default: qai.config.json, searched upward
  --artifacts <dir>     where to store failure captures (default .qai/artifacts)
  --format <f>          text (default), json, markdown or junit
  --out <path>          write the report to a file
  --run-url <url>       link to the CI run, inserted into the markdown;
                        ignored unless it is a plain http(s) address
  --json                alias for --format json
  --strict              a repair fails the command, and so does an absent check
                        that cannot see everything (unobserved zones); on
                        resolve, a warning does, and nothing is written
  --headed              show the browser
  --version             print the QAI version

Exit codes: 0 passed or healed, 1 failed or inconsistent.
`;

/** Une résolution par plateforme : `<id>.web.json`, `<id>.ios.json`. */
function resolutionPathFor(scenarioPath: string, scenario: Scenario, platform: Platform): string {
  return join(dirname(scenarioPath), '.qai', 'resolutions', `${scenario.id}.${platform}.json`);
}

/** Un dossier vaut pour tous les scénarios qu'il contient. */
async function expand(paths: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const path of paths) {
    const info = await stat(path);
    if (!info.isDirectory()) {
      found.push(path);
      continue;
    }
    const entries = await readdir(path);
    for (const entry of entries.filter((name) => name.endsWith('.qai.yaml')).sort()) {
      found.push(join(path, entry));
    }
  }
  return found;
}

/**
 * Erreurs d'import qui disent « ce module n'est pas lu comme ESM », pas « ce
 * module est faux » : un `.ts` dans un projet `"type": "commonjs"` (le défaut
 * de `npm init`) échoue sur « Unexpected token 'export' », et un Node
 * antérieur à 22.18 ne sait pas ouvrir un `.ts` du tout.
 */
const FORMAT_ERRORS: ReadonlySet<string> = new Set(['ERR_REQUIRE_ESM', 'ERR_UNKNOWN_FILE_EXTENSION']);

/**
 * Le message brut de Node ne nomme ni la cause ni la sortie : l'utilisateur
 * qui suit le guide avec un `provider.ts` voit un jeton inattendu et rien
 * d'autre. Le message d'origine est gardé, l'indice s'y ajoute.
 */
async function importModule(path: string): Promise<Record<string, unknown>> {
  try {
    return (await import(pathToFileURL(resolvePath(path)).href)) as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!(error instanceof SyntaxError) && (code === undefined || !FORMAT_ERRORS.has(code))) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${path}: ${message}\n` +
        'hint: the module is loaded as ESM: name it .mts or .mjs, or set "type": "module" in its package.json; ' +
        `a .ts/.mts module needs Node >= 22.18 (this is ${process.versions.node})`,
      { cause: error },
    );
  }
}

async function loadModule<T>(path: string, kind: string): Promise<{ value: T; pricing?: Pricing }> {
  const module = await importModule(path);
  const exported = module['default'];
  const value = (typeof exported === 'function' ? await exported() : exported) as T;
  if (value === undefined || value === null) {
    throw new Error(`${path} must default-export a ${kind}`);
  }
  const pricing = module['pricing'] as Pricing | undefined;
  return pricing === undefined ? { value } : { value, pricing };
}

/**
 * La version du paquet, lue dans le `package.json` voisin.
 *
 * `../package.json` vaut depuis `src/cli.ts` comme depuis `dist/cli.js` : les
 * deux sont à un cran de la racine du paquet, et npm publie toujours
 * `package.json`. Lu à l'exécution plutôt qu'importé : aucun bundle ne peut
 * figer une version qui ne serait pas celle installée.
 */
async function packageVersion(): Promise<string> {
  const raw = await readFile(new URL('../package.json', import.meta.url), 'utf8');
  const version = (JSON.parse(raw) as { version?: unknown }).version;
  if (typeof version !== 'string') throw new Error('package.json carries no version');
  return version;
}

/**
 * Installe le Chromium du Playwright que QAI lance.
 *
 * QAI épingle sa version de Playwright : un projet qui en utilise une autre
 * garde la sienne en tête de node_modules, et npm niche celle de QAI sous
 * tilmiqai. `npx playwright install chromium` installe alors le navigateur
 * du projet, pas celui que QAI ouvre (« Executable doesn't exist »).
 * Résolu depuis ce module, comme l'est son import, Playwright est le bon.
 * Le reste de la ligne va à `playwright install` (--with-deps, --dry-run).
 */
async function installBrowser(args: string[]): Promise<number> {
  const manifest = createRequire(import.meta.url).resolve('playwright/package.json');
  const child = spawn(process.execPath, [join(dirname(manifest), 'cli.js'), 'install', 'chromium', ...args], {
    stdio: 'inherit',
  });
  // npx ne signale que qai : sans relais, l'installation survivrait à
  // l'annulation de l'étape.
  const relay = (signal: NodeJS.Signals): void => {
    child.kill(signal);
  };
  const relayed = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of relayed) process.on(signal, relay);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      // Tué par un signal : 128 + son numéro, comme le rapporte un shell.
      child.once('exit', (code, signal) => resolve(code ?? (signal === null ? 1 : 128 + constants.signals[signal])));
    });
  } finally {
    for (const signal of relayed) process.off(signal, relay);
  }
}

const FORMATS: ReadonlySet<string> = new Set(['text', 'json', 'markdown', 'junit']);

/**
 * A command that ends on an exception prints its message, and that line goes
 * to the log of a CI: an error of `launch` or of a state provider can copy an
 * environment value a scenario names. The message is rethrown with the values
 * the command learned masked, and without `cause`, which would carry the text
 * as it was raised.
 */
export async function main(argv: string[]): Promise<number> {
  const learned = new Set<string>();
  try {
    return await runCommand(argv, learned);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactError(message, new SecretRegistry([], learned)));
  }
}

async function runCommand(argv: string[], learned: Set<string>): Promise<number> {
  // Avant parseArgs : les options qui suivent sont celles de Playwright.
  if (argv[0] === 'install-browser') return installBrowser(argv.slice(1));

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'base-url': { type: 'string' },
      platform: { type: 'string' },
      app: { type: 'string' },
      device: { type: 'string' },
      'appium-url': { type: 'string' },
      'platform-version': { type: 'string' },
      capabilities: { type: 'string' },
      resolution: { type: 'string' },
      states: { type: 'string' },
      provider: { type: 'string' },
      tags: { type: 'string' },
      workers: { type: 'string' },
      'max-cost': { type: 'string' },
      attempts: { type: 'string' },
      'assert-timeout': { type: 'string' },
      heal: { type: 'boolean', default: false },
      config: { type: 'string' },
      artifacts: { type: 'string' },
      format: { type: 'string' },
      out: { type: 'string' },
      'run-url': { type: 'string' },
      json: { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      headed: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      version: { type: 'boolean', default: false },
    },
  });

  // Avant la configuration : savoir quelle QAI tourne doit rester possible
  // quand c'est justement le fichier de configuration qui est en cause.
  if (values.version === true) {
    process.stdout.write(`${await packageVersion()}\n`);
    return 0;
  }

  // Before the configuration too, for the same reason: the usage reads no
  // setting, and a refused file is when it is asked for.
  if (values.help === true) {
    process.stdout.write(USAGE);
    return 0;
  }

  const [command, ...scenarioArgs] = positionals;
  const { config } = await loadConfig(values.config);

  // Les options de la ligne de commande priment toujours sur le fichier.
  const settings = {
    baseUrl: values['base-url'] ?? config.baseUrl,
    states: values.states ?? config.states,
    provider: values.provider ?? config.provider,
    workers: values.workers !== undefined ? Number(values.workers) : config.workers,
    maxCost: values['max-cost'] !== undefined ? Number(values['max-cost']) : config.maxCost,
    attempts: values.attempts !== undefined ? Number(values.attempts) : config.attempts,
    assertTimeout:
      values['assert-timeout'] !== undefined
        ? Number(values['assert-timeout'])
        : config.assertTimeout,
    tags: parseTags(values.tags ?? config.tags),
    artifacts: values.artifacts ?? config.artifacts ?? '.qai/artifacts',
    strict: values.strict === true || config.strict === true,
    platform: values.platform ?? config.platform ?? 'web',
    app: values.app ?? config.app,
    device: values.device ?? config.device,
    appiumUrl: values['appium-url'] ?? config.appiumUrl,
    platformVersion: values['platform-version'] ?? config.platformVersion,
  };

  const requested = scenarioArgs.length > 0 ? scenarioArgs : (config.scenarios ?? []);

  // Un réglage numérique illisible doit arrêter la commande, pas se dissoudre :
  // « --workers abc » produisait une suite verte à zéro parcours, et
  // « --max-cost abc » désactivait le plafond que l'utilisateur croyait poser.
  const invalide = (flag: string, exige: string): number => {
    process.stderr.write(`${flag} requires ${exige}\n`);
    return 1;
  };
  // Number('') vaut 0 : une variable de CI non définie (« --assert-timeout
  // $QAI_TIMEOUT ») passerait la conversion et désactiverait la fenêtre en
  // silence. Le vide se refuse avant de convertir.
  const bruts: [string, string | undefined][] = [
    ['--workers', values.workers],
    ['--max-cost', values['max-cost']],
    ['--attempts', values.attempts],
    ['--assert-timeout', values['assert-timeout']],
    ['--app', values.app],
    ['--device', values.device],
    ['--appium-url', values['appium-url']],
    ['--platform-version', values['platform-version']],
  ];
  for (const [flag, raw] of bruts) {
    if (raw !== undefined && raw.trim() === '') return invalide(flag, 'a non-empty value');
  }
  const { workers, maxCost: plafond, attempts, assertTimeout } = settings;
  if (workers !== undefined && (!Number.isInteger(workers) || workers < 1)) {
    return invalide('--workers', 'an integer ≥ 1');
  }
  if (plafond !== undefined && (!Number.isFinite(plafond) || plafond <= 0)) {
    return invalide('--max-cost', 'a number > 0');
  }
  if (attempts !== undefined && (!Number.isInteger(attempts) || attempts < 1)) {
    return invalide('--attempts', 'an integer ≥ 1');
  }
  if (assertTimeout !== undefined && (!Number.isFinite(assertTimeout) || assertTimeout < 0)) {
    return invalide('--assert-timeout', 'a number of milliseconds ≥ 0');
  }
  // « --format xml » écrivait le rapport texte en l'annonçant « xml » : un
  // job qui attend du JUnit recevait autre chose sans que rien ne casse ici.
  if (values.format !== undefined && !FORMATS.has(values.format)) {
    return invalide('--format', 'text, json, markdown or junit');
  }
  // An address the markdown report will not link is said here, not refused:
  // the report is complete without its link, and a run is not worth losing
  // for it. Said nowhere, the missing link had no visible cause.
  if (
    values.format === 'markdown' &&
    values.json !== true &&
    values['run-url'] !== undefined &&
    linkableRunUrl(values['run-url']) === undefined
  ) {
    process.stderr.write(
      '--run-url is not a plain http(s) address (URL characters only, no space, bracket or parenthesis): the markdown report will carry no link\n',
    );
  }

  /**
   * Les capacités du drapeau complètent celles du fichier clé par clé : le
   * fichier porte ce qui vaut pour l'équipe (signature), le drapeau ce qui
   * vaut pour ce lancement. Une valeur illisible arrête la commande, comme un
   * réglage numérique ; une clé que QAI pose lui-même aussi.
   */
  let flagCapabilities: Record<string, unknown> | undefined;
  if (values.capabilities !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(values.capabilities);
    } catch {
      parsed = undefined;
    }
    const problem = parsed === undefined ? 'must be a JSON object' : capabilitiesProblem(parsed);
    if (problem !== undefined) {
      process.stderr.write(`--capabilities ${problem}, e.g. '{"appium:noReset": true}'\n`);
      return 1;
    }
    flagCapabilities = parsed as Record<string, unknown>;
  }
  const capabilities =
    config.capabilities === undefined && flagCapabilities === undefined
      ? undefined
      : { ...config.capabilities, ...flagCapabilities };

  /**
   * La plateforme se valide avant tout chargement, comme les réglages
   * numériques : une valeur inconnue retombant sur le web jouerait la suite
   * web en croyant tester l'application mobile.
   */
  if (!CLI_PLATFORMS.has(settings.platform)) return invalide('--platform', '"web" or "ios"');
  const platform = settings.platform as CliPlatform;
  if (platform === 'web') {
    // Un réglage iOS passé à une exécution web serait ignoré en silence :
    // l'utilisateur croirait viser son application et testerait le site.
    const iosOnly: [string, string | undefined][] = [
      ['--app', values.app],
      ['--device', values.device],
      ['--appium-url', values['appium-url']],
      ['--platform-version', values['platform-version']],
      ['--capabilities', values.capabilities],
    ];
    for (const [flag, given] of iosOnly) {
      if (given !== undefined) return invalide(flag, '--platform ios');
    }
  } else {
    if (values['base-url'] !== undefined) return invalide('--base-url', '--platform web (use --app on iOS)');
    if ((command === 'run' || command === 'resolve') && settings.app === undefined) {
      return invalide('--platform ios', '--app (a bundle id or a .app/.ipa path)');
    }
    const app = settings.app;
    if (app !== undefined && !isAppPath(app) && !isBundleId(app)) {
      return invalide('--app', 'a bundle id (com.example.app) or a .app/.ipa path');
    }
    const server = settings.appiumUrl;
    if (server !== undefined && !/^https?:\/\/[^/]/i.test(server)) {
      return invalide('--appium-url', 'an http(s) URL');
    }
    // Montrer le navigateur n'a pas de sens sur un simulateur : l'accepter
    // laisserait croire qu'il change quelque chose.
    if (values.headed === true) return invalide('--headed', '--platform web');
    // Un appareil ne joue qu'un parcours à la fois : quatre sessions sur le
    // même simulateur se voleraient l'écran et produiraient des verdicts faux.
    // Seul le drapeau est refusé : une valeur du fichier sert aussi au web
    // d'un même projet, elle est ramenée à 1 et on le dit.
    if (values.workers !== undefined && workers !== 1) {
      return invalide('--workers', '1 with --platform ios (one device runs one journey at a time)');
    }
    if (workers !== undefined && workers !== 1) {
      process.stderr.write(
        `"workers": ${workers} from qai.config.json is ignored on iOS: one device runs one journey at a time\n`,
      );
    }
    // Le pilote iOS n'observe ni réseau ni console : un garde-fou actif
    // passerait chaque étape faute d'avoir regardé. Refusé avant de lancer.
    const watchdogs = config.watchdogs;
    const watched = [watchdogs?.requestFailures, watchdogs?.consoleErrors].some(
      (level) => level !== undefined && level !== 'off',
    );
    if (watched && command === 'run') {
      process.stderr.write(
        'watchdogs in qai.config.json require --platform web: iOS does not observe network or console activity (set them to "off")\n',
      );
      return 1;
    }
  }
  if (command === undefined || requested.length === 0) {
    // Une invocation incomplète doit échouer : passer en silence ferait
    // qu'un job de CI mal configuré serait vert sans avoir rien testé.
    process.stdout.write(USAGE);
    return 1;
  }

  const paths = await expand(requested);
  if (paths.length === 0) {
    process.stderr.write('no scenarios found\n');
    return 1;
  }

  /**
   * Les scénarios sont chargés une fois, puis filtrés, pour les trois
   * commandes. Filtrer après chargement est ce qui permet de sélectionner par
   * tag : le tag vit dans le fichier, pas dans son nom.
   */
  const loaded: { path: string; scenario: Scenario }[] = [];
  for (const path of paths) loaded.push({ path, scenario: await loadScenario(path) });

  const tagged = loaded.filter((item) => matchesTags(item.scenario, settings.tags));
  if (tagged.length === 0) {
    // Sortir en 0 ferait qu'un tag mal orthographié rende un job de CI vert
    // sans avoir rien joué — exactement le mode de panne que l'outil existe
    // pour éviter.
    process.stderr.write(`no scenario carries the requested tags (${settings.tags.join(', ')})
`);
    return 1;
  }

  /**
   * Un parcours qui n'a rien à jouer ici est écarté, et dit l'être.
   *
   * Joué, il sautait chacune de ses étapes et sortait vert : une suite mixte
   * lancée sur iOS comptait ses parcours web comme réussis. Écarté en
   * silence, il disparaîtrait du compte sans que personne le sache. Et une
   * sélection qui n'en garde aucun échoue, comme un tag qui ne trouve rien.
   */
  const selected = tagged.filter((item) => runsOn(item.scenario, platform));
  for (const { scenario } of tagged) {
    if (!runsOn(scenario, platform)) {
      process.stderr.write(`${scenario.id}: skipped, no step runs on ${platform} ("platforms" or "only")\n`);
    }
  }
  if (selected.length === 0) {
    process.stderr.write(`no selected scenario runs on ${platform}\n`);
    return 1;
  }
  if (values.resolution !== undefined && selected.length > 1) {
    process.stderr.write('--resolution only applies to a single scenario\n');
    return 1;
  }

  const createDriver = (): Driver =>
    platform === 'ios'
      ? new IosDriver({
          ...(settings.appiumUrl !== undefined ? { serverUrl: settings.appiumUrl } : {}),
          ...(settings.device !== undefined ? { device: settings.device } : {}),
          ...(settings.platformVersion !== undefined ? { platformVersion: settings.platformVersion } : {}),
          ...(capabilities !== undefined ? { capabilities } : {}),
        })
      : new PlaywrightWebDriver(() => chromium.launch({ headless: values.headed !== true }));

  /**
   * Ce que le pilote lance : l'URL de base sur le web, l'application sur iOS.
   * Le même champ sert d'entrée à `launch` et de `baseUrl` au fournisseur
   * d'état, qui sait ainsi pour quelle cible préparer la session.
   */
  const entry = platform === 'ios' ? settings.app : settings.baseUrl;
  const entryFlag = platform === 'ios' ? '--app' : '--base-url';
  const viewport = platform === 'ios' ? undefined : { width: 1280, height: 800 };

  const maxCost = settings.maxCost;

  async function modelProvider(path: string): Promise<ModelProvider> {
    const { value, pricing } = await loadModule<ModelProvider>(path, 'ModelProvider');
    if (typeof value.complete !== 'function') {
      throw new Error(`${path} must default-export a ModelProvider`);
    }
    if (maxCost === undefined) return value;
    if (pricing === undefined) {
      throw new Error('--max-cost requires the provider module to export "pricing"');
    }
    return new BudgetedProvider(value, pricing, { maxCost });
  }

  const states =
    settings.states === undefined
      ? undefined
      : (await loadModule<StateProvider>(settings.states, 'StateProvider')).value;

  if (command === 'resolve') {
    // Un seul pour toute la commande : voir `SecretRegistry`.
    const knownSecrets = learned;
    const baseUrl = entry;
    if (baseUrl === undefined || settings.provider === undefined) {
      process.stderr.write(`${entryFlag} and --provider are required\n`);
      return 1;
    }
    const provider = await modelProvider(settings.provider);
    let failed = false;

    for (const { path, scenario } of selected) {
      const driver = createDriver();
      try {
        // Before the launch: an error of `launch` or of the state provider
        // ends the command before generation has learned anything, and is
        // masked with what is known by then.
        new SecretRegistry([], knownSecrets).addAll(namedEnvValues(authoredTexts(scenario, driver.platform)));
        await driver.launch({ entry: baseUrl, ...(viewport !== undefined ? { viewport } : {}) });

        // Générer sans installer l'état déclaré produirait une résolution
        // pour un écran que le scénario ne verra jamais.
        if (scenario.given !== undefined) {
          if (states === undefined) {
            process.stderr.write(
              `${scenario.id}: the scenario declares "given", --states is required\n`,
            );
            failed = true;
            continue;
          }
          await driver.applyState(
            await states.prepare({ scenarioId: scenario.id, baseUrl, given: scenario.given }),
          );
        }

        const result = await generateResolution({
          scenario,
          driver,
          provider,
          knownSecrets,
          // Même base qu'au rejeu, sans quoi un chemin de fixture écrit ici ne
          // désigne pas le même fichier là-bas.
          baseDir: dirname(path),
          // Ramène une navigation absolue à un chemin : sinon la résolution
          // porte le port de développement et ne rejoue que sur cette machine.
          // Web seulement : sur iOS, l'entrée est un bundle, pas une base. La
          // génération l'ignore déjà hors du web (`checkBaseFor`, relativisation
          // web seule) ; ceci n'est qu'une seconde garde, sans effet observable.
          ...(platform === 'web' ? { baseUrl } : {}),
          ...(settings.attempts !== undefined ? { attemptsPerStep: settings.attempts } : {}),
        });

        process.stdout.write(`${scenario.id}\n`);
        for (const step of result.steps) {
          const mark = step.status === 'resolved' ? '✓' : step.status === 'skipped' ? '⊘' : '✖';
          // Le nombre de tentatives est affiché dès qu'il en a fallu plus
          // d'une : sans lui, une consigne qui se dégrade — donc un besoin
          // croissant de reprises — serait absorbée en silence par le budget.
          const tries = step.attempts > 1 ? `  (${step.attempts} attempts)` : '';
          process.stdout.write(
            `  ${mark} ${step.stepId.padEnd(4)} ${intentLabel(step)}${tries}\n`,
          );
          for (const rejection of step.rejections) {
            process.stdout.write(`        attempt rejected: ${rejection}\n`);
          }
          for (const warning of step.warnings) {
            process.stdout.write(`        warning: ${warning}\n`);
          }
          // Why the step failed: no check was written for it, the screen says
          // otherwise. Fix the application, or the expectation.
          for (const contradiction of step.contradicted ?? []) {
            process.stdout.write(`        ${contradiction}\n`);
          }
          for (const note of step.notes ?? []) {
            process.stdout.write(`        note: ${note}\n`);
          }
        }

        if (result.status !== 'complete') {
          process.stderr.write(`  incomplete resolution: nothing was written\n`);
          failed = true;
          continue;
        }

        // Sous --strict, ce qui serait seulement signalé bloque : une assertion
        // qui ne prouve peut-être rien n'entre pas dans un fichier versionné.
        // The flag only, not the configuration: there `strict` speaks of replay
        // (repairs, absent over unobserved zones), and a file written for CI
        // must not block a resolution run by hand.
        if (values.strict === true && result.steps.some((step) => step.warnings.length > 0)) {
          process.stderr.write(`  warnings under --strict: nothing was written\n`);
          failed = true;
          continue;
        }

        const out = values.resolution ?? resolutionPathFor(path, scenario, platform);
        await saveResolution(out, result.resolution);
        process.stdout.write(`  written to ${out}\n`);
      } finally {
        await driver.dispose();
      }
    }
    if (provider instanceof BudgetedProvider) {
      const spend = provider.spend;
      process.stdout.write(`model spend: ${spend.cost.toFixed(4)} (${spend.calls} calls)\n`);
    }
    return failed ? 1 : 0;
  }

  // `check` et `run` partagent le chargement et le contrôle de cohérence.
  const items: SuiteItem[] = [];
  let inconsistent = false;

  for (const { path, scenario } of selected) {
    const resolutionPath = values.resolution ?? resolutionPathFor(path, scenario, platform);

    /**
     * Un scénario sans résolution est un cas NORMAL d'une suite en cours
     * d'écriture, pas une panne d'outil.
     *
     * Laisser l'erreur de lecture remonter arrêtait la commande entière sur le
     * premier fichier manquant, en affichant un ENOENT brut : une suite où dix
     * parcours sur cinquante restent à résoudre devenait invérifiable dans son
     * ensemble, alors que c'est précisément là qu'on a besoin de savoir où on
     * en est. On le compte comme une incohérence de plus — la commande échoue
     * toujours, mais après avoir tout dit.
     */
    let resolution;
    try {
      resolution = await loadResolution(resolutionPath);
    } catch (error) {
      /**
       * A file refused by the loader is reported like an inconsistency, every
       * problem listed, and the command goes on with the other journeys: it
       * fails all the same, after saying everything.
       */
      if (error instanceof ResolutionError) {
        inconsistent = true;
        process.stderr.write(`${scenario.id}: ${error.message}\n`);
        continue;
      }
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      inconsistent = true;
      process.stderr.write(
        `${scenario.id}: no resolution — run "qai resolve" on this journey (${resolutionPath})\n`,
      );
      continue;
    }

    // Une résolution écrite sous une observation plus ancienne se recharge,
    // mais ses cibles ont pu être calculées sur un arbre que ce moteur ne
    // produit plus à l'identique — d'autres noms, une autre visibilité : le
    // rejeu peut passer au rouge sans qu'aucune régression n'existe. On le dit
    // clairement plutôt que de laisser deviner — régénérer avec « qai resolve »
    // réaligne le cache. Le seuil est la version d'observation, pas celle du
    // format : une montée de format qui ne touche pas l'observation ne périme
    // aucun fichier.
    const observed = observedUnder(resolution);
    if (observed < OBSERVATION_VERSION) {
      const written =
        resolution.observation === undefined
          ? `resolution is v${resolution.version ?? 1}`
          : `resolution was observed under v${observed}`;
      process.stderr.write(
        `${scenario.id}: ${written}, this QAI observes v${OBSERVATION_VERSION} — ` +
          `regenerate with "qai resolve" if assertions fail unexpectedly (${resolutionPath})\n`,
      );
    } else if (observed > OBSERVATION_VERSION) {
      // Écrit par un QAI plus récent : lisible, puisque le format l'est, mais
      // rejoué sous une observation plus ancienne que celle qui l'a produit.
      process.stderr.write(
        `${scenario.id}: resolution was observed under v${observed}, this QAI observes v${OBSERVATION_VERSION} — ` +
          `upgrade QAI if assertions fail unexpectedly (${resolutionPath})\n`,
      );
    }

    const issues = checkConsistency(scenario, resolution, platform);

    if (issues.length > 0) {
      inconsistent = true;
      process.stderr.write(`${scenario.id}: ${issues.length} inconsistency(ies)\n`);
      for (const issue of issues) process.stderr.write(`  • ${formatIssue(issue)}\n`);
      continue;
    }
    // Les chemins d'un téléversement sont relatifs au fichier scénario, pas au
    // répertoire d'où la commande est lancée.
    items.push({ scenario, resolution, resolutionPath, baseDir: dirname(path) });
  }

  if (command === 'check') {
    if (!inconsistent) process.stdout.write(`${items.length} journey(s) consistent.\n`);
    return inconsistent ? 1 : 0;
  }

  if (command !== 'run') {
    process.stderr.write(`unknown command "${command}"\n\n${USAGE}`);
    return 1;
  }

  // Rejouer sur une paire incohérente produit des verts qui ne prouvent rien.
  if (inconsistent) return 1;

  const baseUrl = entry;
  if (baseUrl === undefined) {
    process.stderr.write(`${entryFlag} is required\n`);
    return 1;
  }
  if (values.heal === true && settings.provider === undefined) {
    process.stderr.write('--heal requires --provider\n');
    return 1;
  }

  const provider =
    values.heal === true && settings.provider !== undefined
      ? await modelProvider(settings.provider)
      : undefined;

  const report = await runSuite({
    items,
    baseUrl,
    createDriver,
    knownSecrets: learned,
    ...(viewport !== undefined ? { viewport } : {}),
    ...(states !== undefined ? { states } : {}),
    ...(provider !== undefined
      ? { createHealer: (driver: Driver) => new ModelHealer({ driver, provider }) }
      : {}),
    ...(platform === 'ios'
      ? { workers: 1 }
      : settings.workers !== undefined
        ? { workers: settings.workers }
        : {}),
    ...(settings.assertTimeout !== undefined ? { assertTimeoutMs: settings.assertTimeout } : {}),
    ...(config.watchdogs !== undefined ? { watchdogs: config.watchdogs } : {}),
    // An `absent` that cannot see everything fails instead of warning.
    ...(settings.strict ? { strict: true } : {}),
    captureArtifact: artifactWriter(settings.artifacts),
  });

  const format = values.json === true ? 'json' : (values.format ?? 'text');
  const rendered =
    format === 'json'
      ? `${JSON.stringify(report, null, 2)}\n`
      : format === 'markdown'
        ? formatMarkdown(report, {
            ...(values['run-url'] !== undefined ? { runUrl: values['run-url'] } : {}),
            artifactName: 'qai-captures',
          })
        : format === 'junit'
          ? formatJUnit(report, { strict: settings.strict })
          : `${formatSuite(report)}\n`;

  if (values.out === undefined) process.stdout.write(rendered);
  else {
    await writeFile(values.out, rendered, 'utf8');
    process.stdout.write(`${formatSuite(report)}\n\n${format} report written to ${values.out}\n`);
  }
  if (provider instanceof BudgetedProvider) {
    const spend = provider.spend;
    process.stdout.write(`model spend: ${spend.cost.toFixed(4)} (${spend.calls} calls)\n`);
  }

  // Which files a repair rewrites, and with what, is decided in one place:
  // only a journey that ended healed is written, a red one leaves its file
  // untouched. `runSuite` returns one entry per item, in the order of its
  // items, so no repair is skipped today: the report below is a guard, should
  // that change.
  const repairs = repairsToWrite(items, report.entries, OBSERVATION_VERSION);
  for (const write of repairs.writes) {
    await saveResolutionUnder(write.path, write.resolution, write.observation);
  }
  for (const path of repairs.skipped) {
    process.stderr.write(
      `${path}: repair not written — the report entry does not line up with the journey it was run from\n`,
    );
  }
  if (repairs.skipped.length > 0) return 1;

  if (report.status === 'failed') return 1;
  if (report.status === 'healed' && settings.strict) return 1;
  return 0;
}

/**
 * Détecte si ce module est le script lancé, et non importé.
 *
 * `realpath` est indispensable : npm installe le binaire en **lien
 * symbolique** vers `dist/cli.js`, donc `argv[1]` est le lien tandis que
 * `import.meta.url` est la cible. Comparer les deux sans résoudre le lien fait
 * que le CLI ne démarre jamais une fois installé — ce qui ne se voit pas depuis
 * le dépôt, seulement depuis une installation propre.
 */
async function isEntryPoint(): Promise<boolean> {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(await realpath(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

const invokedDirectly = await isEntryPoint();
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
