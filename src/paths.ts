/** Where GroveIndex keeps its state and its models on this machine. */
import { homedir } from "node:os";
import { join } from "node:path";

function userCacheDir(env: NodeJS.ProcessEnv): string {
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "groveindex");
  if (process.platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "groveindex");
  return join(homedir(), ".cache", "groveindex");
}

/** GroveIndex's state directory: GROVEINDEX_STATE, else the user cache folder's `groveindex`. */
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.GROVEINDEX_STATE ? env.GROVEINDEX_STATE : userCacheDir(env);
}

/** The models folder, where `gidx setup` installs the baseline: GROVEINDEX_MODELS, else `<state>/models`. */
export function defaultModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GROVEINDEX_MODELS) return env.GROVEINDEX_MODELS;
  return join(defaultStateDir(env), "models");
}
