import { load, save } from "./storage.ts";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Engine } from "./types.ts";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type EffortInput = Effort | "ultracode";

export interface ModelDefault {
  model: string | null;
  effort: Effort | null;
  ultracode: boolean;
}

export type ModelDefaults = Record<Engine, ModelDefault>;

export const CODEX_MODEL_NOTE =
  "Codex Cloud may ignore CLI model and effort config. Confirm the model in the web UI.";

export function validateModel(model: string): string {
  if (typeof model !== "string" || model.trim().length === 0) {
    throw new Error("model must be a non-empty string.");
  }
  if (/[\u0000-\u001f\u007f]/.test(model)) {
    throw new Error("model must not contain control characters.");
  }
  return model.trim();
}

export class ModelDefaultsStore {
  readonly filePath: string;

  constructor(stateFile: string) {
    this.filePath = path.join(
      path.dirname(stateFile),
      path.basename(stateFile) === "state.json"
        ? "model-defaults.json"
        : path.basename(stateFile) + ".model-defaults.json",
    );
  }

  get(): ModelDefaults {
    const setting = z.object({
      model: z.string().nullable(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).nullable(),
      ultracode: z.boolean().optional().default(false),
    });
    const schema = z.object({
      claude: setting, codex: setting,
      grok: setting.optional().default({ model: null, effort: null, ultracode: false }),
      opencode: setting.optional().default({ model: null, effort: null, ultracode: false }),
      pi: setting.optional().default({ model: null, effort: null, ultracode: false }),
      omp: setting.optional().default({ model: null, effort: null, ultracode: false }),
    });
    return load(this.filePath, data => schema.parse(data), {
      claude: { model: null, effort: null, ultracode: false },
      codex: { model: null, effort: null, ultracode: false },
      grok: { model: null, effort: null, ultracode: false },
      opencode: { model: null, effort: null, ultracode: false },
      pi: { model: null, effort: null, ultracode: false },
      omp: { model: null, effort: null, ultracode: false },
    });
  }

  set(engine: Engine, model: string, effort?: Effort, ultracode?: boolean): ModelDefaults {
    const defaults = this.get();
    defaults[engine] = {
      model: validateModel(model),
      effort: effort ?? defaults[engine].effort,
      ultracode: ultracode ?? defaults[engine].ultracode,
    };
    save(this.filePath, defaults);
    return defaults;
  }
}

export function knownModels(engine: Engine): string[] {
  if (engine === "claude") {
    return ["claude-opus-4-6", "default", "best", "fable", "opus", "sonnet", "haiku", "opus[1m]", "sonnet[1m]", "opusplan"];
  }
  if (engine === "grok" || engine === "opencode" || engine === "pi" || engine === "omp") {
    return [];
  }
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const cache = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8")) as {
      models?: { slug?: string; visibility?: string }[];
    };
    return (cache.models ?? [])
      .filter((m) => typeof m.slug === "string" && m.visibility === "list")
      .map((m) => m.slug as string);
  } catch {
    return [];
  }
}
