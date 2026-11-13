import http from 'node:http';
import { jest } from '@jest/globals';
import {
  getTraceBuffer, parseDegradedTo, resetTrace, setTraceStartHook, subscribeTrace,
  traceSpan, traceThought, traceUsage, type TraceEvent,
} from '../../src/utils/trace-bus.js';
import { startTraceServer } from '../../src/utils/trace-server.js';

describe('trace-bus', () => {
  const saved = process.env.TACHIBOT_TRACE_UI;
  beforeEach(() => {
    resetTrace();
    process.env.TACHIBOT_TRACE_UI = '1';
  });
  afterEach(() => {
    resetTrace();
    if (saved === undefined) delete process.env.TACHIBOT_TRACE_UI;
    else process.env.TACHIBOT_TRACE_UI = saved;
  });

  it('traceUsage attaches token usage to the running model span', async () => {
    await traceSpan('model', 'openai:gpt-6.1-sol', 'q', async () => {
      traceUsage({ input_tokens: 1200, output_tokens: 300, output_tokens_details: { reasoning_tokens: 90 } });
      traceUsage({ promptTokenCount: 10, candidatesTokenCount: 5 }); // Gemini shape
      traceUsage(undefined);
      return 'ok';
    });
    const usage = getTraceBuffer().filter((e) => e.type === 'usage');
    const span = getTraceBuffer().find((e) => e.type === 'span.start')!;
    expect(usage).toHaveLength(2);
    expect(usage[0]).toMatchObject({ parentId: span.id, tokensIn: 1200, tokensOut: 300, tokensReasoning: 90 });
    expect(usage[1]).toMatchObject({ tokensIn: 10, tokensOut: 5 });
  });

  it('is a pass-through with no events when disabled', async () => {
    delete process.env.TACHIBOT_TRACE_UI;
    const hook = jest.fn();
    setTraceStartHook(hook);
    await expect(traceSpan('tool', 'x', {}, async () => 42)).resolves.toBe(42);
    traceThought(1, 'hi');
    expect(getTraceBuffer()).toHaveLength(0);
    expect(hook).not.toHaveBeenCalled();
  });

  it('nests model spans and thoughts under the enclosing tool span', async () => {
    const hook = jest.fn();
    setTraceStartHook(hook);
    await traceSpan('tool', 'nextThought', { thought: 'q' }, async () => {
      await traceSpan('model', 'gemini:argon', 'prompt', async () => 'answer');
      traceThought(1, 'q', 'gemini', 'answer');
      return { type: 'text', text: 'done' };
    });

    const ev = getTraceBuffer();
    expect(ev.map((e) => `${e.type}:${e.name}`)).toEqual([
      'span.start:nextThought', 'span.start:gemini:argon', 'span.end:gemini:argon',
      'thought:thought 1', 'span.end:nextThought',
    ]);
    const toolId = ev[0].id;
    expect(ev[1].parentId).toBe(toolId);
    expect(ev[3].parentId).toBe(toolId);
    expect(ev[4].output).toBe('done'); // MCP { text } result unwrapped
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('records errors and rethrows', async () => {
    await expect(traceSpan('model', 'grok:4.7', '', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(getTraceBuffer()[1]).toMatchObject({ type: 'span.end', error: 'boom' });
  });

  it('flags fallback answers from the degraded banner', async () => {
    const text = '[degraded: gpt-6-astra unavailable — 404; answered by gpt-6.1-sol]\nhello';
    expect(parseDegradedTo(text)).toBe('gpt-6.1-sol');
    expect(parseDegradedTo('hello')).toBeUndefined();
    await traceSpan('model', 'openai:gpt-6-astra', '', async () => text);
    expect(getTraceBuffer()[1].degradedTo).toBe('gpt-6.1-sol');
  });

  it('keeps tracing when a subscriber throws', async () => {
    subscribeTrace(() => { throw new Error('bad listener'); });
    await expect(traceSpan('tool', 't', {}, async () => 'ok')).resolves.toBe('ok');
  });
});

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

describe('trace-server', () => {
  beforeEach(() => {
    resetTrace();
    process.env.TACHIBOT_TRACE_UI = '1';
  });
  afterEach(() => {
    resetTrace();
    delete process.env.TACHIBOT_TRACE_UI;
  });

  it('serves the page and replays + streams events over SSE', async () => {
    await traceSpan('tool', 'early', {}, async () => 'x');
    const srv = await startTraceServer(0);
    try {
      const page = (await get(srv.url)).body;
      expect(page).toContain('<title>TachiBot Trace</title>');

      const events: TraceEvent[] = await new Promise((resolve, reject) => {
        const got: TraceEvent[] = [];
        const req = http.get(`http://127.0.0.1:${srv.port}/events?t=${srv.token}`, (res) => {
          expect(res.headers['content-type']).toBe('text/event-stream');
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk;
            for (const line of buf.split('\n\n').slice(0, -1)) {
              if (line.startsWith('data: ')) got.push(JSON.parse(line.slice(6)));
            }
            buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
            if (got.length === 2) void traceSpan('tool', 'live', {}, async () => 'y');
            if (got.length === 4) { req.destroy(); resolve(got); }
          });
        });
        req.on('error', reject);
      });
      expect(events.map((e) => `${e.type}:${e.name}`)).toEqual([
        'span.start:early', 'span.end:early', 'span.start:live', 'span.end:live',
      ]);
    } finally {
      await srv.close();
    }
  });

  it('rejects /events without the token and foreign Host headers (DNS rebinding)', async () => {
    const srv = await startTraceServer(0);
    try {
      expect((await get(`http://127.0.0.1:${srv.port}/events`)).status).toBe(403);
      expect((await get(`http://127.0.0.1:${srv.port}/events?t=${'0'.repeat(64)}`)).status).toBe(403);
      // 64 non-ASCII chars: same string length as the token, longer as bytes — must be a 403, not a throw
      expect((await get(`http://127.0.0.1:${srv.port}/events?t=${encodeURIComponent('é'.repeat(64))}`)).status).toBe(403);
      const rebound = await new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: srv.port, path: `/events?t=${srv.token}`, headers: { Host: `evil.example:${srv.port}` } },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', reject);
      });
      expect(rebound).toBe(403);
    } finally {
      await srv.close();
    }
  });

  it('serves the prompt-technique catalog with the token only', async () => {
    const srv = await startTraceServer(0);
    try {
      expect((await get(`http://127.0.0.1:${srv.port}/techniques`)).status).toBe(403);
      const res = await get(`http://127.0.0.1:${srv.port}/techniques?t=${srv.token}`);
      expect(res.status).toBe(200);
      const list = JSON.parse(res.body) as Array<{ name: string; category: string; description: string }>;
      expect(list.length).toBeGreaterThan(20);
      expect(list.find((t) => t.name === 'pre_mortem')?.category).toBeTruthy();
    } finally {
      await srv.close();
    }
  });

  it('404s unknown paths', async () => {
    const srv = await startTraceServer(0);
    try {
      expect((await get(`http://127.0.0.1:${srv.port}/nope`)).status).toBe(404);
    } finally {
      await srv.close();
    }
  });
});
