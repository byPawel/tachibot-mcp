/**
 * Pinned model ids for every `model.*` role. LEAF MODULE: no imports, ever.
 *
 * `roles.ts` reads pins from here only. `model-constants.ts` and the OpenRouterModel enum
 * keep their own literals (they import roles.ts for overrides, so roles.ts must not import
 * them back); a test asserts each literal equals its entry below.
 */
export const PINS = {
  geminiPro: "gemini-4-carbon",
  juryOpenai: "gpt-6.2-sol",
  openaiFlagship: "gpt-6.2-astra",
  grok: "grok-4.7",
  jev: "typesafe/jev-1.13",
  kimi: "moonshotai/kimi-k3",
  deepseek: "deepseek/deepseek-v4-pro",
  glm: "z-ai/glm-5.3",
  minimax: "minimax/minimax-m3",
  stepfun: "stepfun/step-5-preview",
  qwenMax: "qwen/qwen3.8-max-0902",
  qwenCoder: "qwen/qwen3-coder-next",
} as const;
