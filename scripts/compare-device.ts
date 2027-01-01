import { withOnnx } from "../src/onnx.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { AudioSamples, Transcriber } from "@clockgrove/groveconvert/media";
import { loadClap } from "../src/clap.ts";
import { modelSession, readProviders } from "../src/device.ts";
import { sha256Hex } from "../src/source.ts";
import { rerankerOf } from "../src/rerank.ts";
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
        const key = `${model.id}/${operation}/${sha256Hex(input)}`;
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

// ONNX IR 8, opset 13, Identity(x: float[?]) -> y: float[?]. Fixture features
// pass through native sessions without downloading any model weights.
function offlineModels(dir: string) {
  const ort = createRequire(import.meta.resolve("@huggingface/transformers"))("onnxruntime-node");
  const identity = Buffer.from(
    "08083a330a100a017812017922084964656e746974791201675a0d0a017812080a06080112020a00620d0a017912080a06080112020a004202100d",
    "hex",
  );
  const releases: (() => Promise<void>)[] = [];
  function graph(key: "siglip2" | "clap" | "text" | "whisper" | "reranker") {
    const session = modelSession(dir, key, async (provider) => {
      const model = await ort.InferenceSession.create(identity, {
        executionProviders: [provider],
        intraOpNumThreads: 1,
      });
      releases.push(() => model.release());
      return model;
    });
    return (input: Float32Array) =>
      session.run(async (model): Promise<Float32Array> => {
        const { y } = await model.run({ x: new ort.Tensor("float32", input, [input.length]) });
        return y.data;
      });
  }
  function encoder(key: "siglip2" | "clap" | "text", features: Embedder): Embedder {
    const infer = graph(key);
    const encode = async (rows: Promise<Float32Array[]>) => Promise.all((await rows).map(infer));
    return {
      ...features,
      id: `offline-${key}`,
      embedTexts: (texts) => encode(features.embedTexts(texts)),
      ...(features.embedImages && {
        embedImages: (images) => encode(features.embedImages!(images)),
      }),
      ...(features.embedAudio && { embedAudio: (clips) => encode(features.embedAudio!(clips)) }),
    };
  }
  const speech = graph("whisper");
  const transcriber = new ScriptedTranscriber({ segmentS: 2 });
  const scores = graph("reranker");
  const reranker = rerankerOf(async (query, texts) =>
    Array.from(
      await scores(
        Float32Array.from(
          texts,
          (text) => query.split(/\s+/).filter((word) => text.includes(word)).length,
        ),
      ),
    ),
  );
  return {
    image: encoder("siglip2", new ScriptedEmbedder()),
    audio: encoder("clap", new ScriptedAudioEmbedder()),
    text: encoder("text", new ScriptedEmbedder(384, { inputs: ["text"] })),
    transcriber: {
      id: transcriber.id,
      revision: transcriber.revision,
      paid: false,
      leavesMachine: false,
      async transcribe(audio) {
        const pieces: AudioSamples[] = [];
        for await (const piece of "samples" in audio ? [audio] : audio)
          pieces.push({ ...piece, samples: await speech(piece.samples) });
        return transcriber.transcribe(pieces);
      },
    } satisfies Transcriber,
    reranker,
    release: () => Promise.all(releases.map((release) => release())),
  };
}

async function snapshot(device: "auto" | "cpu", models: string, scripted: boolean) {
  process.env.GROVEINDEX_DEVICE = device;
  const root = await mkdtemp(join(tmpdir(), "groveindex-device-"));
  const dir = join(root, "media");
  const rankings: Hit[][] = [];
  const vectors: Snapshot["vectors"] = new Map();
  const onRanking = (hits: Hit[]) => rankings.push(hits.map(({ id, anchor }) => ({ id, anchor })));
  const offline = scripted ? await withOnnx(async () => offlineModels(root)) : undefined;
  let standIn: string | undefined;
  try {
    const embedder = recording(offline?.image ?? (await loadSiglip2(models)), vectors);
    const audio = recording(offline?.audio ?? (await loadClap(models)), vectors);
    const transcriber =
      offline?.transcriber ?? (await loadSpeech(await chosenSpeech(models), models));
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
      spaces: [audio, recording(offline?.text ?? (await loadTextModel(models)), vectors)],
      reranker: offline?.reranker ?? (await loadReranker(models)),
      onRanking,
    });
    assert(vectors.size > mediaVectors, "missing document embeddings");
    console.log(
      JSON.stringify({
        device,
        providers: await readProviders(scripted ? root : models),
      }),
    );
    return { rankings, vectors };
  } finally {
    await offline?.release();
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
