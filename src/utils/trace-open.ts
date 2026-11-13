/**
 * Where the trace view opens. Picks the richest target the user's terminal can
 * drive from outside:
 *
 *   cmux      → built-in browser split showing the HTML page
 *   tmux      → split pane running `tachibot trace` (text view)
 *   WezTerm   → split pane running `tachibot trace`
 *   kitty     → split pane running `tachibot trace` (needs allow_remote_control)
 *   Herdr     → `herdr pane split` + `herdr pane run … tachibot trace`
 *   otherwise → system browser tab (Ghostty, Terminal.app, Warp, iTerm2… can't
 *               be split from a child process; run `tachibot trace` in any pane)
 *
 * TACHIBOT_TRACE_OPEN overrides: 0 = don't open, browser = always a browser
 * tab, pane = text pane only (no-op when the terminal can't split).
 *
 * The text pane gets the server pid, not the URL, so the token never lands in
 * argv (visible in `ps`); `tachibot trace --pid` reads it from the 0600 registry.
 */

export interface OpenCommand {
  target: 'cmux' | 'tmux' | 'wezterm' | 'kitty' | 'herdr' | 'browser';
  cmd: string;
  args: string[];
  /** Herdr: second step, run in the pane the first step created (id parsed from its JSON). */
  thenRun?: (pane: string) => { cmd: string; args: string[] };
}

function shellLine(argv: string[]): string {
  return argv.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
}

/** Pane id from `herdr pane split` JSON (`.result.pane.pane_id`). */
export function herdrPaneId(stdout: string): string | undefined {
  try {
    const id = (JSON.parse(stdout) as { result?: { pane?: { pane_id?: unknown } } }).result?.pane?.pane_id;
    return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
  } catch {
    return undefined;
  }
}

type Env = Record<string, string | undefined>;

function browserCommand(url: string, platform: NodeJS.Platform): OpenCommand {
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer' : 'xdg-open';
  return { target: 'browser', cmd, args: [url] };
}

/** The pane command: same node + same entry script, `trace --pid <pid>`. */
function paneArgv(nodePath: string, entryScript: string, pid: number): string[] {
  return [nodePath, entryScript, 'trace', '--pid', String(pid)];
}

export function pickTraceOpener(opts: {
  url: string;
  pid: number;
  nodePath: string;
  entryScript: string;
  env: Env;
  platform: NodeJS.Platform;
}): OpenCommand | undefined {
  const { url, pid, nodePath, entryScript, env, platform } = opts;
  const mode = env.TACHIBOT_TRACE_OPEN?.toLowerCase();
  if (mode === '0' || mode === 'off' || mode === 'false') return undefined;
  if (mode === 'browser') return browserCommand(url, platform);

  const pane = paneArgv(nodePath, entryScript, pid);

  if (env.HERDR_ENV === '1' && env.HERDR_PANE_ID) {
    return {
      target: 'herdr', cmd: 'herdr',
      args: ['pane', 'split', '--pane', env.HERDR_PANE_ID, '--direction', 'right', '--no-focus'],
      thenRun: (p) => ({ cmd: 'herdr', args: ['pane', 'run', p, shellLine(pane)] }),
    };
  }
  if (env.CMUX_WORKSPACE_ID && mode !== 'pane') {
    return { target: 'cmux', cmd: env.CMUX_BUNDLED_CLI_PATH || 'cmux', args: ['browser', 'open', url, '--focus', 'false'] };
  }
  if (env.TMUX) {
    // -d keeps focus on the Claude pane; tmux runs the argv via sh, so quote it
    return { target: 'tmux', cmd: 'tmux', args: ['split-window', '-h', '-d', '-l', '40%', shellLine(pane)] };
  }
  if (env.WEZTERM_PANE) {
    return { target: 'wezterm', cmd: 'wezterm', args: ['cli', 'split-pane', '--right', '--percent', '40', '--pane-id', env.WEZTERM_PANE, '--', ...pane] };
  }
  if (env.KITTY_WINDOW_ID && env.KITTY_LISTEN_ON) {
    return { target: 'kitty', cmd: 'kitty', args: ['@', '--to', env.KITTY_LISTEN_ON, 'launch', '--location=vsplit', '--keep-focus', ...pane] };
  }
  return mode === 'pane' ? undefined : browserCommand(url, platform);
}
