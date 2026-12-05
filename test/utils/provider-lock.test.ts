import { jest } from "@jest/globals";
import {
  getProviderLock,
  validateProviderLock,
  isEgressAllowed,
  installEgressGuard,
  ProviderLockError,
} from "../../src/utils/provider-lock";

const AZURE = {
  AZURE_OPENAI_ENDPOINT: "https://corp.openai.azure.com",
  AZURE_OPENAI_API_KEY: "az-key",
};
const LOCKED = { ...AZURE, TACHI_PROVIDER_LOCK: "azure" };
const ALL_KEYS = {
  OPENAI_API_KEY: "sk-x",
  XAI_API_KEY: "xai-x",
  PERPLEXITY_API_KEY: "pplx-x",
  GOOGLE_API_KEY: "g-x",
  OPENROUTER_API_KEY: "or-x",
};

describe("getProviderLock", () => {
  it("is off when unset or blank", () => {
    expect(getProviderLock({})).toBeNull();
    expect(getProviderLock({ TACHI_PROVIDER_LOCK: "  " })).toBeNull();
  });

  it("accepts azure, case- and whitespace-insensitively", () => {
    expect(getProviderLock({ TACHI_PROVIDER_LOCK: "azure" })).toBe("azure");
    expect(getProviderLock({ TACHI_PROVIDER_LOCK: " Azure " })).toBe("azure");
  });

  it("throws on any other value instead of running unlocked", () => {
    expect(() => getProviderLock({ TACHI_PROVIDER_LOCK: "openai" })).toThrow(/azure/);
    expect(() => getProviderLock({ TACHI_PROVIDER_LOCK: "azur" })).toThrow(/TACHI_PROVIDER_LOCK/);
  });
});

describe("validateProviderLock", () => {
  it("passes when unlocked, or locked with a usable Azure config", () => {
    expect(() => validateProviderLock({})).not.toThrow();
    expect(() => validateProviderLock(LOCKED)).not.toThrow();
  });

  it("throws when locked without a usable Azure config", () => {
    expect(() => validateProviderLock({ TACHI_PROVIDER_LOCK: "azure", OPENAI_API_KEY: "sk-x" })).toThrow(/AZURE_OPENAI_ENDPOINT/);
    expect(() => validateProviderLock({ TACHI_PROVIDER_LOCK: "azure", AZURE_OPENAI_ENDPOINT: AZURE.AZURE_OPENAI_ENDPOINT })).toThrow();
  });
});

describe("isEgressAllowed", () => {
  it("allows everything when the lock is off", () => {
    expect(isEgressAllowed("https://api.openai.com/v1/responses", AZURE)).toBe(true);
  });

  it("allows the Azure resource and loopback", () => {
    expect(isEgressAllowed("https://corp.openai.azure.com/openai/v1/responses", LOCKED)).toBe(true);
    expect(isEgressAllowed("http://localhost:11434/api/chat", LOCKED)).toBe(true);
    expect(isEgressAllowed("http://127.0.0.1:1234/v1/chat/completions", LOCKED)).toBe(true);
    expect(isEgressAllowed("http://[::1]:8080/x", LOCKED)).toBe(true);
    expect(isEgressAllowed("http://127.0.0.2:1234/v1", LOCKED)).toBe(true); // whole 127/8 is loopback
    expect(isEgressAllowed("http://localhost.:11434/api/chat", LOCKED)).toBe(true);
  });

  it.each([
    "https://api.openai.com/v1/responses",
    "https://openrouter.ai/api/v1/chat/completions",
    "https://generativelanguage.googleapis.com/v1beta/models",
    "https://api.x.ai/v1/responses",
    "https://api.perplexity.ai/chat/completions",
    "https://registry.npmjs.org/tachibot-mcp/latest",
    "https://other.openai.azure.com/openai/v1/responses", // someone else's Azure resource
    "https://corp.openai.azure.com:8443/openai/v1/responses", // same host, other port
    "http://corp.openai.azure.com/openai/v1/responses", // same host, downgraded scheme
    "https://corp.openai.azure.com.evil.example/x", // lookalike
    "http://127.0.0.1.evil.example/x", // loopback lookalike
    "http://0.0.0.0:8080/x",
    "not a url",
  ])("blocks %s", (url) => {
    expect(isEgressAllowed(url, LOCKED)).toBe(false);
  });

  it("blocks everything remote when locked with a broken Azure config", () => {
    const env = { TACHI_PROVIDER_LOCK: "azure" };
    expect(isEgressAllowed("https://corp.openai.azure.com/openai/v1/responses", env)).toBe(false);
    expect(isEgressAllowed("https://api.openai.com/v1/responses", env)).toBe(false);
  });

  it("stays locked on a mistyped lock value", () => {
    expect(isEgressAllowed("https://api.openai.com/v1/responses", { ...AZURE, TACHI_PROVIDER_LOCK: "azur" })).toBe(false);
  });
});

describe("installEgressGuard", () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  const mockFetch = () => {
    const calls: Array<{ input: any; init: any }> = [];
    global.fetch = (async (input: any, init: any) => {
      calls.push({ input, init });
      return { ok: true, status: 200 };
    }) as any;
    return calls;
  };

  it("does nothing when the lock is off", () => {
    mockFetch();
    const before = global.fetch;
    installEgressGuard({})();
    expect(global.fetch).toBe(before);
  });

  it("rejects a blocked host without calling the real fetch", async () => {
    const calls = mockFetch();
    installEgressGuard(LOCKED);
    await expect(fetch("https://api.openai.com/v1/responses")).rejects.toThrow(ProviderLockError);
    await expect(fetch("https://openrouter.ai/api/v1/chat/completions")).rejects.toThrow(/openrouter\.ai/);
    expect(calls).toHaveLength(0);
  });

  it("passes an allowed host through and refuses redirects", async () => {
    const calls = mockFetch();
    installEgressGuard(LOCKED);
    await fetch("https://corp.openai.azure.com/openai/v1/responses", { method: "POST", redirect: "follow" });
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.redirect).toBe("error");
  });

  it("reads the URL from string, URL and Request inputs", async () => {
    const calls = mockFetch();
    installEgressGuard(LOCKED);
    await expect(fetch(new URL("https://api.x.ai/v1/responses"))).rejects.toThrow(ProviderLockError);
    await expect(fetch(new Request("https://api.x.ai/v1/responses"))).rejects.toThrow(ProviderLockError);
    await fetch(new URL("https://corp.openai.azure.com/openai/v1/responses"));
    await fetch(new Request("https://corp.openai.azure.com/openai/v1/responses"));
    expect(calls).toHaveLength(2);
  });

  it("is idempotent and restorable", () => {
    mockFetch();
    const underlying = global.fetch;
    const restore = installEgressGuard(LOCKED);
    const guarded = global.fetch;
    expect(guarded).not.toBe(underlying);
    installEgressGuard(LOCKED);
    expect(global.fetch).toBe(guarded); // not double-wrapped
    restore();
    expect(global.fetch).toBe(underlying);
  });
});

describe("provider lock end to end", () => {
  const realFetch = global.fetch;
  const origEnv = { ...process.env };
  afterEach(() => {
    global.fetch = realFetch;
    process.env = { ...origEnv };
    jest.resetModules();
  });

  const lockedEnv = (extra: Record<string, string> = {}) => {
    for (const k of Object.keys(process.env)) {
      if (/^(AZURE_|TACHI_PROVIDER_LOCK|LOCAL_LLM_|TACHIBOT_PROFILE|DISABLE_ALL_TOOLS)/.test(k)) delete process.env[k];
    }
    Object.assign(process.env, ALL_KEYS, LOCKED, { USE_OPENROUTER_GATEWAY: "true" }, extra);
    jest.resetModules();
  };

  const toolNames = async () => {
    const { getAllTools } = await import("../../src/tools/registry");
    return (await getAllTools()).map((t: any) => t.name as string);
  };

  it("reports every non-Azure provider as unavailable, whatever keys are set", async () => {
    lockedEnv();
    const keys = await import("../../src/utils/api-keys");
    expect(keys.hasOpenAIApiKey()).toBe(true); // via Azure
    expect(keys.hasGrokApiKey()).toBe(false);
    expect(keys.hasPerplexityApiKey()).toBe(false);
    expect(keys.hasGeminiApiKey()).toBe(false);
    expect(keys.hasOpenRouterApiKey()).toBe(false);
    const { isGatewayEnabled } = await import("../../src/utils/openrouter-gateway");
    expect(isGatewayEnabled()).toBe(false);

    // the per-module is*Available() helpers read their key at import time — they must agree,
    // or routing/judge code picks a provider the guard then blocks
    const { isGeminiAvailable } = await import("../../src/tools/gemini-tools");
    const { isOpenRouterAvailable } = await import("../../src/tools/openrouter-tools");
    const { isPerplexityAvailable } = await import("../../src/tools/perplexity-tools");
    const { isGrokAvailable } = await import("../../src/tools/grok-tools");
    expect([isGeminiAvailable(), isOpenRouterAvailable(), isPerplexityAvailable(), isGrokAvailable()]).toEqual([false, false, false, false]);
    const { getAvailableTools } = await import("../../src/workflows/tool-mapper");
    expect(getAvailableTools().filter((n: string) => /^(gemini|perplexity|grok|qwen|kimi)/.test(n))).toEqual([]);
  });

  it("registers only Azure-backed and keyless tools", async () => {
    lockedEnv();
    const names = await toolNames();

    for (const expected of ["openai_reason", "openai_brainstorm", "openai_code_review", "openai_explain", "spec_writer", "refine_prompt", "tachi", "doctor"]) {
      expect(names).toContain(expected);
    }
    const forbidden = names.filter((n) =>
      /^(grok_|perplexity_|gemini_|qwen_|qwq_|kimi_|deepseek_|minimax_|glm_|stepfun_|planner_|jev_)/.test(n) ||
      ["jury", "debug_triage", "testgen", "security_review", "blog_writer", "list_plans", "openai_search"].includes(n),
    );
    expect(forbidden).toEqual([]);
    // Panels register by capability (D2): under the lock the OpenAI panelist and judge run on
    // Azure, so the one-panelist review panels register; the jury needs 2 participants and has
    // only the OpenAI juror (no local model), so it does not.
    expect(names).toEqual(expect.arrayContaining(["diff_review", "plan_critique"]));
    expect(names).not.toContain("jury");
  });

  it("registers openai_search only on explicit opt-in", async () => {
    lockedEnv({ AZURE_ALLOW_WEB_SEARCH: "1" });
    expect(await toolNames()).toContain("openai_search");
  });

  it("refuses to register anything provider-backed when the lock has no Azure config", async () => {
    lockedEnv();
    delete process.env.AZURE_OPENAI_ENDPOINT;
    jest.resetModules();
    const names = await toolNames();
    expect(names.filter((n) => /^(openai_|grok_|gemini_|perplexity_|qwen_)/.test(n))).toEqual([]);
  });

  it("sends an OpenAI tool call to Azure only, with every other key present", async () => {
    lockedEnv();
    const hosts: string[] = [];
    global.fetch = (async (url: string) => {
      hosts.push(new URL(url).host);
      return {
        ok: true,
        json: async () => ({
          id: "r1", object: "response", created_at: 1, status: "completed", model: "gpt-6-astra",
          output: [{ id: "m1", type: "message", content: [{ type: "output_text", text: "azure answer" }] }],
        }),
      };
    }) as any;
    const { installEgressGuard: install } = await import("../../src/utils/provider-lock");
    const restore = install();

    const { callOpenAI } = await import("../../src/tools/openai-tools");
    const out = await callOpenAI([{ role: "user", content: "ping" }], "gpt-6-astra");
    restore();

    expect(out).toBe("azure answer");
    expect(hosts).toEqual(["corp.openai.azure.com"]);
  });

  it("refuses web search under the lock unless opted in, even when called internally", async () => {
    lockedEnv();
    let fetched = 0;
    global.fetch = (async () => { fetched++; return { ok: false, status: 500, statusText: "x", text: async () => "" }; }) as any;
    const { openaiSearchTool } = await import("../../src/tools/openai-tools");
    const out = await (openaiSearchTool as any).execute({ query: "latest news" }, { log: {} });
    expect(fetched).toBe(0);
    expect(String(out)).toContain("AZURE_ALLOW_WEB_SEARCH");
  });
});
