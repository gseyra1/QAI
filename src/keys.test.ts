import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nearestKey, unknownKey } from './keys.ts';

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

  it('gives the same suggestion as the scenario loader does for its own keys', () => {
    // Same rule as the scenario loader: lowered key, under three edits.
    const steps = ['id', 'do', 'per_platform', 'only', 'expect', 'capture'];
    assert.deepEqual(unknownKey({ Do: 'click' }, steps), { key: 'Do', near: 'do' });
    assert.deepEqual(unknownKey({ expects: [] }, steps), { key: 'expects', near: 'expect' });
  });
});
