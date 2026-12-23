import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { chromium, type Browser } from 'playwright';
import { renderTree } from '../../generate/render.ts';
import { marksOnly } from '../../engine/match.ts';
import type { UINode } from '../types.ts';
import { serveObservation, type ObservationServer } from './observation-pages.ts';
import { PlaywrightWebDriver } from './PlaywrightWebDriver.ts';

/**
 * What the web driver observes beyond the page under test (popups, new
 * tabs, frames), and what it marks as unobserved, against real Chromium.
 * Timing bounds are loose: other test files may load the machine.
 */

function everyNode(root: UINode): UINode[] {
  return [root, ...root.children.flatMap(everyNode)];
}

/** The tree as it would be read without zones: marks removed, mark-only anchors dropped. */
function withoutZones(node: UINode): UINode {
  const { unobserved: _ignored, ...rest } = node;
  return { ...rest, children: node.children.filter((child) => !marksOnly(child)).map(withoutZones) };
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, boundMs = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() - started > boundMs) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('PlaywrightWebDriver: the whole context is observed', () => {
  let server: ObservationServer;
  let driver: PlaywrightWebDriver | null = null;
  let browser: Browser | null = null;

  before(async () => {
    server = await serveObservation();
  });

  afterEach(async () => {
    await driver?.dispose();
    driver = null;
    browser = null;
  });

  after(async () => {
    await server.close();
  });

  async function open(page: string, launcher?: () => Promise<Browser>): Promise<PlaywrightWebDriver> {
    driver = new PlaywrightWebDriver(
      launcher ??
        (async () => {
          browser = await chromium.launch();
          return browser;
        }),
    );
    await driver.launch({ entry: `${server.origin}/${page}`, viewport: { width: 1024, height: 600 } });
    return driver;
  }

  it("records a new tab's console error, uncaught error and failed request, with the tab's address", async () => {
    const web = await open('popup.html?delay=100');
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Pay' } } });
    await web.settle(10_000);
    const { network, console } = web.drainObservations();

    const failed = network.find((entry) => entry.url.endsWith('/missing'));
    assert.equal(failed?.status, 404);
    assert.match(failed?.page ?? '', /\/slow\/popup-alert\.html\?delay=100$/);
    const error = console.find((entry) => entry.text === 'Payment declined');
    assert.match(error?.page ?? '', /\/slow\/popup-alert\.html\?delay=100$/);
    const crash = console.find((entry) => entry.text === 'Payment page crashed');
    assert.equal(crash?.level, 'error', JSON.stringify(console));
    assert.match(crash?.page ?? '', /\/slow\/popup-alert\.html\?delay=100$/);
  });

  it('leaves `page` out of what the page under test does', async () => {
    const web = await open('shadow-open.html');
    await web.settle();
    const { network } = web.drainObservations();

    const document = network.find((entry) => entry.url.endsWith('/shadow-open.html'));
    assert.ok(document);
    assert.equal('page' in document, false);
  });

  it("waits, in settle, for a new tab whose document answers after 800 ms", async () => {
    const web = await open('popup.html?delay=800');
    await web.settle();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Pay' } } });
    await web.settle();

    const snapshot = await web.observe({ zones: true });
    assert.deepEqual(snapshot.unobserved?.length, 1, JSON.stringify(snapshot.unobserved));
    // Origin and path: the query is left out of the reason.
    assert.match(snapshot.unobserved?.[0] ?? '', /^other page open: http:\/\/127\.0\.0\.1:\d+\/slow\/popup-alert\.html$/);
  });

  it('marks a tab still opening, before Chromium creates its page', async () => {
    const web = await open('popup.html?delay=4000');
    await web.settle();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Pay' } } });
    const snapshot = await until(
      () => web.observe({ zones: true }),
      (seen) => seen.unobserved !== undefined,
    );

    assert.match(snapshot.unobserved?.[0] ?? '', /^a page is still opening: http:\/\/127\.0\.0\.1:\d+\/slow\/popup-alert\.html$/);
  });

  it('still counts a tab an earlier gesture or an earlier step opened, as long as it is open', async () => {
    const web = await open('popup.html?delay=0');
    await web.settle();
    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Pay' } } });
    await web.settle();
    assert.equal((await web.observe({ zones: true })).unobserved?.length, 1);

    await web.act({ kind: 'click', target: { primary: { role: 'heading', name: 'Checkout' } } });
    await web.settle();

    assert.equal((await web.observe({ zones: true })).unobserved?.length, 1);
  });

  it('counts a window opened blank and written by script, once a later gesture of the step ran', async () => {
    const web = await open('popup-written.html');
    await web.settle();
    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Pay' } } });
    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Continue' } } });
    await web.settle();

    assert.deepEqual((await web.observe({ zones: true })).unobserved, ['other page open: about:blank']);
  });

  it('counts no zone and no failed request for a new tab whose navigation turned into a download', async () => {
    const web = await open('download.html');
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Download invoice' } } });
    await web.settle(10_000);
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.equal((await web.observe({ zones: true })).unobserved, undefined);
    const { network } = web.drainObservations();
    assert.deepEqual(network.filter((entry) => entry.status === null || entry.status >= 400), []);
  });

  it('keeps recording a popup that shows its document and starts a download itself', async () => {
    const web = await open('download.html');
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Print receipt' } } });
    await web.settle(10_000);
    // The receipt asks for its status 400 ms after it loaded.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await web.settle(10_000);
    const { network, console } = web.drainObservations();

    assert.ok(
      network.some((entry) => entry.url.endsWith('/missing') && entry.status === 404 && entry.page !== undefined),
      JSON.stringify(network),
    );
    assert.ok(console.some((entry) => entry.text === 'receipt status failed'), JSON.stringify(console));
  });

  it('records no failed request for a popup that closes itself with a request in flight', async () => {
    const web = await open('popup-beacon.html');
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Sign in' } } });
    await until(
      async () => (await web.observe()).root,
      (seen) => everyNode(seen).some((node) => node.name === 'Signed in'),
    );
    await web.settle(10_000);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const { network } = web.drainObservations();
    assert.deepEqual(network.filter((entry) => entry.status === null || entry.status >= 400), []);
  });

  it('stops waiting, in settle, for a tab an earlier step opened', async () => {
    const web = await open('tabs.html');
    await web.settle();
    // A tab that polls, and one whose image never arrives: neither ever settles.
    for (const name of ['Live status', 'Help']) {
      await web.act({ kind: 'click', target: { primary: { role: 'link', name } } });
      await web.settle(1000);
      // What the engine calls once a step's gestures have settled: the step ends.
      web.takePendingDialogs();
    }
    await web.act({ kind: 'click', target: { primary: { role: 'heading', name: 'Account' } } });
    const started = Date.now();
    await web.settle(20_000);

    // Still awaited, they would hold settle until 5 s after the last one
    // opened (each page is awaited at most that long): about 4 s here,
    // against about 0.2 s.
    assert.ok(Date.now() - started < 2500, `settle took ${Date.now() - started} ms`);
    assert.equal((await web.observe({ zones: true })).unobserved?.length, 2);
  });

  it("neither awaits nor records a tab an earlier step left open, even one that rewrites its address", async () => {
    const web = await open('orders.html');
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Status page' } } });
    await until(
      async () => (await web.observe({ zones: true })).unobserved ?? [],
      (zones) => zones.some((zone) => zone.startsWith('other page open')),
    );
    await web.settle(1000);
    web.takePendingDialogs();
    // The step that opened it sees what it does.
    const opening = web.drainObservations();
    assert.ok(opening.console.some((entry) => entry.text === 'status poll failed' && entry.page !== undefined));

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Save' } } });
    const started = Date.now();
    await web.settle(20_000);
    const settled = Date.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Its same-document route changes do not make it a page of this step.
    assert.ok(settled < 2500, `settle took ${settled} ms`);
    const later = web.drainObservations();
    assert.deepEqual(later.console.filter((entry) => entry.page !== undefined), []);
    assert.deepEqual(later.network.filter((entry) => entry.page !== undefined), []);
    // It stays a zone.
    assert.ok((await web.observe({ zones: true })).unobserved?.some((zone) => zone.startsWith('other page open')));
  });

  it("records nothing from an earlier step's tab once the next step looks for its first target", async () => {
    const web = await open('orders.html');
    await web.settle();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Status page' } } });
    await until(
      async () => (await web.observe({ zones: true })).unobserved ?? [],
      (zones) => zones.some((zone) => zone.startsWith('other page open')),
    );
    await web.settle(1000);
    web.takePendingDialogs();
    web.drainObservations();

    // The engine resolves a step's first target, and may settle, retry and
    // heal, before its first gesture: the step has begun.
    assert.equal((await web.resolve({ primary: { role: 'button', name: 'Save' } })).found, true);
    await new Promise((resolve) => setTimeout(resolve, 500));

    const later = web.drainObservations();
    assert.deepEqual(later.console.filter((entry) => entry.page !== undefined), []);
    assert.deepEqual(later.network.filter((entry) => entry.page !== undefined), []);
  });

  it("records nothing from an earlier step's tab that reloads itself", async () => {
    const web = await open('orders.html');
    await web.settle();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Help center' } } });
    await until(
      async () => (await web.observe({ zones: true })).unobserved ?? [],
      (zones) => zones.some((zone) => zone.startsWith('other page open')),
    );
    await web.settle(1000);
    web.takePendingDialogs();
    const opening = web.drainObservations();
    assert.ok(opening.console.some((entry) => entry.text === 'help widget failed' && entry.page !== undefined));

    // The next step begins; the tab reloads itself on its own timer, outside any gesture.
    assert.equal((await web.resolve({ primary: { role: 'button', name: 'Save' } })).found, true);
    const tab = browser?.contexts()[0]?.pages().find((page) => page.url().endsWith('/refreshing.html'));
    assert.ok(tab !== undefined);
    await until(
      () => tab.evaluate(() => sessionStorage.getItem('loads')).catch(() => null),
      (loads) => loads === '2',
    );
    await new Promise((resolve) => setTimeout(resolve, 500));

    const later = web.drainObservations();
    assert.deepEqual(later.console.filter((entry) => entry.page !== undefined), []);
    assert.deepEqual(later.network.filter((entry) => entry.page !== undefined), []);
  });

  it("records nothing from an earlier step's tab that reloads itself during a later navigate", async () => {
    const web = await open('orders.html');
    await web.settle();

    await web.act({ kind: 'click', target: { primary: { role: 'link', name: 'Help center' } } });
    await until(
      async () => (await web.observe({ zones: true })).unobserved ?? [],
      (zones) => zones.some((zone) => zone.startsWith('other page open')),
    );
    await web.settle(1000);
    web.takePendingDialogs();
    web.drainObservations();
    const tab = browser?.contexts()[0]?.pages().find((page) => page.url().endsWith('/refreshing.html'));
    assert.ok(tab !== undefined);
    // The tab reloads itself 1.5 s after it loaded: within the navigate below.
    assert.equal(await tab.evaluate(() => sessionStorage.getItem('loads')), '1');

    // A navigate of the page under test cannot reach another window.
    await web.act({ kind: 'navigate', to: `${server.origin}/slow/orders.html?delay=4000` });
    await until(
      () => tab.evaluate(() => sessionStorage.getItem('loads')).catch(() => null),
      (loads) => loads === '2',
    );
    await new Promise((resolve) => setTimeout(resolve, 500));

    const later = web.drainObservations();
    assert.deepEqual(later.console.filter((entry) => entry.page !== undefined), []);
    assert.deepEqual(later.network.filter((entry) => entry.page !== undefined), []);
  });

  it('records a named window a gesture of a later step navigates again', async () => {
    const web = await open('named.html');
    await web.settle();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Open payment' } } });
    await until(
      async () => (await web.observe({ zones: true })).unobserved ?? [],
      (zones) => zones.some((zone) => zone.startsWith('other page open')),
    );
    await web.settle(1000);
    web.takePendingDialogs();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Retry' } } });
    await web.settle(10_000);

    const { network } = web.drainObservations();
    assert.ok(
      network.some((entry) => entry.url.endsWith('/declined.html') && entry.page !== undefined),
      JSON.stringify(network),
    );
  });

  it('keeps awaiting and recording a popup an earlier gesture of the step opened, across a look between gestures', async () => {
    const web = await open('checkout-steps.html');
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Open payment' } } });
    // A look between two gestures of one step, as a target reached through
    // its fallback, a repair or a healer takes.
    await until(
      async () => (await web.observe({ screenshot: true, zones: true })).unobserved ?? [],
      (zones) => zones.some((zone) => zone.startsWith('other page open')),
    );
    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Continue' } } });
    await web.settle(10_000);

    // The popup's charge fails 1.8 s after it opened: settle awaited it.
    const { network } = web.drainObservations();
    assert.ok(
      network.some((entry) => entry.url.includes('/slow/missing.html') && entry.status === 404),
      JSON.stringify(network),
    );
  });

  it('answers a dialog a popup opens with the armed policy', async () => {
    const web = await open('popup-dialog.html');
    await web.settle();

    await web.act({ kind: 'expectDialog', response: 'accept' });
    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Delete' } } });
    const root = await until(
      async () => (await web.observe()).root,
      (seen) => everyNode(seen).some((node) => node.name === 'Deleted' || node.name === 'Kept'),
    );

    assert.ok(everyNode(root).some((node) => node.name === 'Deleted'), renderTree(root));
    assert.equal(web.takePendingDialogs(), 0);
  });

  it("writes the state's storage only on the application's own origin, never in a third-party frame", async () => {
    const web = await open(`storage.html?port=${new URL(server.other).port}`);
    await web.settle();
    await web.applyState({ storage: { session_token: 'token-value' } });
    await web.settle();

    assert.ok(browser);
    const page = browser.contexts()[0]?.pages()[0];
    assert.ok(page);
    const read = (url: string) => {
      const frame = page.frames().find((each) => each.url().startsWith(url));
      assert.ok(frame, `no frame at ${url}`);
      return frame.evaluate(() => localStorage.getItem('session_token'));
    };
    assert.equal(await page.evaluate(() => localStorage.getItem('session_token')), 'token-value');
    assert.equal(await read(`${server.origin}/blank.html`), 'token-value');
    assert.equal(await read(`${server.other}/blank.html`), null);
  });

  it('writes the state\'s storage on the origin a redirecting base URL lands on', async () => {
    // The base URL is on one origin and redirects to another (here another
    // site): the landed origin is taken whatever it is.
    const web = await open(`redirect?to=${encodeURIComponent(`${server.other}/blank.html`)}`);
    await web.settle();
    await web.applyState({ storage: { session_token: 'token-value' } });
    await web.settle();

    assert.ok(browser);
    const page = browser.contexts()[0]?.pages()[0];
    assert.ok(page);
    assert.equal(new URL(page.url()).origin, server.other);
    assert.equal(await page.evaluate(() => localStorage.getItem('session_token')), 'token-value');
  });

  it('skips the requests a service worker makes: service workers are out of scope', async () => {
    const web = await open('worker.html');
    await until(
      async () => (await web.observe()).root,
      (seen) => everyNode(seen).some((node) => node.name === 'Worker ready'),
    );
    await web.settle();

    const { network } = web.drainObservations();
    assert.ok(network.some((entry) => entry.url.endsWith('/worker.html')));
    assert.equal(network.some((entry) => entry.url.includes('missing-from-worker')), false);
  });

  it("records a service worker's console error, as 0.6.0 did", async () => {
    const web = await open('sync.html');
    await until(
      async () => (await web.observe()).root,
      (seen) => everyNode(seen).some((node) => node.name === 'Worker ready'),
    );
    await web.settle();
    web.drainObservations();

    await web.act({ kind: 'click', target: { primary: { role: 'button', name: 'Sync' } } });
    const seen: string[] = [];
    await until(
      async () => {
        await web.settle();
        seen.push(...web.drainObservations().console.map((entry) => entry.text));
        return seen;
      },
      (texts) => texts.includes('Background sync failed'),
    );
    assert.ok(seen.includes('Background sync failed'), JSON.stringify(seen));
    assert.equal(seen.filter((text) => text === 'Background sync failed').length, 1);
  });

  it('marks content a script appended to the document element, outside the body', async () => {
    const web = await open('outside.html');
    await web.settle();

    assert.deepEqual((await web.observe({ zones: true })).unobserved, ['content outside the body element']);
    assert.equal((await web.observe()).unobserved, undefined);
    await web.dispose();
    driver = null;
    // Nothing there on a page with no such content.
    const controls = await open('controls.html');
    await controls.settle();
    assert.equal((await controls.observe({ zones: true })).unobserved, undefined);
  });

  it('says closed shadow roots cannot be listed when Chromium refuses its DevTools session', async () => {
    const web = await open('controls.html', async () => {
      const launched = await chromium.launch();
      const newContext = launched.newContext.bind(launched);
      launched.newContext = async (options) => {
        const context = await newContext(options);
        context.newCDPSession = async () => {
          throw new Error('refused by the test');
        };
        return context;
      };
      return launched;
    });
    await web.settle();

    assert.deepEqual((await web.observe({ zones: true })).unobserved, [
      'closed shadow roots not enumerable: no Chromium DevTools session',
    ]);
    // Without the hint, nothing is said: the snapshot is the one read without zones.
    assert.equal((await web.observe()).unobserved, undefined);
  });

  it('reads with zones exactly the tree it reads without, plus the marks', async () => {
    const pages = (await readdir('fixtures/observation')).filter((name) => name.endsWith('.html')).sort();
    for (const name of pages) {
      const page = name.includes('-cross') || name === 'storage.html' ? `${name}?port=${new URL(server.other).port}` : name;
      const web = await open(page);
      await web.settle();
      const plain = (await web.observe()).root;
      const zoned = await web.observe({ zones: true });
      assert.deepEqual(withoutZones(zoned.root), plain, name);
      await web.dispose();
      driver = null;
    }
  });
});

/**
 * A tree read with zones is the one read without them plus the marks. On a
 * page with no zone, it is that tree byte for byte, and so is what the model
 * receives. These tests compare the two reads of one build: they prove that
 * asking for zones adds nothing on a page without zones. That the read
 * without zones is unchanged rests on construction (every zone branch of the
 * collector and of the pruning is gated on `zones` or `unobserved`) and on
 * the tree tests of the rest of the suite.
 */
describe('PlaywrightWebDriver: zones only add marks', () => {
  const servers: Server[] = [];

  after(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  async function serve(html: string): Promise<string> {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }

  /**
   * The visibility fixtures hold shadow roots, open and closed, and frames:
   * zones there only add marks. Read plain, zoned, plain: the comparison
   * holds only if nothing moved between the readings (some pages animate).
   */
  it('on every fixtures/visibility page, zones only add marks', { timeout: 120_000 }, async () => {
    const names = (await readdir('fixtures/visibility')).filter((name) => name.endsWith('.html')).sort();
    assert.ok(names.length > 0);
    for (const name of names) {
      const web = new PlaywrightWebDriver(() => chromium.launch());
      try {
        await web.launch({ entry: await serve(await readFile(`fixtures/visibility/${name}`, 'utf8')), viewport: { width: 1280, height: 800 } });
        await web.settle();
        let compared = false;
        for (let tries = 0; tries < 5 && !compared; tries += 1) {
          const plain = (await web.observe()).root;
          const zoned = (await web.observe({ zones: true })).root;
          const again = (await web.observe()).root;
          if (!isDeepStrictEqual(plain, again)) continue;
          assert.deepEqual(withoutZones(zoned), plain, name);
          compared = true;
        }
        assert.ok(compared, `${name} never held still for three readings`);
      } finally {
        await web.dispose();
      }
    }
  });

  const sources = ['fixtures/shop/index.html', 'fixtures/library/index.html'];

  for (const source of sources) {
    it(`on ${source}`, async () => {
      const web = new PlaywrightWebDriver(() => chromium.launch());
      try {
        await web.launch({ entry: await serve(await readFile(source, 'utf8')), viewport: { width: 1280, height: 800 } });
        await web.settle();
        for (const interactiveOnly of [false, true]) {
          const plain = await web.observe({ interactiveOnly });
          const zoned = await web.observe({ interactiveOnly, zones: true });
          assert.equal(zoned.unobserved, undefined);
          assert.equal(everyNode(zoned.root).some((node) => 'unobserved' in node), false);
          assert.deepEqual(zoned.root, plain.root);
          assert.equal(renderTree(zoned.root, zoned.unobserved), renderTree(plain.root));
        }
      } finally {
        await web.dispose();
      }
    });
  }
});
