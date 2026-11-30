// Local configuration: ~/.foxcrew/config.json (service address and project folders) and
// ~/.foxcrew/.env (the project keys). FOXCREW_HOME moves the whole folder (used by tests).
// Started by the FoxCrew plugin (plugin/, T-091), the hook needs neither file: the key is
// the plugin option, a person's key (pluginSetup below).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { KEY_VAR, PLUGIN_KEY, PLUGIN_PREFIX } from "./values.ts";

export type ProjectConfig = {
  /** Absolute path of the project folder, as Claude Code reports it in `cwd`. */
  dir: string;
  /** Name of the variable in ~/.foxcrew/.env that holds this folder's project key. */
  keyVar: string;
};

export type Config = {
  url: string;
  projects: ProjectConfig[];
};

export function foxcrewHome(env: NodeJS.ProcessEnv): string {
  return env.FOXCREW_HOME ? resolve(env.FOXCREW_HOME) : join(homedir(), ".foxcrew");
}

export class HookError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const VAR_NAME = /^[A-Z_][A-Z0-9_]*$/;

export function loadConfig(home: string): Config {
  let raw: string;
  try {
    raw = readFileSync(join(home, "config.json"), "utf8");
  } catch {
    throw new HookError("config_missing");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HookError("config_invalid_json");
  }
  if (!isObject(parsed) || typeof parsed.url !== "string" || !Array.isArray(parsed.projects)) {
    throw new HookError("config_invalid");
  }
  const url = serviceUrl(parsed.url);
  const projects: ProjectConfig[] = [];
  for (const p of parsed.projects) {
    if (!isObject(p) || typeof p.dir !== "string" || typeof p.keyVar !== "string" || !KEY_VAR.test(p.keyVar)) {
      throw new HookError("config_invalid_project");
    }
    projects.push({ dir: trimSep(resolve(p.dir)), keyVar: p.keyVar });
  }
  return { url, projects };
}

/** The service address: https, or http to this computer only. */
function serviceUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HookError("config_invalid_url");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new HookError("config_insecure_url");
  }
  return url.toString().replace(/\/$/, "");
}

export type PluginSetup = { config: Config; keys: Record<string, string>; keyVar: string };

/**
 * The plugin's launcher (plugin/hooks/foxcrew.sh) sets FOXCREW_PLUGIN=1 and FOXCREW_URL. The key
 * is the plugin option «key», a person's key that opens their projects; Claude Code passes it
 * to hooks as CLAUDE_PLUGIN_OPTION_KEY. The plugin is installed once for the person and works
 * in every folder; the service finds the project by the session name. Only sessions that
 * call a FoxCrew tool are sent (run.ts). Null when the hook was not started by the plugin.
 */
export function pluginSetup(env: NodeJS.ProcessEnv): PluginSetup | null {
  if (env.FOXCREW_PLUGIN !== "1") return null;
  const key = (env.CLAUDE_PLUGIN_OPTION_KEY ?? "").trim();
  if (!PLUGIN_KEY.test(key)) throw new HookError("plugin_no_key");
  const url = serviceUrl(env.FOXCREW_URL ?? "");
  // Another key (another person or workspace) gets another queue: rows are sent only with
  // the key they were collected under.
  const keyVar = PLUGIN_PREFIX + createHash("sha256").update(key).digest("hex").slice(0, 16).toUpperCase();
  return { config: { url, projects: [{ dir: sep, keyVar }] }, keys: { [keyVar]: key }, keyVar };
}

/** Reads KEY=VALUE lines; blank lines and # comments are skipped. */
export function loadEnvFile(home: string): Record<string, string> {
  let raw: string;
  try {
    raw = readFileSync(join(home, ".env"), "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const name = t.slice(0, eq).trim();
    let value = t.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (VAR_NAME.test(name)) out[name] = value;
  }
  return out;
}

/** The configured project that contains `dir`, the most specific one if folders nest. */
export function projectFor(config: Config, dir: string): ProjectConfig | undefined {
  const d = trimSep(resolve(dir));
  return config.projects
    .filter((p) => d === p.dir || d.startsWith(p.dir + sep))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
}

function trimSep(p: string): string {
  return p.length > 1 && p.endsWith(sep) ? p.slice(0, -1) : p;
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
