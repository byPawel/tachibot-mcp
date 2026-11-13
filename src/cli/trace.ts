/**
 * `tachibot trace [--pid <pid>]` — live text view of a running tachibot's trace
 * stream, for any terminal pane. Finds the server through the 0600 registry
 * written by trace-server.ts (newest live one, or the given pid) and follows
 * the SSE stream; reconnects to the newest server if the current one exits.
 *
 * Append-only output (no screen redraw) so it works in every terminal and
 * scrollback stays intact.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { getTraceRegistryDir, type TraceRegistryEntry } from '../utils/trace-server.js';
import type { TraceEvent } from '../utils/trace-bus.js';

const c = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  blue: '\x1b[34m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', magenta: '\x1b[35m',
};

/**
 * Event text is model/tool output, i.e. untrusted: drop C0/C1 control characters (ESC, BEL,
 * CSI…) so it cannot emit escape sequences into the viewer's terminal, and the bidi /
 * zero-width format characters that reorder or hide text on screen. Tab/newline are kept
 * here and collapsed by oneLine; the renderer's own colour codes are added afterwards.
 */
function safe(s: unknown): string {
  return String(s ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
}

/** Finished spans are kept so a late child still indents under them — up to this many. */
const MAX_TRACKED_SPANS = 5000;

function oneLine(s: string | undefined, max: number): string {
  const line = safe(s).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, Math.max(0, max - 1))}…` : line;
}

function secs(ms: number | undefined): string {
  return ms === undefined ? '' : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Every reconnect replays the server's buffer. Returns a predicate that is true the first
 * time an event is seen, so a reconnect does not print the whole history again.
 */
export function createReplayFilter(max = 20000): (e: TraceEvent) => boolean {
  const seen = new Set<string>();
  return (e) => {
    const key = `${e.type}:${e.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > max) seen.delete(seen.values().next().value as string);
    return true;
  };
}

/** Stateful renderer: tracks span depth so children indent under their tool. */
export function createTraceRenderer(width: () => number = () => process.stdout.columns || 100) {
  const depth = new Map<string, number>();

  return (raw: TraceEvent): string => {
    const e: TraceEvent = {
      ...raw,
      name: oneLine(raw.name, 200),
      ...(raw.model !== undefined && { model: oneLine(raw.model, 200) }),
      ...(raw.degradedTo !== undefined && { degradedTo: oneLine(raw.degradedTo, 200) }),
    };
    const d = e.parentId !== undefined ? (depth.get(e.parentId) ?? 0) + 1 : 0;
    if (e.type === 'span.start') {
      depth.set(e.id, d);
      // bound memory on a long-running view: forget the oldest span (Map keeps insertion order)
      if (depth.size > MAX_TRACKED_SPANS) depth.delete(depth.keys().next().value as string);
    }
    const pad = '  '.repeat(d);
    const room = Math.max(20, width() - pad.length - 30);
    const time = new Date(e.ts).toLocaleTimeString();

    if (e.type === 'usage') {
      const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '?');
      const reasoning = typeof e.tokensReasoning === 'number' ? ` (${n(e.tokensReasoning)} reasoning)` : '';
      return `${pad}${c.dim}∑ tokens ${n(e.tokensIn)} in / ${n(e.tokensOut)} out${reasoning}${c.reset}`;
    }

    if (e.type === 'thought') {
      const who = e.model ? ` ${c.dim}(${e.model})${c.reset}` : '';
      return `${pad}${c.magenta}◆ thought ${Number(e.thoughtNumber) || 0}${c.reset}${who} ${oneLine(e.input, room)}`;
    }

    if (e.type === 'span.start') {
      return e.kind === 'tool'
        ? `${pad}${c.bold}${c.blue}▶ ${e.name}${c.reset} ${c.dim}${time}${c.reset}`
        : `${pad}${c.dim}… ${e.name}${c.reset}`;
    }

    // span.end
    if (e.error) {
      return `${pad}${c.red}✗ ${e.name}${c.reset} ${c.dim}${secs(e.ms)}${c.reset} ${c.red}${oneLine(e.error, room)}${c.reset}`;
    }
    const fallback = e.degradedTo ? ` ${c.yellow}↳ fell back to ${e.degradedTo}${c.reset}` : '';
    if (e.kind === 'tool') {
      return `${pad}${c.green}■ ${e.name}${c.reset} ${c.dim}done ${secs(e.ms)}${c.reset}\n${pad}  ${c.dim}${oneLine(e.output, room)}${c.reset}`;
    }
    return `${pad}${c.green}✓ ${e.name}${c.reset} ${c.dim}${secs(e.ms)}${c.reset}${fallback}`;
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Newest live registry entry, or the one for `pid`. Stale files are removed. */
export function findTraceServer(pid?: number, dir: string = getTraceRegistryDir()): TraceRegistryEntry | undefined {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return undefined;
  }
  const entries: TraceRegistryEntry[] = [];
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      const entry = JSON.parse(fs.readFileSync(file, 'utf8')) as TraceRegistryEntry;
      if (!alive(entry.pid)) {
        fs.rmSync(file, { force: true });
        continue;
      }
      entries.push(entry);
    } catch {
      // half-written or foreign file — ignore
    }
  }
  if (pid !== undefined) return entries.find((e) => e.pid === pid);
  return entries.sort((a, b) => b.startedAt - a.startedAt)[0];
}

function follow(entry: TraceRegistryEntry, render: (e: TraceEvent) => string, isNew: (e: TraceEvent) => boolean = () => true): Promise<void> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: entry.port, path: `/events?t=${entry.token}`, headers: { Host: `127.0.0.1:${entry.port}` } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve();
          return;
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!frame.startsWith('data: ')) continue;
            try {
              const event = JSON.parse(frame.slice(6)) as TraceEvent;
              if (isNew(event)) console.log(render(event));
            } catch {
              // malformed frame — skip
            }
          }
        });
        res.on('end', resolve);
        res.on('error', () => resolve());
      },
    );
    req.on('error', () => resolve());
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runTraceCli(argv: string[]): Promise<void> {
  const pidArg = argv.indexOf('--pid');
  let pid = pidArg >= 0 ? Number(argv[pidArg + 1]) : undefined;
  if (pid !== undefined && !Number.isInteger(pid)) pid = undefined;

  console.log(`${c.bold}TachiBot trace${c.reset} ${c.dim}— waiting for a tachibot with TACHIBOT_TRACE_UI=1… (Ctrl+C to quit)${c.reset}`);
  let lastPid: number | undefined;

  let isNew = createReplayFilter();
  for (;;) {
    // a pinned pid is followed until it exits, then we fall back to the newest server
    const entry = findTraceServer(pid) ?? (pid !== undefined ? findTraceServer() : undefined);
    if (!entry) {
      await sleep(1500);
      continue;
    }
    if (entry.pid !== lastPid) {
      console.log(`${c.dim}── connected to pid ${Number(entry.pid)} (${safe(entry.cwd)}) ──${c.reset}`);
      lastPid = entry.pid;
      isNew = createReplayFilter(); // event ids are per server process
    }
    await follow(entry, createTraceRenderer(), isNew);
    if (pid !== undefined && !alive(pid)) pid = undefined;
    await sleep(1000);
  }
}
