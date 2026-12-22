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

  it('keeps a failure and an error a later burst would push out of the buffer', async () => {
    const web = await open('burst?count=250');
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Show all' } } });
    await web.settle();

    const { network, console } = web.drainObservations();
    assert.equal(network.filter((entry) => entry.url.includes('i=')).length > 0, true);
    assert.equal(network.find((entry) => entry.url.includes('status=500'))?.status, 500);
    assert.ok(console.some((entry) => entry.level === 'error' && entry.text === 'stats failed'));
  });

  it('returns at its bound on a page that polls every 100 ms', async () => {
    const web = await open('busy?every=100');
    const elapsed = await timed(() => web.settle(1000));

    assert.ok(elapsed >= 900, `returned after ${elapsed} ms, before the bound`);
    assert.ok(elapsed < 6000, `returned after ${elapsed} ms`);
  });

  it('settles between two polls once the page reached network idle', async () => {
    // Polling starts after network idle, as a live view opened later does:
    // the browser's signal stays reached, polls 400 ms apart leave gaps.
    const web = await open('busy?every=400&start=1500');
    await web.settle();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const elapsed = await timed(() => web.settle());

    assert.ok(server.hits('/api/poll') >= 1, 'the page must be polling');
    assert.ok(elapsed < 3000, `took ${elapsed} ms of a 5000 ms bound`);
  });

  it('costs its bound on a page that polls from its load, as in 0.6.0', async () => {
    // Polls 400 ms apart never leave the browser's network idle 500 ms: the
    // page may be delivering a gesture's outcome through one of them.
    const web = await open('busy?every=400');
    await web.settle();
    const elapsed = await timed(() => web.settle(1500));

    assert.ok(elapsed >= 1400, `returned after ${elapsed} ms, before its bound`);
    assert.ok(elapsed < 6000, `took ${elapsed} ms`);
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

  it('waits for network idle within its bound, on a page that never reaches it', async () => {
    const web = await open('busy?hang=1');
    await web.settle();
    // The long-poll is now older than 5 s: no longer awaited as a request,
    // it still keeps the browser's network idle away, as in 0.6.0.
    const elapsed = await timed(() => web.settle(1500));

    assert.ok(elapsed >= 1400, `returned after ${elapsed} ms, before its bound`);
    assert.ok(elapsed < 6000, `took ${elapsed} ms`);
  });

  it('returns soon on a page that reached network idle', async () => {
    const web = await open('pay?delay=0');
    await web.settle();
    await new Promise((resolve) => setTimeout(resolve, 700));
    const elapsed = await timed(() => web.settle());

    assert.ok(elapsed < 3000, `took ${elapsed} ms of a 5000 ms bound`);
  });

  it('awaits a request a gesture left hanging at most once per bound, then no longer', async () => {
    const web = await open('send?delay=60000');
    await web.settle();
    await new Promise((resolve) => setTimeout(resolve, 700));

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Send' } } });
    const first = await timed(() => web.settle());
    assert.ok(first >= 4000, `a request the gesture started was awaited ${first} ms only`);
    assert.ok(first < 9000, `first settle took ${first} ms`);

    // The page reached network idle before the click: only the request held
    // settle, and it is now older than the bound.
    const second = await timed(() => web.settle());
    assert.ok(second < 3000, `a request older than the bound still held settle for ${second} ms`);
  });

  it('awaits the start-up requests of a document a click loads', async () => {
    const web = await open(`go?to=${encodeURIComponent('/boot?wait=300')}`);
    await web.settle();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Next' } } });
    await web.settle();

    assert.ok(hasAlert((await web.observe()).root), 'the new document\'s start-up request must be awaited');
  });

  // A regression here waits forever: the test must fail, not hang.
  it('accepts a zero bound and returns', { timeout: 30_000 }, async () => {
    const web = await open('busy?every=100');
    const elapsed = await timed(() => web.settle(0));

    assert.ok(elapsed < 3000, `took ${elapsed} ms`);
  });

  it('reads a bound that is not a number as zero', { timeout: 30_000 }, async () => {
    const web = await open('busy?every=100');
    const elapsed = await timed(() => web.settle(Number.NaN));

    assert.ok(elapsed < 3000, `took ${elapsed} ms`);
  });
});
