import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import type { UINode } from '../types.ts';
import { PlaywrightWebDriver } from './PlaywrightWebDriver.ts';
import { serveTiming, type TimingServer } from './timing-pages.ts';

/**
 * `settle` against real Chromium. Every timing bound here is loose on
 * purpose: other test files may load the machine. What is proven is the
 * order of events and that every wait ends, not a duration.
 */

function hasAlert(node: UINode): boolean {
  return node.role === 'alert' || node.children.some(hasAlert);
}

async function timed(work: () => Promise<void>): Promise<number> {
  const started = Date.now();
  await work();
  return Date.now() - started;
}

describe('PlaywrightWebDriver.settle', () => {
  let server: TimingServer;
  let driver: PlaywrightWebDriver | null = null;

  before(async () => {
    server = await serveTiming();
  });

  afterEach(async () => {
    await driver?.dispose();
    driver = null;
  });

  after(async () => {
    await server.close();
  });

  async function open(page: string): Promise<PlaywrightWebDriver> {
    driver = new PlaywrightWebDriver(() => chromium.launch());
    await driver.launch({ entry: `${server.origin}/${page}`, viewport: { width: 1024, height: 600 } });
    return driver;
  }

  it('waits for the fetch a click started, even once the page was idle', async () => {
    const web = await open('pay?delay=300');
    await web.settle();
    await new Promise((resolve) => setTimeout(resolve, 700));

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Pay' } } });
    await web.settle();

    assert.ok(hasAlert((await web.observe()).root), 'the answer must be rendered once settle returns');
  });

  it('records a request that fails after the old settle point in the same drain', async () => {
    const web = await open('send?delay=300');
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Send' } } });
    await web.settle();

    const { network } = web.drainObservations();
    assert.equal(network.find((entry) => entry.url.includes('/api/slow'))?.status, 500);
  });

  it('returns at its bound on a page that polls every 100 ms', async () => {
    const web = await open('busy?every=100');
    const elapsed = await timed(() => web.settle(1000));

    assert.ok(elapsed >= 900, `returned after ${elapsed} ms, before the bound`);
    assert.ok(elapsed < 6000, `returned after ${elapsed} ms`);
  });

  it('settles between two polls on a page that polls every 400 ms', async () => {
    const web = await open('busy?every=400');
    await web.settle();
    const elapsed = await timed(() => web.settle());

    assert.ok(elapsed < 3000, `took ${elapsed} ms of a 5000 ms bound`);
  });

  it('does not wait for an EventSource stream', async () => {
    const web = await open('busy?sse=1');
    // The first settle, while the stream is younger than any bound: only
    // its exclusion keeps settle from waiting it out.
    const elapsed = await timed(() => web.settle());

    assert.ok(elapsed < 3000, `took ${elapsed} ms of a 5000 ms bound`);
  });

  it('ends the wait for a request when its connection drops', async () => {
    const web = await open('send?delay=300&abort=1');
    await web.settle();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Send' } } });
    const elapsed = await timed(() => web.settle());

    assert.ok(elapsed < 3000, `a failed request still held settle for ${elapsed} ms`);
  });

  it('gives a freshly loaded page the longer quiet window', async () => {
    // A timer of 300 ms after load, then a fetch: longer than the ordinary
    // quiet window, within the one after a new document.
    const web = await open('boot?wait=300');
    await web.settle();

    assert.ok(hasAlert((await web.observe()).root), 'the start-up request must be awaited');
  });

  it('waits for network idle when confirming, on a page that never reaches it', async () => {
    const web = await open('busy?hang=1');
    await web.settle();
    // The long-poll is now older than the bound: an ordinary settle no
    // longer waits for it, a confirming one waits for network idle.
    const ordinary = await timed(() => web.settle(1500));
    const confirming = await timed(() => web.settle(1500, { confirming: true }));

    assert.ok(ordinary < 1300, `ordinary settle took ${ordinary} ms`);
    assert.ok(confirming >= 1400, `confirming settle returned after ${confirming} ms, before its bound`);
    assert.ok(confirming < 6000, `confirming settle took ${confirming} ms`);
  });

  it('confirms at once on a page that reached network idle', async () => {
    const web = await open('pay?delay=0');
    await web.settle();
    await new Promise((resolve) => setTimeout(resolve, 700));
    const elapsed = await timed(() => web.settle(5000, { confirming: true }));

    assert.ok(elapsed < 3000, `took ${elapsed} ms of a 5000 ms bound`);
  });

  it('awaits a long-poll at most once per bound, then no longer', async () => {
    const web = await open('busy?hang=1');
    const first = await timed(() => web.settle());
    assert.ok(first < 9000, `first settle took ${first} ms`);

    const second = await timed(() => web.settle());
    assert.ok(second < 3000, `a request older than the bound still held settle for ${second} ms`);
    assert.equal(server.hits('/api/hang') >= 1, true);
  });

  it('accepts a zero bound and returns', async () => {
    const web = await open('busy?every=100');
    const elapsed = await timed(() => web.settle(0));

    assert.ok(elapsed < 3000, `took ${elapsed} ms`);
  });
});
