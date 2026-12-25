import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nearestKey, shownKey, unknownKey } from './keys.ts';
import { parseScenario } from './scenario/load.ts';

const ALLOWED = ['scenarios', 'baseUrl', 'strict', 'maxCost', 'watchdogs', 'app'];

describe('nearestKey', () => {
  it('suggests the allowed key a typo was aiming at', () => {
    assert.equal(nearestKey('stict', ALLOWED), 'strict');
    assert.equal(nearestKey('watchdog', ALLOWED), 'watchdogs');
    assert.equal(nearestKey('maxCosts', ALLOWED), 'maxCost');
  });

  it('sees through a difference of case', () => {
    assert.equal(nearestKey('baseURL', ALLOWED), 'baseUrl');
    assert.equal(nearestKey('STRICT', ALLOWED), 'strict');
  });

  /**
   * The capitals of the allowed key are not edits: compared as written, they
   * left one real edit for a camelCase key where a lower-case one has two.
   */
  it('counts two edits against a camelCase key as it does against a lower-case one', () => {
    const keys = [...ALLOWED, 'assertTimeout', 'platformVersion', 'requestFailures', 'consoleErrors'];
    assert.equal(nearestKey('maxCots', keys), 'maxCost');
    assert.equal(nearestKey('maxCsot', keys), 'maxCost');
    assert.equal(nearestKey('baseUlr', keys), 'baseUrl');
    assert.equal(nearestKey('assertTiemout', keys), 'assertTimeout');
    assert.equal(nearestKey('platfromVersion', keys), 'platformVersion');
    assert.equal(nearestKey('requestFialures', keys), 'requestFailures');
    assert.equal(nearestKey('consoleErrros', keys), 'consoleErrors');
    assert.equal(nearestKey('stirct', keys), 'strict');
    assert.equal(nearestKey('retries', keys), undefined);
  });

  it('suggests nothing three edits away or more', () => {
    assert.equal(nearestKey('timeout', ALLOWED), undefined);
    assert.equal(nearestKey('stri', ALLOWED), 'strict', 'two edits is still a suggestion');
    assert.equal(nearestKey('str', ALLOWED), undefined, 'three edits is a guess');
    assert.equal(nearestKey('', ALLOWED), undefined);
  });

  it('suggests nothing when nothing is allowed', () => {
    assert.equal(nearestKey('strict', []), undefined);
  });

  it('keeps the first allowed key on a tie', () => {
    assert.equal(nearestKey('tags', ['tabs', 'tugs']), 'tabs');
    assert.equal(nearestKey('tags', ['tugs', 'tabs']), 'tugs');
  });
});

describe('unknownKey', () => {
  it('returns null when every key is allowed', () => {
    assert.equal(unknownKey({ strict: true, app: 'x' }, ALLOWED), null);
    assert.equal(unknownKey({}, ALLOWED), null);
  });

  it('names the unknown key and its neighbour', () => {
    assert.deepEqual(unknownKey({ strict: true, stict: true }, ALLOWED), { key: 'stict', near: 'strict' });
  });

  it('names the unknown key alone when nothing is near', () => {
    const found = unknownKey({ retries: 3 }, ALLOWED);
    assert.deepEqual(found, { key: 'retries' });
    assert.equal(found !== null && 'near' in found, false);
  });

  it('reports the first unknown key, in document order', () => {
    assert.deepEqual(unknownKey({ zzzzzz: 1, stict: true }, ALLOWED), { key: 'zzzzzz' });
  });

  it('does not take an inherited property name for an allowed key', () => {
    const document = JSON.parse('{ "constructor": 1 }') as Record<string, unknown>;
    assert.deepEqual(unknownKey(document, ALLOWED), { key: 'constructor' });
    const proto = JSON.parse('{ "__proto__": { "strict": true } }') as Record<string, unknown>;
    assert.deepEqual(unknownKey(proto, ALLOWED), { key: '__proto__' });
  });

  /**
   * The scenario loader asks this module, and its own keys are all lower-case:
   * lowering the allowed key as well changes none of its suggestions. They are
   * written out here, read through the loader itself, so that a change of the
   * rule shows as a change of what a scenario author is told.
   */
  it('gives the scenario loader the suggestions it has always given', () => {
    const said = (document: unknown): { near: string | undefined; allowed: string[] } => {
      try {
        parseScenario(JSON.stringify(document));
      } catch (error) {
        const message = (error as Error).message;
        const allowed = /\(allowed: ([^)]*)\)/.exec(message)?.[1];
        assert.ok(/unknown key/.test(message) && allowed !== undefined, message);
        return { near: /did you mean "([^"]*)"\?/.exec(message)?.[1], allowed: allowed.split(', ') };
      }
      return assert.fail(`the scenario loader accepted ${JSON.stringify(document)}`);
    };

    const scenario: [string, string | undefined][] = [
      ['Title', 'title'], ['titel', 'title'], ['step', 'steps'], ['stpes', 'steps'], ['platform', 'platforms'],
      ['tag', 'tags'], ['givne', 'given'], ['i', 'id'], ['Do', 'id'], ['timeout', undefined], ['x1y2z3', undefined],
    ];
    const step: [string, string | undefined][] = [
      ['Do', 'do'], ['expects', 'expect'], ['captur', 'capture'], ['perplatform', 'per_platform'], ['onyl', 'only'],
      ['ID', 'id'], ['platform', undefined], ['retries', undefined],
    ];
    const given: [string, string | undefined][] = [
      ['fixture', 'fixtures'], ['State', 'state'], ['sate', 'state'], ['tag', undefined],
    ];
    for (const [key, expected] of scenario) {
      const { near, allowed } = said({ [key]: 1 });
      assert.equal(near, expected, `scenario key "${key}"`);
      assert.equal(nearestKey(key, allowed), near, `scenario key "${key}"`);
    }
    for (const [key, expected] of step) {
      const { near, allowed } = said({ id: 'a', title: 'A', steps: [{ [key]: 1 }] });
      assert.equal(near, expected, `step key "${key}"`);
      assert.equal(nearestKey(key, allowed), near, `step key "${key}"`);
    }
    for (const [key, expected] of given) {
      const { near, allowed } = said({ id: 'a', title: 'A', given: { [key]: 1 }, steps: [{ id: 's1', do: 'x' }] });
      assert.equal(near, expected, `given key "${key}"`);
      assert.equal(nearestKey(key, allowed), near, `given key "${key}"`);
    }
  });
});

describe('shownKey', () => {
  it('leaves a printable ASCII key as it is', () => {
    assert.equal(shownKey('baseUrl'), 'baseUrl');
    assert.equal(shownKey('appium:noReset'), 'appium:noReset');
  });

  it('writes what cannot be told apart on screen as an escape', () => {
    assert.equal(shownKey('str\u0456ct'), 'str\\u0456ct');
    assert.equal(shownKey('strict\u200b'), 'strict\\u200b');
    assert.equal(shownKey('strict\u00a0'), 'strict\\u00a0');
    assert.equal(shownKey('a\u{1f600}'), 'a\\ud83d\\ude00');
  });
});
