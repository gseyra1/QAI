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
   * with a dropped connection when `abort=1`.
   */
  send: `${HEAD}<body>
  <button id="send">Send</button>
  <p>Ready</p>
  <script>
    const params = new URLSearchParams(location.search);
    document.getElementById('send').addEventListener('click', () => {
      const abort = params.get('abort') === '1' ? '&abort=1' : '';
      fetch('/api/slow?delay=' + (params.get('delay') ?? '0') + '&status=500' + abort).catch(() => {});
    });
  </script></body></html>`,

  /** "Open" mounts a "Confirm" button after `mount` ms, with no request at all. */
  late: `${HEAD}<body>
  <button id="open">Open</button>
  <p id="state">Closed</p>
  <script>
    const params = new URLSearchParams(location.search);
    document.getElementById('open').addEventListener('click', () => {
      setTimeout(() => {
        const confirm = document.createElement('button');
        confirm.textContent = 'Confirm';
        confirm.addEventListener('click', () => {
          document.getElementById('state').textContent = 'Confirmed';
        });
        document.body.append(confirm);
      }, Number(params.get('mount') ?? '300'));
    });
  </script></body></html>`,

  /**
   * A page that never stops talking: it polls every `every` ms, holds an
   * EventSource when `sse=1`, and a request that never answers when
   * `hang=1` (a long-poll). "Go" changes a text synchronously.
   */
  busy: `${HEAD}<body>
  <button id="go">Go</button>
  <p id="state">Idle</p>
  <script>
    const params = new URLSearchParams(location.search);
    const every = Number(params.get('every') ?? '0');
    if (every > 0) setInterval(() => { fetch('/api/poll').catch(() => {}); }, every);
    if (params.get('sse') === '1') new EventSource('/sse');
    if (params.get('hang') === '1') fetch('/api/hang').catch(() => {});
    document.getElementById('go').addEventListener('click', () => {
      document.getElementById('state').textContent = 'Done';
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
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1);

    if (url.pathname === '/api/slow') {
      const delay = Number(url.searchParams.get('delay') ?? '0');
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
