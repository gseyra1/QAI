import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import { serveObservation, type ObservationServer } from '../driver/web/observation-pages.ts';
import { PlaywrightWebDriver } from '../driver/web/PlaywrightWebDriver.ts';
import type { Locator } from '../driver/types.ts';
import type { ModelProvider, ModelRequest, ModelResponse } from '../model/types.ts';
import { parseScenario } from '../scenario/load.ts';
import { generateResolution, type GenerateResult } from './generate.ts';

/** Returns the outputs in order and keeps every request. */
class ScriptedProvider implements ModelProvider {
  readonly name = 'scripted';
  readonly requests: ModelRequest[] = [];
  readonly #outputs: unknown[];

  constructor(outputs: unknown[]) {
    this.#outputs = outputs;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const output = this.#outputs[this.requests.length - 1];
    assert.ok(output !== undefined, `response ${this.requests.length} not scripted`);
    return { output, usage: { inputTokens: 10, outputTokens: 10 } };
  }
}

const SCENARIO = parseScenario(`
id: zones
title: A declined payment
steps:
  - id: s1
    do: pay
  - id: s2
    expect: no error is shown
`);

/**
 * `qai resolve` against real Chromium: the model is told what is not
 * observed, and a proposed `absent` over an unobserved zone is kept with a
 * warning, so that `resolve --strict` writes nothing.
 */
describe('resolve: unobserved zones', () => {
  let server: ObservationServer;

  before(async () => {
    server = await serveObservation();
  });

  after(async () => {
    await server.close();
  });

  async function resolveOn(page: string, target: Locator): Promise<{ result: GenerateResult; provider: ScriptedProvider }> {
    const provider = new ScriptedProvider([
      { actions: [{ kind: 'click', target: { primary: { role: 'button', name: 'Pay' } } }] },
      { assertions: { 'no error is shown': { check: 'absent', target } } },
    ]);
    const driver = new PlaywrightWebDriver(() => chromium.launch());
    try {
      await driver.launch({ entry: `${server.origin}/${page}`, viewport: { width: 1024, height: 600 } });
      const result = await generateResolution({ scenario: SCENARIO, driver, provider, baseUrl: `${server.origin}/` });
      return { result, provider };
    } finally {
      await driver.dispose();
    }
  }

  it('warns on an absent check with a zone in its scope, and shows the model the zone', async () => {
    const { result, provider } = await resolveOn('scoped.html', { role: 'alert' });

    const s2 = result.steps.find((each) => each.stepId === 's2');
    assert.equal(s2?.status, 'resolved', JSON.stringify(result.steps));
    assert.deepEqual(s2?.warnings, [
      'assertion "no error is shown": cannot prove absence: 1 unobserved zone(s): open shadow root of x-promo',
    ]);
    const prompt = JSON.stringify(provider.requests[1]?.messages);
    assert.match(prompt, /group \[unobserved\]/);
    assert.match(prompt, /1 unobserved zone\(s\): their content is not in this tree/);
  });

  it('does not warn when the zone lies outside the container the check searches', async () => {
    const { result, provider } = await resolveOn('scoped.html', { role: 'alert', within: { role: 'group', name: 'Cart' } });

    const s2 = result.steps.find((each) => each.stepId === 's2');
    assert.equal(s2?.status, 'resolved', JSON.stringify(result.steps));
    assert.deepEqual(s2?.warnings, []);
    assert.equal(provider.requests.length, 2);
  });

  it('sends the model the same tree as before on a page without zones', async () => {
    const { result, provider } = await resolveOn('controls.html', { role: 'alert' });

    assert.deepEqual(result.steps.find((each) => each.stepId === 's2')?.warnings, []);
    assert.doesNotMatch(JSON.stringify(provider.requests.map((request) => request.messages)), /unobserved/);
  });
});
