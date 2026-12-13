# Configuration Guide

Complete guide to configuring TachiBot MCP for optimal performance, cost control, and feature selection.

---

## Table of Contents

- [Quick Start](#quick-start)
- [Profile System](#profile-system)
- [Environment Variables](#environment-variables)
- [API Configuration](#api-configuration)
- [Cost & Usage Controls](#cost--usage-controls)
- [Performance Tuning](#performance-tuning)
- [Tool Management](#tool-management)
- [Advanced Configuration](#advanced-configuration)
- [Roles and the config file](#roles-and-the-config-file)
- [Prompt presets](#prompt-presets)
- [Model freshness](#model-freshness)
- [`tachibot info`](#tachibot-info)
- [Configuration Examples](#configuration-examples)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

### Minimal Setup

1. **Create `.env` file:**
   ```bash
   cp .env.example .env
   ```

2. **Add at least one API key:**
   ```bash
   PERPLEXITY_API_KEY=your-key-here
   ```

3. **Choose a profile (optional):**
   ```bash
   TACHIBOT_PROFILE=minimal
   ```

4. **Start using TachiBot!**

---

## Profile System

Profiles control which tools are loaded, affecting both functionality and token usage.

### Available Profiles

| Profile | Tools | Tokens | Use Case |
|---------|-------|--------|----------|
| `minimal` | 8 | ~4-5k | Basic tasks, learning, token constraints |
| `research_power` | 15 | ~9-10k | Research, fact-checking, verification (DEFAULT) |
| `code_focus` | 13 | ~8-9k | Software development, debugging |
| `balanced` | 17 | ~10-11k | General-purpose daily work |
| `full` | 26 | ~18-19k | Maximum capability |

### Switching Profiles

#### Method 1: Environment Variable (Recommended)

Set `TACHIBOT_PROFILE` in your Claude/Cursor config:

**Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "tachibot": {
      "command": "tachibot",
      "env": {
        "TACHIBOT_PROFILE": "minimal",
        "PERPLEXITY_API_KEY": "your-key"
      }
    }
  }
}
```

**Cursor** (MCP settings):
```json
{
  "mcpServers": {
    "tachibot": {
      "command": "tachi",
      "env": {
        "TACHIBOT_PROFILE": "code_focus",
        "OPENAI_API_KEY": "your-key"
      }
    }
  }
}
```

#### Method 2: Edit `tools.config.json`

```json
{
  "activeProfile": "balanced"
}
```

Restart TachiBot after changing.

#### Method 3: Custom Profile

Create your own tool selection:

```json
{
  "customProfile": {
    "enabled": true,
    "description": "My custom research setup",
    "tools": {
      "think": true,
      "focus": true,
      "perplexity_ask": true,
      "perplexity_research": true,
      "grok_search": true,
      "scout": true,
      "verifier": true,
      "gemini_brainstorm": true,
      "qwen_coder": true,
      "workflow": true
    }
  }
}
```

### Profile Precedence

1. **Highest:** `customProfile.enabled = true` in `tools.config.json`
2. **Medium:** `TACHIBOT_PROFILE` environment variable
3. **Low:** `activeProfile` in `tools.config.json`
4. **Fallback:** All tools enabled

### Profile Details

See [TOOL_PROFILES.md](TOOL_PROFILES.md) for detailed profile documentation.

---

## Environment Variables

### Profile Selection

```bash
# Choose your tool profile
TACHIBOT_PROFILE=research_power
```

### API Keys

```bash
# Core providers
PERPLEXITY_API_KEY=pplx-...
GROK_API_KEY=xai-...
OPENAI_API_KEY=sk-...
GOOGLE_API_KEY=AIza...
OPENROUTER_API_KEY=sk-or-...

# Alternative naming
XAI_API_KEY=xai-...  # Alternative to GROK_API_KEY

# Optional
ANTHROPIC_API_KEY=sk-ant-...
QWEN_API_KEY=...
```

### OpenRouter Gateway Mode

Route all providers (OpenAI, Gemini, Grok) through OpenRouter with a single API key:

```bash
# Enable gateway mode
USE_OPENROUTER_GATEWAY=true
OPENROUTER_API_KEY=sk-or-...
```

**Routing behavior:**
- **Kimi/Qwen** → Always OpenRouter (native)
- **OpenAI/Gemini/Grok** → Direct API (default) or OpenRouter (when gateway enabled)
- **Perplexity** → Always direct API (not on OpenRouter)

See [API_KEYS.md](API_KEYS.md#openrouter-gateway-mode-optional) for details.

### Search Configuration

```bash
# Search provider for `tachi` research and Scout (the `search` role)
# Options: perplexity, grok, openai, gemini. Unset: each tool keeps its own default.
TACHI_SEARCH=perplexity

# Older name for the same setting. TACHI_SEARCH wins when both are set.
# When set, it also beats the default provider of a Scout variant.
# "both" is a Scout-only value (Perplexity and Grok together); it is not a role value.
# Scout only runs Perplexity or Grok, so openai and gemini are skipped there.
# DEFAULT_SEARCH_PROVIDER=perplexity

# Enable Grok-4 live search (costs extra per 1k sources)
ENABLE_GROK_LIVE_SEARCH=false

# Max sources for Grok searches (default: 100)
# Lower = cheaper, Higher = more comprehensive
GROK_SEARCH_SOURCES_LIMIT=100

# Prefer Perplexity in scout (recommended for cost)
SCOUT_PREFER_PERPLEXITY=true
```

### Cost & Usage Limits

**⚠️ IMPORTANT:** These environment variables are NOT currently enforced by TachiBot. Dollar-based cost tracking is not implemented. To control costs:
- Use `maxTokens` parameter in workflows to limit output size
- Set hard limits in provider dashboards (OpenAI, Grok, Perplexity, etc.)
- Choose cheaper models via `smartRouting` optimization
- Enable caching to reduce duplicate API calls

### Performance

```bash
# Enable result caching
TACHI_ENABLE_CACHE=true

# Cache TTL (seconds)
TACHI_CACHE_TTL=3600

# Enable request batching
TACHI_ENABLE_BATCHING=true

# Max ping-pong rounds
MAX_PINGPONG_ROUNDS=24

# Max reasoning rounds
MAX_REASONING_ROUNDS=5

# Request timeout for OpenAI/Grok reasoning calls, in ms. Overrides every tier.
# Defaults: 90s, 300s at high effort, 600s at xhigh (and all Grok), 900s at max.
TACHI_REASONING_TIMEOUT_MS=600000
```

### Live Trace View

Shows every tool call, model call and `nextThought` step as it happens, with inputs, outputs, timings, token counts and fallbacks. Off by default.

```bash
# Turn it on. The trace server starts on the first traced call.
TACHIBOT_TRACE_UI=1

# First port tried; the next 9 are tried if it is taken.
TACHIBOT_TRACE_PORT=7717

# Where the view opens: 0 (don't open), browser, or pane.
# Default: a split pane in cmux, tmux, WezTerm, kitty or Herdr, otherwise a browser tab.
TACHIBOT_TRACE_OPEN=browser
```

Run `tachibot trace` in any terminal for a text view of the running server (`--pid <pid>` picks one when several are running).

The server binds to `127.0.0.1` only and the event stream needs a per-process token, because traces contain your prompts and model outputs. The browser page keeps the newest 300 top-level calls.

### Tool Overrides

```bash
# Force enable a tool (overrides profile)
ENABLE_TOOL_HUNTER=true
ENABLE_TOOL_PINGPONG=true

# Force disable a tool (overrides profile)
DISABLE_TOOL_GROK_SEARCH=true
DISABLE_TOOL_QWEN_COMPETITIVE=true

# Disable ALL tools (testing only)
DISABLE_ALL_TOOLS=false
```

### Model Preferences

```bash
# Primary reasoning model
PRIMARY_REASONING_MODEL=grok_reason

# Backup reasoning models (comma-separated)
BACKUP_REASONING_MODELS=openai_brainstorm,qwq_reason

# Primary research model
PRIMARY_RESEARCH_MODEL=perplexity_research

# Primary analysis model
PRIMARY_ANALYSIS_MODEL=gemini_analyze_code
```

### Model Selection (Multi-Model Tools)

Configure which models are used for Scout, Challenger, and Verifier tools. These tools run multiple models in parallel for consensus/verification.

```bash
# Scout model configuration
SCOUT_QUICK_MODELS=qwen/qwen3-coder-plus,gemini-3.1-pro-preview,gpt-5.1-codex-mini
SCOUT_RESEARCH_MODELS=qwen/qwen3-coder-plus,gemini-3.1-pro-preview,gpt-5.1-codex-mini

# Challenger model configuration
CHALLENGER_MODELS=qwen/qwen3-coder-plus,gemini-3.1-pro-preview,gpt-5.1-codex-mini

# Verifier model configuration
VERIFIER_QUICK_MODELS=qwen/qwen3-coder-plus,gemini-3.1-pro-preview,gpt-5.1-codex-mini
VERIFIER_STANDARD_MODELS=qwen/qwen3-coder-plus,gemini-3.1-pro-preview,gpt-5.1-codex-mini
VERIFIER_DEEP_MODELS=qwen/qwen3-coder-plus,gemini-3.1-pro-preview,gpt-5

# Default models for fallback
DEFAULT_MODELS=qwen/qwen3-coder-plus,gemini-3.1-pro-preview,gpt-5.1-codex-mini
```

**Cost Optimization:**
- **gpt-5.1-codex-mini**: 60% cheaper (~$0.50/$1.00 per 1M tokens), faster, good for most tasks
- **gpt-5**: Full quality (~$1.25/$2.50 per 1M tokens), best for critical decisions
- **gemini-3.1-pro-preview**: Faster, cheaper, good for quick checks
- **gemini-3.1-pro-preview**: Better reasoning/accuracy, recommended for verification

**Recommendation:** Use defaults (gpt-5.1-codex-mini) for 60% cost savings. Upgrade to gpt-5 only for `deep_verify` or critical workflows.

### Model-Specific Settings

```bash
# Grok Heavy (256k context, requires ENABLE_EXPENSIVE_MODELS=true)
ENABLE_GROK_HEAVY=false
GROK_PRIORITY=2
GROK_MAX_TOKENS=100000
GROK_COST_LIMIT=1.0
```

### Miscellaneous

```bash
# Default technical domain
DEFAULT_DOMAIN=architecture

# Enable visual ASCII art
ENABLE_VISUALS=true

# Cost optimization
COST_OPTIMIZATION=true

# Debug logging
DEBUG=false
```

---

## API Configuration

### Required APIs

Different profiles require different API keys:

**minimal profile:**
- ✅ Perplexity OR Grok (for search)
- ✅ Gemini OR OpenAI (for brainstorming)

**research_power profile:**
- ✅ Perplexity (for research)
- ✅ Grok (for live search)
- ✅ OpenAI (for brainstorming)
- ✅ Gemini (for brainstorming)

**code_focus profile:**
- ✅ Grok (for code tools)
- ✅ Gemini (for code analysis)
- ✅ Qwen via OpenRouter (for code generation)

**full profile:**
- ✅ All API keys for maximum capability

### Where to Get API Keys

See [API_KEYS.md](API_KEYS.md) for detailed instructions on obtaining API keys from each provider.

Quick links:
- Perplexity: https://www.perplexity.ai/settings/api
- Grok/xAI: https://console.x.ai/
- OpenAI: https://platform.openai.com/api-keys
- Google Gemini: https://aistudio.google.com/apikey
- OpenRouter: https://openrouter.ai/keys

---

## Cost & Usage Controls

**⚠️ IMPORTANT:** TachiBot does NOT enforce dollar-based cost limits internally.

### Setting Spending Limits

**Method 1: Provider Dashboard Limits (RECOMMENDED)**

Set hard limits in each provider's dashboard - these are the ONLY enforced limits:
- **OpenAI:** https://platform.openai.com/settings/organization/limits
- **Google Cloud:** Budget alerts in billing console
- **OpenRouter:** Budget limits in settings
- **Perplexity:** Check usage at https://www.perplexity.ai/settings/billing
- **Grok/xAI:** Check usage at https://console.x.ai/billing

**Method 2: Token Limits in Workflows**

Control costs by limiting tokens per workflow step:
```yaml
steps:
  - tool: openai_brainstorm
    input:
      problem: "${query}"
    maxTokens: 500  # Limits output to 500 tokens
```

### Cost Optimization Strategies

#### 1. Choose Right Profile

```bash
TACHIBOT_PROFILE=minimal  # Lowest cost
```

#### 2. Disable Expensive Tools

```bash
DISABLE_TOOL_GROK_SEARCH=true
DISABLE_TOOL_PERPLEXITY_RESEARCH=true
```

#### 3. Limit Grok Search Sources

```bash
GROK_SEARCH_SOURCES_LIMIT=20  # Lower = cheaper
```

#### 4. Prefer Cheaper Providers

```bash
TACHI_SEARCH=perplexity  # Cheaper than Grok
SCOUT_PREFER_PERPLEXITY=true
```

#### 5. Enable Caching

```bash
TACHI_ENABLE_CACHE=true
TACHI_CACHE_TTL=3600  # Cache for 1 hour
```

#### 6. Use Cost Optimization Mode

```bash
COST_OPTIMIZATION=true  # Prefer cheaper models
```

### Monitoring Costs

Check usage in provider dashboards:
- Perplexity: https://www.perplexity.ai/settings/billing
- Grok: https://console.x.ai/billing
- OpenAI: https://platform.openai.com/usage
- Google: https://console.cloud.google.com/billing
- OpenRouter: https://openrouter.ai/activity

---

## Performance Tuning

### Caching

Enable caching to avoid duplicate API calls:

```bash
TACHI_ENABLE_CACHE=true
TACHI_CACHE_TTL=3600  # 1 hour in seconds
```

**Benefits:**
- Saves money on duplicate requests
- Faster responses for cached queries
- Reduces API rate limit pressure

**Caveats:**
- Cached results may be stale
- Increase TTL for static data, decrease for real-time

### Batching

Enable request batching for parallel execution:

```bash
TACHI_ENABLE_BATCHING=true
```

**Benefits:**
- Faster parallel tool execution
- Better resource utilization

### Reasoning Rounds

Control depth vs speed tradeoff:

```bash
MAX_REASONING_ROUNDS=5       # For focus tool
MAX_PINGPONG_ROUNDS=24       # For pingpong tool
```

**Lower rounds = Faster + Cheaper**
**Higher rounds = Deeper reasoning + More expensive**

### Model Priority

Control which models are used first:

```bash
GROK_PRIORITY=1      # Lower = higher priority
QWEN_CODER_PRIORITY=2
```

---

## Tool Management

### Viewing Active Tools

On startup, TachiBot shows:
```
📋 Using profile 'research_power'
   Research-focused with Grok search + all Perplexity + brainstorming (~9-10k tokens, 15 tools)
🚀 TachiBot MCP Server v5.0
Tools registered: 15 active
```

### Disabling Specific Tools

#### Via Environment Variable

```bash
DISABLE_TOOL_GROK_SEARCH=true
DISABLE_TOOL_HUNTER=true
```

#### Via Custom Profile

In `tools.config.json`:
```json
{
  "customProfile": {
    "enabled": true,
    "tools": {
      "think": true,
      "focus": true,
      "grok_search": false,    // Disabled
      "hunter": false          // Disabled
    }
  }
}
```

### Enabling Specific Tools

```bash
ENABLE_TOOL_PINGPONG=true
ENABLE_TOOL_CHALLENGER=true
```

### Tool Override Precedence

1. **Highest:** `ENABLE_TOOL_*` environment variable
2. **High:** `DISABLE_TOOL_*` environment variable
3. **Medium:** Custom profile in `tools.config.json`
4. **Low:** Selected profile
5. **Fallback:** All tools enabled

---

## Advanced Configuration

### Local Model Support (LM Studio)

```bash
# LM Studio configuration
LMSTUDIO_BASE_URL=http://localhost:1234/v1
LMSTUDIO_MODEL=your-model-name
```

### Multiple Environments

Create different `.env` files for different use cases:

```bash
# Development
.env.dev
TACHIBOT_PROFILE=minimal
DEBUG=true

# Production
.env.prod
TACHIBOT_PROFILE=balanced
DEBUG=false
```

Use with:
```bash
cp .env.dev .env  # For development
cp .env.prod .env # For production
```

### CI/CD Integration

For automated testing:

```bash
DISABLE_ALL_TOOLS=true           # Disable real API calls
ENABLE_TOOL_THINK=true           # Enable only local tools
ENABLE_TOOL_FOCUS=true
```

---

## Roles and the config file

A role is a choice you can change without editing code: which provider judges, which provider searches, which model a family of tools uses. You can set a role in three places. The first one found wins:

1. an environment variable (for example `TACHI_JUDGE=openai`),
2. the config file,
3. the pinned default that ships with TachiBot.

An invalid value is ignored with a warning and the next source is used.

### The config file

| Platform | Default path |
|----------|--------------|
| macOS | `~/Library/Preferences/tachibot/config.json` |
| Linux | `$XDG_CONFIG_HOME/tachibot/config.json`, or `~/.config/tachibot/config.json` when `XDG_CONFIG_HOME` is unset |
| Windows | `%APPDATA%\tachibot\Config\config.json` |

Set `TACHI_CONFIG_FILE=/path/to/file.json` to use another file. `tachibot config` prints the path it is really using, on every platform.

The file has three sections:

```json
{
  "version": 1,
  "roles": { "judge": "openai", "model.kimi": "moonshotai/kimi-k3" },
  "prompts": { "search": "cited" },
  "azure": { "deployments": { "gpt-6.2-sol": "corp-sol" } }
}
```

- `roles`: role id to value (table below).
- `prompts`: prompt role to preset id (see [Prompt presets](#prompt-presets)).
- `azure.deployments`: model id to Azure deployment name.

You can edit the file by hand or with `tachibot config`. The file never holds API keys, endpoints, or a transport or provider-lock switch. A value that looks like an API key is rejected, on `set` and when the file is loaded, and it is never printed. Keys, `AZURE_OPENAI_ENDPOINT`, `TACHI_OPENAI_TRANSPORT` and `TACHI_PROVIDER_LOCK` stay in the environment.

The server reads the file at the start of each tool call, so a change applies to the next call without a restart. One call uses one config from start to end. If the file becomes invalid while the server runs, the server keeps the last valid config and `doctor` shows a warning.

### Role ids

| Role id | Env var | Allowed values | Default at the time of writing |
|---------|---------|----------------|-------------------------------|
| `judge` | `TACHI_JUDGE` | `gemini`, `openai` | `gemini` |
| `search` | `TACHI_SEARCH` (legacy: `DEFAULT_SEARCH_PROVIDER`) | `perplexity`, `grok`, `openai`, `gemini` | unset: each tool keeps its own order |
| `jury` | `TACHI_JURY_DEFAULT` | comma list of `grok`, `openai`, `qwen`, `qwen_reason`, `kimi`, `perplexity`, `minimax`, `deepseek`, `glm`, `local` | `grok,deepseek,kimi,openai` |
| `planner` | `TACHI_PLANNER_TIER` | `quality`, `standard` | `quality` |
| `model.gemini_pro` | `TACHI_GEMINI_PRO_MODEL` | a model id | `gemini-4-carbon` |
| `model.jury_openai` | `TACHI_JURY_OPENAI_MODEL` | a model id | `gpt-6.2-sol` |
| `model.jev` | `TACHI_MODEL_JEV` | a model id | `typesafe/jev-1.13` |
| `model.kimi` | `TACHI_MODEL_KIMI` | a model id | `moonshotai/kimi-k3` |
| `model.deepseek` | `TACHI_MODEL_DEEPSEEK` | a model id | `deepseek/deepseek-v4-pro` |
| `model.glm` | `TACHI_MODEL_GLM` | a model id | `z-ai/glm-5.3` |
| `model.minimax` | `TACHI_MODEL_MINIMAX` | a model id | `minimax/minimax-m3` |
| `model.qwen_max` | `TACHI_MODEL_QWEN_MAX` | a model id | `qwen/qwen3.8-max-0902` |
| `model.qwen_coder` | `TACHI_MODEL_QWEN_CODER` | a model id | `qwen/qwen3-coder-next` |
| `model.openai_flagship` | none (watch only) | cannot be set | `gpt-6.2-astra` |
| `model.grok` | none (watch only) | cannot be set | `grok-4.7` |

Notes:

- Choice and list values are case-insensitive. A model id is 1 to 100 characters from `A-Za-z0-9._:/-`. Rolling aliases that start with `~` are never accepted.
- The two watch-only roles have no setting. They exist so `tachibot models` can tell you when a newer model is listed.
- A role only changes the tools named on its row of `tachibot config`. Several tools can share one model role (`model.kimi` covers every Kimi tool and the Kimi parts of `diff_review` and `jury`).
- `TACHI_JUDGE` picks the preferred judge. If that provider has no key, the other one judges and the output says so (`[judge: openai — no Gemini key]`).

### When a model you set does not answer

For the OpenRouter chat model roles (Kimi, DeepSeek, GLM, MiniMax, Qwen), a model id that fails to answer falls back once to the pinned model. The answer then starts with a `[degraded: ...]` line that names both models. Gemini Pro, the jury OpenAI model and Jev have no such fallback: they fail visibly. Billing failures (402, out of credits) never fall back. `TACHI_MODEL_FALLBACK=off` turns every model swap off.

### Following newer models automatically (opt-in)

By default every role runs its pinned model and `tachibot models` only reports a newer one. Auto lets a role move to its successor without a TachiBot release:

```bash
tachibot config set auto.all on            # every model role
tachibot config set auto.model.glm on      # or one role
tachibot models --qualify                  # probe the candidates now; shows what each role runs and the price change
tachibot config set auto.price_cap 3       # optional: your own price limit (see below)
tachibot config set auto.all off           # back to the pinned models
```

Auto covers every model role: Kimi, DeepSeek, GLM, MiniMax, Qwen Max, Qwen Coder, Jev, the two OpenAI roles, Gemini Pro and Grok.

**Where the successor and its price come from.** Each provider is asked through its own API, with its own key:

| Roles | Model list | Prices |
|-------|-----------|--------|
| OpenRouter roles and Jev | OpenRouter listing | OpenRouter listing |
| Grok | xAI `/v1/models` | xAI `/v1/models` |
| OpenAI | OpenAI `/v1/models` | OpenRouter's row for the same model (OpenAI's API publishes no prices) |
| Gemini Pro | Google `/v1beta/models`, tier taken from OpenRouter's `~google/gemini-pro-latest` | OpenRouter's row (Google's API publishes no prices) |

The provider lists are cached for 24 hours in `provider-models.json` in the cache directory.

**Price is your decision.** There is no built-in price limit. `tachibot models --qualify` prints the price change of every followed model (`price $0.3/$1.2 → $0.8/$3.1 per million tokens (input 2.7x, output 2.6x)`). To refuse dearer successors, set a limit as a multiple of the pinned price: `tachibot config set auto.price_cap 1.5` (stored as `autoPriceCap` in the config file), or `TACHI_AUTO_PRICE_CAP=1.5`, which wins over the file. `off` removes it. With a limit set, a successor whose price is not known stays on the pin.

A successor runs only when all of this holds; otherwise the pinned model runs and `doctor` (MODEL FRESHNESS) and `tachibot models --qualify` say why:

- The model list it came from is at most 168 hours old.
- It keeps `max_tokens`, `temperature` and reasoning control when the pinned model has them, and its context and maximum output are not smaller (a 10% shortfall is allowed: 1,000,000 against 1,048,576 is the same window). A limit a direct provider does not publish is not checked.
- It is within your price limit, if you set one.
- It is not listed as expiring or shut down.
- One small probe request to that exact model, on the endpoint the role really uses, succeeded within the last 168 hours. The server makes it in the background at start; `tachibot models --qualify` makes it on demand.
- For OpenAI and Grok: it is the same generation as the pin (`gpt-6.x`, `grok-4.x`), because the request rules are keyed on it. A new generation needs a release.
- For OpenAI: the transport is api.openai.com (on Azure the pinned model is sent, because Azure addresses deployments by name).

What happens at run time:

- A value you set (`TACHI_MODEL_*`, `roles.*`) always wins over auto.
- If the successor fails, the pinned model answers and the answer starts with a `[degraded: ...]` line (`jev_decide` returns the pin's JSON, whose `model` field names it). After 2 such failures in a row the successor is held for 24 hours and then needs a fresh successful probe.
- A successor with no explicit effort is sent `reasoning_effort: "medium"` on OpenRouter.
- The first use per role in a server process logs one line: `[tachibot] auto: model.glm → z-ai/glm-5.4 (pinned z-ai/glm-5.3)`.
- Auto is off under the provider lock, with `TACHI_MODEL_UPDATES=off`, and for Gemini/Grok/OpenAI calls routed through the OpenRouter gateway.
- A call that names the pinned id follows the successor, including an explicit `model` argument equal to the pin.

Probe results and holds live in `model-auto.json` in the cache directory. `TACHI_CACHE_DIR=/some/dir` moves the whole cache directory (model listings, provider lists, probe state), for a trial run that must not touch your real state. They are kept per model id, not per API key: if you switch to a key from another account, run `tachibot models --qualify` again, because a probe made with the old key still counts until it is 168 hours old.

### Panel tools register by capability

`jury`, `diff_review` and `plan_critique` appear in the tool list only when they can run. They need a judge and enough participants:

| Tool | Needs a judge | Needs reachable participants |
|------|---------------|------------------------------|
| `jury` | Gemini or OpenAI key (the `judge` role picks, the other is the fallback) | at least 2 jurors, from any provider |
| `diff_review` | same | at least 1 of: Kimi and DeepSeek (OpenRouter key), GPT (OpenAI key) |
| `plan_critique` | same | at least 1 of: DeepSeek (OpenRouter key), Grok (Grok key), GPT (OpenAI key) |

In practice:

- A Gemini-only install no longer lists these three tools. Before, they were listed and failed when called.
- Gemini plus one juror provider that offers a single juror (for example Grok alone, or a local model alone) no longer lists `jury`. An OpenRouter key alone is enough, because it offers many jurors.
- An OpenAI-only install lists `diff_review` and `plan_critique`. OpenAI judges.
- Under the provider lock, `diff_review` and `plan_critique` register with the Azure GPT reviewer and the Azure judge. `jury` registers when the Azure OpenAI juror and a local juror on a loopback address are both usable.

`doctor` lists every panel tool that is not registered, with the reason.

A panel result starts with what actually ran:

```
PANEL COMPOSITION: <participants, each with the model that answered>
JUDGE: <the judge that ran>
NOT RUN: <participant> - <why>
```

A participant whose provider has no key, or is blocked by the provider lock, is not called. It appears on a `NOT RUN` line. When the default `jury` panel loses jurors this way and fewer than 2 remain, it is topped up from the other reachable jurors, and a line says which were added. A panel you name with the `jurors` argument is never topped up.

### The `tachibot config` command

```bash
tachibot config                  # menu in a terminal; the list when output is piped
tachibot config list [--json]    # every role, endpoint and prompt style
tachibot config get roles.judge
tachibot config set roles.judge openai
tachibot config set roles.model.kimi moonshotai/kimi-k3
tachibot config reset roles.judge   # remove one key from the file
tachibot config reset               # remove all roles and prompts from the file
tachibot config azure               # show Azure deployment mappings
tachibot config azure map <model-id> <deployment>
tachibot config azure unmap <model-id>
tachibot config prompts             # list tools whose prompt you can preview
tachibot config prompts grok_search # print the system prompt that tool would use
```

Keys are `roles.<role id>` or `prompts.<prompt role>`. `set` checks the value before it writes. If an environment variable in your shell overrides the file value, `set` tells you. `reset` with no key leaves the `azure` section alone.

Each row on the list shows the value, where it came from (`env`, `config` or `default`), whether the provider key is present, and what will really run when that differs (for example `judge = gemini` with only an OpenAI key shows `effective: openai`).

`tachibot config` shows the shell's view: it reads the environment of the shell you ran it in and the server's `.env`. Keys that are set only in an MCP client's `env` block are not visible to it, so a row can be flagged as missing a key when the server has it. The `doctor` tool, run inside the client, shows the server's own view: the config it loaded, the roles, warnings, which panel tools registered, and the model listing state. It also notes when the file on disk differs from the config the call loaded.

## Prompt presets

Some tools send a system prompt that you can tilt toward a style. A preset adds one `STYLE:` line before the output-format block. It changes emphasis and length, never the output structure. A preset is chosen by id. You cannot supply prompt text.

| Prompt role | Env var | Preset ids (first is the default) | Used by |
|-------------|---------|-----------------------------------|---------|
| `search` | `TACHI_PROMPT_SEARCH` | `default`, `cited`, `deep`, `brief` | `grok_search`, `grok_search_lite`, `perplexity_ask`, `openai_search`, `gemini_search` |
| `coder` | `TACHI_PROMPT_CODER` | `default`, `patch`, `explain` | `qwen_coder`, `kimi_code`, `minimax_code` |
| `subagent` | `TACHI_PROMPT_SUBAGENT` | `default`, `skeptic` | the jurors in `jury` |

Set one with `tachibot config set prompts.search cited` or the env var. The env var wins over the file. An unknown id is skipped with a warning. `tachibot config prompts <tool>` prints the prompt a tool would send, so you can see the effect.

System prompts no longer name a model. The text says what the assistant does, not which model it is.

## Model freshness

TachiBot pins a model id per role. `tachibot models` tells you when OpenRouter lists something newer. It reads OpenRouter's public model listing, compares it with each role's pinned model, and prints candidates and warnings (for example a pinned model that is no longer listed). It never changes a pin or your config.

```bash
tachibot models                       # report from the cache; refreshes a missing or stale cache first
tachibot models --refresh             # fetch the listing now
tachibot models --json                # machine-readable report
tachibot models --exit-code           # set the exit code from the result (below)
tachibot models --probe <model-id>    # send one small real request to one model
```

The cache lives in the platform cache directory (`openrouter-models.json`). A cache is stale after 24 hours.

Exit codes with `--exit-code` (use it together with `--refresh` for a fresh answer):

| Code | Meaning |
|------|---------|
| `0` | The check worked and there is no candidate or warning |
| `2` | The check worked and there is at least one candidate or warning |
| `1` | The check failed: the refresh failed (even when an older cache exists), or there is no data |

Without `--exit-code` the command exits `0` after printing a report.

`--probe` is the only part that uses your key. It sends one request to OpenRouter with `OPENROUTER_API_KEY`: a chat completion that asks for `OK` with a 16-token limit (for ids that start with `typesafe/`, one small request to the Jev endpoint). It prints the HTTP status, the model that answered, the latency and the cost, and warns when a different model answered. It is billed to your OpenRouter account like any request. It never prints the key. Rolling aliases (`~...`) are refused.

Switches:

| Setting | Effect |
|---------|--------|
| `TACHI_MODEL_UPDATES=off` | No automatic listing refresh: not at server start, and not in a plain `tachibot models` (it reports from the cache and says how to refresh). `--refresh` still fetches. |
| `NO_UPDATE_CHECK=1` (or `true`) | The existing opt-out for startup network calls. It also stops the server's startup listing refresh. |

When the server starts it makes one background request for the listing, unless it is switched off above. The request is `GET https://openrouter.ai/api/v1/models?output_modalities=all`. It carries no key and no user or project identifier. It is skipped when the cache is less than 24 hours old, never delays startup, and fails silently.

Under the provider lock nothing is fetched: no startup request, no `--refresh`, no `--probe` (they refuse and make no request). A plain `tachibot models` reports from an existing cache and says the refresh is disabled. This holds when the lock is set in the server's `.env` too, because the CLI loads that file first.

`doctor` shows the cache age and any candidates from the cache. It never touches the network.

### Maintainer note: the `model-watch` workflow

`.github/workflows/model-watch.yml` runs `tachibot models --refresh --exit-code` every Monday at 07:00 UTC and on manual dispatch. It keeps one GitHub issue, titled "Model watch: updates available" and labelled `model-watch`:

- exit `2` creates the issue or updates the open one,
- exit `0` closes the open one with a comment,
- exit `1` fails the run and leaves the issue alone.

After this workflow is first merged, run it once by hand (Actions, "Model watch", "Run workflow"). Scheduled runs only fire from the default branch, and GitHub disables schedules after 60 days without repository activity; re-enable them in the Actions tab if that happens. The check needs no API key.

## `tachibot info`

`tachibot info` prints the maintainer's notes on which tool suits which job, with the model each one runs from your current config. It is not a live benchmark. Nothing is measured when you run it, and it makes no network request.

```bash
tachibot info                 # all jobs
tachibot info cited-search    # one job (the id is in square brackets on the screen)
tachibot info --json
```

Each entry says where its claim comes from (`maintainer` notes or a `measured` check) and the date the source gives, or "undated". Only two entries are ranked, algorithm review and cited search; for the rest the notes say what a tool is for, not that it beats another. A `!` marks a tool whose provider key is missing in this shell. A panel tool shows why it cannot run here, using the same rule as registration.

---

## Configuration Examples

### Example 1: Budget-Conscious Setup

```bash
# Minimal profile for lowest token count
TACHIBOT_PROFILE=minimal

# Only free tier API keys
PERPLEXITY_API_KEY=...
GOOGLE_API_KEY=...

# Disable expensive tools
DISABLE_TOOL_GROK_SEARCH=true
DISABLE_TOOL_PERPLEXITY_RESEARCH=true

# Optimize for cost
COST_OPTIMIZATION=true
GROK_SEARCH_SOURCES_LIMIT=10
TACHI_SEARCH=perplexity

# Enable caching
TACHI_ENABLE_CACHE=true
TACHI_CACHE_TTL=7200  # 2 hours
```

**Expected monthly cost:** $10-30

### Example 2: Research Power User

```bash
# Research-focused profile
TACHIBOT_PROFILE=research_power

# All research API keys
PERPLEXITY_API_KEY=...
GROK_API_KEY=...
OPENAI_API_KEY=...
GOOGLE_API_KEY=...

# Enable Grok live search
ENABLE_GROK_LIVE_SEARCH=true
GROK_SEARCH_SOURCES_LIMIT=100

# Scout runs Perplexity and Grok together (Scout only)
DEFAULT_SEARCH_PROVIDER=both

# Enable all features
TACHI_ENABLE_CACHE=true
TACHI_ENABLE_BATCHING=true
```

**Expected monthly cost:** $200-500

### Example 3: Code Development Focus

```bash
# Code-focused profile
TACHIBOT_PROFILE=code_focus

# Code-related API keys
GROK_API_KEY=...
GOOGLE_API_KEY=...
OPENROUTER_API_KEY=...

# Disable research tools
DISABLE_TOOL_PERPLEXITY_RESEARCH=true
DISABLE_TOOL_SCOUT=true

# Enable code tools
ENABLE_TOOL_QWEN_CODER=true

# Code domain default
DEFAULT_DOMAIN=backend
```

**Expected monthly cost:** $50-200

### Example 4: Maximum Capability

```bash
# Full profile
TACHIBOT_PROFILE=full

# All API keys
PERPLEXITY_API_KEY=...
GROK_API_KEY=...
OPENAI_API_KEY=...
GOOGLE_API_KEY=...
OPENROUTER_API_KEY=...

# Enable expensive models (Grok Heavy - 256k context)
ENABLE_EXPENSIVE_MODELS=true
ENABLE_GROK_HEAVY=true

# All features enabled
ENABLE_GROK_LIVE_SEARCH=true
TACHI_ENABLE_CACHE=true
TACHI_ENABLE_BATCHING=true
MAX_PINGPONG_ROUNDS=48
MAX_REASONING_ROUNDS=10
```

**Expected monthly cost:** $500-2000+

---

## Troubleshooting

### Profile Not Loading

**Problem:** Tools from profile not appearing

**Solutions:**
1. Check `TACHIBOT_PROFILE` spelling
2. Restart TachiBot server
3. Check startup logs for profile name
4. Verify profile file exists in `profiles/`

### Tool Still Appearing After Disable

**Problem:** Disabled tool still shows up

**Solutions:**
1. Check tool name spelling
2. Restart TachiBot server
3. Verify environment variable set correctly
4. Check for conflicting `ENABLE_TOOL_*` variable

### Cost Limits Not Working

**Problem:** Spending exceeds limits

**Solutions:**
1. Check provider dashboards for hard limits
2. Reduce `GROK_SEARCH_SOURCES_LIMIT`
3. Switch to cheaper profile
4. Disable expensive tools

### API Key Not Working

**Problem:** "Invalid API key" errors

**Solutions:**
1. Verify key is correct in `.env`
2. Check no extra spaces around key
3. Restart TachiBot server
4. Regenerate key in provider dashboard
5. Check key hasn't expired

### High Token Usage

**Problem:** Using too many tokens

**Solutions:**
1. Switch to `minimal` profile
2. Disable unused tools
3. Reduce `MAX_REASONING_ROUNDS`
4. Reduce `MAX_PINGPONG_ROUNDS`
5. Use custom profile with only needed tools

---

## See Also

- [Tool Profiles](TOOL_PROFILES.md) - Detailed profile descriptions
- [API Keys](API_KEYS.md) - Getting and managing API keys
- [Tools Reference](TOOLS_REFERENCE.md) - Complete tool schemas
- [Installation](INSTALLATION.md) - Installation guide
- [Quickstart](QUICKSTART.md) - 5-minute setup

---

**Need help?** Open an issue at https://github.com/byPawel/tachibot-mcp/issues
