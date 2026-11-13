import { getOpenAITransport } from "../../src/utils/openai-transport";
import { hasOpenAIApiKey } from "../../src/utils/api-keys";

const AZURE = {
  TACHI_OPENAI_TRANSPORT: "azure",
  AZURE_OPENAI_ENDPOINT: "https://corp.openai.azure.com",
  AZURE_OPENAI_API_KEY: "az-key",
};

describe("getOpenAITransport", () => {
  it("returns null when nothing is configured", () => {
    expect(getOpenAITransport({})).toBeNull();
  });

  it("targets api.openai.com with a Bearer key by default", () => {
    const t = getOpenAITransport({ OPENAI_API_KEY: "sk-x" })!;
    expect(t.provider).toBe("openai");
    expect(t.responsesUrl).toBe("https://api.openai.com/v1/responses");
    expect(t.chatUrl).toBe("https://api.openai.com/v1/chat/completions");
    expect(t.headers.Authorization).toBe("Bearer sk-x");
    expect(t.resolveModel("gpt-6-astra")).toBe("gpt-6-astra");
  });

  it("targets the Azure v1 endpoint with an api-key header", () => {
    const t = getOpenAITransport(AZURE)!;
    expect(t.provider).toBe("azure");
    expect(t.responsesUrl).toBe("https://corp.openai.azure.com/openai/v1/responses");
    expect(t.chatUrl).toBe("https://corp.openai.azure.com/openai/v1/chat/completions");
    expect(t.headers["api-key"]).toBe("az-key");
    expect(t.headers.Authorization).toBeUndefined();
  });

  it.each([
    ["https://corp.openai.azure.com/", "https://corp.openai.azure.com/openai/v1"],
    ["https://corp.openai.azure.com/openai/v1/", "https://corp.openai.azure.com/openai/v1"],
    ["https://apim.corp.example/llm/v1", "https://apim.corp.example/llm/v1"],
    ["https://corp.services.ai.azure.com", "https://corp.services.ai.azure.com/openai/v1"],
    // pasted from the portal: legacy deployment URL, or a v1 URL carrying a query string
    ["https://corp.openai.azure.com/openai/deployments/x/chat/completions?api-version=2024-10-21", "https://corp.openai.azure.com/openai/v1"],
    ["https://corp.openai.azure.com/openai/v1?api-version=preview", "https://corp.openai.azure.com/openai/v1"],
  ])("normalizes endpoint %s", (endpoint, base) => {
    const t = getOpenAITransport({ ...AZURE, AZURE_OPENAI_ENDPOINT: endpoint })!;
    expect(t.responsesUrl).toBe(`${base}/responses`);
  });

  it("uses a Bearer Entra token when no api key is set", () => {
    const t = getOpenAITransport({
      TACHI_OPENAI_TRANSPORT: "azure",
      AZURE_OPENAI_ENDPOINT: AZURE.AZURE_OPENAI_ENDPOINT,
      AZURE_OPENAI_AD_TOKEN: "eyJ.tok",
    })!;
    expect(t.headers.Authorization).toBe("Bearer eyJ.tok");
    expect(t.headers["api-key"]).toBeUndefined();
  });

  it("maps model ids to deployment names, passing unmapped ids through", () => {
    const t = getOpenAITransport({
      ...AZURE,
      AZURE_OPENAI_DEPLOYMENTS: "gpt-6-astra=corp-astra-prod, gpt-6.1-sol = corp-sol ,broken,gpt-6-luna=corp=typo",
    })!;
    expect(t.resolveModel("gpt-6-astra")).toBe("corp-astra-prod");
    expect(t.resolveModel("gpt-6.1-sol")).toBe("corp-sol");
    expect(t.resolveModel("gpt-6-luna")).toBe("gpt-6-luna");
  });

  it("appends api-version only when one is set", () => {
    const t = getOpenAITransport({ ...AZURE, AZURE_OPENAI_API_VERSION: "preview" })!;
    expect(t.responsesUrl).toBe("https://corp.openai.azure.com/openai/v1/responses?api-version=preview");
  });

  it("prefers Azure when both are configured", () => {
    expect(getOpenAITransport({ ...AZURE, OPENAI_API_KEY: "sk-x" })!.provider).toBe("azure");
  });

  // Setting the endpoint is the opt-in to "Azure only": a broken Azure config must never
  // quietly send the request to api.openai.com with a leftover OPENAI_API_KEY.
  it.each([
    ["no credential", { TACHI_OPENAI_TRANSPORT: "azure", AZURE_OPENAI_ENDPOINT: AZURE.AZURE_OPENAI_ENDPOINT }],
    ["no endpoint", { TACHI_OPENAI_TRANSPORT: "azure" }],
    ["mistyped transport", { ...AZURE, TACHI_OPENAI_TRANSPORT: "azur" }],
    ["plain http", { ...AZURE, AZURE_OPENAI_ENDPOINT: "http://corp.openai.azure.com" }],
    ["not a URL", { ...AZURE, AZURE_OPENAI_ENDPOINT: "corp-resource" }],
  ])("fails closed on a broken Azure config (%s)", (_name, env) => {
    expect(getOpenAITransport({ ...env, OPENAI_API_KEY: "sk-x" })).toBeNull();
  });

  // AZURE_OPENAI_* are generic names other tooling (openai SDK, LangChain, azd) exports into
  // the shell. Their mere presence must not reroute or disable the OpenAI tools.
  it("ignores ambient Azure variables without the explicit opt-in", () => {
    const ambient = { AZURE_OPENAI_ENDPOINT: AZURE.AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY: "az-key" };
    expect(getOpenAITransport({ ...ambient, OPENAI_API_KEY: "sk-x" })!.provider).toBe("openai");
    expect(getOpenAITransport({ ...ambient, OPENAI_API_KEY: "sk-x", TACHI_OPENAI_TRANSPORT: "openai" })!.provider).toBe("openai");
    expect(getOpenAITransport(ambient)).toBeNull();
  });

  it("allows plain http only for a local mock", () => {
    const t = getOpenAITransport({ ...AZURE, AZURE_OPENAI_ENDPOINT: "http://localhost:8080" })!;
    expect(t.responsesUrl).toBe("http://localhost:8080/openai/v1/responses");
  });
});

describe("OpenAI tools on Azure", () => {
  const realFetch = global.fetch;
  const origEnv = { ...process.env };
  afterEach(() => {
    global.fetch = realFetch;
    process.env = { ...origEnv };
  });

  const useAzure = () => {
    delete process.env.OPENAI_API_KEY;
    process.env.USE_OPENROUTER_GATEWAY = "true"; // must be bypassed on Azure
    process.env.OPENROUTER_API_KEY = "or-key";
    Object.assign(process.env, AZURE, { AZURE_OPENAI_DEPLOYMENTS: "gpt-6-astra=corp-astra" });
  };

  it("counts Azure as OpenAI being available", () => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.AZURE_OPENAI_ENDPOINT;
    delete process.env.TACHI_OPENAI_TRANSPORT;
    expect(hasOpenAIApiKey()).toBe(false);
    Object.assign(process.env, AZURE);
    expect(hasOpenAIApiKey()).toBe(true);
  });

  it("sends callOpenAI to the deployment, never to OpenAI or OpenRouter", async () => {
    useAzure();
    const calls: Array<{ url: string; init: any }> = [];
    global.fetch = (async (url: string, init: any) => {
      calls.push({ url, init });
      return {
        ok: true,
        json: async () => ({
          id: "r1", object: "response", created_at: 1, status: "completed", model: "corp-astra",
          output: [{ id: "m1", type: "message", content: [{ type: "output_text", text: "azure answer" }] }],
        }),
      };
    }) as any;

    const { callOpenAI } = await import("../../src/tools/openai-tools");
    const out = await callOpenAI([{ role: "user", content: "ping" }], "gpt-6-astra", 0.7, 1000, "none");

    expect(out).toBe("azure answer");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://corp.openai.azure.com/openai/v1/responses");
    expect(calls[0].init.headers["api-key"]).toBe("az-key");
    expect(calls[0].init.headers.Authorization).toBeUndefined();
    const body = JSON.parse(calls[0].init.body);
    expect(body.model).toBe("corp-astra");
    expect(body.reasoning.effort).toBe("low"); // gpt-6 rules keyed on the model id, not the deployment name
  });

  it("does not fall back to public OpenAI or the gateway when the Azure config is incomplete", async () => {
    useAzure();
    delete process.env.AZURE_OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-leftover";
    let fetched = 0;
    global.fetch = (async () => { fetched++; return { ok: false, status: 500, statusText: "x", text: async () => "" }; }) as any;

    const { callOpenAI } = await import("../../src/tools/openai-tools");
    const out = await callOpenAI([{ role: "user", content: "ping" }], "gpt-6-astra");

    expect(fetched).toBe(0);
    expect(out).toContain("AZURE_OPENAI_ENDPOINT");
    expect(hasOpenAIApiKey()).toBe(false);
  });

  it.each([
    ["a content-filter rejection", 400, { error: { code: "content_filter", message: "The response was filtered due to the prompt triggering Azure OpenAI's content management policy." } }],
    ["an auth failure", 401, { error: { code: "401", message: "Access denied due to invalid subscription key." } }],
  ])("stops the fallback chain on %s", async (_name, status, body) => {
    useAzure();
    let fetched = 0;
    global.fetch = (async () => { fetched++; return { ok: false, status, statusText: "err", text: async () => JSON.stringify(body) }; }) as any;

    const { callOpenAI } = await import("../../src/tools/openai-tools");
    const out = await callOpenAI([{ role: "user", content: "ping" }], "gpt-6-astra");

    expect(fetched).toBe(1); // astra only — sol/terra deployments are never asked
    expect(out).toContain("Azure OpenAI request failed");
  });

  it.each([
    ["Responses API", "gpt-6-astra", { id: "r1", object: "response", created_at: 1, status: "incomplete", incomplete_details: { reason: "content_filter" }, model: "x", output: [] }],
    ["Chat Completions", "gpt-4.1", { id: "c1", object: "chat.completion", created: 1, model: "x", choices: [{ index: 0, message: { role: "assistant", content: "partial te" }, finish_reason: "content_filter" }] }],
  ])("treats an HTTP-200 content-filter stop as terminal (%s)", async (_api, model, body) => {
    useAzure();
    let fetched = 0;
    global.fetch = (async () => { fetched++; return { ok: true, json: async () => body }; }) as any;

    const { callOpenAI } = await import("../../src/tools/openai-tools");
    const out = await callOpenAI([{ role: "user", content: "ping" }], model);

    expect(fetched).toBe(1);
    expect(out).toContain("content filter");
    expect(out).not.toContain("partial te"); // filtered partial text is not passed off as an answer
  });

  it("bounds total time across the fallback chain when attempts time out", async () => {
    useAzure();
    process.env.TACHI_REASONING_TIMEOUT_MS = "30";
    let fetched = 0;
    global.fetch = ((_url: string, init: any) => {
      fetched++;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    }) as any;

    const { callOpenAI } = await import("../../src/tools/openai-tools");
    const started = Date.now();
    const out = await callOpenAI([{ role: "user", content: "ping" }], "gpt-6-astra"); // 4-model chain

    expect(fetched).toBeLessThan(4); // not 4 × the per-attempt timeout
    expect(Date.now() - started).toBeLessThan(110);
    expect(out).toContain("time budget");
  });

  it("names the missing deployment when Azure returns 404 for every model", async () => {
    useAzure();
    process.env.TACHI_MODEL_FALLBACK = "off";
    global.fetch = (async () => ({
      ok: false, status: 404, statusText: "Not Found",
      text: async () => JSON.stringify({ error: { code: "DeploymentNotFound", message: "The API deployment for this resource does not exist." } }),
    })) as any;

    const { callOpenAI } = await import("../../src/tools/openai-tools");
    const out = await callOpenAI([{ role: "user", content: "ping" }], "gpt-6.1-sol");

    expect(out).toContain("Azure OpenAI request failed");
    expect(out).toContain("AZURE_OPENAI_DEPLOYMENTS");
  });
});
