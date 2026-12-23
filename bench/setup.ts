/**
 * `node bench/setup.ts --models dir [--clap htsat-unfused] [--speech id]`. Installs the pinned models a
 * bench runs on, each file checked against the hash GroveIndex records: SigLIP2, and the CLAP and
 * speech models named.
 */
import { parseArgs } from "node:util";
import { installSpeechModel, pinnedDownload, setupModel, speechModelIds } from "../src/index.ts";
import { CLAP_VARIANTS, type ClapVariant } from "./media/clap.ts";

const { values } = parseArgs({
  options: {
    models: { type: "string" },
    clap: { type: "string" },
    speech: { type: "string" },
  },
});
if (!values.models) throw new Error("Give --models, the folder to install into.");
if (values.clap !== undefined && !Object.hasOwn(CLAP_VARIANTS, values.clap))
  throw new Error(`--clap must be one of ${Object.keys(CLAP_VARIANTS).join(", ")}.`);
const speech = speechModelIds.find((id) => id === values.speech);
if (values.speech !== undefined && !speech)
  throw new Error(`--speech must be one of ${speechModelIds.join(", ")}.`);

const modelsDir = values.models;
const download = pinnedDownload(modelsDir);
const { dir } = await setupModel({ modelsDir, download });
console.log(`Installed ${dir}`);
if (values.clap) {
  const manifest = CLAP_VARIANTS[values.clap as ClapVariant];
  console.log(`Installed ${(await setupModel({ modelsDir, download, manifest })).dir}`);
}
if (speech) {
  await installSpeechModel({ modelsDir, model: speech });
  console.log(`Installed ${speech}`);
}
