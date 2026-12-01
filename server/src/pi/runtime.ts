import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import type {
  AgentModelProvider,
  ModelsResponse,
  ReasoningEffort,
  SubagentProvider,
} from "@fastcar/shared";
import type { Config } from "../config.js";

export interface FastcarModels {
  runtime: ModelRuntime;
  conductor: Model<any>;
  maxcoding: Model<any>;
  minimodel: Model<any>;
}

/** Provider id the Pi runtime uses for each subagent provider. */
export const SUBAGENT_PROVIDER_IDS: Record<SubagentProvider, string> = {
  openrouter: "openrouter",
  omlx: "omlx",
};

/**
 * The conductor's user-facing effort setting expressed as a Pi thinking level,
 * which Pi turns into the provider's reasoning parameter (OpenRouter's
 * `reasoning.effort`) for reasoning-capable models.
 */
export function conductorEffortToThinkingLevel(effort: ReasoningEffort): ThinkingLevel {
  switch (effort) {
    case "instant":
      return "low";
    case "high":
      return "high";
    default:
      return "medium";
  }
}

/**
 * One shared ModelRuntime for the whole app: the conductor and every subagent
 * session route through it. OpenRouter is a Pi built-in (reads
 * OPENROUTER_API_KEY); OMLX is registered explicitly. Auth/model state lives under the
 * app's own data dir so we never touch ~/.pi.
 */
export async function buildModels(cfg: Config): Promise<FastcarModels> {
  const runtime = await ModelRuntime.create({
    authPath: path.join(cfg.dataDir, "pi-auth.json"),
    modelsPath: path.join(cfg.dataDir, "pi-models.json"),
    allowModelNetwork: false,
  });

  // In mock mode, shadow the built-in OpenRouter provider with one pointed at
  // the local mock server so subagents need no real key either.
  if (cfg.mock) {
    registerMockOpenRouter(runtime, cfg);
  }

  // Register the OMLX provider (OpenAI-compatible, self-hosted) with the
  // boot-time base URL. The base URL can be changed at runtime via the
  // subagent settings; resolveSubagentModel re-registers it on demand so the
  // live setting always wins. Auth is resolved from OMLX_API_KEY at request
  // time via the "$VAR" reference, mirroring OPENROUTER_API_KEY. In mock
  // mode the provider is pointed at the local mock server so subagent runs
  // need no real OMLX endpoint either.
  registerOmlxProvider(runtime, cfg, cfg.mock ? cfg.mockBaseUrl : cfg.omlxBaseUrl);

  // Boot-time default only: the live conductor model comes from AppSettings and
  // is re-resolved per session via resolveAgentModel / resolveConductorModel.
  const conductor = resolveConductorModel(runtime, cfg, {
    provider: cfg.conductorProvider,
    slug: cfg.conductorModel,
  });

  const maxcoding = getOrRegisterOpenRouterModel(runtime, cfg, cfg.maxcodingModel);
  const minimodel = getOrRegisterOpenRouterModel(runtime, cfg, cfg.minimodelModel);

  return { runtime, conductor, maxcoding, minimodel };
}

/**
 * Resolve an OpenRouter model by slug. Pi ships a static OpenRouter catalog;
 * user-specified slugs (MAXCODING_MODEL) may not be in it, so fall back to
 * registering the slug on a thin overlay provider with sane defaults.
 */
export function getOrRegisterOpenRouterModel(
  runtime: ModelRuntime,
  cfg: Config,
  slug: string,
  opts: { reasoning?: boolean } = {},
): Model<any> {
  const providerId = cfg.mock ? "openrouter-mock" : "openrouter";
  const existing = runtime.getModel(providerId, slug);
  if (existing) return existing;
  const reasoning = opts.reasoning ?? false;
  const overlay = runtime.getModel("openrouter-extra", slug);
  if (overlay && Boolean(overlay.reasoning) === reasoning) return overlay;

  runtime.registerProvider("openrouter-extra", {
    name: "OpenRouter",
    baseUrl: cfg.openrouterBaseUrl,
    apiKey: "$OPENROUTER_API_KEY",
    api: "openai-completions",
    authHeader: true,
    models: [
      ...collectExtraModels(runtime).filter((m) => m.id !== slug),
      {
        id: slug,
        name: slug,
        // Agent sessions (the conductor included) send a thinking level, so
        // their overlays are flagged reasoning-capable; OpenRouter drops the
        // parameter for models that do not support it. Subagents run with
        // thinking off and keep the conservative default.
        reasoning,
        input: ["text"],
        contextWindow: 200000,
        maxTokens: 32000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: { thinkingFormat: "openrouter" },
      },
    ],
  });
  const model = runtime.getModel("openrouter-extra", slug);
  if (!model) throw new Error(`failed to register OpenRouter model ${slug}`);
  return model;
}

/** registerProvider replaces the provider config, so re-collect prior extras. */
function collectExtraModels(runtime: ModelRuntime) {
  const provider = runtime.getProvider("openrouter-extra");
  if (!provider) return [];
  return runtime.getModels("openrouter-extra").map((m: Model<any>) => ({
    id: m.id,
    name: m.name,
    reasoning: m.reasoning,
    input: m.input as ("text" | "image")[],
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    cost: m.cost,
    compat: m.compat,
  }));
}

function registerMockOpenRouter(runtime: ModelRuntime, cfg: Config): void {
  const ids = [...new Set([cfg.conductorModel, cfg.maxcodingModel, cfg.minimodelModel])];
  const models = ids.map((id) => ({
    id,
    name: id,
    // The conductor sends a thinking level; mirror the real overlay so the
    // mock sees OpenRouter's reasoning.effort on the wire.
    reasoning: id === cfg.conductorModel,
    compat: { thinkingFormat: "openrouter" as const },
    input: ["text"] as ("text" | "image")[],
    contextWindow: 128000,
    maxTokens: 16384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }));
  runtime.registerProvider("openrouter-mock", {
    name: "OpenRouter (mock)",
    baseUrl: cfg.openrouterBaseUrl,
    apiKey: "$OPENROUTER_API_KEY",
    api: "openai-completions",
    authHeader: true,
    models,
  });
}

/**
 * Register (or replace) the OMLX provider with the given base URL. OMLX is an
 * OpenAI-compatible endpoint, so it uses the same completions API and bearer
 * auth as OpenRouter; the model catalog is thin overlays registered on demand
 * by resolveSubagentModel.
 */
export function registerOmlxProvider(runtime: ModelRuntime, cfg: Config, baseUrl: string): void {
  const providerId = cfg.mock ? "omlx-mock" : SUBAGENT_PROVIDER_IDS.omlx;
  runtime.registerProvider(providerId, {
    name: "OMLX",
    baseUrl,
    apiKey: "$OMLX_API_KEY",
    api: "openai-completions",
    authHeader: true,
    models: collectProviderModels(runtime, providerId),
  });
}

/** Collect a provider's existing model defs so re-registering keeps them. */
function collectProviderModels(runtime: ModelRuntime, providerId: string) {
  const provider = runtime.getProvider(providerId);
  if (!provider) return [];
  return runtime.getModels(providerId).map((m: Model<any>) => ({
    id: m.id,
    name: m.name,
    reasoning: m.reasoning,
    input: m.input as ("text" | "image")[],
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    cost: m.cost,
    compat: m.compat,
  }));
}

/**
 * Resolve the Pi model for a subagent run, honouring the live settings:
 * - provider picks the OpenRouter vs OMLX provider;
 * - the per-kind model slug overrides the env default (null = env default);
 * - unknown slugs are registered as thin overlays with sane defaults, exactly
 *   like the env-slug path in getOrRegisterOpenRouterModel.
 *
 * Falls back to the boot-time models[kind] when settings are absent.
 */
export function resolveSubagentModel(
  runtime: ModelRuntime,
  cfg: Config,
  kind: "maxcoding" | "minimodel",
  opts: {
    provider: SubagentProvider;
    omlxBaseUrl: string;
    model: string | null;
  },
): Model<any> {
  const envDefault = kind === "maxcoding" ? cfg.maxcodingModel : cfg.minimodelModel;
  const slug = opts.model ?? envDefault;

  if (opts.provider === "omlx") {
    return resolveOmlxModel(runtime, cfg, slug, opts.omlxBaseUrl);
  }

  // openrouter: same thin-overlay path the env config already uses.
  return getOrRegisterOpenRouterModel(runtime, cfg, slug);
}

/**
 * Resolve an OMLX model by slug, honouring a base URL that may have changed
 * since buildModels ran. Shared by the subagent settings path and per-agent
 * model resolution so there is one implementation of the overlay dance.
 */
export function resolveOmlxModel(
  runtime: ModelRuntime,
  cfg: Config,
  slug: string,
  configuredBaseUrl: string,
): Model<any> {
  const providerId = cfg.mock ? "omlx-mock" : SUBAGENT_PROVIDER_IDS.omlx;
  // In mock mode, ignore the configured base URL and point at the local mock
  // server (mirroring openrouter-mock) so keyless dev/test runs work.
  const baseUrl = cfg.mock ? cfg.mockBaseUrl : configuredBaseUrl;
  // Re-register to be sure the live setting is in effect. Re-registering
  // replaces the config but preserves the model list via collectProviderModels.
  if (runtime.getProvider(providerId)?.baseUrl !== baseUrl) {
    registerOmlxProvider(runtime, cfg, baseUrl);
  }
  const existing = runtime.getModel(providerId, slug);
  if (existing) return existing;
  runtime.registerProvider(providerId, {
    name: "OMLX",
    baseUrl,
    apiKey: "$OMLX_API_KEY",
    api: "openai-completions",
    authHeader: true,
    models: [
      ...collectProviderModels(runtime, providerId),
      {
        id: slug,
        name: slug,
        reasoning: false,
        input: ["text"],
        contextWindow: 200000,
        maxTokens: 32000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  const model = runtime.getModel(providerId, slug);
  if (!model) throw new Error(`failed to register OMLX model ${slug}`);
  return model;
}


// ---------------------------------------------------------------------------
// Per-agent model resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the Pi model for a user-created agent.
 *
 * This is resolveSubagentModel with the kind-specific env fallback lifted out,
 * so both callers share one path: unknown slugs land on a thin overlay
 * provider with sane defaults, exactly as the env-configured slugs already do.
 */
export function resolveAgentModel(
  runtime: ModelRuntime,
  cfg: Config,
  agent: { modelProvider: AgentModelProvider; modelSlug: string },
): Model<any> {
  switch (agent.modelProvider) {
    case "omlx":
      return resolveOmlxModel(runtime, cfg, agent.modelSlug, cfg.omlxBaseUrl);
    case "openrouter":
    default:
      return getOrRegisterOpenRouterModel(runtime, cfg, agent.modelSlug, { reasoning: true });
  }
}

/**
 * Resolve the conductor's model (builtin agent + one-shot prompt threads) from
 * a provider/slug pair — the live AppSettings value or the env default.
 */
export function resolveConductorModel(
  runtime: ModelRuntime,
  cfg: Config,
  choice: { provider: SubagentProvider; slug: string },
): Model<any> {
  return resolveAgentModel(runtime, cfg, { modelProvider: choice.provider, modelSlug: choice.slug });
}

/**
 * What the agent builder may choose from.
 *
 * `reasoningCapable` matters: Pi only emits reasoning_effort for models flagged
 * reasoning-capable, and unknown OpenRouter/OMLX slugs are registered as
 * overlays with `reasoning: false` — so a per-agent effort on one of those is
 * silently ignored. The UI greys the control out rather than pretending.
 */
export function listAgentModels(runtime: ModelRuntime, cfg: Config): ModelsResponse {
  const orProviderId = cfg.mock ? "openrouter-mock" : "openrouter";
  const seen = new Set<string>();
  const openrouter = [
    ...runtime.getModels(orProviderId),
    ...runtime.getModels("openrouter-extra"),
  ]
    .filter((m: Model<any>) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
    .map((m: Model<any>) => ({
      provider: "openrouter" as const,
      slug: m.id,
      label: m.name,
      reasoningCapable: Boolean(m.reasoning),
      contextWindow: m.contextWindow,
    }));

  const omlxProviderId = cfg.mock ? "omlx-mock" : SUBAGENT_PROVIDER_IDS.omlx;
  const omlx = runtime.getModels(omlxProviderId).map((m: Model<any>) => ({
    provider: "omlx" as const,
    slug: m.id,
    label: m.name,
    reasoningCapable: Boolean(m.reasoning),
    contextWindow: m.contextWindow,
  }));

  return {
    providers: [
      {
        id: "openrouter",
        label: "OpenRouter",
        allowsArbitrarySlug: true,
        configured: cfg.mock || Boolean(process.env.OPENROUTER_API_KEY),
        models: openrouter,
      },
      {
        id: "omlx",
        label: "OMLX (self-hosted)",
        allowsArbitrarySlug: true,
        configured: cfg.mock || Boolean(process.env.OMLX_API_KEY),
        models: omlx,
      },
    ],
  };
}
