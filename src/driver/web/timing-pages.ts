import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Pages whose reaction to a gesture arrives late, served with configurable
 * response delays. Shared by the settle tests of the driver
 * (PlaywrightWebDriver.settle.test.ts) and of the replay engine
 * (settle.test.ts): both must prove the same timings.
 *
 * Every page reads its parameters from its own query string, so one server
 * serves every delay a test needs.
 */

const HEAD = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Timing</title></head>';

const PAGES: Record<string, string> = {
  /** "Pay" fetches `/api/slow`; the answer renders an alert. */
  pay: `${HEAD}<body>
  <button id="pay">Pay</button>
  <main id="out"></main>
  <script>
    const params = new URLSearchParams(location.search);
    document.getElementById('pay').addEventListener('click', async () => {
      const response = await fetch('/api/slow?delay=' + (params.get('delay') ?? '0') + '&status=402');
      const body = await response.json();
      const alert = document.createElement('div');
      alert.setAttribute('role', 'alert');
      alert.textContent = body.message;
      document.getElementById('out').append(alert);
    });
  </script></body></html>`,

  /**
   * "Send" fetches `/api/slow`, which fails after the delay: with a 500, or
   * with a dropped connection when `abort=1`. With `wait`, the fetch starts
   * that many ms after the click, from a timer.
   */
  send: `${HEAD}<body>
  <button id="send">Send</button>
  <p>Ready</p>
  <script>
    const params = new URLSearchParams(location.search);
    document.getElementById('send').addEventListener('click', () => {
      const abort = params.get('abort') === '1' ? '&abort=1' : '';
      setTimeout(() => {
        fetch('/api/slow?delay=' + (params.get('delay') ?? '0') + '&status=500' + abort).catch(() => {});
      }, Number(params.get('wait') ?? '0'));
    });
  </script></body></html>`,

  /**
   * "Save" fetches `/api/slow` (`delay` ms), then shows "Saved" for `show`
   * ms only, as a toast does; with `show=looked`, until the first look that
   * follows it.
   */
  toast: `${HEAD}<body>
  <button id="save">Save</button>
  <main id="out"></main>
  <script>
    const params = new URLSearchParams(location.search);
    document.getElementById('save').addEventListener('click', async () => {
      await fetch('/api/slow?delay=' + (params.get('delay') ?? '50'));
      const toast = document.createElement('p');
      toast.textContent = 'Saved';
      document.getElementById('out').append(toast);
      if (params.get('show') === 'looked') {
        // Gone right after the first look that reads it: the replay engine's
        // collector reads computed styles in the page. Whatever the machine's
        // load, the first look sees it and any later one does not.
        const read = window.getComputedStyle;
        window.getComputedStyle = function (...args) {
          window.getComputedStyle = read;
          setTimeout(() => toast.remove(), 0);
          return read.apply(this, args);
        };
      } else {
        setTimeout(() => toast.remove(), Number(params.get('show') ?? '800'));
      }
    });
  </script></body></html>`,

  /**
   * After its load, a timer of `wait` ms, then a fetch whose answer renders
   * an alert: what an application does while it starts.
   */
  boot: `${HEAD}<body>
  <main id="out"></main>
  <script>
    const params = new URLSearchParams(location.search);
    addEventListener('load', () => {
      setTimeout(async () => {
        const response = await fetch('/api/slow?status=402');
        const body = await response.json();
        const alert = document.createElement('div');
        alert.setAttribute('role', 'alert');
        alert.textContent = body.message;
        document.getElementById('out').append(alert);
      }, Number(params.get('wait') ?? '300'));
    });
  </script></body></html>`,

  /**
   * The outcome of "Send" comes through a channel the click did not open.
   * `/api/send` answers at once and rejects the message `after` ms later:
   * through a long-poll opened at load (`mode=longpoll`), or through a
   * status polled every `every` ms (`mode=poll`). Either renders an alert,
   * unless `silent=1`. "Send" also shows "Sent" at once, optimistically; the
   * rejection turns it into "Not delivered".
   */
  channel: `${HEAD}<body>
  <button id="send">Send</button>
  <p id="state">Draft</p>
  <main id="out"></main>
  <script>
    const params = new URLSearchParams(location.search);
    const show = (message) => {
      document.getElementById('state').textContent = 'Not delivered';
      if (params.get('silent') === '1' || document.querySelector('[role=alert]')) return;
      const alert = document.createElement('div');
      alert.setAttribute('role', 'alert');
      alert.textContent = message;
      document.getElementById('out').append(alert);
    };
    if (params.get('mode') === 'poll') {
      setInterval(async () => {
        const body = await (await fetch('/api/status')).json();
        if (body.state === 'rejected') show('Message rejected');
      }, Number(params.get('every') ?? '300'));
    } else {
      (async () => {
        for (;;) {
          const body = await (await fetch('/api/listen')).json();
          if (body.message) show(body.message);
        }
      })().catch(() => {});
    }
    document.getElementById('send').addEventListener('click', () => {
      document.getElementById('state').textContent = 'Sent';
      fetch('/api/send?after=' + (params.get('after') ?? '1500'), { method: 'POST' });
    });
  </script></body></html>`,

  /**
   * "Open" mounts a "Confirm" button after `mount` ms, with no request at
   * all; `count` of them (one by default).
   */
  late: `${HEAD}<body>
  <button id="open">Open</button>
  <p id="state">Closed</p>
  <script>
    const params = new URLSearchParams(location.search);
    document.getElementById('open').addEventListener('click', () => {
      setTimeout(() => {
        for (let i = 0; i < Number(params.get('count') ?? '1'); i += 1) {
          const confirm = document.createElement('button');
          confirm.textContent = 'Confirm';
          confirm.addEventListener('click', () => {
            document.getElementById('state').textContent = 'Confirmed';
          });
          document.body.append(confirm);
        }
      }, Number(params.get('mount') ?? '300'));
    });
  </script></body></html>`,

  /**
   * A page that never stops talking: it polls every `every` ms (from `start`
   * ms after its load, 0 by default), holds an EventSource when `sse=1`, and
   * a request that never answers when `hang=1` (a long-poll). "Go" changes a
   * text synchronously.
   */
  busy: `${HEAD}<body>
  <button id="go">Go</button>
  <p id="state">Idle</p>
  <script>
    const params = new URLSearchParams(location.search);
    const every = Number(params.get('every') ?? '0');
    const poll = () => setInterval(() => { fetch('/api/poll').catch(() => {}); }, every);
    if (every > 0) setTimeout(poll, Number(params.get('start') ?? '0'));
    if (params.get('sse') === '1') new EventSource('/sse');
    if (params.get('hang') === '1') fetch('/api/hang').catch(() => {});
    document.getElementById('go').addEventListener('click', () => {
      document.getElementById('state').textContent = 'Done';
    });
  </script></body></html>`,

  /**
   * "Show all" logs an error and fetches `/api/slow` with a 500, then, once
   * that answered, logs `count` warnings and fires `count` requests that
   * succeed: more than the driver's observation buffer holds.
   */
  burst: `${HEAD}<body>
  <button id="all">Show all</button>
  <script>
    const count = Number(new URLSearchParams(location.search).get('count') ?? '250');
    document.getElementById('all').addEventListener('click', async () => {
      console.error('stats failed');
      await fetch('/api/slow?status=500').catch(() => {});
      for (let i = 0; i < count; i += 1) {
        console.warn('thumbnail ' + i);
        fetch('/api/slow?i=' + i).catch(() => {});
      }
    });
  </script></body></html>`,

  /** "Next" loads the page named by `to`: a new document. */
  go: `${HEAD}<body>
  <button id="next">Next</button>
  <script>
    document.getElementById('next').addEventListener('click', () => {
      location.href = new URLSearchParams(location.search).get('to') ?? '/';
    });
  </script></body></html>`,
};

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

export interface TimingServer {
  origin: string;
  /** Requests to `/api/*` received so far, by path. */
  hits: (path: string) => number;
  close: () => Promise<void>;
}

export async function serveTiming(): Promise<TimingServer> {
  const hits = new Map<string, number>();
  /** State of the `channel` page, reset each time it is served. */
  let listeners: ServerResponse[] = [];
  let rejectedAt = Infinity;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1);

    if (url.pathname === '/api/listen') {
      listeners.push(response);
      return;
    }
    if (url.pathname === '/api/send') {
      const after = Number(url.searchParams.get('after') ?? '1500');
      // Bounded: a test never needs more, and a timer is never longer than 120 s (a request left hanging uses 60 s).
      if (!(after >= 0 && after <= 120_000)) {
        json(response, 400, { error: 'after out of range' });
        return;
      }
      rejectedAt = Date.now() + after;
      setTimeout(() => {
        const waiting = listeners;
        listeners = [];
        for (const each of waiting) json(each, 200, { message: 'Message rejected' });
      }, after);
      json(response, 200, { ok: true });
      return;
    }
    if (url.pathname === '/api/status') {
      json(response, 200, { state: Date.now() >= rejectedAt ? 'rejected' : 'pending' });
      return;
    }
    if (url.pathname === '/channel') {
      listeners = [];
      rejectedAt = Infinity;
    }

    if (url.pathname === '/api/slow') {
      const delay = Number(url.searchParams.get('delay') ?? '0');
      if (!(delay >= 0 && delay <= 120_000)) {
        json(response, 400, { error: 'delay out of range' });
        return;
      }
      const status = Number(url.searchParams.get('status') ?? '200');
      setTimeout(() => {
        if (url.searchParams.get('abort') === '1') {
          request.socket.destroy();
          return;
        }
        json(response, status, { message: status === 402 ? 'Payment declined' : 'Server error' });
      }, delay);
      return;
    }
    if (url.pathname === '/api/poll') {
      json(response, 200, { ok: true });
      return;
    }
    // Never answered: the server closes it on shutdown.
    if (url.pathname === '/api/hang') return;
    if (url.pathname === '/sse') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.write('data: hello\n\n');
      const beat = setInterval(() => response.write(': beat\n\n'), 1000);
      request.on('close', () => clearInterval(beat));
      return;
    }

    const page = PAGES[url.pathname.slice(1)];
    if (page === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits: (path) => hits.get(path) ?? 0,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
