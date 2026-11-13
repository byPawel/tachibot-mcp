import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { herdrPaneId, pickTraceOpener } from '../../src/utils/trace-open.js';
import { createTraceRenderer, createReplayFilter, findTraceServer } from '../../src/cli/trace.js';

const base = { url: 'http://127.0.0.1:7717/?t=abc', pid: 4242, nodePath: '/usr/bin/node', entryScript: '/x/server.js', platform: 'darwin' as const };
const pick = (env: Record<string, string>) => pickTraceOpener({ ...base, env });

describe('pickTraceOpener', () => {
  it('opens a cmux browser split inside cmux', () => {
    const o = pick({ CMUX_WORKSPACE_ID: 'w', CMUX_BUNDLED_CLI_PATH: '/A/cmux' });
    expect(o).toEqual({ target: 'cmux', cmd: '/A/cmux', args: ['browser', 'open', base.url, '--focus', 'false'] });
  });

  it('splits tmux / wezterm / kitty with the text view, pid not token in argv', () => {
    for (const [env, target] of [
      [{ TMUX: '/tmp/t,1,0' }, 'tmux'],
      [{ WEZTERM_PANE: '3' }, 'wezterm'],
      [{ KITTY_WINDOW_ID: '1', KITTY_LISTEN_ON: 'unix:/tmp/k' }, 'kitty'],
    ] as const) {
      const o = pick(env as Record<string, string>)!;
      expect(o.target).toBe(target);
      const argv = o.args.join(' ');
      expect(argv).toContain('trace');
      expect(argv).toContain('4242');
      expect(argv).not.toContain('t=abc');
    }
  });

  it('opens a herdr text pane in two steps (split, then run)', () => {
    const o = pick({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', CMUX_WORKSPACE_ID: 'ignored' })!;
    expect(o).toMatchObject({ target: 'herdr', cmd: 'herdr', args: ['pane', 'split', '--pane', 'w1:p1', '--direction', 'right', '--no-focus'] });
    const run = o.thenRun!('w1:p2');
    expect(run.args.slice(0, 3)).toEqual(['pane', 'run', 'w1:p2']);
    expect(run.args[3]).toContain("'trace' '--pid' '4242'");
    expect(run.args[3]).not.toContain('t=abc');
    expect(herdrPaneId('{"result":{"pane":{"pane_id":"w1:p2"}}}')).toBe('w1:p2');
  });

  it('falls back to a browser tab elsewhere, honours overrides', () => {
    expect(pick({})).toMatchObject({ target: 'browser', cmd: 'open' });
    expect(pick({ TMUX: 'x', TACHIBOT_TRACE_OPEN: 'browser' })?.target).toBe('browser');
    expect(pick({ TACHIBOT_TRACE_OPEN: '0' })).toBeUndefined();
    expect(pick({ TACHIBOT_TRACE_OPEN: 'pane' })).toBeUndefined();
    expect(pick({ CMUX_WORKSPACE_ID: 'w', TMUX: 'x', TACHIBOT_TRACE_OPEN: 'pane' })?.target).toBe('tmux');
  });
});

describe('tachibot trace text view', () => {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

  // Trace text is model/tool output — it must not be able to drive the viewer's terminal
  // (retitle it, move the cursor, write the clipboard via OSC 52, hide earlier lines).
  it('strips terminal control sequences from untrusted event text', () => {
    const r = createTraceRenderer(() => 120);
    const evil = 'ok\x1b]0;pwned\x07\x1b[2J\x1b[31m\x9b5Ared\x08\x00';
    const out = [
      r({ type: 'span.start', id: 'a', kind: 'tool', name: evil, ts: 0 }),
      r({ type: 'span.end', id: 'a', kind: 'tool', name: evil, ts: 0, ms: 5, output: evil }),
      r({ type: 'span.end', id: 'b', kind: 'model', name: 'm', ts: 0, ms: 5, error: evil }),
      r({ type: 'span.end', id: 'c', kind: 'model', name: 'm', ts: 0, ms: 5, degradedTo: evil }),
      r({ type: 'thought', id: 't', name: 'thought 1', ts: 0, thoughtNumber: 1, model: evil, input: evil }),
    ].join('\n');
    // only the renderer's own SGR colour codes may remain
    expect(strip(out)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    expect(strip(out)).toContain('ok]0;pwned[2J[31m5Ared');
  });

  it('strips bidi/zero-width characters and never prints a non-numeric thought number', () => {
    const r = createTraceRenderer(() => 120);
    const spoof = 'safe\u202Egnp.exe\u2066x\u2069\u200B\uFEFF';
    // SSE JSON is only type-cast, so a hostile stream can put a string where a number belongs
    const line = r({ type: 'thought', id: 't', name: 'n', ts: 0, thoughtNumber: '\x1b]0;pwned\x07' as unknown as number, input: spoof });
    expect(line).not.toMatch(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/);
    expect(strip(line)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    expect(strip(line)).toContain('safegnp.exex');
  });

  it('shows token usage instead of a bogus finished span', () => {
    const r = createTraceRenderer(() => 120);
    r({ type: 'span.start', id: 'm', kind: 'model', name: 'openai:x', ts: 0 });
    const line = strip(r({ type: 'usage', id: 'u1', parentId: 'm', name: 'usage', ts: 0, tokensIn: 1200, tokensOut: 340, tokensReasoning: 90 }));
    expect(line).not.toContain('✓');
    expect(line).toContain('1200 in');
    expect(line).toContain('340 out');
    expect(line).toContain('90 reasoning');
  });

  it('drops events already shown when a reconnect replays the buffer', () => {
    const fresh = createReplayFilter();
    const a = { type: 'span.start' as const, id: 's1', kind: 'tool' as const, name: 'jury', ts: 0 };
    const b = { type: 'span.end' as const, id: 's1', kind: 'tool' as const, name: 'jury', ts: 0, ms: 1 };
    expect([fresh(a), fresh(b), fresh(a), fresh(b)]).toEqual([true, true, false, false]);
  });

  it('keeps indentation for a child that arrives after its parent ended', () => {
    const r = createTraceRenderer(() => 120);
    r({ type: 'span.start', id: 'root', kind: 'tool', name: 'jury', ts: 0 });
    r({ type: 'span.start', id: 'p', parentId: 'root', kind: 'model', name: 'parent', ts: 0 });
    r({ type: 'span.end', id: 'p', parentId: 'root', kind: 'model', name: 'parent', ts: 0, ms: 1 });
    const late = strip(r({ type: 'span.start', id: 'c', parentId: 'p', kind: 'model', name: 'late', ts: 0 }));
    expect(late).toBe('    … late'); // depth 2, under the finished parent
  });

  it('indents children under their tool and marks errors and fallbacks', () => {
    const r = createTraceRenderer(() => 120);
    const lines = [
      r({ type: 'span.start', id: 's1', kind: 'tool', name: 'jury', ts: 0 }),
      r({ type: 'span.start', id: 's2', parentId: 's1', kind: 'model', name: 'grok:grok-4.7', ts: 0 }),
      r({ type: 'span.end', id: 's2', parentId: 's1', kind: 'model', name: 'grok:grok-4.7', ts: 0, ms: 1500, degradedTo: 'grok-4.3' }),
      r({ type: 'span.end', id: 's3', parentId: 's1', kind: 'model', name: 'openai:x', ts: 0, ms: 10, error: '429' }),
      r({ type: 'thought', id: 't1', parentId: 's1', name: 'thought 1', ts: 0, thoughtNumber: 1, input: 'why\nnot' }),
    ].map(strip);
    expect(lines[0]).toMatch(/^▶ jury/);
    expect(lines[1]).toBe('  … grok:grok-4.7');
    expect(lines[2]).toBe('  ✓ grok:grok-4.7 1.5s ↳ fell back to grok-4.3');
    expect(lines[3]).toMatch(/^ {2}✗ openai:x 0\.0s 429$/);
    expect(lines[4]).toBe('  ◆ thought 1 why not');
  });

  it('finds the newest live server and drops stale registry files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-reg-'));
    const write = (pid: number, startedAt: number) =>
      fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, url: 'u', port: 1, token: 't', cwd: '/', startedAt }));
    write(process.pid, 1);
    write(999999, 2); // not running
    expect(findTraceServer(undefined, dir)?.pid).toBe(process.pid);
    expect(fs.existsSync(path.join(dir, '999999.json'))).toBe(false);
    expect(findTraceServer(123, dir)).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
