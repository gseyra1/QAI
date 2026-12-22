import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { parse } from 'yaml';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));

interface Step {
  name?: string;
  id?: string;
  env?: Record<string, string>;
  run?: string;
}

async function yamlOf<T>(path: string): Promise<T> {
  return parse(await readFile(join(ROOT, path), 'utf8')) as T;
}

/**
 * L'action GitHub n'est exercée en vrai que par son auto-test, sur un seul
 * jeu d'entrées : une entrée ajoutée ici mais jamais transmise au CLI
 * passerait inaperçue. On rejoue donc le script de l'étape tel qu'il est
 * écrit, avec un `npx` factice qui consigne ses arguments.
 */
describe('GitHub Action', () => {
  let dir: string;
  let replay: Step;
  let inputs: Record<string, { default?: string }>;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'qai-action-'));
    const action = await yamlOf<{ inputs: typeof inputs; runs: { steps: Step[] } }>('action.yml');
    inputs = action.inputs;
    const step = action.runs.steps.find((candidate) => candidate.id === 'qai');
    assert.ok(step?.run !== undefined, 'the replay step (id: qai) must exist');
    replay = step;
    await writeFile(join(dir, 'npx'), '#!/bin/bash\nprintf "%s\\n" "$@" > "$ARGS_FILE"\n');
    await chmod(join(dir, 'npx'), 0o755);
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Les arguments que le script passe à `qai`, un par élément. */
  async function argsFor(values: Record<string, string>): Promise<string[]> {
    const env: Record<string, string> = {
      PATH: `${dir}:${process.env['PATH'] ?? ''}`,
      ARGS_FILE: join(dir, 'args'),
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: join(dir, 'output'),
      RUN_URL: 'https://example.test/run/1',
      SCENARIOS: '',
      BASE_URL: 'http://127.0.0.1:8899/',
      CONFIG: '',
      STATES: '',
      PROVIDER: '',
      HEAL: 'false',
      STRICT: 'false',
      ...values,
    };
    await run('bash', ['-e', '-c', replay.run ?? ''], { env });
    return (await readFile(join(dir, 'args'), 'utf8')).split('\n').slice(0, -1);
  }

  it('declares a provider input and maps it through the environment, never inline', () => {
    assert.equal(inputs['provider']?.default, '');
    assert.equal(replay.env?.['PROVIDER'], '${{ inputs.provider }}');
    assert.doesNotMatch(replay.run ?? '', /\$\{\{/, 'no input is interpolated into the script');
  });

  it('passes --provider to qai, so heal works without a provider in qai.config.json', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const args = await argsFor({ PROVIDER: './qa/provider.mjs', HEAL: 'true' });
    const at = args.indexOf('--provider');
    assert.notEqual(at, -1, `--provider missing from ${JSON.stringify(args)}`);
    assert.equal(args[at + 1], './qa/provider.mjs');
    assert.ok(args.includes('--heal'));
  });

  it('keeps a hostile provider value a single word', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const hostile = './p.mjs $(touch pwned) ; echo x';
    const args = await argsFor({ PROVIDER: hostile });
    assert.equal(args[args.indexOf('--provider') + 1], hostile);
  });

  it('passes no --provider when the input is empty', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    assert.equal((await argsFor({})).includes('--provider'), false);
  });

  /**
   * En CI, npx installe sans demander ce qui manque : un `qai` absent serait
   * le paquet publié sous ce nom par n'importe qui, lancé avec les secrets
   * du job. `--no` l'interdit ; `--` empêche npx de garder pour lui un
   * `--help` ou un `--version` placé après.
   */
  it('runs only the installed qai, never one npx would fetch', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    assert.deepEqual((await argsFor({})).slice(0, 4), ['--no', '--', 'qai', 'run']);
  });
});

/**
 * L'installation et le navigateur, rejoués avec un `npm` factice : ce sont
 * les deux étapes qui décident QUEL QAI tourne — celui de la branche dans
 * l'auto-test, celui du registre pour un utilisateur — et avec quel Chromium.
 */
describe('GitHub Action install', () => {
  let bin: string;
  let workspace: string;
  const workspaces: string[] = [];
  let steps: Step[];
  let inputs: Record<string, { default?: string }>;

  before(async () => {
    bin = await mkdtemp(join(tmpdir(), 'qai-action-bin-'));
    const action = await yamlOf<{ inputs: typeof inputs; runs: { steps: Step[] } }>('action.yml');
    inputs = action.inputs;
    steps = action.runs.steps;
    // Le faux npm consigne ses arguments et pose le paquet là où un vrai
    // `npm i` le mettrait : rien avec INSTALLS=no, le paquet sans son binaire
    // construit avec INSTALLS=unbuilt — ce que donne une URL git —, un échec
    // avec INSTALLS=fail. `npm view` répond PUBLISHED, ou échoue avec
    // VIEW_FAILS, comme sans réseau.
    await writeFile(
      join(bin, 'npm'),
      [
        '#!/bin/bash',
        'if [ "$1" = view ]; then',
        '  printf "%s\\n" "$@" > "$NPM_ARGS.view"',
        '  [ -n "$VIEW_FAILS" ] && exit 1',
        '  printf "%s\\n" "$PUBLISHED"',
        '  exit 0',
        'fi',
        'printf "%s\\n" "$@" > "$NPM_ARGS"',
        '[ "$INSTALLS" = no ] && exit 0',
        '[ "$INSTALLS" = fail ] && { echo "npm error code ETARGET" >&2; exit 1; }',
        'mkdir -p node_modules/tilmiqai/dist node_modules/.bin',
        `echo '{"name":"tilmiqai","version":"9.9.9"}' > node_modules/tilmiqai/package.json`,
        '[ "$INSTALLS" = unbuilt ] || echo > node_modules/tilmiqai/dist/cli.js',
        'ln -s ../tilmiqai/dist/cli.js node_modules/.bin/qai',
        '',
      ].join('\n'),
    );
    await chmod(join(bin, 'npm'), 0o755);
  });

  after(async () => {
    for (const path of [bin, ...workspaces]) await rm(path, { recursive: true, force: true });
  });

  async function fresh(): Promise<void> {
    workspace = await mkdtemp(join(tmpdir(), 'qai-action-ws-'));
    workspaces.push(workspace);
  }

  function step(name: string): Step {
    const found = steps.find((candidate) => candidate.name === name);
    assert.ok(found?.run !== undefined, `the ${name} step must exist`);
    return found;
  }

  /** Le shell exact des étapes composites : un échec n'est pas masqué. */
  async function replay(name: string, env: Record<string, string>): Promise<{ stdout: string; npm: string[] }> {
    const { stdout } = await run('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', step(name).run ?? ''], {
      cwd: workspace,
      env: { PATH: `${bin}:${process.env['PATH'] ?? ''}`, NPM_ARGS: join(workspace, 'npm-args'), ...env },
    });
    const npm = await readFile(join(workspace, 'npm-args'), 'utf8').then(
      (text) => text.split('\n').slice(0, -1),
      () => [],
    );
    return { stdout, npm };
  }

  /**
   * Comme sur un runner : GITHUB_ACTION_PATH désigne le dossier de l'action,
   * ici le dépôt, et l'espace de travail porte le package.json du projet
   * testé, qui n'a rien à dire de la version de QAI.
   */
  async function install(values: Record<string, string>): Promise<{ stdout: string; npm: string[] }> {
    await fresh();
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ name: 'shop', version: '7.7.7' }));
    return replay('Install', { VERSION: '', PACKAGE: '', GITHUB_ACTION_PATH: ROOT, ...values });
  }

  /** Un dossier d'action dont le package.json dit ce qu'on veut. */
  async function actionDir(manifest: unknown): Promise<string> {
    const at = await mkdtemp(join(tmpdir(), 'qai-action-path-'));
    workspaces.push(at);
    if (manifest !== undefined) await writeFile(join(at, 'package.json'), JSON.stringify(manifest));
    return at;
  }

  it('declares a package input and maps it through the environment, never inline', () => {
    assert.equal(inputs['package']?.default, '', 'users keep the registry install by default');
    assert.equal(inputs['version']?.default, '', 'empty: the version of the action itself');
    const env = step('Install').env;
    assert.equal(env?.['PACKAGE'], '${{ inputs.package }}');
    assert.equal(env?.['VERSION'], '${{ inputs.version }}');
    for (const candidate of steps) {
      assert.doesNotMatch(candidate.run ?? '', /\$\{\{/, `no input is interpolated into ${candidate.name ?? candidate.id}`);
    }
  });

  /**
   * « latest » par défaut, gseyra1/QAI@v0.5.0 installait ce que npm publiait
   * le jour du run : la ref ne décidait de rien. Sans version, l'action
   * installe la sienne, lue à côté d'action.yml — jamais dans le projet.
   */
  it('installs the version of the action itself by default, read next to action.yml', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const { version } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as { version: string };
    const own = await install({});
    assert.deepEqual(own.npm.slice(-2), ['--', `tilmiqai@${version}`]);
    assert.doesNotMatch(own.stdout, /::warning::/);
    const tagged = await actionDir({ name: 'tilmiqai', version: '1.2.3-rc.1' });
    assert.deepEqual((await install({ GITHUB_ACTION_PATH: tagged })).npm.slice(-2), ['--', 'tilmiqai@1.2.3-rc.1']);
  });

  it('still installs the version asked for, latest included, without reading the action', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const empty = await actionDir(undefined);
    for (const version of ['0.3.0', 'latest']) {
      const { npm, stdout } = await install({ VERSION: version, GITHUB_ACTION_PATH: empty });
      assert.deepEqual(npm.slice(-2), ['--', `tilmiqai@${version}`]);
      assert.doesNotMatch(stdout, /::warning::/);
    }
  });

  it("fails clearly, before npm, when the action's own version cannot be read", async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const refused = (at: string) => (error: { code?: number; stdout?: string }) => {
      assert.equal(error.code, 1);
      const stdout = error.stdout ?? '';
      assert.ok(stdout.includes(`::error::cannot read the action's own version from ${at}/package.json: set the version input`), stdout);
      return true;
    };
    const missing = await actionDir(undefined);
    await assert.rejects(install({ GITHUB_ACTION_PATH: missing }), refused(missing));
    await assert.rejects(access(join(workspace, 'npm-args')), 'npm never ran');
    // Une action copiée dans un projet trouverait le package.json du projet :
    // sa version n'est pas celle de QAI.
    const vendored = await actionDir({ name: 'shop', version: '7.7.7' });
    await assert.rejects(install({ GITHUB_ACTION_PATH: vendored }), refused(vendored));
    const range = await actionDir({ name: 'tilmiqai', version: '^0.5.0' });
    await assert.rejects(install({ GITHUB_ACTION_PATH: range }), refused(range));
    await assert.rejects(install({ GITHUB_ACTION_PATH: '' }), refused(''));
  });

  /**
   * main peut déclarer une version que npm n'a pas encore : entre la fusion
   * d'un changement de version et sa publication. L'ETARGET brut de npm ne
   * le dit pas ; l'action le dit, et seulement quand c'est vrai.
   */
  it('says when the version the action declares is not published yet', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const ahead = await actionDir({ name: 'tilmiqai', version: '0.6.0' });
    const UNPUBLISHED = '::error::tilmiqai@0.6.0, the version this ref of the action declares, is not published yet';
    const fails = (claims: boolean) => (error: { code?: number; stdout?: string }) => {
      assert.equal(error.code, 1);
      assert.equal((error.stdout ?? '').includes(UNPUBLISHED), claims, error.stdout);
      return true;
    };
    const values = { GITHUB_ACTION_PATH: ahead, INSTALLS: 'fail' };
    await assert.rejects(install({ ...values, PUBLISHED: '["0.5.0","0.6.0-rc.1","10.6.0"]' }), fails(true));
    assert.deepEqual((await readFile(join(workspace, 'npm-args.view'), 'utf8')).split('\n').slice(0, -1), [
      'view',
      'tilmiqai',
      'versions',
      '--json',
    ]);
    // Publiée, ou registre injoignable : l'échec est autre, l'action n'invente rien.
    await assert.rejects(install({ ...values, PUBLISHED: '["0.5.0","0.6.0"]' }), fails(false));
    await assert.rejects(install({ ...values, VIEW_FAILS: '1' }), fails(false));
    // Une version demandée est celle de l'utilisateur : npm parle seul.
    await assert.rejects(install({ ...values, VERSION: '0.6.0', PUBLISHED: '[]' }), fails(false));
    await assert.rejects(access(join(workspace, 'npm-args.view')), 'npm view never ran for an explicit version');
    // Une installation réussie ne coûte aucun appel de plus.
    await install({ GITHUB_ACTION_PATH: ahead });
    await assert.rejects(access(join(workspace, 'npm-args.view')), 'npm view never ran after a successful install');
  });

  it('installs the package spec instead, a local tarball included, and names what ran', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const { npm, stdout } = await install({ PACKAGE: '/tmp/build/tilmiqai-0.4.1.tgz' });
    assert.deepEqual(npm.slice(-2), ['--', '/tmp/build/tilmiqai-0.4.1.tgz']);
    assert.ok(npm.includes('--no-save') && npm.includes('--ignore-scripts'));
    assert.match(stdout, /QAI 9\.9\.9 from \/tmp\/build\/tilmiqai-0\.4\.1\.tgz/);
    assert.doesNotMatch(stdout, /::warning::/);
    // package n'a pas besoin de la version de l'action : il ne la lit pas.
    const empty = await actionDir(undefined);
    assert.deepEqual((await install({ PACKAGE: './qai.tgz', GITHUB_ACTION_PATH: empty })).npm.slice(-2), ['--', './qai.tgz']);
  });

  it('warns that an explicit version, latest included, loses to package', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const { npm, stdout } = await install({ PACKAGE: './qai.tgz', VERSION: '0.3.0' });
    assert.deepEqual(npm.slice(-2), ['--', './qai.tgz']);
    assert.match(stdout, /::warning::version \(0\.3\.0\) is ignored: package is set/);
    const latest = await install({ PACKAGE: './qai.tgz', VERSION: 'latest' });
    assert.match(latest.stdout, /::warning::version \(latest\) is ignored: package is set/);
  });

  it('keeps a hostile package value a single spec, never a flag or code', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const hostile = '--registry=http://evil.test/ $(touch pwned) ; touch pwned2';
    const { npm } = await install({ PACKAGE: hostile });
    assert.deepEqual(npm.slice(-2), ['--', hostile]);
    await assert.rejects(access(join(workspace, 'pwned')));
    await assert.rejects(access(join(workspace, 'pwned2')));
  });

  it('fails at install when the spec did not bring a runnable tilmiqai', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const refused = (spec: string) => (error: { code?: number; stdout?: string }) => {
      assert.equal(error.code, 1);
      const stdout = error.stdout ?? '';
      assert.ok(stdout.includes(`::error::${spec} did not install a runnable tilmiqai`), stdout);
      return true;
    };
    await assert.rejects(install({ PACKAGE: 'left-pad', INSTALLS: 'no' }), refused('left-pad'));
    const git = 'git+https://github.com/gseyra1/QAI.git';
    await assert.rejects(install({ PACKAGE: git, INSTALLS: 'unbuilt' }), refused(git));
  });

  /** Un faux Playwright dont le CLI dit qui il est et ce qu'on lui demande. */
  async function playwright(at: string, label: string): Promise<void> {
    await mkdir(at, { recursive: true });
    await writeFile(
      join(at, 'package.json'),
      JSON.stringify({ name: 'playwright', version: label, exports: { '.': './index.js', './package.json': './package.json' } }),
    );
    await writeFile(
      join(at, 'cli.js'),
      `require('fs').writeFileSync(process.env.BROWSER_LOG, ${JSON.stringify(label)} + ' ' + process.argv.slice(2).join(' '));\n`,
    );
  }

  async function browser(): Promise<string> {
    const log = join(workspace, 'browser-log');
    // Un npx qui répondrait trahirait l'ancienne étape : il ne doit pas servir.
    await writeFile(join(bin, 'npx'), '#!/bin/bash\necho "npx $*" > "$BROWSER_LOG"\n');
    await chmod(join(bin, 'npx'), 0o755);
    await replay('Browser', { BROWSER_LOG: log });
    return readFile(log, 'utf8');
  }

  /**
   * Le projet de l'utilisateur épingle son propre Playwright : npm le garde en
   * tête de node_modules et range celui de QAI sous tilmiqai. Le Chromium
   * installé doit être celui du Playwright que QAI importera.
   */
  it("installs the browser of QAI's own Playwright, even when the project pins another", async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    await install({});
    await playwright(join(workspace, 'node_modules', 'playwright'), 'project-1.40.0');
    await playwright(join(workspace, 'node_modules', 'tilmiqai', 'node_modules', 'playwright'), 'qai-1.63.0');
    assert.equal(await browser(), 'qai-1.63.0 install --with-deps chromium');
  });

  it('uses the hoisted Playwright when it is the one QAI resolves', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    await install({});
    await playwright(join(workspace, 'node_modules', 'playwright'), 'hoisted-1.63.0');
    assert.equal(await browser(), 'hoisted-1.63.0 install --with-deps chromium');
  });
});

/**
 * La ref fixe la version de QAI ; reste l'arbre sous elle. Des intervalles
 * (« ^1.64.1 ») laisseraient npm choisir, au jour du run, le Playwright et
 * le yaml d'une même version de QAI. Chaque dépendance d'exécution est donc
 * épinglée, et chacune de leurs propres dépendances l'est aussi : une mise à
 * jour qui ferait flotter un paquet de cet arbre rougit ici.
 *
 * Pas de npm-shrinkwrap.json à la place : npm installe chez l'utilisateur
 * tout ce qu'il liste, devDependencies comprises, l'ignore dans une archive
 * locale — celle de l'auto-test —, et l'élaguer demanderait un prepack que
 * .npmrc (ignore-scripts) ne lance jamais.
 */
describe('Runtime dependency tree', () => {
  interface Entry {
    version?: string;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  }
  const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

  /** Où Node trouve `name` depuis `from` : son node_modules, puis ceux de ses parents. */
  function locate(packages: Record<string, Entry>, from: string, name: string): string | undefined {
    for (let dir = from; ; ) {
      const candidate = `${dir === '' ? '' : `${dir}/`}node_modules/${name}`;
      if (packages[candidate] !== undefined) return candidate;
      if (dir === '') return undefined;
      const at = dir.lastIndexOf('/node_modules/');
      dir = at === -1 ? '' : dir.slice(0, at);
    }
  }

  it('pins every package QAI runs with, transitively, to the version locked', async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as Entry;
    const { packages } = JSON.parse(await readFile(join(ROOT, 'package-lock.json'), 'utf8')) as { packages: Record<string, Entry> };
    assert.deepEqual(packages['']?.dependencies, pkg.dependencies, 'the lockfile describes the declared dependencies');

    const pending = [
      ...Object.entries(pkg.dependencies ?? {}).map(([name, spec]) => ({ from: '', name, spec, optional: false })),
      ...Object.entries(pkg.optionalDependencies ?? {}).map(([name, spec]) => ({ from: '', name, spec, optional: true })),
    ];
    const seen = new Set<string>();
    for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
      const { from, name, spec, optional } = next;
      const by = from === '' ? 'package.json' : from;
      assert.match(spec, EXACT, `${by} lets ${name}@${spec} float`);
      const path = locate(packages, from, name);
      if (path === undefined && optional) continue;
      assert.ok(path !== undefined, `${name}, required by ${by}, is not in the lockfile`);
      const entry = packages[path] ?? {};
      assert.equal(entry.version, spec, `${path} is not the version ${by} pins`);
      if (seen.has(path)) continue;
      seen.add(path);
      // Un pair est fourni par le projet de l'utilisateur : sa version
      // n'appartiendrait plus à QAI.
      for (const peer of Object.keys(entry.peerDependencies ?? {})) {
        assert.ok(entry.peerDependenciesMeta?.[peer]?.optional === true, `${path} takes ${peer} from the project`);
      }
      for (const [field, optional] of [['dependencies', false], ['optionalDependencies', true]] as const) {
        for (const [dep, range] of Object.entries(entry[field] ?? {})) pending.push({ from: path, name: dep, spec: range, optional });
      }
    }
    assert.ok(seen.has('node_modules/playwright') && seen.has('node_modules/yaml'), `walked ${[...seen].join(', ')}`);
  });
});

/**
 * Les exemples de la documentation sont copiés tels quels. « @main »
 * déclare, entre un changement de version et sa publication, une version que
 * npm n'a pas encore : l'installation échouait chez quiconque l'avait copié.
 * Ils nomment le tag de la version du paquet, posé à sa publication.
 */
describe('Documented action ref', () => {
  it('names the release tag of the package version in every example', async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
      repository: { url: string };
    };
    const repo = /github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(pkg.repository.url)?.[1];
    assert.ok(repo !== undefined, pkg.repository.url);
    const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Entre guillemets ou en minuscules, GitHub résout la même action.
    const uses = new RegExp(`uses:\\s*['"]?${escaped}@([^'"\\s]+)`, 'gi');
    const docs = (await readdir(join(ROOT, 'docs'))).filter((file) => file.endsWith('.md')).map((file) => `docs/${file}`);
    const refs: string[] = [];
    for (const file of ['README.md', ...docs]) {
      const text = await readFile(join(ROOT, file), 'utf8');
      for (const [, ref] of text.matchAll(uses)) refs.push(`${file}: ${ref}`);
    }
    assert.ok(refs.length > 0, 'the documentation shows the action');
    for (const ref of refs) assert.ok(ref.endsWith(`: v${pkg.version}`), `${ref}, not v${pkg.version}`);
  });
});

/**
 * L'auto-test ne vaut que s'il joue le code de la branche : installer
 * « latest » ferait valider une pull request par une autre version — et,
 * tant que la version de la branche n'est pas publiée, par la précédente.
 */
describe('Action self-test', () => {
  interface WorkflowStep extends Step {
    uses?: string;
    with?: Record<string, string>;
  }
  interface Job {
    name?: string;
    steps?: WorkflowStep[];
  }

  async function jobs(): Promise<Record<string, Job>> {
    return (await yamlOf<{ jobs: Record<string, Job> }>('.github/workflows/action-selftest.yml')).jobs;
  }

  it('packs the checked-out repository and feeds that tarball to the action', async () => {
    const steps = (await jobs())['selftest']?.steps ?? [];
    const pack = steps.findIndex((step) => step.id === 'pack');
    const action = steps.findIndex((step) => step.uses === './');
    assert.ok(pack !== -1 && action > pack, 'the tarball is built before the action runs');
    const script = steps[pack]?.run ?? '';
    for (const command of ['npm ci', 'npm run build', 'npm pack']) assert.ok(script.includes(command), command);
    assert.match(script, /tarball=/);
    assert.equal(steps[action]?.with?.['package'], '${{ steps.pack.outputs.tarball }}');
  });

  /**
   * Le garde qui prouve que la branche a tourné est rejoué pour de vrai : un
   * garde qui ne rougit jamais serait un vert de plus qui ne prouve rien.
   */
  it('proves, after the action, that the installed CLI is the packed one', async (t) => {
    if (process.platform === 'win32') return t.skip('the action runs bash on Linux runners');
    const steps = (await jobs())['selftest']?.steps ?? [];
    const action = steps.findIndex((step) => step.uses === './');
    const guard = steps.slice(action + 1).find((step) => step.env?.['TARBALL'] === '${{ steps.pack.outputs.tarball }}');
    assert.ok(guard?.run !== undefined, 'a step after the action checks the installed build');

    const dir = await mkdtemp(join(tmpdir(), 'qai-selftest-'));
    try {
      await mkdir(join(dir, 'package', 'dist'), { recursive: true });
      await writeFile(join(dir, 'package', 'dist', 'cli.js'), 'branch build\n');
      await run('tar', ['-czf', join(dir, 'qai.tgz'), '-C', dir, 'package']);
      const installed = join(dir, 'ws', 'node_modules', 'tilmiqai', 'dist');
      await mkdir(installed, { recursive: true });
      const check = () =>
        run('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', guard.run ?? ''], {
          cwd: join(dir, 'ws'),
          env: { PATH: process.env['PATH'] ?? '', TARBALL: join(dir, 'qai.tgz') },
        });

      await writeFile(join(installed, 'cli.js'), 'branch build\n');
      await check();
      await writeFile(join(installed, 'cli.js'), 'registry build\n');
      await assert.rejects(check(), 'a CLI that is not the packed one fails the job');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps users\' path covered, the version the ref declares, without a second comment', async () => {
    const published = await yamlOf<{ jobs: Record<string, Job> }>('.github/workflows/action-published.yml');
    const steps = published.jobs['published']?.steps ?? [];
    const action = steps.find((step) => step.uses === './');
    assert.ok(action !== undefined);
    assert.equal(action.with?.['package'], undefined, 'installs from the registry, as users do');
    assert.equal(action.with?.['version'], undefined, "the default: the version in the action's package.json");
    assert.equal(action.with?.['comment'], 'false');
  });

  /**
   * L'action publie ses captures sous un nom fixe, et une exécution de
   * workflow refuse deux artefacts du même nom : deux jobs rouges ensemble,
   * et l'un perdait ses captures.
   */
  it('runs the action from one job per workflow, its captures artifact having a fixed name', async () => {
    const action = await readFile(join(ROOT, 'action.yml'), 'utf8');
    assert.match(action, /name: qai-captures\n/, 'the premise: the artifact name is fixed');
    const dir = join(ROOT, '.github', 'workflows');
    for (const file of await readdir(dir)) {
      const workflow = await yamlOf<{ jobs: Record<string, Job & { strategy?: unknown }> }>(`.github/workflows/${file}`);
      const callers = Object.entries(workflow.jobs).filter(([, job]) => job.steps?.some((step) => step.uses === './'));
      assert.ok(callers.length <= 1, `${file}: ${callers.map(([id]) => id).join(', ')} would upload the same artifact`);
      for (const [id, job] of callers) assert.equal(job.strategy, undefined, `${file}: ${id} must not be a matrix`);
    }
  });
});

/**
 * La protection de `main` exige deux contrôles nommés « test » et
 * « selftest ». Une matrice renomme ses jobs (« test (node 22) ») : sans job
 * portant exactement le nom requis, la fusion resterait bloquée — ou, si le
 * job agrégé était sauté, passerait sans que la matrice ait réussi.
 */
describe('CI workflow', () => {
  interface Job {
    name?: string;
    needs?: string | string[];
    if?: string;
    strategy?: { matrix?: { node?: string[] } };
    steps?: (Step & { with?: Record<string, string> })[];
  }

  it('tests the engines floor, Node 22, and the current LTS', async () => {
    const ci = await yamlOf<{ jobs: Record<string, Job> }>('.github/workflows/ci.yml');
    const matrix = Object.values(ci.jobs).find((job) => job.strategy?.matrix?.node !== undefined);
    assert.deepEqual(matrix?.strategy?.matrix?.node, ['22', '24']);
    const setup = matrix?.steps?.find((step) => (step as { uses?: string }).uses?.startsWith('actions/setup-node'));
    assert.equal(setup?.with?.['node-version'], '${{ matrix.node }}');

    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as { engines: { node: string } };
    assert.equal(pkg.engines.node, '>=22', 'the matrix floor must follow engines');
  });

  it('keeps a job reporting exactly "test", run even when the matrix fails, and failing with it', async () => {
    const ci = await yamlOf<{ jobs: Record<string, Job> }>('.github/workflows/ci.yml');
    const [id, matrix] = Object.entries(ci.jobs).find(([, job]) => job.strategy?.matrix !== undefined) ?? [];
    assert.ok(id !== undefined && matrix !== undefined);
    assert.notEqual(matrix.name ?? id, 'test', 'a matrix leg must not claim the required name');

    const named = Object.entries(ci.jobs).filter(([key, job]) => (job.name ?? key) === 'test');
    assert.equal(named.length, 1);
    const [, gate] = named[0] ?? [];
    assert.deepEqual([gate?.needs].flat(), [id]);
    assert.equal(gate?.if, 'always()');
    const script = gate?.steps?.map((step) => step.run ?? '').join('\n') ?? '';
    assert.match(script, /\[ "\$RESULT" = success \]/);
    assert.equal(gate?.steps?.[0]?.env?.['RESULT'], `\${{ needs.${id}.result }}`);

    const selftest = await yamlOf<{ jobs: Record<string, Job> }>('.github/workflows/action-selftest.yml');
    assert.ok('selftest' in selftest.jobs && selftest.jobs['selftest']?.name === undefined);
  });
});
