/**
 * Client-aware rendering — decides whether tool output may carry ANSI escapes.
 *
 * Terminal MCP clients (Claude Code, Codex, Gemini CLI, …) render ANSI colors.
 * GUI clients (Claude Desktop reports itself as "claude-ai", Cursor, VS Code, …)
 * show the escape codes as raw garbage like "[48;5;61m", so they get plain
 * markdown instead — regardless of RENDER_OUTPUT.
 *
 * Override: TACHIBOT_CLIENT_RENDER=off keeps RENDER_OUTPUT for every client.
 */

const TERMINAL_CLIENT_PATTERNS: RegExp[] = [
  /claude-code/i,
  /codex/i,
  /gemini-cli/i,
  /qwen-code/i,
  /opencode/i,
  /crush/i,
  /goose/i,
  /^amp\b/i,
];

/** True when this client name belongs to a known terminal (ANSI-capable) client. */
export function isTerminalClient(name: string): boolean {
  return TERMINAL_CLIENT_PATTERNS.some((re) => re.test(name));
}

/**
 * Whether ANSI output is allowed for the connected client.
 * Unknown/not-yet-initialized client (no name) keeps the configured behavior.
 */
export function allowAnsiForClient(clientName: string | undefined): boolean {
  if (process.env.TACHIBOT_CLIENT_RENDER?.toLowerCase() === 'off') return true;
  if (!clientName) return true;
  return isTerminalClient(clientName);
}
