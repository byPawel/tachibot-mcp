import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { herdrPaneId, pickTraceOpener } from '../../src/utils/trace-open.js';
import { createTraceRenderer, findTraceServer } from '../../src/cli/trace.js';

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
