/**
 * Centralized Timeout Configuration
 *
 * Provides configurable timeouts for all MCP operations to prevent premature
 * termination of long-running AI operations.
 *
 * See docs/ADR-002-timeout-configuration.md for rationale.
 */

export interface TimeoutConfig {
  default: number;
  verifier: number;
  challenger: number;
  scout: number;
  focus: number;
  workflow: number;
  pingpong: number;
  api: number;
  gemini: number;
  openrouter: number;
  openrouterThinking: number;
  search: number;
  progressThreshold: number;
}

/**
 * Get timeout configuration from environment variables with fallbacks
 */
export function getTimeoutConfig(): TimeoutConfig {
  return {
    // Global default (90 seconds)
    default: parseInt(process.env.TACHI_DEFAULT_TIMEOUT || '90000'),

    // Per-tool timeouts
    verifier: parseInt(process.env.TACHI_VERIFIER_TIMEOUT || '120000'),     // 2 minutes
    challenger: parseInt(process.env.TACHI_CHALLENGER_TIMEOUT || '180000'), // 3 minutes
    scout: parseInt(process.env.TACHI_SCOUT_TIMEOUT || '180000'),           // 3 minutes
    focus: parseInt(process.env.TACHI_FOCUS_TIMEOUT || '300000'),           // 5 minutes
    workflow: parseInt(process.env.TACHI_WORKFLOW_TIMEOUT || '300000'),     // 5 minutes
    pingpong: parseInt(process.env.TACHI_PINGPONG_TIMEOUT || '600000'),     // 10 minutes

    // Individual API call timeout (60 seconds)
    api: parseInt(process.env.TACHI_API_TIMEOUT || '60000'),

    // Gemini timeout (90s - Pro models need longer than Flash)
    gemini: parseInt(process.env.TACHI_GEMINI_TIMEOUT || '90000'),

    // OpenRouter timeout (180s default, 600s for thinking/reasoning models)
    openrouter: parseInt(process.env.TACHI_OPENROUTER_TIMEOUT || '180000'),
    openrouterThinking: parseInt(process.env.TACHI_OPENROUTER_THINKING_TIMEOUT || '600000'),

    // Agentic live search (grok_search/_lite): multi-hop web+X search runs routinely
    // pass 60s. Callers must also heartbeat, or the MCP client's own 60s request
    // timeout kills the call first.
    search: parseInt(process.env.TACHI_SEARCH_TIMEOUT || '300000'),         // 5 minutes

    // Progress threshold (30 seconds)
    progressThreshold: parseInt(process.env.TACHI_PROGRESS_THRESHOLD || '30000'),
  };
}

/**
 * Get OpenRouter timeout based on model ID.
 * Thinking/reasoning/swarm models get extended timeout (600s default).
 * Standard models get 180s default.
 *
 * NOTE: All Kimi variants (incl. 'moonshotai/kimi-k3' and 'moonshotai/kimi-k2.7-code', which
 * reason by default) need the extended timeout — but their model IDs don't contain 'thinking',
 * so we match 'kimi' explicitly. Same applies to DeepSeek V4 and Zhipu GLM, whose
 * reasoning passes are slow but whose IDs lack the 'thinking'/'reasoning' marker.
 * This keeps primary and fallback consistent and lets these tools inherit 600s
 * instead of the 180s default. Single source of truth — no per-call timeouts.
 */
export function getOpenRouterModelTimeout(modelId: string): number {
  const config = getTimeoutConfig();
  const id = modelId.toLowerCase();
  if (
    id.includes('thinking') || id.includes('reasoning') ||
    id.includes('kimi') || id.includes('deepseek') || id.includes('glm') ||
    id.includes('stepfun') ||
    id.includes('qwen3.8') || id.includes('qwen3.7-max')
  ) {
    return config.openrouterThinking;
  }
  return config.openrouter;
}

/**
 * Get timeout for specific tool with fallback to default
 */
export function getToolTimeout(toolName: string): number {
  const config = getTimeoutConfig();

  const toolKey = toolName.toLowerCase() as keyof TimeoutConfig;
  return config[toolKey] || config.default;
}

/**
 * Format timeout duration for display
 */
export function formatTimeout(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (remainingSeconds === 0) {
    return `${minutes}m`;
  }
  return `${minutes}m ${remainingSeconds}s`;
}

/**
 * Create timeout promise for use with Promise.race(), plus a cancel handle.
 * The race's loser leaves its timer scheduled unless the caller cancels it —
 * without that, a fast-resolving `promise` still leaves this setTimeout alive
 * for the full `ms`, holding the event loop open.
 */
export function createTimeoutPromise<T = never>(ms: number, message?: string): { promise: Promise<T>; cancel: () => void } {
  let timer!: ReturnType<typeof setTimeout>;
  const promise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message || `Operation timed out after ${formatTimeout(ms)}`));
    }, ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

/**
 * Wrap promise with timeout
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  toolName?: string
): Promise<T> {
  const timeoutMessage = toolName
    ? `${toolName} operation timed out after ${formatTimeout(timeoutMs)}`
    : `Operation timed out after ${formatTimeout(timeoutMs)}`;

  const raceTimeout = createTimeoutPromise<T>(timeoutMs, timeoutMessage);
  try {
    return await Promise.race([promise, raceTimeout.promise]);
  } finally {
    raceTimeout.cancel();
  }
}

/**
 * Check if we should show progress (operation exceeds threshold)
 */
export function shouldShowProgress(elapsedMs: number): boolean {
  const config = getTimeoutConfig();
  return elapsedMs >= config.progressThreshold;
}

/**
 * Smart Timeout Configuration for SmartAPIClient
 */
export interface SmartTimeoutConfig {
  interactive: {
    base: number;      // Base timeout for interactive requests
    max: number;       // Maximum adaptive timeout
    retries: number;   // Number of retry attempts
  };
  batch: {
    base: number;      // Base timeout for batch/background requests
    max: number;       // Maximum adaptive timeout
    retries: number;   // Number of retry attempts
  };
  providers: {
    perplexity: { base: number; max: number; };
    grok: { base: number; max: number; };
    openai: { base: number; max: number; };
    anthropic: { base: number; max: number; };
    google: { base: number; max: number; };
    openrouter: { base: number; max: number; };
  };
}

export const SMART_TIMEOUT_DEFAULTS: SmartTimeoutConfig = {
  interactive: {
    base: 15000,      // 15 seconds
    max: 45000,       // 45 seconds
    retries: 3
  },
  batch: {
    base: 30000,      // 30 seconds
    max: 120000,      // 2 minutes
    retries: 5
  },
  providers: {
    perplexity: {
      base: 30000,    // 30 seconds - Perplexity can be slow
      max: 90000      // 90 seconds
    },
    grok: {
      base: 30000,    // 30 seconds - 4.1 fast models are quick
      max: 120000     // 2 minutes - 4.20 reasoning models need more
    },
    openai: {
      base: 60000,    // 60 seconds - GPT-5.4 reasoning needs more time
      max: 600000     // 10 minutes - GPT-5.5 high/xhigh effort can exceed the
                      // OpenAI SDK's 900s default; 180s was cutting off real
                      // reasoning runs (verified 2026-07 deep-research)
    },
    anthropic: {
      base: 20000,    // 20 seconds
      max: 60000      // 60 seconds
    },
    google: {
      base: 20000,    // 20 seconds - Flash with search grounding
      max: 60000      // 60 seconds
    },
    openrouter: {
      base: 90000,    // 90 seconds - thinking models need more time
      max: 300000     // 5 minutes max for complex reasoning
    }
  }
};

/**
 * Get smart timeout for specific provider and priority
 */
export function getSmartTimeout(
  provider: string,
  priority: 'interactive' | 'batch'
): { base: number; max: number; retries: number } {
  const providerConfig = (SMART_TIMEOUT_DEFAULTS.providers as any)[provider];
  const priorityConfig = SMART_TIMEOUT_DEFAULTS[priority];

  return {
    base: providerConfig?.base || priorityConfig.base,
    max: providerConfig?.max || priorityConfig.max,
    retries: priorityConfig.retries
  };
}

// Export singleton instance
export const timeouts = getTimeoutConfig();

// Re-export for convenience
export { getTimeoutConfig as default };

/**
 * Hard request timeout for a reasoning model call. Provider docs (Oct 2026) give no
 * fixed latency ceiling: OpenAI recommends budgeting ~10–15 min for xhigh (more for
 * max), xAI up to 900s for Grok 4.7 at high/xhigh (we allow 600s). The old flat 180s cut real runs
 * (gpt-6-astra xhigh on a council prompt fell back to gpt-6-sol). Progress heartbeats
 * keep the MCP call alive meanwhile. TACHI_REASONING_TIMEOUT_MS overrides every tier.
 */
export function reasoningTimeoutMs(provider: 'openai' | 'grok', effort?: string): number {
  const override = Number(process.env.TACHI_REASONING_TIMEOUT_MS);
  // Clamp: setTimeout silently turns any delay above 2^31-1 ms into 1 ms.
  if (Number.isFinite(override) && override > 0) return Math.min(override, 2_147_483_647);
  if (provider === 'grok') return 600_000;
  if (effort === 'max') return 900_000;
  if (effort === 'xhigh') return 600_000;
  if (effort === 'high') return 300_000;
  return 90_000;
}
