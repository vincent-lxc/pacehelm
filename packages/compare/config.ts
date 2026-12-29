import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { SAFE_MODEL_ID_RE } from "../ag-ui/events.ts";
import { isBlockedCliEnvKey, validateUpstreamAgUiUrl } from "./security.ts";

const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ENV_KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const SafeEnvKeySchema = z
  .string()
  .regex(ENV_KEY_NAME_RE, "Invalid environment variable name.")
  .refine((key) => !isBlockedCliEnvKey(key), "Blocked environment variable name.");

const SafeModelListSchema = z
  .array(z.string().regex(SAFE_MODEL_ID_RE, "Invalid model identifier."))
  .max(100);

const AcpProviderConfigSchema = z
  .object({
    type: z.literal("acp"),
    id: z.string().regex(PROVIDER_ID_RE, "Invalid provider id."),
    label: z.string().min(1).max(120),
    command: z.string().min(1).max(512),
    args: z.array(z.string().max(512)).max(64).optional(),
    envKeys: z.array(SafeEnvKeySchema).max(32).optional(),
    defaultModel: z.string().regex(SAFE_MODEL_ID_RE, "Invalid default model identifier.").optional(),
    models: SafeModelListSchema.optional(),
  })
  .strict();

const CliProviderConfigSchema = z
  .object({
    type: z.literal("cli"),
    id: z.string().regex(PROVIDER_ID_RE, "Invalid provider id."),
    label: z.string().min(1).max(120),
    command: z.string().min(1).max(512),
    argsTemplate: z.array(z.string().max(512)).max(64),
    promptMode: z.enum(["arg", "stdin"]).optional(),
    readOnlyMode: z.enum(["enforced", "best-effort", "unrestricted"]),
    allowNonReadOnly: z.boolean().optional(),
    modelFlag: z.string().min(1).max(64).optional(),
    envKeys: z.array(SafeEnvKeySchema).max(32).optional(),
    defaultModel: z.string().regex(SAFE_MODEL_ID_RE, "Invalid default model identifier.").optional(),
    models: SafeModelListSchema.optional(),
  })
  .strict();

const OpenAiCompatibleProviderConfigSchema = z
  .object({
    type: z.literal("openai-compatible"),
    id: z.string().regex(PROVIDER_ID_RE, "Invalid provider id."),
    label: z.string().min(1).max(120),
    baseUrl: z
      .string()
      .min(1)
      .max(1024)
      .refine((raw) => {
        try {
          validateUpstreamAgUiUrl(raw);
          return true;
        } catch {
          return false;
        }
      }, "Invalid baseUrl (must be http/https without embedded credentials)."),
    apiKeyEnv: SafeEnvKeySchema.optional(),
    discoverModels: z.boolean().optional(),
    defaultModel: z.string().regex(SAFE_MODEL_ID_RE, "Invalid default model identifier.").optional(),
    models: SafeModelListSchema.optional(),
  })
  .strict();

export const CompareConfigProviderSchema = z.discriminatedUnion("type", [
  AcpProviderConfigSchema,
  CliProviderConfigSchema,
  OpenAiCompatibleProviderConfigSchema,
]);
export type CompareConfigProvider = z.infer<typeof CompareConfigProviderSchema>;

export const CompareConfigSchema = z
  .object({
    providers: z.array(CompareConfigProviderSchema).max(64),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < cfg.providers.length; i += 1) {
      const id = cfg.providers[i].id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["providers", i, "id"],
          message: `Duplicate provider id "${id}" in compare config.`,
        });
      }
      seen.add(id);
    }
  });
export type CompareConfig = z.infer<typeof CompareConfigSchema>;

/** Resolves the host-owned compare.json path without falling back to os.homedir() for synthetic env objects. */
export function resolveCompareConfigPath(options?: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string | null {
  if (options?.configPath?.trim()) {
    return path.resolve(options.configPath.trim());
  }
  const env = options?.env ?? process.env;
  const fromEnv = env.PACEHELM_COMPARE_CONFIG?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData) return path.join(appData, "pacehelm", "compare.json");
    const userProfile = env.USERPROFILE?.trim();
    if (userProfile) return path.join(userProfile, "AppData", "Roaming", "pacehelm", "compare.json");
    return null;
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig) return path.join(xdgConfig, "pacehelm", "compare.json");
  const home = env.HOME?.trim();
  if (home) return path.join(home, ".config", "pacehelm", "compare.json");
  return null;
}

/**
 * Loads and strictly validates host-side compare.json configuration.
 * Returns null when no config file exists at the default path.
 */
export function loadCompareConfig(options?: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): CompareConfig | null {
  const resolved = resolveCompareConfigPath(options);
  if (!resolved) return null;

  const explicit = Boolean(options?.configPath?.trim() || (options?.env ?? process.env).PACEHELM_COMPARE_CONFIG?.trim());
  if (!fs.existsSync(resolved)) {
    if (explicit) {
      throw new Error("Configured compare config file does not exist.");
    }
    return null;
  }

  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error("Compare config path must point to a regular file.");
  }
  if (stat.size > MAX_CONFIG_FILE_BYTES) {
    throw new Error(`Compare config file exceeded ${MAX_CONFIG_FILE_BYTES} byte limit.`);
  }

  const rawText = fs.readFileSync(resolved, "utf8");
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    throw new Error("Compare config file contains invalid JSON.");
  }

  const parsed = CompareConfigSchema.safeParse(rawJson);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const detail = firstIssue ? `${firstIssue.path.join(".")}: ${firstIssue.message}` : "schema validation failed";
    throw new Error(`Invalid compare config (${detail}).`);
  }
  return parsed.data;
}
