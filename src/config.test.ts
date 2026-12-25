import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONFIG_KEYS, loadConfig } from './config.ts';

/** The complete ```json objects of a Markdown file; fragments of one are left out. */
async function jsonExamples(file: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
  const examples: Record<string, unknown>[] = [];
  for (const [, block] of text.matchAll(/```json\n([\s\S]*?)```/g)) {
    try {
      const parsed: unknown = JSON.parse(block as string);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        examples.push(parsed as Record<string, unknown>);
      }
    } catch {
      // A fragment (`"watchdogs": { … }`), not a whole file.
    }
  }
  return examples;
}

/**
 * The two examples of docs/configuration.md as 0.6.0 published them. A file
 * copied from that page must keep loading, whatever the page says today.
 */
const PUBLISHED_IN_0_6_0 = [
  `{
  "scenarios": ["qa/"],
  "tags": [],
  "baseUrl": "http://localhost:3000",
  "states": "./qa/states.mts",
  "provider": "./qa/provider.mts",
  "workers": 4,
  "maxCost": 2,
  "attempts": 5,
  "assertTimeout": 5000,
  "artifacts": ".qai/artifacts",
  "strict": false,
  "watchdogs": { "consoleErrors": "off", "requestFailures": "off", "allow": [] }
}`,
  `{
  "platform": "ios",
  "app": "com.example.app",
  "device": "iPhone 16",
  "appiumUrl": "http://127.0.0.1:4723",
  "platformVersion": "18.2",
  "capabilities": { "appium:noReset": true, "appium:newCommandTimeout": 300 }
}`,
];

describe('configuration file', () => {
  let dir: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'qai-config-'));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('resolves paths relative to the file, not the current directory', async () => {
    const path = join(dir, 'qai.config.json');
    await writeFile(
      path,
      JSON.stringify({ states: './qa/states.ts', provider: './qa/provider.ts', scenarios: 'qa/' }),
    );

    const { config } = await loadConfig(path);

    assert.equal(config.states, resolve(dir, 'qa/states.ts'));
    assert.equal(config.provider, resolve(dir, 'qa/provider.ts'));
    assert.deepEqual(config.scenarios, [resolve(dir, 'qa/')]);
  });

  it('accepts a single scenario as a string', async () => {
    const path = join(dir, 'un.json');
    await writeFile(path, JSON.stringify({ scenarios: 'qa/login.qai.yaml' }));
    const { config } = await loadConfig(path);
    assert.equal(config.scenarios?.length, 1);
  });

  /** Un tag n'est pas un chemin : il ne doit pas passer par l'absolutisation. */
  it('reads tags, as a list or as a single string', async () => {
    const liste = join(dir, 'tags.json');
    await writeFile(liste, JSON.stringify({ tags: ['critical-path', 'billing'] }));
    assert.deepEqual((await loadConfig(liste)).config.tags, ['critical-path', 'billing']);

    const unique = join(dir, 'tag.json');
    await writeFile(unique, JSON.stringify({ tags: 'critical-path' }));
    assert.deepEqual((await loadConfig(unique)).config.tags, ['critical-path']);
  });

  /**
   * A mistyped value used to be dropped: `"maxCost": "0.50"` left the run
   * without a spend cap and `"strict": "true"` without strict mode, both
   * written in a file everyone had reviewed.
   */
  it('rejects a field of unexpected type, naming it', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ workers: 'quatre' }, /types\.json: workers must be an integer ≥ 1, got a string$/],
      [{ baseUrl: 42 }, /types\.json: baseUrl must be a non-empty string, got a number$/],
      [{ strict: 'true' }, /types\.json: strict must be true or false, got a string$/],
      [{ maxCost: '0.50' }, /types\.json: maxCost must be a number > 0, got a string$/],
      [{ scenarios: [42] }, /types\.json: scenarios\[0\] must be a non-empty string, got a number$/],
      [{ tags: [1] }, /types\.json: tags\[0\] must be a non-empty string, got a number$/],
      [{ tags: ['smoke', ''] }, /types\.json: tags\[1\] must be a non-empty string, got an empty string$/],
      [{ scenarios: { dir: 'qa/' } }, /types\.json: scenarios must be a non-empty string or an array of non-empty strings, got an object$/],
      [{ scenarios: '' }, /types\.json: scenarios must be .*, got an empty string$/],
      [{ states: '  ' }, /types\.json: states must be a non-empty string, got an empty string$/],
      [{ maxCost: null }, /types\.json: maxCost must be a number > 0, got null$/],
      [{ strict: 1 }, /types\.json: strict must be true or false, got a number$/],
      [{ attempts: true }, /types\.json: attempts must be an integer ≥ 1, got a boolean$/],
      [{ artifacts: ['.qai'] }, /types\.json: artifacts must be a non-empty string, got an array$/],
      [{ $schema: 42 }, /types\.json: \$schema must be a non-empty string, got a number$/],
    ];
    const path = join(dir, 'types.json');
    for (const [document, expected] of cases) {
      await writeFile(path, JSON.stringify(document));
      await assert.rejects(() => loadConfig(path), expected, JSON.stringify(document));
    }
  });

  /** The value may be a secret written under the wrong key: the message says what it is, never what it holds. */
  it('does not print the mistyped value', async () => {
    const path = join(dir, 'secret.json');
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ workers: 'sk-not-a-number' }, /workers must be/],
      [{ provider: { apiKey: 'sk-in-an-object' } }, /provider must be/],
      [{ tags: ['smoke', { token: 'sk-in-a-list' }] }, /tags\[1\] must be/],
    ];
    for (const [document, expected] of cases) {
      await writeFile(path, JSON.stringify(document));
      await assert.rejects(
        () => loadConfig(path),
        // After the path: a temp directory may itself hold "sk-".
        (error: Error) => expected.test(error.message) && !error.message.slice(path.length).includes('sk-'),
        JSON.stringify(Object.keys(document)),
      );
    }
  });

  /**
   * The case that matters: `"stict": true` was read without a word, so a
   * project ran without the strict mode its file asked for.
   */
  it('rejects an unknown key and suggests the nearest one', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ stict: true }, /typo\.json: unknown key "stict" — did you mean "strict"\? \(allowed: /],
      [{ baseURL: 'http://localhost:3000' }, /typo\.json: unknown key "baseURL" — did you mean "baseUrl"\?/],
      [{ watchdog: { requestFailures: 'fail' } }, /typo\.json: unknown key "watchdog" — did you mean "watchdogs"\?/],
      // Two edits from a camelCase key, in the right case: the capital must not cost one of them.
      [{ maxCots: 0.5 }, /typo\.json: unknown key "maxCots" — did you mean "maxCost"\?/],
      [{ baseUlr: 'http://localhost:3000' }, /typo\.json: unknown key "baseUlr" — did you mean "baseUrl"\?/],
      // The probe that used to load: one typo and two mistyped values.
      [{ stict: true, maxCost: '0.50', strict: 'true' }, /unknown key "stict" — did you mean "strict"\?/],
      // A valid file with one dead key is refused as a whole.
      [{ baseUrl: 'http://localhost:3000', strict: true, retries: 3 }, /unknown key "retries" \(allowed: /],
    ];
    const path = join(dir, 'typo.json');
    for (const [document, expected] of cases) {
      await writeFile(path, JSON.stringify(document));
      await assert.rejects(() => loadConfig(path), expected, JSON.stringify(document));
    }

    await writeFile(path, JSON.stringify({ stict: true }));
    await assert.rejects(
      () => loadConfig(path),
      (error: Error) => CONFIG_KEYS.every((key) => error.message.includes(key)),
      'the message lists every allowed key',
    );
  });

  /**
   * A Cyrillic `і` or a zero-width space prints exactly like the key that was
   * meant: the message shows the escape, or it names two identical keys.
   */
  it('shows the escape of a character that cannot be seen in an unknown key', async () => {
    const path = join(dir, 'lookalike.json');
    await writeFile(path, '{ "str\u0456ct": true }');
    await assert.rejects(
      () => loadConfig(path),
      /lookalike\.json: unknown key "str\\u0456ct" — did you mean "strict"\?/,
    );
    await writeFile(path, '{ "strict\u200b": true }');
    await assert.rejects(
      () => loadConfig(path),
      /lookalike\.json: unknown key "strict\\u200b" — did you mean "strict"\?/,
    );
  });

  /**
   * `JSON.parse` keeps the last one without a word: `"strict": true` on one
   * line is switched off by `"strict": false` further down, which is what two
   * branches adding the key on different lines merge into, without a conflict.
   */
  it('rejects a key written twice in one object, at any depth', async () => {
    const cases: [string, RegExp][] = [
      [
        '{ "strict": true, "baseUrl": "http://localhost:3000", "strict": false }',
        /twice\.json: key "strict" is written twice: JSON keeps the last one/,
      ],
      ['{ "maxCost": 2, "workers": 1, "maxCost": 1e308 }', /twice\.json: key "maxCost" is written twice: /],
      [
        '{ "watchdogs": { "requestFailures": "fail" }, "workers": 1, "watchdogs": { "consoleErrors": "off" } }',
        /twice\.json: key "watchdogs" is written twice: /,
      ],
      [
        '{ "watchdogs": { "requestFailures": "fail", "allow": [], "requestFailures": "off" } }',
        /twice\.json: key "requestFailures" is written twice in watchdogs: /,
      ],
      // The same key under two spellings JSON reads alike.
      ['{ "\\u0073trict": true, "strict": false }', /twice\.json: key "strict" is written twice: /],
      [
        '{ "capabilities": { "appium:options": [{ "a": 1 }, { "b": 1, "b": 2 }] } }',
        /twice\.json: key "b" is written twice in appium:options: /,
      ],
      // Reported before the unknown key it also is: the file holds two of them.
      ['{ "stict": true, "stict": false }', /twice\.json: key "stict" is written twice: /],
    ];
    const path = join(dir, 'twice.json');
    for (const [text, expected] of cases) {
      await writeFile(path, text);
      await assert.rejects(() => loadConfig(path), expected, text);
    }
  });

  it('accepts the same key in two objects, and a key name inside a value', async () => {
    const path = join(dir, 'once.json');
    const text = `{
      "baseUrl": "http://localhost:3000/?q=\\"strict\\": true, \\"strict\\": false",
      "tags": ["strict", "strict"],
      "strict": true,
      "watchdogs": { "allow": ["allow", "\\"allow\\":", "requestFailures"], "requestFailures": "fail" },
      "capabilities": {
        "appium:options": { "noReset": true, "list": [{ "a": 1 }, { "a": 2 }] },
        "appium:noReset": true,
        "other": { "noReset": false }
      }
    }`;
    await writeFile(path, text);
    const { config } = await loadConfig(path);
    assert.equal(config.strict, true);
    assert.deepEqual(config.tags, ['strict', 'strict']);
    assert.equal(config.watchdogs?.requestFailures, 'fail');
  });

  /** Saved by an editor that adds one: the parser's own message shows a character nobody can see. */
  it('names a byte order mark instead of an invisible unexpected token', async () => {
    const path = join(dir, 'bom.json');
    await writeFile(path, '\uFEFF{ "strict": true }');
    await assert.rejects(() => loadConfig(path), /bom\.json: the file starts with a byte order mark/);
  });

  /** Not blank, and no tag: the filter it writes keeps every journey. */
  it('rejects a tags item that holds only separators', async () => {
    const path = join(dir, 'separators.json');
    await writeFile(path, JSON.stringify({ tags: ',' }));
    await assert.rejects(() => loadConfig(path), /separators\.json: tags holds no tag, only separators/);
    await writeFile(path, JSON.stringify({ tags: ['smoke', ' , '] }));
    await assert.rejects(() => loadConfig(path), /separators\.json: tags\[1\] holds no tag, only separators/);

    await writeFile(path, JSON.stringify({ tags: ['smoke,,billing'] }));
    assert.deepEqual((await loadConfig(path)).config.tags, ['smoke,,billing']);
  });

  /**
   * Same bounds as the flags, in the words of the file: `--workers requires…`
   * would send the reader to a command line that holds no such flag.
   */
  it('rejects a number out of range, naming the key and not a flag', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ workers: 0 }, /range\.json: workers must be an integer ≥ 1, got 0$/],
      [{ workers: 2.5 }, /range\.json: workers must be an integer ≥ 1, got 2\.5$/],
      [{ maxCost: 0 }, /range\.json: maxCost must be a number > 0, got 0$/],
      [{ maxCost: -1 }, /range\.json: maxCost must be a number > 0, got -1$/],
      [{ attempts: 0 }, /range\.json: attempts must be an integer ≥ 1, got 0$/],
      [{ attempts: 2.5 }, /range\.json: attempts must be an integer ≥ 1, got 2\.5$/],
      [{ assertTimeout: -5 }, /range\.json: assertTimeout must be a number of milliseconds ≥ 0, got -5$/],
    ];
    const path = join(dir, 'range.json');
    for (const [document, expected] of cases) {
      await writeFile(path, JSON.stringify(document));
      await assert.rejects(
        () => loadConfig(path),
        // After the path: a temp directory may itself hold "--".
        (error: Error) => expected.test(error.message) && !error.message.slice(path.length).includes('--'),
        JSON.stringify(document),
      );
    }

    // JSON reads 1e999 as Infinity: no cap at all, under the name of one.
    await writeFile(path, '{ "maxCost": 1e999 }');
    await assert.rejects(() => loadConfig(path), /maxCost must be a number > 0, got Infinity$/);
    // And an assertion window that never closes.
    await writeFile(path, '{ "assertTimeout": 1e999 }');
    await assert.rejects(
      () => loadConfig(path),
      /assertTimeout must be a number of milliseconds ≥ 0, got Infinity$/,
    );
  });

  it('reads the numbers at the edge of their range', async () => {
    const path = join(dir, 'edge.json');
    const edge = { workers: 1, maxCost: 0.01, attempts: 1, assertTimeout: 0 };
    await writeFile(path, JSON.stringify(edge));
    assert.deepEqual((await loadConfig(path)).config, edge);
  });

  it('accepts $schema, and does not read it as a setting', async () => {
    const path = join(dir, 'schema.json');
    await writeFile(path, JSON.stringify({ $schema: './qai.config.schema.json', strict: true }));
    assert.deepEqual((await loadConfig(path)).config, { strict: true });
  });

  /**
   * The page and the loader cannot drift apart: every example of the page
   * loads, every key it shows is read, and every key the loader allows is
   * shown. The examples 0.6.0 published load too.
   */
  it('accepts every documented key', async () => {
    const documented = await jsonExamples('../docs/configuration.md');
    assert.ok(documented.length >= 2, 'the web and the iOS examples of docs/configuration.md');
    const published = PUBLISHED_IN_0_6_0.map((text) => JSON.parse(text) as Record<string, unknown>);
    const readme = (await jsonExamples('../README.md')).filter((example) => 'scenarios' in example);
    assert.equal(readme.length, 1, 'the configuration example of README.md');

    const path = join(dir, 'documented.json');
    for (const example of [...documented, ...published, ...readme]) {
      await writeFile(path, JSON.stringify(example));
      const { config } = await loadConfig(path);
      for (const key of Object.keys(example)) {
        if (key === '$schema') continue;
        assert.notEqual(config[key as keyof typeof config], undefined, `${key} is allowed but not read`);
      }
    }

    const shown = new Set(['$schema', ...documented.flatMap((example) => Object.keys(example))]);
    assert.deepEqual([...shown].sort(), [...CONFIG_KEYS].sort(), 'docs/configuration.md shows exactly CONFIG_KEYS');
  });

  /** The table is where a key states its type and its bounds: a key without a row ships with neither. */
  it('gives every allowed key one row in the table of the page', async () => {
    const page = await readFile(fileURLToPath(new URL('../docs/configuration.md', import.meta.url)), 'utf8');
    const table = /\| Key \| Value \|\n\| --- \| --- \|\n((?:\|.*\n)+)/.exec(page)?.[1];
    assert.ok(table !== undefined, 'the "| Key | Value |" table of docs/configuration.md');
    const rows = table
      .trimEnd()
      .split('\n')
      .flatMap((row) => [...(row.split('|')[1] ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1]));
    assert.deepEqual([...rows].sort(), [...CONFIG_KEYS].sort());
  });

  /** The compiler checks one direction (a key of the type that is not allowed); this checks both. */
  it('allows exactly the keys of QaiConfig, plus $schema', async () => {
    const source = await readFile(fileURLToPath(new URL('./config.ts', import.meta.url)), 'utf8');
    const body = /export interface QaiConfig \{\n([\s\S]*?)\n\}/.exec(source)?.[1];
    assert.ok(body !== undefined, 'the QaiConfig interface of src/config.ts');
    const declared = [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1]);
    assert.deepEqual(['$schema', ...declared].sort(), [...CONFIG_KEYS].sort());
  });

  /**
   * The nested blocks keep their own rule. `watchdogs` has a closed set of
   * keys; `capabilities` is Appium's vocabulary, open by nature, minus the
   * keys QAI sets itself.
   */
  it('rejects an unknown key nested in watchdogs, and suggests the nearest one', async () => {
    const path = join(dir, 'nested.json');
    await writeFile(path, JSON.stringify({ watchdogs: { consoleError: 'fail' } }));
    await assert.rejects(
      () => loadConfig(path),
      /nested\.json: unknown watchdogs key "consoleError" — did you mean "consoleErrors"\? \(expected: /,
    );
  });

  /**
   * Un fichier présent mais invalide doit crier. Le passer sous silence ferait
   * tourner la suite avec des réglages que personne n'a voulus.
   */
  it('rejects malformed JSON instead of ignoring it', async () => {
    const path = join(dir, 'casse.json');
    await writeFile(path, '{ ceci nest pas du json');
    await assert.rejects(() => loadConfig(path), /casse\.json/);
  });

  /**
   * Le cas qui compte : une faute de frappe sur « fail » retombait sur `off`,
   * donc l'utilisateur croyait son garde-fou armé alors qu'il ne l'était pas,
   * et la suite passait au vert. Un réglage illisible arrête déjà la commande
   * côté CLI ; un garde-fou dont la raison d'être est d'être armé mérite au
   * moins autant.
   */
  it('rejects an unknown watchdog level instead of falling back to off', async () => {
    const path = join(dir, 'sentinelle.json');
    await writeFile(path, JSON.stringify({ watchdogs: { requestFailures: 'fial' } }));
    await assert.rejects(() => loadConfig(path), /watchdogs\.requestFailures must be one of/);
  });

  it('rejects an allow list that is not made of strings', async () => {
    // Une entrée non textuelle ne se verrait qu'au moment d'appeler
    // `includes` dessus, en plein milieu d'un parcours.
    const path = join(dir, 'allow.json');
    await writeFile(path, JSON.stringify({ watchdogs: { allow: ['/analytics', 404] } }));
    await assert.rejects(() => loadConfig(path), /watchdogs\.allow must be an array of strings/);
  });

  /**
   * A fragment every entry holds tolerates every entry: the file still reads
   * `"requestFailures": "fail"` and the watchdog can no longer fail. Both
   * watchdogs at `fail` with `"allow": [""]` ran green on a page whose API
   * answered 500.
   */
  it('rejects an allow fragment that every request or message holds, naming its index', async () => {
    const levels = { requestFailures: 'fail', consoleErrors: 'fail' };
    const cases: [string[], RegExp][] = [
      [[''], /universal\.json: watchdogs\.allow\[0\] is empty: every request and every message contains it/],
      [[' '], /universal\.json: watchdogs\.allow\[0\] is empty: /],
      [['/analytics', '\t'], /universal\.json: watchdogs\.allow\[1\] is empty: /],
      [['/'], /universal\.json: watchdogs\.allow\[0\] holds "\/", a piece of the scheme every http\(s\) address carries/],
      [['http://'], /universal\.json: watchdogs\.allow\[0\] holds "http:\/\/", a piece of the scheme/],
      [['/analytics', 'https'], /universal\.json: watchdogs\.allow\[1\] holds "https", a piece of the scheme/],
      [[':'], /universal\.json: watchdogs\.allow\[0\] holds ":", a piece of the scheme/],
    ];
    const path = join(dir, 'universal.json');
    for (const [allow, expected] of cases) {
      await writeFile(path, JSON.stringify({ watchdogs: { ...levels, allow } }));
      await assert.rejects(() => loadConfig(path), expected, JSON.stringify(allow));
    }

    // The list is shared and a level changes without the list being read
    // again: refused whatever the levels are.
    await writeFile(path, JSON.stringify({ watchdogs: { consoleErrors: 'warn', allow: ['/'] } }));
    await assert.rejects(() => loadConfig(path), /watchdogs\.allow\[0\] holds "\/"/);
    await writeFile(path, JSON.stringify({ watchdogs: { allow: [''] } }));
    await assert.rejects(() => loadConfig(path), /watchdogs\.allow\[0\] is empty/);

    // What tolerates something and not everything still loads, the empty
    // list of the documented example included.
    for (const allow of [[], ['/analytics'], ['https://cdn.example.com/'], ['/api/telemetry', 'ResizeObserver']]) {
      await writeFile(path, JSON.stringify({ watchdogs: { ...levels, allow } }));
      assert.deepEqual((await loadConfig(path)).config.watchdogs, { ...levels, allow });
    }
  });

  it('suggests the watchdogs key two edits away, capitals aside', async () => {
    const path = join(dir, 'watchdog-typo.json');
    await writeFile(path, JSON.stringify({ watchdogs: { requestFialures: 'fail' } }));
    await assert.rejects(
      () => loadConfig(path),
      /unknown watchdogs key "requestFialures" — did you mean "requestFailures"\?/,
    );
  });

  it('rejects a misspelled watchdog key instead of silently disarming it', async () => {
    // « requestFailure » sans « s » retombait sur off : le garde-fou que
    // l'utilisateur croyait armer restait muet, exactement le silence que le
    // module refuse pour une valeur illisible.
    const path = join(dir, 'typo.json');
    await writeFile(path, JSON.stringify({ watchdogs: { requestFailure: 'fail' } }));
    await assert.rejects(() => loadConfig(path), /unknown watchdogs key "requestFailure"/);
  });

  it('rejects a non-object watchdogs block instead of ignoring it', async () => {
    const path = join(dir, 'scalar.json');
    await writeFile(path, JSON.stringify({ watchdogs: 'fail' }));
    await assert.rejects(() => loadConfig(path), /watchdogs must be an object/);
  });

  it('still reads a well-formed watchdog block', async () => {
    const path = join(dir, 'sentinelle-ok.json');
    await writeFile(
      path,
      JSON.stringify({ watchdogs: { consoleErrors: 'warn', requestFailures: 'fail', allow: ['/analytics'] } }),
    );
    const { config } = await loadConfig(path);

    assert.deepEqual(config.watchdogs, {
      consoleErrors: 'warn',
      requestFailures: 'fail',
      allow: ['/analytics'],
    });
  });

  it('returns an empty configuration when there is no file', async () => {
    const { config, path } = await loadConfig(join(dir, 'absent.json')).catch(() => ({
      config: null,
      path: null,
    }));
    assert.equal(config, null, 'a missing explicit path must throw, not return an empty config');
    assert.equal(path, null);
  });

  it('reads the iOS keys, and resolves an app path relative to the file', async () => {
    const path = join(dir, 'ios.json');
    await writeFile(
      path,
      JSON.stringify({ platform: 'ios', app: 'build/Acme.app', device: 'iPhone 16', appiumUrl: 'http://127.0.0.1:4723' }),
    );
    const { config } = await loadConfig(path);

    assert.equal(config.platform, 'ios');
    assert.equal(config.app, resolve(dir, 'build/Acme.app'));
    assert.equal(config.device, 'iPhone 16');
    assert.equal(config.appiumUrl, 'http://127.0.0.1:4723');
  });

  /** Un identifiant de bundle n'est pas un chemin : l'absolutiser le casserait. */
  it('leaves a bundle id untouched', async () => {
    const path = join(dir, 'bundle.json');
    await writeFile(path, JSON.stringify({ platform: 'ios', app: 'com.example.acme' }));
    assert.equal((await loadConfig(path)).config.app, 'com.example.acme');
  });

  /**
   * « iso » retombant sur le web jouerait la suite web en croyant tester
   * l'application mobile : un vert qui ne prouve rien.
   */
  it('rejects an unknown platform instead of falling back to web', async () => {
    const path = join(dir, 'platform.json');
    await writeFile(path, JSON.stringify({ platform: 'iso' }));
    await assert.rejects(() => loadConfig(path), /platform must be "web" or "ios"/);
  });

  it('reads the iOS session capabilities and platform version', async () => {
    const path = join(dir, 'capabilities.json');
    const capabilities = { 'appium:noReset': true, 'appium:newCommandTimeout': 300 };
    await writeFile(path, JSON.stringify({ platform: 'ios', platformVersion: '18.2', capabilities }));
    const { config } = await loadConfig(path);
    assert.equal(config.platformVersion, '18.2');
    assert.deepEqual(config.capabilities, capabilities);
  });

  /**
   * Ignorer un bloc illisible ferait courir la session sans `noReset` ni
   * signature, et remplacer `automationName` ferait piloter autre chose que
   * ce que le rapport annonce : les deux arrêtent le chargement.
   */
  it('rejects capabilities that are not an object, or that override what QAI sets', async () => {
    const cases: [unknown, RegExp][] = [
      ['appium:noReset', /capabilities must be a JSON object/],
      [[{ 'appium:noReset': true }], /capabilities must be a JSON object/],
      [{ platformName: 'Android' }, /capabilities "platformName" is set by QAI/],
      [{ 'appium:automationName': 'Espresso' }, /capabilities "appium:automationName" is set by QAI/],
    ];
    for (const [capabilities, expected] of cases) {
      const path = join(dir, 'bad-capabilities.json');
      await writeFile(path, JSON.stringify({ capabilities }));
      await assert.rejects(() => loadConfig(path), expected);
    }
  });
});
