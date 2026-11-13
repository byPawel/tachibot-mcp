/**
 * Local trace server — serves the trace page and streams trace-bus events over
 * Server-Sent Events. Binds 127.0.0.1 only (prompts and outputs are private).
 *
 * DNS-rebinding guard: requests must carry a 127.0.0.1/localhost Host header,
 * and /events needs the per-process random token that is put in the opened URL.
 *
 * Env:
 *   TACHIBOT_TRACE_UI=1        enable (started lazily on the first traced call)
 *   TACHIBOT_TRACE_PORT=7717   first port tried; the next 9 are tried if taken
 *                              (several MCP clients may each run a tachibot)
 *   TACHIBOT_TRACE_OPEN=…      where the view opens — see trace-open.ts
 *                              (0 | browser | pane; default: best for the terminal)
 */

import http from 'node:http';
import { isProviderLocked } from './api-keys.js';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from './paths.js';
import { herdrPaneId, pickTraceOpener } from './trace-open.js';
import { getTraceBuffer, isTraceEnabled, setTraceStartHook, subscribeTrace } from './trace-bus.js';
import { TRACE_PAGE_HTML } from './trace-page.js';

const DEFAULT_PORT = 7717;
const PORT_ATTEMPTS = 10;

export interface TraceServer {
  port: number;
  /** page URL, token included */
  url: string;
  token: string;
  close: () => Promise<void>;
}

/** Unread SSE output allowed per viewer before it is disconnected. */
const MAX_PENDING_SSE_BYTES = 8 * 1024 * 1024;

function tokenMatches(given: string | null, token: string): boolean {
  if (!given) return false;
  // Compare BYTE lengths: timingSafeEqual throws on a mismatch, and a non-ASCII string can
  // match the token's character count while being longer in UTF-8.
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function handler(req: http.IncomingMessage, res: http.ServerResponse, port: number, token: string): void {
  const host = req.headers.host;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden');
    return;
  }
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${host}`);
  } catch {
    // e.g. `GET //[` — an unparsable target must be a 400, not an exception in the handler
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('bad request');
    return;
  }
  const path = url.pathname;

  if (path === '/events') {
    if (!tokenMatches(url.searchParams.get('t'), token)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    // A viewer that stops reading would otherwise queue LIVE events in memory without limit:
    // past the cap, drop the connection (viewers reconnect and skip events they already have).
    const send = (chunk: string): void => {
      if (res.writableLength > MAX_PENDING_SSE_BYTES) {
        res.destroy();
        return;
      }
      res.write(chunk);
    };
    // The replay is written unconditionally: it is bounded by the bus's ring buffer, and
    // capping it would cut every connection mid-replay on a large buffer — a reconnect loop.
    for (const e of getTraceBuffer()) res.write(`data: ${JSON.stringify(e)}\n\n`);
    const unsubscribe = subscribeTrace((e) => send(`data: ${JSON.stringify(e)}\n\n`));
    const ping = setInterval(() => send(': ping\n\n'), 25000);
    ping.unref();
    req.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
    return;
  }

  // the prompt-technique catalog, for viewers (tachi-watch's PROMPTS tab) that can't import tachibot
  if (path === '/techniques') {
    if (!tokenMatches(url.searchParams.get('t'), token)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden');
      return;
    }
    import('../tools/prompt-technique-tools.js')
      .then(({ FLAT_TECHNIQUES }) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(FLAT_TECHNIQUES));
      })
      .catch((err) => res.writeHead(500, { 'Content-Type': 'text/plain' }).end(String(err)));
    return;
  }

  if (path === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(TRACE_PAGE_HTML);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
}

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

/** Start the server on the first free port from `port` (0 = any free port). */
export async function startTraceServer(port: number = DEFAULT_PORT): Promise<TraceServer> {
  const token = crypto.randomBytes(32).toString('hex');
  let bound: number | undefined;
  const server = http.createServer((req, res) => handler(req, res, bound ?? -1, token));
  server.unref(); // never keep the MCP process alive on its own

  let lastErr: unknown;
  const attempts = port === 0 ? 1 : PORT_ATTEMPTS;
  for (let i = 0; i < attempts && bound === undefined; i++) {
    try {
      bound = await listen(server, port === 0 ? 0 : port + i);
    } catch (err) {
      lastErr = err;
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') break;
    }
  }
  if (bound === undefined) throw lastErr;

  return {
    port: bound,
    url: `http://127.0.0.1:${bound}/?t=${token}`,
    token,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export interface TraceRegistryEntry {
  pid: number;
  /** The MCP client that spawned this server (Claude Code) — lets tachi-watch pick its own session's tachibot. */
  ppid: number;
  url: string;
  port: number;
  token: string;
  cwd: string;
  startedAt: number;
}

/** One 0600 file per running server so `tachibot trace` can find it without the token in argv. */
export function getTraceRegistryDir(): string {
  return path.join(getDataDir(), 'trace');
}

function writeRegistry(entry: TraceRegistryEntry): void {
  const dir = getTraceRegistryDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${entry.pid}.json`);
  fs.writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
  process.once('exit', () => {
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
  });
}

/**
 * Wire the trace view: when TACHIBOT_TRACE_UI is on, the server starts (and the
 * view opens) on the first traced call — not at boot, so idle servers stay quiet.
 */
export function initTraceUi(): void {
  if (!isTraceEnabled()) return;
  setTraceStartHook(() => {
    const port = Number(process.env.TACHIBOT_TRACE_PORT) || DEFAULT_PORT;
    startTraceServer(port)
      .then((srv) => {
        console.error(`🔭 TachiBot trace view: ${srv.url}  (text view: tachibot trace)`);
        try {
          writeRegistry({ pid: process.pid, ppid: process.ppid, url: srv.url, port: srv.port, token: srv.token, cwd: process.cwd(), startedAt: Date.now() });
        } catch (err) {
          console.error(`🔭 Trace registry not written: ${err instanceof Error ? err.message : err}`);
        }
        // Provider lock: a launched browser/terminal is a process the fetch guard cannot see.
        // The URL is logged above; open it by hand.
        if (isProviderLocked()) return;
        const opener = pickTraceOpener({
          url: srv.url, pid: process.pid, nodePath: process.execPath, entryScript: process.argv[1],
          env: process.env, platform: process.platform,
        });
        if (!opener) return;
        execFile(opener.cmd, opener.args, (err, stdout) => {
          if (err) return console.error(`🔭 Could not open trace view via ${opener.target}: ${err.message}`);
          if (!opener.thenRun) return;
          const pane = herdrPaneId(String(stdout));
          if (!pane) return console.error('🔭 Could not open trace view via herdr: no pane id in split response');
          const run = opener.thenRun(pane);
          execFile(run.cmd, run.args, (runErr) => {
            if (runErr) console.error(`🔭 herdr pane run failed: ${runErr.message}`);
          });
        });
      })
      .catch((err) => console.error(`🔭 Trace view failed to start: ${err instanceof Error ? err.message : err}`));
  });
}
