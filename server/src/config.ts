import path from "node:path";
import fs from "node:fs";
import "./env.js";
import {
  MAXCODING_BACKENDS,
  REASONING_EFFORTS,
  SUBAGENT_PROVIDERS,
  type MaxcodingBackend,
  type ReasoningEffort,
  type SubagentProvider,
} from "@fastcar/shared";

/**
 * Default conductor model: a fast, tool-capable model on OpenRouter. The
 * conductor plans and delegates rather than writing code itself, so latency
 * matters more than raw capability. Change it in Settings → Models.
 */
export const DEFAULT_CONDUCTOR_MODEL = "google/gemini-3.8-flash";

export interface Config {
  port: number;
  databaseUrl: string;
  mock: boolean;
  mockPort: number;
  workdir: string;
  dataDir: string;
  sessionDir: string;
  reposDir: string;
  /** Where installed MCP servers are cloned and built. App-owned state, like dataDir. */
  mcpDir: string;
  gitName: string | undefined;
  gitEmail: string | undefined;
  maxcodingModel: string;
  minimodelModel: string;
  transcribeModel: string;
  tavilyApiKey: string | undefined;
  openrouterBaseUrl: string;
  /**
   * Default provider the subagents run on when the runtime settings file has
   * not pinned one. "openrouter" (the Pi built-in) or "omlx" (a self-hosted
   * OpenAI-compatible endpoint).
   */
  subagentProvider: SubagentProvider;
  /** OMLX (OpenAI-compatible) base URL; default http://localhost:8080/v1. */
  omlxBaseUrl: string;
  /**
   * Boot-time default provider/model for the conductor (the builtin agent and
   * one-shot prompt threads). The settings UI overrides both at runtime; these
   * are what "reset to default" restores. CONDUCTOR_PROVIDER / CONDUCTOR_MODEL.
   */
  conductorProvider: SubagentProvider;
  conductorModel: string;
  /**
   * Default backend for the maxcoding worker (MAXCODING_BACKEND). Defaults to
   * claude-code when ANTHROPIC_API_KEY is set, else pi.
   */
  maxcodingBackend: MaxcodingBackend;
  /** Claude model the claude-code backend runs (CLAUDE_CODE_MODEL). */
  claudeCodeModel: string;
  /** Base URL of the local mock OpenAI-compatible server (FASTCAR_MOCK=1 only). */
  mockBaseUrl: string;
  /** Boot-time conductor reasoning effort; the settings UI overrides it at runtime. */
  conductorReasoningEffort: ReasoningEffort;
  /** Token identifying an admin caller (Feature 2/3 restrictions). Blank = no auth. */
  adminToken: string | undefined;
  /** Whose identity new threads/artifacts are owned by when no caller is identified. */
  defaultOwner: string | null;
  /**
   * Origin (scheme + host, no trailing slash) at which this server is reachable
   * from the outside — used to build the public artifact URLs handed to agents
   * and the UI. Defaults to http://localhost:<port>.
   */
  publicUrl: string;
  /**
   * False when publicUrl is the localhost fallback because FASTCAR_PUBLIC_URL
   * was not set. The fallback is right for local development and wrong
   * everywhere else — every artifact link and the OAuth redirect for remote
   * MCP servers then point at a machine nobody else can reach — so this is
   * surfaced at boot, in the UI and in the agent's tool results.
   */
  publicUrlFromEnv: boolean;
  /**
   * signal-cli settings, present only when SIGNAL_ACCOUNT is set. Absent means
   * Signal is off: no signal-cli process, and the signal_* tools are unavailable.
   */
  /**
   * How long a scheduled run may take before the schedule stops waiting and
   * records it as overrunning (SCHEDULE_RUN_TIMEOUT_MS, default 90 min). An
   * implement → CI → deploy run takes far longer than a morning brief.
   */
  scheduleRunTimeoutMs?: number;
  /**
   * Who notify_owner messages over Signal (NOTIFY_SIGNAL_RECIPIENT): a phone
   * number, uuid or group id. Only meaningful when Signal is configured.
   */
  notifySignalRecipient?: string;
  signal?: {
    /** The account (E.164 number) signal-cli acts as. */
    account: string;
    /** signal-cli executable (SIGNAL_CLI_PATH); default `signal-cli` on PATH. */
    cliPath: string;
    /** signal-cli's --data-dir: the account's keys. Must persist, like dataDir. */
    dataDir: string;
  };
}

/**
 * A var that is present but blank (`FOO=` — how every optional key ships in
 * .env.example) means "not set". `??` would accept the empty string and hand it
 * on as an API key, model slug, or path.
 */
function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function reasoningEffortEnv(name: string, fallback: ReasoningEffort): ReasoningEffort {
  const raw = env(name);
  if (!raw) return fallback;
  const value = raw.toLowerCase() as ReasoningEffort;
  if (!REASONING_EFFORTS.includes(value)) {
    throw new Error(`${name} must be one of ${REASONING_EFFORTS.join(", ")} (got "${raw}")`);
  }
  return value;
}

function subagentProviderEnv(name: string, fallback: SubagentProvider): SubagentProvider {
  const raw = env(name);
  if (!raw) return fallback;
  const value = raw.toLowerCase() as SubagentProvider;
  if (!SUBAGENT_PROVIDERS.includes(value)) {
    throw new Error(`${name} must be one of ${SUBAGENT_PROVIDERS.join(", ")} (got "${raw}")`);
  }
  return value;
}

function maxcodingBackendEnv(): MaxcodingBackend {
  const raw = env("MAXCODING_BACKEND")?.toLowerCase();
  if (!raw) return env("ANTHROPIC_API_KEY") ? "claude-code" : "pi";
  if (!(MAXCODING_BACKENDS as readonly string[]).includes(raw)) {
    throw new Error(`MAXCODING_BACKEND must be one of ${MAXCODING_BACKENDS.join(", ")} (got "${raw}")`);
  }
  return raw as MaxcodingBackend;
}

/** Names people reach for instead of FASTCAR_PUBLIC_URL. */
const PUBLIC_URL_LOOKALIKES = ["PUBLIC_URL", "BASE_URL", "APP_URL", "FASTCAR_BASE_URL", "FASTCAR_URL", "SITE_URL"];

/**
 * Say loudly when the public URL is the localhost fallback. Not an error — it
 * is exactly right for local development — but in a deployment it silently
 * produces links nobody else can open, which is how this went unnoticed.
 * A lookalike variable is called out by name, since "I set the base URL" is
 * the usual way this happens.
 */
function warnAboutPublicUrl(port: number): void {
  if (env("FASTCAR_PUBLIC_URL")) return;
  const lookalike = PUBLIC_URL_LOOKALIKES.find((n) => env(n));
  const lines = [
    `FASTCAR_PUBLIC_URL is not set, so fastcar is using http://localhost:${port} as its public address.`,
    "Artifact links, prompt-thread trigger URLs and the OAuth redirect for remote MCP servers",
    "will all point at localhost — fine on your own machine, broken for anyone else.",
  ];
  if (lookalike) {
    lines.push(
      `${lookalike}=${env(lookalike)} is set, but fastcar reads FASTCAR_PUBLIC_URL — rename it.`,
    );
  } else {
    lines.push("Set it to the origin your browser uses, e.g. FASTCAR_PUBLIC_URL=https://fastcar.example.com");
  }
  console.warn(`\n⚠  ${lines.join("\n   ")}\n`);
}

function signalConfig(dataDir: string): Config["signal"] {
  const account = env("SIGNAL_ACCOUNT");
  if (!account) return undefined;
  if (!/^\+[1-9]\d{5,14}$/.test(account)) {
    throw new Error(`SIGNAL_ACCOUNT must be a phone number in international format, e.g. +15551234567 (got "${account}")`);
  }
  return {
    account,
    cliPath: env("SIGNAL_CLI_PATH") ?? "signal-cli",
    dataDir: path.resolve(env("SIGNAL_DATA_DIR") ?? path.join(dataDir, "signal")),
  };
}

export function loadConfig(): Config {
  const mock = env("FASTCAR_MOCK") === "1";
  const mockPort = Number(env("FASTCAR_MOCK_PORT") ?? 3210);

  const databaseUrl = env("DATABASE_URL");
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  if (!mock) {
    const missing = ["OPENROUTER_API_KEY"].filter((k) => !env(k));
    if (missing.length) {
      throw new Error(
        `Missing required env vars: ${missing.join(", ")} (set FASTCAR_MOCK=1 to run without keys)`,
      );
    }
  } else {
    // The Pi provider layer resolves "$VAR" references at request time; give the
    // mock run harmless values so auth resolution never fails.
    if (!env("OPENROUTER_API_KEY")) process.env.OPENROUTER_API_KEY = "mock-key";
  }

  const dataDir = path.resolve(env("FASTCAR_DATA_DIR") ?? "./.fastcar");
  const workdir = path.resolve(env("FASTCAR_WORKDIR") ?? process.cwd());
  const sessionDir = path.join(dataDir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });

  const port = Number(env("PORT") ?? 3000);
  warnAboutPublicUrl(port);
  return {
    port,
    databaseUrl,
    mock,
    mockPort,
    workdir,
    dataDir,
    sessionDir,
    reposDir: path.resolve(env("FASTCAR_REPOS_DIR") ?? path.join(workdir, "repos")),
    mcpDir: path.resolve(env("FASTCAR_MCP_DIR") ?? path.join(dataDir, "mcp")),
    gitName: env("FASTCAR_GIT_NAME"),
    gitEmail: env("FASTCAR_GIT_EMAIL"),
    maxcodingModel: env("MAXCODING_MODEL") ?? "z-ai/glm-5.3",
    minimodelModel: env("MINIMODEL_MODEL") ?? "google/gemini-2.5-flash-lite",
    transcribeModel: env("TRANSCRIBE_MODEL") ?? "openai/whisper-large-v3",
    tavilyApiKey: env("TAVILY_API_KEY"),
    openrouterBaseUrl: mock
      ? `http://127.0.0.1:${mockPort}/api/v1`
      : "https://openrouter.ai/api/v1",
    subagentProvider: subagentProviderEnv("SUBAGENT_PROVIDER", "openrouter"),
    omlxBaseUrl: env("OMLX_BASE_URL") ?? "http://localhost:8080/v1",
    conductorProvider: subagentProviderEnv("CONDUCTOR_PROVIDER", "openrouter"),
    conductorModel: env("CONDUCTOR_MODEL") ?? DEFAULT_CONDUCTOR_MODEL,
    maxcodingBackend: maxcodingBackendEnv(),
    claudeCodeModel: env("CLAUDE_CODE_MODEL") ?? "claude-opus-5-5",
    mockBaseUrl: `http://127.0.0.1:${mockPort}/v1`,
    conductorReasoningEffort: reasoningEffortEnv("CONDUCTOR_REASONING_EFFORT", "medium"),
    adminToken: env("FASTCAR_ADMIN_TOKEN"),
    defaultOwner: env("FASTCAR_DEFAULT_OWNER") ?? null,
    publicUrl: (env("FASTCAR_PUBLIC_URL") ?? `http://localhost:${port}`).replace(/\/+$/, ""),
    publicUrlFromEnv: Boolean(env("FASTCAR_PUBLIC_URL")),
    signal: signalConfig(dataDir),
    notifySignalRecipient: env("NOTIFY_SIGNAL_RECIPIENT"),
    scheduleRunTimeoutMs: Number(env("SCHEDULE_RUN_TIMEOUT_MS") ?? 90 * 60_000),
  };
}
