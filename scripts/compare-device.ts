import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadClap } from "../src/clap.ts";
import type { Embedder } from "../src/embedder.ts";
import { defaultModelsDir } from "../src/paths.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import { loadSiglip2 } from "../src/siglip2.ts";
import { chosenSpeech, loadSpeech } from "../src/speech.ts";
import { loadReranker, loadTextModel } from "../src/text-model.ts";
import { readSlots } from "../bench/bars.ts";
import type { Hit } from "../bench/documents/metrics.ts";
import { prepare, run } from "../bench/documents/run.ts";
import { runMediaBench } from "../bench/media/bench.ts";
import { buildMediaFixture, fixtureFrame } from "../bench/media/fixture.ts";

const tolerance = 1e-4;
interface Snapshot {
  rankings: Hit[][];
  vectors: Map<string, Float32Array[]>;
}

export function compare(cpu: Snapshot, candidate: Snapshot) {
  assert.deepEqual(candidate.rankings, cpu.rankings, "rankings differ");
  assert.equal(candidate.vectors.size, cpu.vectors.size, "different embedding inputs");
  let maxDelta = 0;
  let count = 0;
  for (const [key, expected] of cpu.vectors) {
    const actual = candidate.vectors.get(key);
    assert(actual && actual.length === expected.length, `different vector count for ${key}`);
    for (const [i, vector] of expected.entries()) {
      const other = actual[i];
      assert(
        other && other.length === vector.length && vector.length > 0,
        `bad dimension for ${key}`,
      );
      for (const [j, value] of vector.entries()) {
        const delta = Math.abs(value - other[j]!);
        if (!(delta <= tolerance))
          throw new Error(`${key}[${i}][${j}] differs by ${delta}, limit ${tolerance}`);
        maxDelta = Math.max(delta, maxDelta);
      }
      count++;
    }
  }
  return { rankings: cpu.rankings.length, vectors: count, maxDelta, tolerance };
}

function recording(model: Embedder, vectors: Snapshot["vectors"]): Embedder {
  // Parallel indexing can change completion order. Pair by model, operation and exact input.
  function record<T extends string | Uint8Array>(
    operation: string,
    embed: (inputs: T[]) => Promise<Float32Array[]>,
  ) {
    return async (inputs: T[]) => {
      const output = await embed.call(model, inputs);
      assert.equal(output.length, inputs.length);
      for (const [i, input] of inputs.entries()) {
        const key = `${model.id}/${operation}/${createHash("sha256").update(input).digest("hex")}`;
        const rows = vectors.get(key) ?? [];
        rows.push(output[i]!.slice());
        vectors.set(key, rows);
      }
      return output;
    };
  }
  return {
    ...model,
    embedTexts: record("text", model.embedTexts),
    ...(model.embedQueries && { embedQueries: record("query", model.embedQueries) }),
    ...(model.embedImages && { embedImages: record("image", model.embedImages) }),
    ...(model.embedAudio && { embedAudio: record("audio", model.embedAudio) }),
  };
}

async function snapshot(device: "auto" | "cpu", models: string, scripted: boolean) {
  process.env.GIDX_DEVICE = device;
  const root = await mkdtemp(join(tmpdir(), "groveindex-device-"));
  const dir = join(root, "media");
  const rankings: Hit[][] = [];
  const vectors: Snapshot["vectors"] = new Map();
  const onRanking = (hits: Hit[]) => rankings.push(hits.map(({ id, anchor }) => ({ id, anchor })));
  let standIn: string | undefined;
  try {
    const embedder = recording(
      scripted ? new ScriptedEmbedder() : await loadSiglip2(models),
      vectors,
    );
    const audio = recording(
      scripted ? new ScriptedAudioEmbedder() : await loadClap(models),
      vectors,
    );
    const transcriber = scripted
      ? new ScriptedTranscriber({ segmentS: 2 })
      : await loadSpeech(await chosenSpeech(models), models);
    const built = await buildMediaFixture(dir);
    standIn = built.standInDir;
    const { sync } = await runMediaBench({
      dir,
      manifest: built.manifest,
      ffmpeg: built.ffmpeg,
      env: { PATH: root },
      embedder,
      audio,
      transcriber,
      encodeFrame: scripted ? undefined : fixtureFrame,
      slots: await readSlots(),
      onRanking,
    });
    assert.equal(sync.written, built.manifest.clips.length, "incomplete media index");
    assert(sync.embeddedImages && sync.embeddedAudio, "missing media embeddings");
    const mediaVectors = vectors.size;
    const folder = join(root, "documents");
    const prepared = await prepare(folder, true);
    await run(root, folder, prepared, {
      embedder,
      spaces: scripted ? [audio] : [audio, recording(await loadTextModel(models), vectors)],
      reranker: scripted ? undefined : await loadReranker(models),
      onRanking,
    });
    assert(vectors.size > mediaVectors, "missing document embeddings");
    console.log(
      JSON.stringify({
        device,
        providers: scripted
          ? "scripted"
          : await (await import("../src/device.ts")).readProviders(models),
      }),
    );
    return { rankings, vectors };
  } finally {
    await rm(root, { force: true, recursive: true });
    if (standIn) await rm(standIn, { force: true, recursive: true });
  }
}

if (import.meta.main) {
  const {
    values: { models, scripted },
  } = parseArgs({
    options: {
      models: { type: "string", default: defaultModelsDir() },
      scripted: { type: "boolean", default: false },
    },
  });
  const cpu = await snapshot("cpu", models, scripted);
  const candidate = await snapshot(scripted ? "cpu" : "auto", models, scripted);
  console.log(JSON.stringify(compare(cpu, candidate)));
}
