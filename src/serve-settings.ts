/** The settings `gidx serve` reads from the environment, so a deploy needs no file and no flag. */
import type { Command, Option } from "commander";
import { GroveIndexError } from "./errors.ts";
import { FULL_IMAGE, missingMedia } from "./text-image.ts";

/** Flags of the command line itself, and of a client. */
const NOT_SETTINGS = new Set(["--help", "--json", "--server-key-env", "--server", "--version"]);
const REPEATABLE = new Set([
  "--allow-root",
  "--blob-credential",
  "--convert-with",
  "--copy-credential",
  "--backup-credential",
  "--peer",
]);

/** Where a hosted service's key is read when no `--*-key-env` names a variable. */
const KEYS = {
  embedderKeyEnv: "GROVEINDEX_EMBEDDER_KEY",
  spaceKeyEnv: "GROVEINDEX_SPACE_KEY",
  textKeyEnv: "GROVEINDEX_TEXT_KEY",
  rerankerKeyEnv: "GROVEINDEX_RERANKER_KEY",
} as const;

/** The same for the settings of `serve` alone. */
const SERVE_KEYS = { nextEmbedderKeyEnv: "GROVEINDEX_NEXT_EMBEDDER_KEY" } as const;

export { FULL_IMAGE };

/** Each setting's variable: `GROVEINDEX_` and its flag's name. */
export function settings(serve: Command): { variable: string; option: Option; command: Command }[] {
  return [serve, serve.parent!].flatMap((command) =>
    command.options
      .filter((option) => !NOT_SETTINGS.has(option.long!))
      .map((option) => ({
        variable: `GROVEINDEX_${(option.negate ? option.name().replace(/^no-/, "") : option.name()).toUpperCase().replaceAll("-", "_")}`,
        option,
        command,
      })),
  );
}

function parsed(option: Option, variable: string, value: string): unknown {
  if (option.isBoolean() || option.negate) {
    if (value === "true" || value === "false") return value === "true";
    throw new GroveIndexError("invalid_input", `${variable} must be true or false.`);
  }
  if (REPEATABLE.has(option.long!)) return value.split(",");
  return option.parseArg ? option.parseArg(value, undefined) : value;
}

/** Fills in each setting the command line leaves out. A variable set to nothing is not set. */
export function readSettings(serve: Command, env: NodeJS.ProcessEnv = process.env): void {
  const root = serve.parent!;
  for (const { variable, option, command } of settings(serve)) {
    const value = env[variable];
    const name = option.attributeName();
    if (value && command.getOptionValueSource(name) !== "cli")
      command.setOptionValueWithSource(name, parsed(option, variable, value), "env");
  }
  for (const [command, keys] of [
    [root, KEYS],
    [serve, SERVE_KEYS],
  ] as const)
    for (const [name, variable] of Object.entries(keys))
      if (env[variable] && command.getOptionValue(name) === undefined)
        command.setOptionValueWithSource(name, variable, "env");
  if (env.GROVEINDEX_VARIANT === "text") {
    if (
      serve.getOptionValue("nextEmbedder") === "siglip2" ||
      (root.getOptionValue("embedder") === "siglip2" &&
        root.getOptionValueSource("embedder") !== "default")
    )
      throw missingMedia();
    if (root.getOptionValue("embedder") === "siglip2" && root.getOptionValue("space") !== undefined)
      throw new GroveIndexError(
        "invalid_input",
        "The text image cannot combine Bekko with GROVEINDEX_SPACE. Set GROVEINDEX_EMBEDDER to a hosted embedder or run the full image.",
      );
    if (
      root.getOptionValue("embedder") === "siglip2" &&
      serve.getOptionValue("nextEmbedder") === undefined &&
      root.getOptionValueSource("reranker") === "default"
    )
      root.setOptionValueWithSource("reranker", "bundled", "default");
  }
  if (env.GROVEINDEX_VARIANT === "slim") {
    refuseLocalModels(root);
    if (serve.getOptionValue("nextEmbedder") === "siglip2")
      throw noLocalModels("GROVEINDEX_NEXT_EMBEDDER");
  }
}

/** The slim image holds none of the default models, so nothing it lacks is chosen for the operator. */
function refuseLocalModels(root: Command): void {
  if (root.getOptionValue("embedder") !== "siglip2") return;
  if (root.getOptionValueSource("embedder") === "default") {
    const variables = ["GROVEINDEX_EMBEDDER", "GROVEINDEX_EMBEDDER_KEY"];
    throw new GroveIndexError("invalid_input", "This image has no default embedder.", {
      hint: `Set ${variables[0]} to a hosted <route>/<vendor>/<model> and ${variables[1]} to its key, or run ${FULL_IMAGE}, which has local models.`,
      details: { variables, image: FULL_IMAGE },
    });
  }
  throw noLocalModels("GROVEINDEX_EMBEDDER");
}

const noLocalModels = (variable: string) =>
  new GroveIndexError("model_missing", "This image has no local models.", {
    hint: `Run ${FULL_IMAGE}, or set ${variable} to a hosted <route>/<vendor>/<model>.`,
    details: { image: FULL_IMAGE },
  });
