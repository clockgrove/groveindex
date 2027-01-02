import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { digestFile } from "./download.ts";
import { receive, size } from "./resume.ts";
import { GroveIndexError } from "./errors.ts";

export interface CudaPackage {
  url: string;
  bytes: number;
  sha256: string;
  prefix?: string;
  files: { name: string; bytes: number; sha256: string }[];
}

export const cudaPackages: CudaPackage[] = [
  {
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.gpu.linux/1.31.1/microsoft.ml.onnxruntime.gpu.linux.1.31.1.nupkg",
    bytes: 244926281,
    sha256: "cfb5315b87f812d8d91194075eb4aab3cbfd97a932f2b56c9bfa41e36087c4a2",
    prefix: "runtimes/linux-x64/native/",
    files: [
      {
        name: "libonnxruntime_providers_cuda.so",
        bytes: 284011000,
        sha256: "4aef328b5256ed7479ef268d5a2a157bbd64f691bdf78759a2b365f4348dd5d2",
      },
      {
        name: "libonnxruntime_providers_shared.so",
        bytes: 14632,
        sha256: "c6a12593396095f5670160e284c35d1700b7708cf3037b7042e2a5200ccae772",
      },
    ],
  },
  {
    url: "https://files.pythonhosted.org/packages/42/4c/88be5ab23a60197dce6c4af7098be80fde0bbd146186d4908e50cc5823ab/nvidia_cublas-13.4.3.11-py3-none-manylinux_2_27_x86_64.whl",
    bytes: 404880902,
    sha256: "56682374ec2a1c386b20308a834ebb346c438db29db143e6e75b70b1b0009eea",
    prefix: "nvidia/cu13/lib/",
    files: [
      {
        name: "libcublas.so.13",
        bytes: 54198912,
        sha256: "c8d378bf44c738938dc8a6878f3eb382fbe14f1c0d9e7ed91049b29ccd93f9ce",
      },
      {
        name: "libcublasLt.so.13",
        bytes: 508274568,
        sha256: "feefd59a62efab458bc2217900bd946b3e369f41c82494590f041ad689b22581",
      },
    ],
  },
  {
    url: "https://files.pythonhosted.org/packages/70/c6/8f8c5e893d183082ea78f973aebc7ebc845ee219d68bddac73b0f62490fe/nvidia_cuda_runtime-13.2.86-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
    bytes: 2323576,
    sha256: "3498247680dfddce31bad102af7e3e26fc795342a3cac64722bb0fa95e7f60f0",
    prefix: "nvidia/cu13/lib/",
    files: [
      {
        name: "libcudart.so.13",
        bytes: 773920,
        sha256: "862020da24ec4db58470c8dfad08e8753b417c459c115326edf15e9f574c92e3",
      },
    ],
  },
  {
    url: "https://files.pythonhosted.org/packages/ba/87/2019ee052c035e2e7d41bfd2c9eee424972b547113d6f2583d5ffb52dd95/nvidia_curand-10.4.5.76-py3-none-manylinux_2_27_x86_64.whl",
    bytes: 77289393,
    sha256: "7a1dc0a6779b2a2f16822b420f36b2c6b1e67efb9f498af913cd21a8acfda16b",
    prefix: "nvidia/cu13/lib/",
    files: [
      {
        name: "libcurand.so.10",
        bytes: 104917960,
        sha256: "4958c0baf7b6384e92ae5e0df4edd35ce106d3ebe7b4498354ee0933439de1c3",
      },
    ],
  },
];

export const cudnnPackage: CudaPackage = {
  url: "https://files.pythonhosted.org/packages/b7/93/026d80a7faa58a6df3e2fbefb68f8951362d62d91ef9a7f2cea3d586612f/nvidia_cudnn_cu13-9.29.0.40-py3-none-manylinux_2_27_x86_64.whl",
  bytes: 498414755,
  sha256: "281e8733cf5fa4b43c062d39b4286a053567ac21f786de87a7c1794bd5e92c82",
  files: [
    {
      name: "libcudnn.so.9",
      bytes: 137432,
      sha256: "9423309c400bd97408beaf3917547ad2cc6c45b3475bb933d570399e30b74221",
    },
    {
      name: "libcudnn_engines_precompiled.so.9",
      bytes: 262171489,
      sha256: "509c578b346fe801ea8b2acca8c4f6007dd34da0f8aa587f60ac71db309c4850",
    },
    {
      name: "libcudnn_engines_runtime_compiled.so.9",
      bytes: 41981033,
      sha256: "18d4fdfcafb9ec343282981579fd61788dbe9e4ae795ece52d2f6aebbe7991f4",
    },
    {
      name: "libcudnn_engines_tensor_ir.so.9",
      bytes: 178279129,
      sha256: "318594f8904b6fbc3adf75978eca361156e7b3d0b35012dff998c6c1870b78f1",
    },
    {
      name: "libcudnn_graph.so.9",
      bytes: 149127897,
      sha256: "113802864f73c4e6c3399fe10ed54f573e64084506759d612e3add29ee7d2d4b",
    },
    {
      name: "libcudnn_heuristic.so.9",
      bytes: 98573041,
      sha256: "26014be39e9003a2ef506c979bd49b4a64f918b087b2c0b9277aacd1e6e4fa4c",
    },
    {
      name: "libcudnn_ops.so.9",
      bytes: 35663697,
      sha256: "2eb1c374805c5d1b8c0675a92ef1e1e7a20efd2e12ed5361a976c8cbed326dba",
    },
  ],
};

// Open.custom reads the end record, central directory and just the requested members.
export async function extractCuda(
  pkg: CudaPackage,
  targets: Map<string, string>,
  progress: (message: string) => void,
  cache: string,
  retry = true,
) {
  await mkdir(cache, { recursive: true });
  const whole = join(cache, "whole.part");
  let verified = false;
  let reused = false;
  async function* range(start: number, length?: number) {
    const end = length === undefined ? pkg.bytes : Math.min(start + length, pkg.bytes);
    const part = join(cache, `${start}-${end}.part`);
    if (!verified) {
      const full = (await size(whole)) > 0;
      const transfer = await receive(pkg.url, full ? whole : part, {
        interval: {
          start: full ? 0 : start,
          end: full ? pkg.bytes : end,
          total: pkg.bytes,
          whole,
        },
      });
      reused ||= transfer.resumed;
      if (transfer.path === whole) {
        if ((await digestFile(whole)) !== pkg.sha256)
          throw new GroveIndexError("hash_mismatch", `Wrong SHA-256 for ${pkg.url}`);
        verified = true;
      }
    }
    yield* verified ? createReadStream(whole, { start, end: end - 1 }) : createReadStream(part);
  }

  try {
    await extract(pkg, targets, progress, range);
  } catch (error) {
    // Only a damaged ZIP or a failed pin warrants throwing away downloaded bytes.
    const { ZipFileError } = await import("unzipper-esm");
    const mismatch = error instanceof GroveIndexError && error.code === "hash_mismatch";
    // unzipper wraps Z_DATA_ERROR in ZipFileError but passes through Z_BUF_ERROR on truncation.
    const truncated = error instanceof Error && "code" in error && error.code === "Z_BUF_ERROR";
    if (!mismatch && !truncated && !(error instanceof ZipFileError)) throw error;
    await rm(cache, { recursive: true, force: true });
    if (!reused || !retry) throw error;
    for (const file of pkg.files) {
      const path = targets.get(file.name);
      if (path) await rm(path, { force: true });
    }
    await extractCuda(pkg, targets, progress, cache, false);
  }
}

async function extract(
  pkg: CudaPackage,
  targets: Map<string, string>,
  progress: (message: string) => void,
  range: (start: number, length?: number) => AsyncIterable<Buffer>,
) {
  const { Open, ZipFileError } = await import("unzipper-esm");
  const controller = new AbortController();
  const { signal } = controller;
  // The ZIP reader pipes source streams internally. Propagate failures even before an entry opens.
  const failure = Promise.withResolvers<never>();
  try {
    const directory = await Promise.race([
      failure.promise,
      Open.custom({
        size: async () => pkg.bytes,
        stream: (start, length) =>
          Readable.from(range(start, length), { objectMode: false }).on("error", (error) => {
            failure.reject(error);
            controller.abort(error);
          }),
      }),
    ]);
    for (const file of pkg.files) {
      const path = targets.get(file.name);
      if (!path) continue;
      progress(`Downloading ${file.name} (${file.bytes} bytes) from ${new URL(pkg.url).hostname}`);
      const entry = directory.files.find((f) =>
        pkg.prefix === undefined
          ? f.path.endsWith("/" + file.name)
          : f.path === pkg.prefix + file.name,
      );
      if (!entry || entry.uncompressedSize !== file.bytes)
        throw new ZipFileError("INVALID_MEMBER", `Missing or wrong size: ${file.name}`);
      const hash = createHash("sha256");
      let bytes = 0;
      const verify = new Transform({
        transform(chunk, _encoding, done) {
          bytes += chunk.length;
          if (bytes > file.bytes)
            return done(new ZipFileError("INVALID_MEMBER", `Oversized ${file.name}`));
          hash.update(chunk);
          done(null, chunk);
        },
      });
      await Promise.race([
        failure.promise,
        pipeline(entry.stream(), verify, createWriteStream(path, { flags: "wx" }), { signal }),
      ]);
      if (bytes !== file.bytes || hash.digest("hex") !== file.sha256)
        throw new GroveIndexError("hash_mismatch", `Wrong SHA-256 for ${file.name}`);
    }
  } finally {
    controller.abort();
  }
}
