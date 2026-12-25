import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, beforeEach, describe, it } from 'node:test';
import { loadConfig } from './config.ts';
import { FakeAppium, fixture } from './driver/ios/fake-appium.ts';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));

/**
 * Un réglage numérique illisible doit arrêter la commande.
 *
 * « --workers abc » produisait une suite verte à zéro parcours — un typo dans
 * un job de CI rendait le pipeline vert sans exécuter aucun test. Et
 * « --max-cost abc » désactivait silencieusement le plafond de dépense.
 */
async function qai(args: string[]): Promise<{ code: number; err: string }> {
  try {
    await run(process.execPath, [CLI, ...args]);
    return { code: 0, err: '' };
  } catch (error) {
    const failed = error as { code?: number; stderr?: string };
    return { code: failed.code ?? -1, err: failed.stderr ?? '' };
  }
}

describe('numeric flag validation', () => {
  const refuses: [string, string[]][] = [
    ['--workers non-numeric', ['run', 'x.qai.yaml', '--workers', 'abc']],
    ['--workers zero', ['run', 'x.qai.yaml', '--workers', '0']],
    ['--workers fractional', ['run', 'x.qai.yaml', '--workers', '2.5']],
    ['--max-cost non-numeric', ['run', 'x.qai.yaml', '--max-cost', 'abc']],
    ['--max-cost zero', ['run', 'x.qai.yaml', '--max-cost', '0']],
    ['--max-cost negative', ['run', 'x.qai.yaml', '--max-cost=-1']],
    ['--attempts zero', ['resolve', 'x.qai.yaml', '--attempts', '0']],
    ['--assert-timeout non-numeric', ['run', 'x.qai.yaml', '--assert-timeout', 'abc']],
    ['--assert-timeout negative', ['run', 'x.qai.yaml', '--assert-timeout=-5']],
    // Number('') vaut 0 : une variable de CI non définie désactiverait la
    // fenêtre en silence.
    ['--assert-timeout empty', ['run', 'x.qai.yaml', '--assert-timeout', '']],
    ['--workers blank', ['run', 'x.qai.yaml', '--workers', '  ']],
  ];

  for (const [nom, argv] of refuses) {
    it(`rejects ${nom}`, async () => {
      const { code, err } = await qai(argv);
      assert.equal(code, 1);
      assert.match(err, /requires/, 'the message must name the requirement');
    });
  }

  it('accepts --assert-timeout 0 (window disabled)', async () => {
    // « schema » ne contient aucun scénario : l'échec attendu est « aucun
    // scénario trouvé », pas un refus de validation.
    const { code, err } = await qai(['run', 'schema', '--assert-timeout', '0']);
    assert.equal(code, 1);
    assert.doesNotMatch(err, /requires/);
    assert.match(err, /no scenarios/);
  });
});

/**
 * The file is read strictly by every command, before anything runs: a dead or
 * mistyped key stops `run`, `check` and `resolve` alike, on stderr, with the
 * file and the key.
 */
describe('a refused configuration file', () => {
  let dir: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'qai-config-refused-'));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const command of ['run', 'check', 'resolve']) {
    it(`stops qai ${command}, naming the file and the key`, async () => {
      const config = join(dir, `${command}.json`);
      await writeFile(config, JSON.stringify({ stict: true, maxCost: '0.50', strict: 'true' }));
      const { code, err } = await qai([command, 'schema', '--config', config]);
      assert.equal(code, 1);
      assert.match(err, new RegExp(`${command}\\.json: unknown key "stict" — did you mean "strict"\\?`));
    });
  }

  it('stops the command on a file found by walking upward, not only on --config', async () => {
    const nested = join(dir, 'project', 'qa');
    await mkdir(nested, { recursive: true });
    await writeFile(join(dir, 'project', 'qai.config.json'), JSON.stringify({ strict: 'true' }));
    try {
      await run(process.execPath, [CLI, 'check', '.'], { cwd: nested });
      assert.fail('the command must not exit 0');
    } catch (error) {
      const failed = error as { code?: number; stderr?: string };
      assert.equal(failed.code, 1);
      assert.match(failed.stderr ?? '', /qai\.config\.json: strict must be true or false, got a string/);
    }
  });

  it('names the key of the file, not a flag, for a number out of range', async () => {
    const config = join(dir, 'range.json');
    await writeFile(config, JSON.stringify({ workers: 0 }));
    const { code, err } = await qai(['run', 'schema', '--config', config]);
    assert.equal(code, 1);
    assert.match(err, /range\.json: workers must be an integer ≥ 1, got 0/);
    assert.doesNotMatch(err, /--workers/);
  });

  /**
   * A value means the same thing in the file and on the command line: what a
   * flag refuses, its key refuses, and the other way round.
   */
  it('applies to the numbers of the file the bounds their flags apply', async () => {
    const keys: [string, string][] = [
      ['workers', '--workers'],
      ['maxCost', '--max-cost'],
      ['attempts', '--attempts'],
      ['assertTimeout', '--assert-timeout'],
    ];
    // Enough to tell the four rules apart: integer or not (1.5: a number ≥ 1
    // refuses 0.5 as an integer ≥ 1 does), and ≥ 1, > 0 or ≥ 0.
    const probes = [-1, 0, 0.5, 1, 1.5];
    const cases = keys.flatMap(([key, flag]) => probes.map((probe) => ({ key, flag, probe })));
    // `schema` holds no scenario: an accepted flag ends on "no scenarios".
    const byFlag = await Promise.all(
      cases.map(async ({ flag, probe }) => {
        const { err } = await qai(['run', 'schema', `${flag}=${probe}`]);
        assert.match(err, / requires |no scenarios/, `${flag}=${probe}`);
        return !/ requires /.test(err);
      }),
    );
    const config = join(dir, 'bounds.json');
    for (const [index, { key, flag, probe }] of cases.entries()) {
      await writeFile(config, JSON.stringify({ [key]: probe }));
      const byFile = await loadConfig(config).then(
        () => true,
        () => false,
      );
      const verdict = byFlag[index] === true ? 'accepted' : 'refused';
      assert.equal(byFile, byFlag[index], `"${key}": ${probe} must be ${verdict}, as ${flag} ${probe} is`);
    }
    assert.ok(byFlag.includes(true) && byFlag.includes(false), 'the probes cross the bounds');
  });

  it('still prints the usage: --help reads no setting', async () => {
    await mkdir(join(dir, 'help'), { recursive: true });
    await writeFile(join(dir, 'help', 'qai.config.json'), JSON.stringify({ stict: true }));
    const { stdout } = await run(process.execPath, [CLI, '--help'], { cwd: join(dir, 'help') });
    assert.match(stdout, /qai run {5}<scenarios…>/);
  });
});

/**
 * La plateforme se valide avant tout chargement : une valeur inconnue qui
 * retomberait sur le web jouerait la suite web en croyant tester l'application
 * mobile, et un réglage iOS passé au web serait ignoré en silence.
 */
describe('platform flag validation', () => {
  const refuses: [string, string[], RegExp][] = [
    ['an unknown platform', ['run', 'x.qai.yaml', '--platform', 'android'], /--platform requires "web" or "ios"/],
    ['ios run without --app', ['run', 'x.qai.yaml', '--platform', 'ios'], /--platform ios requires --app/],
    ['ios resolve without --app', ['resolve', 'x.qai.yaml', '--platform', 'ios'], /--platform ios requires --app/],
    ['an empty --app', ['run', 'x.qai.yaml', '--platform', 'ios', '--app', ''], /--app requires a non-empty value/],
    ['--app that is a URL', ['run', 'x.qai.yaml', '--platform', 'ios', '--app', 'http://localhost:3000'], /--app requires a bundle id/],
    ['--app on the web', ['run', 'x.qai.yaml', '--app', 'com.example.app'], /--app requires --platform ios/],
    ['--device on the web', ['run', 'x.qai.yaml', '--device', 'iPhone 16'], /--device requires --platform ios/],
    ['--appium-url on the web', ['run', 'x.qai.yaml', '--appium-url', 'http://127.0.0.1:4723'], /--appium-url requires --platform ios/],
    ['--base-url on iOS', ['run', 'x.qai.yaml', '--platform', 'ios', '--app', 'com.example.app', '--base-url', 'http://x'], /--base-url requires --platform web/],
    ['a non-http --appium-url', ['run', 'x.qai.yaml', '--platform', 'ios', '--app', 'com.example.app', '--appium-url', 'localhost:4723'], /--appium-url requires an http\(s\) URL/],
    ['several workers on iOS', ['run', 'x.qai.yaml', '--platform', 'ios', '--app', 'com.example.app', '--workers', '2'], /--workers requires 1 with --platform ios/],
    ['--platform-version on the web', ['run', 'x.qai.yaml', '--platform-version', '18.2'], /--platform-version requires --platform ios/],
    ['--capabilities on the web', ['run', 'x.qai.yaml', '--capabilities', '{"appium:noReset":true}'], /--capabilities requires --platform ios/],
    ['an empty --platform-version', ['run', 'x.qai.yaml', '--platform', 'ios', '--app', 'com.example.app', '--platform-version', ''], /--platform-version requires a non-empty value/],
  ];

  for (const [nom, argv, attendu] of refuses) {
    it(`rejects ${nom}`, async () => {
      const { code, err } = await qai(argv);
      assert.equal(code, 1);
      assert.match(err, attendu);
    });
  }

  it('accepts --platform ios with a bundle id or an app path', async () => {
    for (const app of ['com.example.app', 'build/Acme.app', 'Acme.ipa']) {
      // « schema » ne contient aucun scénario : l'échec attendu est « aucun
      // scénario trouvé », pas un refus de validation.
      const { code, err } = await qai(['run', 'schema', '--platform', 'ios', '--app', app]);
      assert.equal(code, 1);
      assert.doesNotMatch(err, /requires/);
      assert.match(err, /no scenarios/);
    }
  });

  it('does not require --app to check consistency', async () => {
    const { err } = await qai(['check', 'schema', '--platform', 'ios']);
    assert.doesNotMatch(err, /requires/);
    assert.match(err, /no scenarios/);
  });

  /** Une résolution par plateforme : la version iOS ne doit jamais écraser la web. */
  it('reads the iOS resolution from <id>.ios.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qai-ios-'));
    try {
      const path = join(dir, 'login.qai.yaml');
      await writeFile(path, 'id: login\ntitle: Sign in\nsteps:\n  - id: s1\n    do: sign in\n');
      const ios = await qai(['check', path, '--platform', 'ios']);
      assert.equal(ios.code, 1);
      assert.match(ios.err, /login: no resolution .*login\.ios\.json/);
      const web = await qai(['check', path]);
      assert.match(web.err, /login\.web\.json/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Un format inconnu écrivait le rapport texte en l'annonçant sous le nom
 * demandé : « xml report written to r.out », sortie 0.
 */
describe('--format validation', () => {
  for (const format of ['xml', 'JSON', '']) {
    it(`rejects --format "${format}"`, async () => {
      const { code, err } = await qai(['run', 'x.qai.yaml', '--format', format]);
      assert.equal(code, 1);
      assert.match(err, /--format requires text, json, markdown or junit/);
    });
  }

  it('accepts each documented format', async () => {
    for (const format of ['text', 'json', 'markdown', 'junit']) {
      // « schema » ne contient aucun scénario : l'échec attendu est « aucun
      // scénario trouvé », pas un refus de validation.
      const { code, err } = await qai(['run', 'schema', '--format', format]);
      assert.equal(code, 1);
      assert.doesNotMatch(err, /requires/);
      assert.match(err, /no scenarios/);
    }
  });

  // The markdown report links the run only when the address cannot end the
  // link or start something else. An address it drops is said, not refused:
  // dropped in silence, the missing link had no visible cause.
  it('says when --run-url cannot be linked, without refusing it', async () => {
    for (const url of ['javascript:alert(1)', 'https://ci.example/job/QA (nightly)/12/', 'http://[::1]:8080/job/x/1/']) {
      const { code, err } = await qai(['run', 'schema', '--format', 'markdown', '--run-url', url]);
      assert.equal(code, 1);
      assert.match(err, /--run-url is not a plain http\(s\) address .*the markdown report will carry no link/);
      assert.match(err, /no scenarios/, 'the command goes on');
    }

    const { err } = await qai(['run', 'schema', '--format', 'markdown', '--run-url', 'https://ci.example/acme/shop/actions/runs/7']);
    assert.doesNotMatch(err, /--run-url/);
    // No other format reads the address.
    const text = await qai(['run', 'schema', '--run-url', 'javascript:alert(1)']);
    assert.doesNotMatch(text.err, /--run-url/);
  });
});

/**
 * Sans version affichable, un rapport de bogue ne dit pas quelle QAI a
 * tourné — or 0.3 et 0.4 ne lisent pas les mêmes résolutions.
 */
describe('--version', () => {
  it('prints the package version and exits 0', async () => {
    const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
      version: string;
    };
    const { code, out } = await cli(['--version']);
    assert.equal(code, 0);
    assert.equal(out, `${pkg.version}\n`);
  });

  it('answers even when the configuration file is broken', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qai-version-'));
    try {
      await writeFile(join(dir, 'qai.config.json'), '{ not json');
      const { code, out } = await cli(['--version'], dir);
      assert.equal(code, 0);
      assert.match(out, /^\d+\.\d+\.\d+/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Un module d'état ou de modèle écrit en TypeScript, dans un projet que
 * `npm init` a déclaré CommonJS, échouait sur « Unexpected token 'export' »
 * sans dire pourquoi ni comment s'en sortir.
 */
describe('module loading hint', () => {
  let dir: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'qai-esm-'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'app', type: 'commonjs' }));
    await writeFile(join(dir, 'login.qai.yaml'), LOGIN_SCENARIO);
    const module = 'export default { async prepare() { return {}; } };\n';
    await writeFile(join(dir, 'states.ts'), module);
    await writeFile(join(dir, 'states.mts'), module);
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('says the module must be ESM when it cannot be read as one', async () => {
    const { code, err } = await cli(['check', 'login.qai.yaml', '--states', './states.ts'], dir);
    assert.equal(code, 1);
    assert.match(err, /\.\/states\.ts: /);
    assert.match(err, /hint: the module is loaded as ESM: name it \.mts or \.mjs, or set "type": "module"/);
    assert.match(err, /needs Node >= 22\.18/);
  });

  it('loads the same module once it is ESM, without the hint', async () => {
    const { err } = await cli(['check', 'login.qai.yaml', '--states', './states.mts'], dir);
    assert.doesNotMatch(err, /hint:/);
    // Le chargement est passé : la commande s'arrête plus loin, sur la
    // résolution absente.
    assert.match(err, /login: no resolution/);
  });

  it('leaves an error that is not about the module format untouched', async () => {
    const { code, err } = await cli(['check', 'login.qai.yaml', '--states', './missing.mjs'], dir);
    assert.equal(code, 1);
    assert.doesNotMatch(err, /hint:/);
  });
});

async function cli(args: string[], cwd?: string): Promise<{ code: number; out: string; err: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], cwd !== undefined ? { cwd } : {});
    return { code: 0, out: stdout, err: stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, out: failed.stdout ?? '', err: failed.stderr ?? '' };
  }
}

const LOGIN_SCENARIO = 'id: login\ntitle: Sign in\nsteps:\n  - id: s1\n    do: sign in\n    expect: the form is shown\n';

const SIGN_IN = { primary: { role: 'button', name: 'Sign In' } };

function iosResolution(platform: 'ios' | 'web'): string {
  return JSON.stringify({
    scenario: 'login',
    platform,
    recordedAt: '2026-10-02T00:00:00.000Z',
    steps: {
      s1: {
        actions: [{ kind: 'click', target: SIGN_IN }],
        assertions: { 'the form is shown': { check: 'visible', target: SIGN_IN.primary } },
      },
    },
  });
}

/**
 * Les réglages iOS se valident sur leur valeur effective, et le CLI construit
 * réellement le pilote iOS à partir d'eux : le faux Appium tourne dans ce
 * processus, le CLI dans un autre.
 */
describe('iOS command line', () => {
  let dir: string;
  let fake: FakeAppium;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'qai-ios-cli-'));
    await writeFile(join(dir, 'login.qai.yaml'), LOGIN_SCENARIO);
    fake = await FakeAppium.start(fixture('login.xml'));
  });

  after(async () => {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    fake.reset();
    fake.source = fixture('login.xml');
    fake.alert = null;
  });

  it('refuses --headed on iOS', async () => {
    const { code, err } = await cli(['run', 'x.qai.yaml', '--platform', 'ios', '--app', 'com.example.app', '--headed']);
    assert.equal(code, 1);
    assert.match(err, /--headed requires --platform web/);
  });

  it('refuses active watchdogs from the config file on an iOS run', async () => {
    const config = join(dir, 'watchdogs.json');
    await writeFile(config, JSON.stringify({ platform: 'ios', app: 'com.example.app', watchdogs: { requestFailures: 'fail' } }));
    const { code, err } = await cli(['run', 'x.qai.yaml', '--config', config]);
    assert.equal(code, 1);
    assert.match(err, /watchdogs in qai\.config\.json require --platform web/);
  });

  it('brings workers from the config file down to 1 on iOS, and says so', async () => {
    const config = join(dir, 'workers.json');
    await writeFile(config, JSON.stringify({ platform: 'ios', app: 'com.example.app', workers: 4 }));
    const { code, err } = await cli(['run', 'schema', '--config', config]);
    assert.equal(code, 1);
    assert.doesNotMatch(err, /--workers requires/);
    assert.match(err, /"workers": 4 from qai\.config\.json is ignored on iOS/);
    assert.match(err, /no scenarios/);
  });

  it('refuses --capabilities that is not a JSON object, or that overrides what QAI sets', async () => {
    const ios = ['run', 'x.qai.yaml', '--platform', 'ios', '--app', 'com.example.app'];
    const cases: [string, RegExp][] = [
      ['appium:noReset', /--capabilities must be a JSON object/],
      ['[1]', /--capabilities must be a JSON object/],
      ['', /--capabilities must be a JSON object/],
      ['{"platformName":"Android"}', /--capabilities "platformName" is set by QAI/],
      ['{"appium:bundleId":"com.other"}', /--capabilities "appium:bundleId" is set by QAI \(use --app\)/],
    ];
    for (const [raw, expected] of cases) {
      const { code, err } = await cli([...ios, '--capabilities', raw]);
      assert.equal(code, 1, raw);
      assert.match(err, expected);
    }
    assert.deepEqual(fake.calls, []);
  });

  /**
   * Le fichier porte ce qui vaut pour l'équipe, le drapeau ce qui vaut pour ce
   * lancement : les deux arrivent dans la session, le drapeau l'emportant clé
   * par clé.
   */
  it('sends the capabilities of the file and the flag, and the platform version, to the session', async () => {
    const suite = join(dir, 'capabilities');
    await mkdir(join(suite, '.qai', 'resolutions'), { recursive: true });
    await writeFile(join(suite, 'login.qai.yaml'), LOGIN_SCENARIO);
    await writeFile(join(suite, '.qai', 'resolutions', 'login.ios.json'), iosResolution('ios'));
    const config = join(suite, 'qai.config.json');
    await writeFile(
      config,
      JSON.stringify({ capabilities: { 'appium:noReset': false, 'appium:xcodeOrgId': 'ABCDE12345' }, platformVersion: '17.5' }),
    );
    const { code, out, err } = await cli([
      'run', join(suite, 'login.qai.yaml'), '--config', config,
      '--platform', 'ios', '--app', 'com.example.acme', '--appium-url', fake.url,
      '--platform-version', '18.2', '--capabilities', '{"appium:noReset":true,"appium:newCommandTimeout":300}',
      '--artifacts', join(dir, 'artifacts'),
    ]);
    assert.equal(code, 0, `${out}\n${err}`);
    assert.deepEqual((fake.calls[0]?.body as { capabilities: { alwaysMatch: unknown } }).capabilities.alwaysMatch, {
      'appium:noReset': true,
      'appium:xcodeOrgId': 'ABCDE12345',
      'appium:newCommandTimeout': 300,
      platformName: 'iOS',
      'appium:automationName': 'XCUITest',
      'appium:bundleId': 'com.example.acme',
      'appium:platformVersion': '18.2',
    });
  });

  it('refuses a resolution written for another platform', async () => {
    const forced = join(dir, 'login.web.json');
    await writeFile(forced, iosResolution('web'));
    const { code, err } = await cli(['check', join(dir, 'login.qai.yaml'), '--platform', 'ios', '--resolution', forced]);
    assert.equal(code, 1);
    assert.match(err, /written for another platform \(web ≠ ios\)/);
  });

  /**
   * La cohérence se juge sur la plateforme jouée, pas sur le web : la même
   * étape, sans intention sur iOS, n'y a aucun geste, et en garder un est une
   * incohérence ; une navigation relative n'y désigne rien.
   */
  it('checks consistency against the iOS shape of each step', async () => {
    const scenario = join(dir, 'verify', 'login.qai.yaml');
    await mkdir(dirname(scenario), { recursive: true });
    await writeFile(
      scenario,
      'id: login\ntitle: Sign in\nsteps:\n  - id: s1\n    per_platform:\n      web: open the login page\n    expect: the form is shown\n',
    );
    const shown = { 'the form is shown': { check: 'visible', target: SIGN_IN.primary } };
    const resolution = async (platform: string, actions: unknown[]): Promise<string> => {
      const path = join(dir, 'verify', `${platform}-${actions.length}.json`);
      await writeFile(
        path,
        JSON.stringify({
          version: 3,
          scenario: 'login',
          platform,
          recordedAt: '2026-10-02T00:00:00.000Z',
          steps: { s1: { actions, assertions: shown } },
        }),
      );
      return path;
    };

    const empty = await cli(['check', scenario, '--platform', 'ios', '--resolution', await resolution('ios', [])]);
    assert.equal(empty.code, 0, empty.err);
    assert.match(empty.out, /1 journey\(s\) consistent/);

    const stale = await cli([
      'check', scenario, '--platform', 'ios', '--resolution', await resolution('ios', [{ kind: 'click', target: SIGN_IN }]),
    ]);
    assert.equal(stale.code, 1);
    assert.match(stale.err, /step "s1": verification-only step, but the cached resolution still has 1 action/);

    // Sur le web, la même étape a une intention : zéro geste y est un manque.
    const web = await cli(['check', scenario, '--resolution', await resolution('web', [])]);
    assert.equal(web.code, 1);
    assert.match(web.err, /step "s1": no actions, but the step has an intent/);
  });

  it('refuses a relative navigate in an iOS resolution at check time', async () => {
    const path = join(dir, 'relative.ios.json');
    await writeFile(
      path,
      JSON.stringify({
        scenario: 'login',
        platform: 'ios',
        recordedAt: '2026-10-02T00:00:00.000Z',
        steps: {
          s1: {
            actions: [{ kind: 'navigate', to: 'orders' }],
            assertions: { 'the form is shown': { check: 'visible', target: SIGN_IN.primary } },
          },
        },
      }),
    );
    const { code, err } = await cli(['check', join(dir, 'login.qai.yaml'), '--platform', 'ios', '--resolution', path]);
    assert.equal(code, 1);
    assert.match(err, /navigate "orders" is a relative path/);
  });

  it('replays a verification-only step on iOS without touching the app', async () => {
    const scenario = join(dir, 'replay', 'login.qai.yaml');
    await mkdir(join(dir, 'replay', '.qai', 'resolutions'), { recursive: true });
    await writeFile(
      scenario,
      'id: login\ntitle: Sign in\nsteps:\n  - id: s1\n    per_platform:\n      web: open the login page\n    expect: on the login screen\n',
    );
    await writeFile(
      join(dir, 'replay', '.qai', 'resolutions', 'login.ios.json'),
      JSON.stringify({
        version: 3,
        scenario: 'login',
        platform: 'ios',
        recordedAt: '2026-10-02T00:00:00.000Z',
        // Comparée brute : sur iOS, l'entrée de lancement n'est pas une base.
        steps: { s1: { actions: [], assertions: { 'on the login screen': { check: 'urlEquals', value: 'com.example.acme/Sign In' } } } },
      }),
    );
    const { code, out } = await cli([
      'run', scenario, '--platform', 'ios', '--app', 'com.example.acme', '--appium-url', fake.url,
      '--artifacts', join(dir, 'artifacts'), '--json',
    ]);
    assert.equal(code, 0, out);
    const report = JSON.parse(out) as { entries: { report: { steps: { stepId: string; status: string }[] } }[] };
    assert.deepEqual(
      report.entries[0]?.report.steps.map((step) => [step.stepId, step.status]),
      [['s1', 'passed']],
    );
    assert.equal(fake.commands().some((command) => /\/click$|\/value$|\/actions$/.test(command)), false);
  });

  it('runs a journey through the Appium server, device and app it was given', async () => {
    await mkdir(join(dir, '.qai', 'resolutions'), { recursive: true });
    await writeFile(join(dir, '.qai', 'resolutions', 'login.ios.json'), iosResolution('ios'));
    const { code, out } = await cli([
      'run', join(dir, 'login.qai.yaml'),
      '--platform', 'ios', '--app', 'com.example.acme', '--device', 'iPhone 16',
      '--appium-url', fake.url, '--artifacts', join(dir, 'artifacts'),
    ]);
    assert.equal(code, 0, out);
    assert.deepEqual((fake.calls[0]?.body as { capabilities: { alwaysMatch: unknown } }).capabilities.alwaysMatch, {
      platformName: 'iOS',
      'appium:automationName': 'XCUITest',
      'appium:bundleId': 'com.example.acme',
      'appium:deviceName': 'iPhone 16',
    });
    assert.ok(fake.commands().includes('POST /element/el-1/click'));
    assert.equal(fake.commands().at(-1), 'DELETE ');
  });

  /**
   * An Appium session that ends in the middle of a journey: every read of
   * the screen is refused from there on. The step being played fails with
   * what the driver says, and the journey keeps the step played before it.
   * The exit code was already 1: the journey was listed with an error and no
   * step.
   */
  it('exits 1 with the step shown failed when the session is lost in the middle of a journey', async () => {
    const lost = join(dir, 'lost');
    await mkdir(join(lost, '.qai', 'resolutions'), { recursive: true });
    await writeFile(
      join(lost, 'login.qai.yaml'),
      'id: login\ntitle: Sign in\nsteps:\n  - id: s1\n    do: sign in\n  - id: s2\n    do: sign in again\n  - id: s3\n    do: sign in once more\n',
    );
    await writeFile(
      join(lost, '.qai', 'resolutions', 'login.ios.json'),
      JSON.stringify({
        scenario: 'login',
        platform: 'ios',
        recordedAt: '2026-10-02T00:00:00.000Z',
        steps: Object.fromEntries(['s1', 's2', 's3'].map((id) => [id, { actions: [{ kind: 'click', target: SIGN_IN }] }])),
      }),
    );
    const flags = ['--platform', 'ios', '--app', 'com.example.acme', '--appium-url', fake.url];
    // The session ends once the second tap is made.
    const endSession = (): void => {
      fake.on('GET', /\/source$/, (_call, server) =>
        server.commands().filter((command) => /\/click$/.test(command)).length < 2
          ? undefined
          : { status: 404, value: { error: 'invalid session id', message: 'A session is either terminated or not started', stacktrace: '' } },
      );
    };

    endSession();
    const json = await cli(['run', join(lost, 'login.qai.yaml'), ...flags, '--json']);
    assert.equal(json.code, 1, json.out);
    const report = JSON.parse(json.out) as {
      status: string;
      entries: { error?: string; report: { status: string; steps: { stepId: string; status: string; error?: string }[] } | null }[];
    };
    assert.equal(report.status, 'failed');
    assert.equal(report.entries[0]?.error, undefined);
    assert.equal(report.entries[0]?.report?.status, 'failed');
    assert.deepEqual(
      report.entries[0]?.report?.steps.map((step) => [step.stepId, step.status]),
      [
        ['s1', 'passed'],
        ['s2', 'failed'],
        ['s3', 'skipped'],
      ],
    );
    assert.match(
      report.entries[0]?.report?.steps[1]?.error ?? '',
      /^the step could not be completed: .*A session is either terminated or not started/,
    );
    assert.equal(fake.commands().filter((command) => /\/click$/.test(command)).length, 2, 'the third step is not played');
    assert.equal(fake.commands().at(-1), 'DELETE ', 'the session is still closed');

    fake.reset();
    endSession();
    const text = await cli(['run', join(lost, 'login.qai.yaml'), ...flags]);
    assert.equal(text.code, 1, text.out);
    assert.match(text.out, /FAILED/);
    assert.match(text.out, /the step could not be completed: /);
    assert.doesNotMatch(text.out, /ERROR/);

    fake.reset();
    endSession();
    const junit = await cli(['run', join(lost, 'login.qai.yaml'), ...flags, '--format', 'junit']);
    assert.equal(junit.code, 1, junit.out);
    assert.equal(junit.out.match(/<testcase /g)?.length, 3, 'one test case per step');
    assert.match(junit.out, /<failure message="the step could not be completed: [^"]*" type="assertion">/);
    assert.doesNotMatch(junit.out, /type="error"/);
  });

  /**
   * Un parcours web d'une suite mixte, lancée sur iOS, sautait toutes ses
   * étapes et sortait vert. Il est écarté en le disant, et ne compte jamais
   * comme réussi ; une sélection qui n'en garde aucun échoue.
   */
  it('skips a journey with no step on iOS, and never reports it as passed', async () => {
    const suite = join(dir, 'mixed');
    await mkdir(join(suite, '.qai', 'resolutions'), { recursive: true });
    await writeFile(join(suite, 'login.qai.yaml'), LOGIN_SCENARIO);
    await writeFile(join(suite, '.qai', 'resolutions', 'login.ios.json'), iosResolution('ios'));
    await writeFile(
      join(suite, 'hover.qai.yaml'),
      'id: hover\ntitle: Quick view\nplatforms: [web]\nsteps:\n  - id: s1\n    do: hover the card\n',
    );
    await writeFile(
      join(suite, 'tooltip.qai.yaml'),
      'id: tooltip\ntitle: Tooltip\nsteps:\n  - id: s1\n    do: hover the help icon\n    only: [web]\n',
    );
    // Des résolutions présentes : sans le refus, elles seraient « cohérentes ».
    for (const id of ['hover', 'tooltip']) {
      await writeFile(
        join(suite, '.qai', 'resolutions', `${id}.ios.json`),
        JSON.stringify({ scenario: id, platform: 'ios', recordedAt: '2026-10-02T00:00:00.000Z', steps: {} }),
      );
    }
    const ios = ['--platform', 'ios', '--app', 'com.example.acme', '--appium-url', fake.url];

    for (const only of ['hover.qai.yaml', 'tooltip.qai.yaml']) {
      for (const command of ['run', 'check', 'resolve']) {
        fake.reset();
        const { code, out, err } = await cli([
          command, join(suite, only), ...ios, '--provider', join(dir, 'never.mjs'),
        ]);
        assert.equal(code, 1, `${command} ${only}: ${out}`);
        assert.doesNotMatch(out, /PASSED|consistent|written to/);
        assert.match(err, /: skipped, no step runs on ios \("platforms" or "only"\)/);
        assert.match(err, /no selected scenario runs on ios/);
        assert.deepEqual(fake.calls, []);
      }
    }

    fake.reset();
    const mixed = await cli(['run', suite, ...ios, '--artifacts', join(dir, 'artifacts'), '--json']);
    assert.equal(mixed.code, 0, mixed.err);
    const report = JSON.parse(mixed.out) as { entries: { scenarioId: string }[] };
    assert.deepEqual(report.entries.map((entry) => entry.scenarioId), ['login']);
    assert.match(mixed.err, /hover: skipped, no step runs on ios/);
    assert.match(mixed.err, /tooltip: skipped, no step runs on ios/);
  });

  it('writes what resolve produces on iOS to <id>.ios.json', async () => {
    const provider = join(dir, 'provider.mjs');
    await writeFile(
      provider,
      `export default {
  name: 'fixed',
  async complete() {
    return {
      output: { actions: [{ kind: 'click', target: ${JSON.stringify(SIGN_IN)} }], captures: {}, assertions: { 'the form is shown': { check: 'visible', target: ${JSON.stringify(SIGN_IN.primary)} } } },
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  },
};
`,
    );
    const scenario = join(dir, 'resolve', 'login.qai.yaml');
    await mkdir(dirname(scenario), { recursive: true });
    await writeFile(scenario, LOGIN_SCENARIO);
    const { code, out, err } = await cli([
      'resolve', scenario, '--platform', 'ios', '--app', 'com.example.acme', '--appium-url', fake.url, '--provider', provider,
    ]);
    assert.equal(code, 0, `${out}\n${err}`);
    const written = JSON.parse(await readFile(join(dir, 'resolve', '.qai', 'resolutions', 'login.ios.json'), 'utf8')) as {
      platform: string;
    };
    assert.equal(written.platform, 'ios');
  });

  /**
   * An expectation false on the screen, then a check revised to what the screen
   * showed: nothing is written, with or without --strict, and the command says
   * why.
   */
  it('writes nothing and fails when the screen contradicts an expectation', async () => {
    const provider = join(dir, 'fitting.mjs');
    const expectation = 'at least two sign-in buttons are shown';
    const count = (value: number) => ({ check: 'countAtLeast', target: SIGN_IN.primary, value });
    await writeFile(
      provider,
      `const outputs = [
  { actions: [{ kind: 'click', target: ${JSON.stringify(SIGN_IN)} }], assertions: { ${JSON.stringify(expectation)}: ${JSON.stringify(count(2))} } },
  { assertions: { ${JSON.stringify(expectation)}: ${JSON.stringify(count(1))} } },
];
let calls = 0;
export default {
  name: 'fitting',
  async complete() {
    return { output: outputs[Math.min(calls++, outputs.length - 1)], usage: { inputTokens: 1, outputTokens: 1 } };
  },
};
`,
    );
    const scenario = join(dir, 'contradicted', 'login.qai.yaml');
    await mkdir(dirname(scenario), { recursive: true });
    await writeFile(scenario, `id: login\ntitle: Sign in\nsteps:\n  - id: s1\n    do: sign in\n    expect: ${expectation}\n`);
    const flags = ['resolve', scenario, '--platform', 'ios', '--app', 'com.example.acme', '--appium-url', fake.url, '--provider', provider];
    const written = join(dir, 'contradicted', '.qai', 'resolutions', 'login.ios.json');

    for (const extra of [[], ['--strict']]) {
      const { code, out, err } = await cli([...flags, ...extra]);
      assert.equal(code, 1, `${out}\n${err}`);
      assert.match(out, /expectation contradicted by the screen: expected "at least two sign-in buttons are shown", observed: expected at least 2, observed 1/);
      assert.match(err, /incomplete resolution: nothing was written/);
      await assert.rejects(readFile(written, 'utf8'), { code: 'ENOENT' });
    }
  });

  it('writes nothing under --strict when a warning remains', async () => {
    const provider = join(dir, 'provider.mjs');
    const scenario = join(dir, 'strict', 'login.qai.yaml');
    await mkdir(dirname(scenario), { recursive: true });
    await writeFile(scenario, LOGIN_SCENARIO);
    const flags = ['resolve', scenario, '--platform', 'ios', '--app', 'com.example.acme', '--appium-url', fake.url, '--provider', provider];
    const written = join(dir, 'strict', '.qai', 'resolutions', 'login.ios.json');

    const strict = await cli([...flags, '--strict']);
    assert.equal(strict.code, 1, `${strict.out}\n${strict.err}`);
    assert.match(strict.out, /warning: /);
    assert.match(strict.err, /warnings under --strict: nothing was written/);
    await assert.rejects(readFile(written, 'utf8'), { code: 'ENOENT' });

    const config = join(dir, 'strict', 'qai.config.json');
    await writeFile(config, JSON.stringify({ strict: true }));
    const lenient = await cli([...flags, '--config', config]);
    assert.equal(lenient.code, 0, `the config speaks of repairs: ${lenient.out}\n${lenient.err}`);
    await readFile(written, 'utf8');
  });
});
