import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Serves `fixtures/observation/` on two origins at once: `127.0.0.1` on one
 * port and `localhost` on another, so a page can hold a cross-origin (and
 * cross-site) frame. Shared by the driver and engine tests of what the web
 * driver observes and what it marks as unobserved.
 *
 * Routes, the same on both origins:
 * - `/<page>.html`, `/<script>.js`: the fixture file;
 * - `/<name>.csv`: the fixture file, as an attachment (a download);
 * - `/slow/<page>.html?delay=<ms>`: the same page, answered after `delay` ms,
 *   between 0 and 120000; any other `delay` is answered at once;
 * - `/redirect?to=<address>`: a redirect to that address;
 * - anything else: 404.
 */
export interface ObservationServer {
  /** `http://127.0.0.1:<port>`: the application under test. */
  origin: string;
  /** `http://localhost:<port>`: another site. */
  other: string;
  close(): Promise<void>;
}

const ROOT = new URL('../../../fixtures/observation/', import.meta.url);

interface Answer {
  status: number;
  body: string;
  delay: number;
  type: string;
  attachment?: boolean;
  location?: string;
}

async function handle(url: string): Promise<Answer> {
  const parsed = new URL(url, 'http://fixture');
  const slow = parsed.pathname.startsWith('/slow/');
  const name = (slow ? parsed.pathname.slice('/slow'.length) : parsed.pathname).slice(1);
  let delay = 0;
  if (slow) {
    const asked = Number(parsed.searchParams.get('delay') ?? '0');
    // Bounded (see the routes above): a page that must never finish within a
    // test asks for the bound itself.
    if (asked >= 0 && asked <= 120_000) delay = asked;
  }
  const missing = { status: 404, body: 'not found', delay, type: 'text/plain' };
  const to = parsed.searchParams.get('to');
  if (parsed.pathname === '/redirect' && to !== null) return { status: 302, body: '', delay: 0, type: 'text/plain', location: to };
  if (!/^[a-z-]+\.(html|js|csv)$/.test(name)) return missing;
  const csv = name.endsWith('.csv');
  const type = name.endsWith('.js') ? 'text/javascript' : csv ? 'text/csv' : 'text/html; charset=utf-8';
  try {
    return { status: 200, body: await readFile(new URL(name, ROOT), 'utf8'), delay, type, ...(csv ? { attachment: true } : {}) };
  } catch {
    return missing;
  }
}

function listen(host: string): Promise<Server> {
  const server = createServer((request, response) => {
    void handle(request.url ?? '/').then(({ status, body, delay, type, attachment, location }) => {
      // Unreferenced: an answer delayed past the end of a test keeps no process alive.
      setTimeout(() => {
        if (response.destroyed) return;
        response.writeHead(status, {
          'content-type': type,
          ...(attachment === true ? { 'content-disposition': 'attachment' } : {}),
          ...(location !== undefined ? { location } : {}),
        });
        response.end(body);
      }, delay).unref();
    });
  });
  return new Promise((resolve) => server.listen(0, host, () => resolve(server)));
}

export async function serveObservation(): Promise<ObservationServer> {
  const own = await listen('127.0.0.1');
  // Bound on the IPv4 loopback, reached by name: Chromium resolves `localhost` itself.
  const third = await listen('127.0.0.1');
  const port = (server: Server): number => (server.address() as AddressInfo).port;
  const stop = (server: Server): Promise<void> =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return {
    origin: `http://127.0.0.1:${port(own)}`,
    other: `http://localhost:${port(third)}`,
    close: async () => {
      await Promise.all([stop(own), stop(third)]);
    },
  };
}
