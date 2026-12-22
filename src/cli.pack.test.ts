import assert from 'node:assert/strict';
import { exec, execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { FORMAT_FLOOR, OBSERVATION_VERSION, RESOLUTION_VERSION } from './resolution/types.ts';

const run = promisify(execFile);

/**
 * La construction passe par le shell : sur Windows, npm est un script `.cmd`
 * que Node refuse de lancer directement depuis la 20.12. Sans ça, ce fichier
 * échoue dès son `before` sur toute machine de développement Windows — et le
 * seul test qui a déjà attrapé une version publiée inerte n'y tourne jamais.
 * La commande est une constante, pas une entrée : rien à échapper.
 */
const build = promisify(exec);

/**
 * npm installe le binaire d'un paquet en **lien symbolique** vers son fichier.
 * Un CLI qui compare `argv[1]` à `import.meta.url` sans résoudre le lien ne
 * démarre alors jamais — et le défaut est invisible depuis le dépôt, où le
 * script est lancé par son vrai chemin.
 *
 * Ce test rejoue exactement ce scénario. Il a attrapé une version publiée
 * entièrement inerte.
 */
describe('the packaged binary', () => {
  let dir: string;
  let link: string | null = null;

  before(async () => {
    await build('npm run build', { cwd: resolve('.') });
    dir = await mkdtemp(join(tmpdir(), 'qai-bin-'));
    const candidate = join(dir, 'qai');
    try {
      await symlink(resolve('dist/cli.js'), candidate);
      link = candidate;
    } catch (error) {
      // Windows refuse les liens symboliques hors mode développeur. Sauter les
      // deux tests qui en dépendent vaut mieux que faire échouer tout le
      // fichier : les autres gardent leur valeur, et la CI (Linux) exerce de
      // toute façon le chemin du lien.
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('starts when launched through a symlink', async (t) => {
    const bin = link;
    if (bin === null) return t.skip('symlinks unavailable on this machine');
    const { stdout } = await run('node', [bin, '--help']);
    assert.match(stdout, /qai — QA agent/);
    assert.match(stdout, /qai run/);
  });

  it('also starts through its real path', async () => {
    const { stdout } = await run('node', [resolve('dist/cli.js'), '--help']);
    assert.match(stdout, /qai — QA agent/);
  });

  /**
   * La version est lue à côté du module, à `../package.json` : vrai depuis
   * `src/cli.ts`, et ce test prouve que ça l'est encore depuis le bundle,
   * appelé par le lien que npm installe.
   */
  it('prints the package version, through the symlink too', async (t) => {
    const { version } = JSON.parse(await readFile(resolve('package.json'), 'utf8')) as { version: string };
    const direct = await run('node', [resolve('dist/cli.js'), '--version']);
    assert.equal(direct.stdout, `${version}\n`);
    const bin = link;
    if (bin === null) return t.skip('symlinks unavailable on this machine');
    const linked = await run('node', [bin, '--version']);
    assert.equal(linked.stdout, `${version}\n`);
  });

  it('returns code 1 without arguments, so a CI job cannot pass silently', async (t) => {
    const bin = link;
    if (bin === null) return t.skip('symlinks unavailable on this machine');
    await assert.rejects(
      () => run('node', [bin]),
      (error: unknown) => (error as { code?: number }).code === 1,
    );
  });

  /**
   * Le paquet construit doit rendre le moteur importable, pas seulement
   * lançable : une équipe qui a déjà vitest ou jest ne changera pas de lanceur
   * pour ajouter QAI. Le test porte sur `dist/index.js` et non sur les sources
   * parce que c'est le bundle qui peut perdre un export — un `export type`
   * écrit à la place d'un `export` disparaît sans que rien ne le signale.
   */
  it('exposes the engine to an existing test harness', async () => {
    const api: Record<string, unknown> = await import(
      pathToFileURL(resolve('dist/index.js')).href
    );

    const expected = [
      'runScenario', 'runSuite', 'generateResolution', 'checkConsistency', 'formatIssue',
      'ModelHealer', 'PlaywrightWebDriver', 'IosDriver', 'parseScenario', 'loadScenario', 'loadResolution',
      'saveResolution', 'serializeResolution', 'applyHeals', 'artifactWriter', 'formatSuite',
      'formatReport', 'formatMarkdown', 'formatJUnit', 'loadConfig', 'BudgetedProvider', 'costOf', 'runsOn',
      'observedUnder',
    ];

    for (const name of expected) {
      assert.equal(typeof api[name], 'function', `${name} is not exported as a value`);
    }
    // Une curryfication lit `length` : celle de 0.5.0.
    assert.equal((api['serializeResolution'] as (...args: unknown[]) => unknown).length, 1);
    assert.equal((api['saveResolution'] as (...args: unknown[]) => unknown).length, 2);
    // Comparé à la source, pas à un littéral : ce que ce test doit prouver,
    // c'est que le bundle expose bien la constante — pas sa valeur du jour,
    // qui obligerait à retoucher ce fichier à chaque changement de format.
    assert.equal(api['RESOLUTION_VERSION'], RESOLUTION_VERSION);
    assert.equal(api['OBSERVATION_VERSION'], OBSERVATION_VERSION);
    assert.equal(api['FORMAT_FLOOR'], FORMAT_FLOOR);
    assert.equal(typeof api['COMMENT_MARKER'], 'string');
  });

  /**
   * Les types publiés, pas seulement le bundle : un consommateur TypeScript
   * écrit pour 0.5.0 doit compiler tel quel. `serializeResolution` et
   * `saveResolution` en sont l'exemple, dans les deux sens : passés en rappel
   * (l'index de `map`, la clé de `Map#forEach` ou d'un itéré devient leur
   * dernier argument), et remplacés par une valeur de leur propre type — un
   * double de test, `JSON.stringify`, une enveloppe à paramètre facultatif,
   * qu'une surcharge de plus refuse. Rien, côté JavaScript, ne le montre.
   */
  it('compiles a TypeScript consumer written for 0.5.0 against the published types', async () => {
    const consumer = await mkdtemp(join(tmpdir(), 'qai-types-'));
    try {
      await mkdir(join(consumer, 'node_modules'));
      await symlink(resolve('.'), join(consumer, 'node_modules', 'tilmiqai'), 'junction');
      await symlink(resolve('node_modules', '@types'), join(consumer, 'node_modules', '@types'), 'junction');
      await writeFile(join(consumer, 'package.json'), '{ "type": "module" }\n');
      const compilerOptions = { module: 'nodenext', target: 'es2023', strict: true, noEmit: true, skipLibCheck: true, types: ['node'] };
      await writeFile(join(consumer, 'tsconfig.json'), JSON.stringify({ compilerOptions, files: ['consumer.ts'] }));
      await writeFile(
        join(consumer, 'consumer.ts'),
        [
          "import { writeFile } from 'node:fs/promises';",
          "import { OBSERVATION_VERSION, observedUnder, saveResolution, serializeResolution, type Resolution } from 'tilmiqai';",
          'declare const resolutions: Resolution[];',
          'declare const files: Map<string, Resolution>;',
          'declare function mapValues<T, R>(o: Record<string, T>, f: (v: T, k: string, o: Record<string, T>) => R): Record<string, R>;',
          'declare function forEachFile(fn: (path: string, resolution: Resolution, index: number) => Promise<void>): Promise<void>;',
          'export const written: string[] = resolutions.map(serializeResolution);',
          'files.forEach(serializeResolution);',
          'export const texts: Record<string, string> = mapValues(Object.fromEntries(files), serializeResolution);',
          'export const stale: boolean = resolutions.some((resolution) => observedUnder(resolution) < OBSERVATION_VERSION);',
          'export const done: Promise<void> = forEachFile(saveResolution);',
          'export const tagged: (path: string, resolution: Resolution, tag: string) => Promise<void> = saveResolution;',
          'export const loose: (path: string, resolution: Resolution, ...rest: unknown[]) => Promise<void> = saveResolution;',
          '// Une enveloppe générique, `bind`, une fonction espion : elles lisent la signature.',
          'function timed<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R { return (...args) => fn(...args); }',
          'interface Mock<T extends (...args: any[]) => any> { (...args: Parameters<T>): ReturnType<T>; mock: { calls: Parameters<T>[] } }',
          'declare function fn<T extends (...args: any[]) => any>(impl: T): Mock<T>;',
          'export const wrapped: string[] = resolutions.map(timed(serializeResolution));',
          "resolutions.forEach(saveResolution.bind(null, 'out.json'));",
          'export const mocked: string[] = resolutions.map(fn(serializeResolution));',
          'export const calls: [Resolution][] = fn(serializeResolution).mock.calls;',
          'export const saves: [string, Resolution][] = fn(saveResolution).mock.calls;',
          '// Une valeur de leur propre type : un double, JSON.stringify, un paramètre facultatif de plus.',
          'export interface ResolutionIO { serialize: typeof serializeResolution; save: typeof saveResolution }',
          'export const fakeIO: ResolutionIO = { serialize: JSON.stringify, save: async (path, r) => writeFile(path, JSON.stringify(r)) };',
          'export const prettyIO: ResolutionIO = {',
          '  serialize: (r, indent = 2) => JSON.stringify(r, null, indent),',
          "  save: async (path, r, encoding: BufferEncoding = 'utf8') => writeFile(path, serializeResolution(r), encoding),",
          '};',
          'export const typed: typeof serializeResolution = (r: Resolution, indent?: number) => JSON.stringify(r, null, indent);',
          '// Une seule signature, celle de 0.5.0 : aucune option.',
          '// @ts-expect-error -- un seul argument',
          'serializeResolution(resolutions[0]!, {});',
          '// @ts-expect-error -- deux arguments',
          "void saveResolution('a.json', resolutions[0]!, {});",
          '',
        ].join('\n'),
      );
      await build(`"${resolve('node_modules', '.bin', 'tsc')}" -p "${consumer}"`);
    } finally {
      await rm(consumer, { recursive: true, force: true });
    }
  });
});
