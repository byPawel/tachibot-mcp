/**
 * openai_search fallback.
 *
 * BUG (Codex review, Dec 4 2026): the search path had its own fetch and returned the first
 * HTTP error, so moving it to gpt-6.2-sol took search away from any org that only has
 * gpt-6.1-sol — while callOpenAI on the same tier fell back fine.
 *
 * MECHANISM assertions on the captured requests, never on model output.
 */

import { jest } from "@jest/globals";

if (!process.env.OPENAI_API_KEY) {
  process.env.OPENAI_API_KEY = "search-fake-key";
}

const { openaiSearchTool } = await import("../../src/tools/openai-tools.js");
const { OPENAI_MODELS } = await import("../../src/config/model-constants.js");

const searchBody = (model: string) => ({
  status: "completed",
  model,
  output: [
    {
      type: "message",
      content: [
        {
          type: "output_text",
          text: "found it",
          annotations: [{ type: "url_citation", url: "https://example.com/a", title: "A" }],
        },
      ],
    },
  ],
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
});

let models: string[];

function mockFetch(respond: (model: string) => { status: number; json: unknown }) {
  models = [];
  global.fetch = jest.fn(async (_url: string | URL | Request, init?: any) => {
    const body = JSON.parse(init?.body ?? "{}");
    models.push(body.model);
    const { status, json } = respond(body.model);
    return {
      ok: status < 400,
      status,
      statusText: status < 400 ? "OK" : "Error",
      json: async () => json,
      text: async () => JSON.stringify(json),
    };
  }) as unknown as typeof fetch;
}

const notFound = { status: 404, json: { error: { message: "The model does not exist or you do not have access to it." } } };
const run = () => openaiSearchTool.execute({ query: "what shipped today" }, { log: {} } as any) as Promise<string>;

describe("openai_search fallback", () => {
  const saved = process.env.TACHI_MODEL_FALLBACK;
  afterEach(() => {
    if (saved === undefined) delete process.env.TACHI_MODEL_FALLBACK;
    else process.env.TACHI_MODEL_FALLBACK = saved;
  });

  test("no fallback and no banner when the sol tier answers", async () => {
    mockFetch((model) => ({ status: 200, json: searchBody(model) }));
    const out = await run();
    expect(models).toEqual([OPENAI_MODELS.SOL]);
    expect(out.startsWith("[degraded:")).toBe(false);
    expect(out).toContain("https://example.com/a");
  });

  test("a 404 on gpt-6.2-sol falls back to gpt-6.1-sol and says so", async () => {
    mockFetch((model) => (model === OPENAI_MODELS.SOL ? notFound : { status: 200, json: searchBody(model) }));
    const out = await run();
    expect(models).toEqual([OPENAI_MODELS.SOL, OPENAI_MODELS.SOL_6_1]);
    expect(out.startsWith(`[degraded: ${OPENAI_MODELS.SOL} unavailable`)).toBe(true);
    expect(out).toContain(`answered by ${OPENAI_MODELS.SOL_6_1}]`);
    expect(out).toContain("https://example.com/a");
  });

  test("TACHI_MODEL_FALLBACK=off reports the error instead of swapping", async () => {
    process.env.TACHI_MODEL_FALLBACK = "off";
    mockFetch(() => notFound);
    const out = await run();
    expect(models).toEqual([OPENAI_MODELS.SOL]);
    expect(out).toContain("search error");
    expect(out).toContain("404");
  });

  test("a 401 ends the chain", async () => {
    mockFetch(() => ({ status: 401, json: { error: { message: "Incorrect API key provided." } } }));
    const out = await run();
    expect(models).toEqual([OPENAI_MODELS.SOL]);
    expect(out).toContain("401");
  });

  test("a 500 is not treated as a missing model", async () => {
    mockFetch(() => ({ status: 500, json: { error: { message: "upstream exploded" } } }));
    const out = await run();
    expect(models).toEqual([OPENAI_MODELS.SOL]);
    expect(out).toContain("500");
  });
});
