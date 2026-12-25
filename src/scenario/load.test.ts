import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse } from 'yaml';
import { parseScenario, ScenarioError } from './load.ts';

/**
 * Une clé inconnue ignorée faisait d'une faute de frappe une perte silencieuse :
 * `Do:` à côté d'un `expect` donnait une étape qui ne fait que vérifier, sans
 * son geste. Le chargeur la refuse, comme le schéma.
 */
describe('chargeur de scénario : clés inconnues', () => {
  const cases: [string, string, RegExp][] = [
    [
      'une étape « Do: » avec expect',
      `
id: t
title: t
steps:
  - id: s1
    Do: ajouter au panier
    expect: le panier contient un article
`,
      /step "s1": unknown key "Do" — did you mean "do"\? \(allowed: id, do, per_platform, only, expect, capture\)/,
    ],
    [
      'une étape « does: » avec expect',
      `
id: t
title: t
steps:
  - id: s1
    does: ajouter au panier
    expect: le panier contient un article
`,
      /step "s1": unknown key "does" — did you mean "do"\?/,
    ],
    [
      'un « Id: » d\'étape',
      `
id: t
title: t
steps:
  - Id: s1
    do: agir
`,
      /step 0: unknown key "Id" — did you mean "id"\?/,
    ],
    [
      'une clé de premier niveau',
      `
id: t
title: t
platform: [web]
steps:
  - id: s1
    do: agir
`,
      /scenario: unknown key "platform" — did you mean "platforms"\? \(allowed: id, title, tags, platforms, given, steps\)/,
    ],
    [
      'une clé de given',
      `
id: t
title: t
given:
  fixture: [client-fr]
steps:
  - id: s1
    do: agir
`,
      /given: unknown key "fixture" — did you mean "fixtures"\? \(allowed: fixtures, state\)/,
    ],
    [
      'une clé sans parenté',
      `
id: t
title: t
steps:
  - id: s1
    do: agir
    description: rien
`,
      /step "s1": unknown key "description" \(allowed: /,
    ],
  ];

  for (const [label, raw, message] of cases) {
    it(`refuse ${label}`, () => {
      assert.throws(() => parseScenario(raw), (error: unknown) => {
        assert.ok(error instanceof ScenarioError);
        assert.match(error.message, message);
        return true;
      });
    });
  }

  it('dit la même chose que le schéma publié', async () => {
    const schema: unknown = JSON.parse(await readFile('schema/scenario.schema.json', 'utf8'));
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema as object);
    for (const [, raw] of cases) {
      assert.equal(validate(parse(raw)), false, raw);
    }
  });

  it('accepte toutes les clés connues', () => {
    const scenario = parseScenario(`
id: t
title: t
tags: [a]
platforms: [web]
given:
  fixtures: [f]
  state: anonyme
steps:
  - id: s1
    do: agir
    per_platform:
      web: cliquer
    only: [web]
    expect: x
    capture:
      prix: le prix
`);
    assert.equal(scenario.steps[0]?.do, 'agir');
  });
});

/**
 * A field of the wrong type used to be left out, and the journey was played
 * without it. Each shape below loaded; the comment says what was then played.
 */
describe('scenario loader: a mistyped field is refused, never dropped', () => {
  const scenario = (top: string, step = ''): string => `
id: t
title: t
${top}
steps:
  - id: s1
    do: add the article to the cart
${step}
`;
  const message = (raw: string): string => {
    try {
      parseScenario(raw, 'cart.qai.yaml');
    } catch (error) {
      assert.ok(error instanceof ScenarioError, String(error));
      return error.message;
    }
    return assert.fail(`loaded:\n${raw}`);
  };

  // `appliesTo` found no platform matching "wbe": the step was skipped on the
  // web as everywhere else, and `qai check` called the journey consistent.
  it('refuses a misspelled platform in only instead of skipping the step everywhere', () => {
    assert.equal(
      message(scenario('', '    only: [wbe]')),
      'cart.qai.yaml: step "s1": "only" must be a non-empty list of web, mobile, ios, android — got "wbe"',
    );
    assert.match(message(scenario('', '    only: [web, Mobile]')), /step "s1": "only" must be .* — got "Mobile"$/);
    assert.match(message(scenario('', '    only: [42]')), /step "s1": "only" must be .* — got 42$/);
  });

  // The dash and the brackets mixed: the item at fault is a list, and is said
  // to be an item, or the message would ask for the shape it shows.
  it('says of a list nested in a list that it is an item', () => {
    assert.equal(
      message(scenario('', '    only:\n      - [web, ios]')),
      'cart.qai.yaml: step "s1": "only" must be a non-empty list of web, mobile, ios, android — got an item that is a list',
    );
    assert.equal(
      message(scenario('tags:\n  - [critical, revenue]')),
      'cart.qai.yaml: scenario: "tags" must be a list of strings — got an item that is a list',
    );
    assert.match(message(scenario('given:\n  fixtures:\n    - name: catalogue')), /given: "fixtures" must be .* — got an item that is a map$/);
  });

  // The restriction was ignored: a hover written for the web alone was played
  // on every platform.
  it('refuses only written as a string', () => {
    assert.equal(
      message(scenario('', '    only: web')),
      'cart.qai.yaml: step "s1": "only" must be a non-empty list of web, mobile, ios, android — got "web", which is not a list',
    );
  });

  // An empty list keeps the step off every platform, and `only:` with nothing
  // after it is YAML's null.
  it('refuses an empty only', () => {
    assert.match(message(scenario('', '    only: []')), /step "s1": "only" must be a non-empty list of .* — got an empty list$/);
    assert.match(message(scenario('', '    only:')), /step "s1": "only" must be a non-empty list of .* — got null$/);
  });

  // The journey started from whatever state the application was in.
  it('refuses a given block that is not an object instead of playing without the state', () => {
    assert.equal(
      message(scenario('given: anonymous-visitor')),
      'cart.qai.yaml: scenario: "given" must be a map of fixtures and state — got "anonymous-visitor"',
    );
    assert.match(message(scenario('given: [anonymous-visitor]')), /scenario: "given" must be a map .* — got a list$/);
    assert.match(message(scenario('given:')), /scenario: "given" must be a map .* — got null$/);
  });

  // A collection written with an explicit YAML tag is an object with no key
  // of its own: read as a map, it passed every check as an empty block.
  it('refuses a given block written with a YAML collection tag instead of reading it as empty', () => {
    for (const given of ['given: !!omap\n  - state: premium', 'given: !!omap [state: premium]', 'given: !!set {state, fixtures}']) {
      assert.equal(
        message(scenario(given)),
        'cart.qai.yaml: scenario: "given" must be a map of fixtures and state — got a value written with a YAML tag',
      );
    }
    assert.match(message(scenario('', '    capture: !!omap\n      - price: the price')), /step "s1": "capture" must map .* — got a value written with a YAML tag$/);
  });

  it('refuses a mistyped state or fixtures inside given', () => {
    assert.equal(
      message(scenario('given:\n  state: 42')),
      'cart.qai.yaml: given: "state" must be a string — got 42, a number: quote it to write a string',
    );
    assert.equal(message(scenario('given:\n  state: [premium]')), 'cart.qai.yaml: given: "state" must be a string — got a list');
    assert.equal(
      message(scenario('given:\n  fixtures: catalogue')),
      'cart.qai.yaml: given: "fixtures" must be a list of strings — got "catalogue", which is not a list',
    );
    assert.equal(
      message(scenario('given:\n  fixtures: [catalogue, 42]')),
      'cart.qai.yaml: given: "fixtures" must be a list of strings — got 42, a number: quote it to write a string',
    );
  });

  // The state provider used to receive these as they were, so a suite can
  // hold them: the refusal must not copy what they hold into the log of the
  // run. A scalar is the diagnosis and is shown; a list or a map is named.
  it('names a list or a map without showing what it holds', () => {
    const state = message(scenario('given:\n  state:\n    account: premium-7f3a\n    pass: hunter2-not-for-a-log'));
    assert.equal(state, 'cart.qai.yaml: given: "state" must be a string — got a map');
    const fixtures = message(scenario('given:\n  fixtures:\n    user: admin-7f3a\n    pass: hunter2-not-for-a-log'));
    assert.equal(fixtures, 'cart.qai.yaml: given: "fixtures" must be a list of strings — got a map');
    for (const text of [
      state,
      fixtures,
      message(scenario('given: [hunter2-not-for-a-log]')),
      message(scenario('given:\n  fixtures:\n    - pass: hunter2-not-for-a-log')),
      message(scenario('tags:\n  pass: hunter2-not-for-a-log')),
      message(scenario('', '    capture: [hunter2-not-for-a-log]')),
      message(scenario('', '    capture:\n      price:\n        pass: hunter2-not-for-a-log')),
      message('id: t\ntitle:\n  pass: hunter2-not-for-a-log\nsteps:\n  - id: s1\n    do: x\n'),
    ]) {
      assert.doesNotMatch(text, /hunter2|7f3a/);
    }
  });

  // The capture was lost: a later `{{price}}` had nothing to read.
  it('refuses a capture that is not a map of names', () => {
    assert.equal(
      message(scenario('', '    capture: [price]')),
      'cart.qai.yaml: step "s1": "capture" must map at least one name to the description of what to read — got a list',
    );
    assert.match(message(scenario('', '    capture: price')), /step "s1": "capture" must map .* — got "price"$/);
    assert.match(message(scenario('', '    capture: {}')), /step "s1": "capture" must map .* — got an empty map$/);
    assert.match(message(scenario('', '    capture:')), /step "s1": "capture" must map .* — got null$/);
  });

  it('refuses a capture name the format does not allow, and a description that is not a string', () => {
    for (const name of ['the-price', '1price', 'prix affiché', '_price', 'price.total']) {
      assert.equal(
        message(scenario('', `    capture:\n      ${name}: the displayed price`)),
        `cart.qai.yaml: step "s1": capture name "${name}" must start with a letter and hold only unaccented letters, digits and underscores`,
      );
    }
    assert.equal(
      message(scenario('', '    capture:\n      price: 42')),
      'cart.qai.yaml: step "s1": capture.price must be a string — got 42, a number: quote it to write a string',
    );
    assert.equal(
      message(scenario('', '    capture:\n      price:')),
      'cart.qai.yaml: step "s1": capture.price must be a string — got null',
    );
    // A name written with a line break cannot add a line to the message.
    assert.match(message(scenario('', '    capture:\n      "a\\nb": x')), /capture name "a\\nb" must start/);
  });

  // `--tags critical` never selected the journey: a blocking batch ran
  // without it and said nothing.
  it('refuses tags written as a string', () => {
    assert.equal(
      message(scenario('tags: critical')),
      'cart.qai.yaml: scenario: "tags" must be a list of strings — got "critical", which is not a list',
    );
    assert.equal(
      message(scenario('tags: [critical, 42]')),
      'cart.qai.yaml: scenario: "tags" must be a list of strings — got 42, a number: quote it to write a string',
    );
    assert.match(message(scenario('tags: 42')), /scenario: "tags" must be a list of strings — got 42$/);
    assert.match(message(scenario('tags:')), /scenario: "tags" must be a list of strings — got null$/);
  });

  // The author wrote what looks like a text and YAML read something else. The
  // value shown is the one YAML read (`1.0` is 1), so the message says what
  // it is and how to write the text.
  it('says of a number or a boolean read where a text was meant that it must be quoted', () => {
    assert.equal(
      message(scenario('tags: [v2, 2026]')),
      'cart.qai.yaml: scenario: "tags" must be a list of strings — got 2026, a number: quote it to write a string',
    );
    assert.match(message(scenario('tags: [1.0]')), /— got 1, a number: quote it to write a string$/);
    assert.match(message(scenario('tags: [true]')), /— got true, a boolean: quote it to write a string$/);
    assert.deepEqual(parseScenario(scenario('tags: ["2026", "true", yes, v1.2, 2026-12-25]')).tags, ['2026', 'true', 'yes', 'v1.2', '2026-12-25']);
    // Quoting does not make a platform: no such advice there.
    assert.match(message(scenario('platforms: [true]')), /— got true$/);
  });

  // No platform matched "wbe": the journey was left out of the suite on the
  // web, as "skipped".
  it('refuses a misspelled platform in platforms', () => {
    assert.equal(
      message(scenario('platforms: [wbe]')),
      'cart.qai.yaml: scenario: "platforms" must be a list of web, mobile, ios, android — got "wbe"',
    );
    assert.equal(
      message(scenario('platforms: web')),
      'cart.qai.yaml: scenario: "platforms" must be a list of web, mobile, ios, android — got "web", which is not a list',
    );
  });

  it('refuses an empty title, and says missing only of a title that is not there', () => {
    assert.equal(
      message('id: t\ntitle: ""\nsteps:\n  - id: s1\n    do: x\n'),
      'cart.qai.yaml: scenario: "title" must be a non-empty string — got ""',
    );
    assert.equal(
      message('id: t\ntitle: 42\nsteps:\n  - id: s1\n    do: x\n'),
      'cart.qai.yaml: scenario: "title" must be a non-empty string — got 42, a number: quote it to write a string',
    );
    assert.equal(message('id: t\nsteps:\n  - id: s1\n    do: x\n'), 'cart.qai.yaml: missing title');
  });

  // `- id: 1` is a number to YAML: the id is there, and of the wrong type.
  it('says of an id that is not a string what it is, and missing only of an id that is not there', () => {
    assert.equal(
      message('id: 2026\ntitle: t\nsteps:\n  - id: s1\n    do: x\n'),
      'cart.qai.yaml: scenario: "id" must be a string — got 2026, a number: quote it to write a string',
    );
    assert.equal(message('id:\ntitle: t\nsteps:\n  - id: s1\n    do: x\n'), 'cart.qai.yaml: scenario: "id" must be a string — got null');
    assert.equal(message('title: t\nsteps:\n  - id: s1\n    do: x\n'), 'cart.qai.yaml: missing id');
    assert.equal(
      message('id: t\ntitle: t\nsteps:\n  - id: s1\n    do: x\n  - id: 2\n    do: y\n'),
      'cart.qai.yaml: step 1: "id" must be a string — got 2, a number: quote it to write a string',
    );
    assert.equal(message('id: t\ntitle: t\nsteps:\n  - id: [s1]\n    do: x\n'), 'cart.qai.yaml: step 0: "id" must be a string — got a list');
    assert.equal(message('id: t\ntitle: t\nsteps:\n  - do: x\n'), 'cart.qai.yaml: step 0 has no id');
    assert.equal(message('id: t\ntitle: t\nsteps:\n  - id: ""\n    do: x\n'), 'cart.qai.yaml: step 0 has no id');
  });

  it('keeps a long value short in the message', () => {
    const long = message(scenario(`given: ${'a'.repeat(300)}`));
    assert.ok(long.length < 200, long);
    assert.match(long, /a…"$/);
  });

  it('cuts a long value on a whole character and keeps the message on one line', () => {
    // The cut falls between the two halves of the first emoji when it counts UTF-16 units.
    const cut = message(scenario(`given: "${'a'.repeat(79)}😀😀"`));
    assert.match(cut, /a😀…"$/);
    // With the `u` flag, the class matches only a half that has lost its other half.
    assert.doesNotMatch(cut, /[\ud800-\udfff]/u);
    // A right-to-left override, a line separator, a C1 control and a zero-width
    // space reach no terminal as they are; an accented letter stays readable.
    const hidden = message(scenario('given: "é\u202E\u2028\u009B\u200Bz"'));
    assert.match(hidden, /got "é\\u202e\\u2028\\u009b\\u200bz"$/);
    assert.doesNotMatch(message(scenario('tags: "x\\n::error::y"')), /\n/);
  });

  // `&a [*a]` is a list that contains itself: there is nothing to write out,
  // and the refusal must still be one that names the file and the field.
  it('refuses a value that contains itself through a YAML alias, naming the field', () => {
    assert.equal(message(scenario('tags: &a [*a]')), 'cart.qai.yaml: scenario: "tags" must be a list of strings — got an item that is a list');
    assert.match(message(scenario('', '    only: &o [web, *o]')), /step "s1": "only" must be .* — got an item that is a list$/);
    assert.equal(message(scenario('given: &g {state: *g}')), 'cart.qai.yaml: given: "state" must be a string — got a map');
    assert.equal(message(scenario('given:\n  fixtures: &f [*f]')), 'cart.qai.yaml: given: "fixtures" must be a list of strings — got an item that is a list');
    assert.equal(message(scenario('', '    capture: &c {p: *c}')), 'cart.qai.yaml: step "s1": capture.p must be a string — got a map');
    assert.equal(
      message('id: t\ntitle: &t [*t]\nsteps:\n  - id: s1\n    do: x\n'),
      'cart.qai.yaml: scenario: "title" must be a non-empty string — got a list',
    );
  });

  it('returns every well-typed field as it is written', () => {
    const loaded = parseScenario(`
id: t
title: " "
tags: []
platforms: []
given: {}
steps:
  - id: s1
    do: act
    only: [web, mobile, ios, android]
    capture:
      Price_2: ""
  - id: s2
    expect: [a, b]
`);
    assert.deepEqual(loaded, {
      id: 't',
      title: ' ',
      tags: [],
      platforms: [],
      given: {},
      steps: [
        { id: 's1', do: 'act', only: ['web', 'mobile', 'ios', 'android'], capture: { Price_2: '' } },
        { id: 's2', expect: ['a', 'b'] },
      ],
    });
    assert.deepEqual(
      parseScenario('id: t\ntitle: t\ngiven:\n  state: premium\n  fixtures: [a, b]\nsteps:\n  - id: s1\n    do: x\n').given,
      { state: 'premium', fixtures: ['a', 'b'] },
    );
  });
});

/**
 * What the YAML parser refuses for the loader. Neither of two keys written
 * twice wins: were the last one kept, the first `expect` would be lost
 * without a word. Nothing else in the suite writes these files, since a
 * document built in code cannot hold a key twice.
 */
describe('scenario loader: what the YAML parser refuses is a refusal of the file', () => {
  const refusal = (raw: string): ScenarioError => {
    try {
      parseScenario(raw, 'cart.qai.yaml');
    } catch (error) {
      assert.ok(error instanceof ScenarioError, String(error));
      assert.equal(error.path, 'cart.qai.yaml');
      assert.ok(error.message.startsWith('cart.qai.yaml: '), error.message);
      return error;
    }
    return assert.fail(`loaded:\n${raw}`);
  };
  const step = (lines: string): string => `id: t\ntitle: t\nsteps:\n  - id: s1\n    do: act\n${lines}\n`;

  it('refuses a key written twice in a step', () => {
    assert.match(refusal(step('    only: [web]\n    only: [ios]')).message, /Map keys must be unique/);
    assert.match(refusal(step('    expect: the cart holds one article\n    expect: the total is shown')).message, /Map keys must be unique/);
    assert.match(refusal(step('    capture: {price: the price, price: the total}')).message, /Map keys must be unique/);
    assert.match(refusal(step('    capture:\n      price: the price\n      price: the total')).message, /Map keys must be unique/);
    assert.match(refusal('id: t\ntitle: t\nsteps:\n  - {id: s1, do: act, do: act again}\n').message, /Map keys must be unique/);
  });

  it('refuses a key written twice at the top and in given', () => {
    assert.match(refusal(`tags: [smoke]\n${step('')}tags: [critical]\n`).message, /Map keys must be unique/);
    assert.match(refusal(`given:\n  state: anonymous\n  state: premium\n${step('')}`).message, /Map keys must be unique/);
  });

  it('refuses a file holding several documents', () => {
    assert.match(refusal(`${step('')}---\n${step('')}`).message, /multiple documents/);
    assert.match(refusal(`${step('')}---\n`).message, /multiple documents/);
  });

  it('refuses a tab as indentation and a text that is not YAML', () => {
    refusal('id: t\ntitle: t\nsteps:\n\t- id: s1\n\t  do: act\n');
    refusal('id: t\ntitle: [unclosed\nsteps:\n  - id: s1\n    do: act\n');
  });
});
