import { allowAnsiForClient, isTerminalClient } from '../../src/utils/client-render.js';

describe('client-render', () => {
  const saved = process.env.TACHIBOT_CLIENT_RENDER;
  afterEach(() => {
    if (saved === undefined) delete process.env.TACHIBOT_CLIENT_RENDER;
    else process.env.TACHIBOT_CLIENT_RENDER = saved;
  });

  it('allows ANSI for terminal clients', () => {
    expect(isTerminalClient('claude-code')).toBe(true);
    expect(isTerminalClient('codex-mcp-client')).toBe(true);
    expect(allowAnsiForClient('claude-code')).toBe(true);
  });

  it('disables ANSI for Claude Desktop and other GUI clients', () => {
    expect(allowAnsiForClient('claude-ai')).toBe(false);
    expect(allowAnsiForClient('cursor-vscode')).toBe(false);
  });

  it('keeps configured behavior when the client is unknown', () => {
    expect(allowAnsiForClient(undefined)).toBe(true);
  });

  it('TACHIBOT_CLIENT_RENDER=off keeps ANSI for every client', () => {
    process.env.TACHIBOT_CLIENT_RENDER = 'off';
    expect(allowAnsiForClient('claude-ai')).toBe(true);
  });
});
