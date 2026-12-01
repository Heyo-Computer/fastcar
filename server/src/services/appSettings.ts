import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  REASONING_EFFORTS,
  SUBAGENT_PROVIDERS,
  type AppSettingsRequest,
  type ConductorProvider,
  type AppSettingsResponse,
  type ReasoningEffort,
} from "@fastcar/shared";
import type { Config } from "../config.js";

const SETTINGS_FILE = "settings.json";

interface StoredAppSettings {
  conductorReasoningEffort?: ReasoningEffort;
  conductorModel?: ConductorModelChoice;
}

export interface ConductorModelChoice {
  provider: ConductorProvider;
  slug: string;
}

/** Same shape the agent builder accepts: provider/vendor/model, no whitespace. */
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

function parseModelChoice(value: unknown): ConductorModelChoice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { provider, slug } = value as Record<string, unknown>;
  if (typeof provider !== "string" || !(SUBAGENT_PROVIDERS as readonly string[]).includes(provider)) return undefined;
  if (typeof slug !== "string" || !SLUG_RE.test(slug.trim())) return undefined;
  return { provider: provider as ConductorProvider, slug: slug.trim() };
}

/** Emits "changed" (no payload) after every successful update. */
export const appSettingsEvents = new EventEmitter();

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

/**
 * Runtime-editable app settings (the ⚙ modal). Same shape as the SMTP store:
 * one JSON file under the data dir, env vars supply the defaults. Nothing in
 * here is secret. It holds the conductor's model and reasoning effort; the file is
 * re-read on every access so it can be edited by hand while the server runs.
 */
export class AppSettings {
  constructor(private readonly cfg: Config) {}

  private get file(): string {
    return path.join(this.cfg.dataDir, SETTINGS_FILE);
  }

  private loadStored(): StoredAppSettings {
    if (!fs.existsSync(this.file)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as StoredAppSettings;
      return {
        conductorReasoningEffort: isReasoningEffort(raw.conductorReasoningEffort)
          ? raw.conductorReasoningEffort
          : undefined,
        conductorModel: parseModelChoice(raw.conductorModel),
      };
    } catch (err) {
      console.error("failed to parse settings.json, using defaults:", err);
      return {};
    }
  }

  private saveStored(s: StoredAppSettings): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(s, null, 2));
  }

  conductorReasoningEffort(): ReasoningEffort {
    return this.loadStored().conductorReasoningEffort ?? this.cfg.conductorReasoningEffort;
  }

  /** The conductor's live provider/slug: the stored override, else env. */
  conductorModel(): ConductorModelChoice {
    return (
      this.loadStored().conductorModel ?? {
        provider: this.cfg.conductorProvider,
        slug: this.cfg.conductorModel,
      }
    );
  }

  get(): AppSettingsResponse {
    const stored = this.loadStored();
    const model = this.conductorModel();
    return {
      server: {
        publicUrl: this.cfg.publicUrl,
        publicUrlFromEnv: this.cfg.publicUrlFromEnv,
      },
      conductor: {
        model: `${model.provider}/${model.slug}`,
        provider: model.provider,
        slug: model.slug,
        modelOverridden: stored.conductorModel !== undefined,
        defaultProvider: this.cfg.conductorProvider,
        defaultSlug: this.cfg.conductorModel,
        reasoningEffort: stored.conductorReasoningEffort ?? this.cfg.conductorReasoningEffort,
        defaultReasoningEffort: this.cfg.conductorReasoningEffort,
      },
    };
  }

  /** Validates and persists; throws on a bad value. Emits "changed" on success. */
  update(req: AppSettingsRequest): AppSettingsResponse {
    const next = this.loadStored();
    const effort = req.conductor?.reasoningEffort;
    if (effort !== undefined) {
      if (!isReasoningEffort(effort)) {
        throw new Error(`reasoningEffort must be one of ${REASONING_EFFORTS.join(", ")}`);
      }
      next.conductorReasoningEffort = effort;
    }
    const model = req.conductor?.model;
    if (model === null) {
      delete next.conductorModel;
    } else if (model !== undefined) {
      const parsed = parseModelChoice(model);
      if (!parsed) {
        throw new Error(
          `conductor model needs a provider (${SUBAGENT_PROVIDERS.join(", ")}) and a slug like vendor/model`,
        );
      }
      next.conductorModel = parsed;
    }
    this.saveStored(next);
    appSettingsEvents.emit("changed");
    return this.get();
  }
}
