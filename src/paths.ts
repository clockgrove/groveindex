/** Where GroveIndex keeps its state and its models on this machine. */
import { homedir } from "node:os";
import { join } from "node:path";

function userCacheDir(env: NodeJS.ProcessEnv): string {
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "groveindex");
  if (process.platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "groveindex");
  return join(homedir(), ".cache", "groveindex");
}

/** GroveIndex's state directory: GIDX_STATE, else the user cache folder's `groveindex`. */
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.GIDX_STATE ? env.GIDX_STATE : userCacheDir(env);
}

/** The models folder, where `gidx setup` installs the baseline: GIDX_MODELS, else `<state>/models`. */
export function defaultModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GIDX_MODELS) return env.GIDX_MODELS;
  return join(defaultStateDir(env), "models");
}
