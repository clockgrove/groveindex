import { type ChildProcess, fork } from "node:child_process";
import { extname } from "node:path";
import { ConvertError, type DocumentWithAssets, type Hints } from "@clockgrove/groveconvert";

export type OcrInput = {
  converter: string | undefined;
  bytes: Uint8Array;
  name: string;
  hints: Hints | undefined;
};
export type OcrReply =
  { result: DocumentWithAssets } | { error: Pick<ConvertError, "code" | "message" | "details"> };

// Native Tesseract writes directly to stderr even in quiet mode. Give it its own
// descriptors and keep one process between files so it can reuse GroveConvert's workers.
let idle: { child: ChildProcess; timer: NodeJS.Timeout } | undefined;

function take() {
  if (idle) {
    const { child, timer } = idle;
    idle = undefined;
    clearTimeout(timer);
    if (child.connected) {
      child.ref();
      child.channel?.ref();
      return child;
    }
  }
  return fork(new URL("./ocr-worker" + extname(import.meta.filename), import.meta.url), [], {
    execArgv: [],
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
}

export async function convertOcr(input: OcrInput): Promise<DocumentWithAssets> {
  const child = take();
  const reply = await new Promise<OcrReply>((resolve, reject) => {
    function cleanup() {
      child.off("message", done).off("error", failed).off("exit", exited);
    }
    function failed(error: Error) {
      cleanup();
      child.kill();
      reject(error);
    }
    function exited() {
      failed(new Error("OCR process stopped before conversion finished"));
    }
    function done(value: OcrReply) {
      cleanup();
      resolve(value);
    }
    child.once("message", done).once("error", failed).once("exit", exited);
    child.send(input, (error) => {
      if (error) failed(error);
    });
  });
  if (idle) child.disconnect();
  else {
    child.unref();
    child.channel?.unref();
    idle = {
      child,
      timer: setTimeout(() => {
        idle = undefined;
        if (child.connected) child.disconnect();
      }, 5000).unref(),
    };
  }
  if ("error" in reply) {
    const { code, message, details } = reply.error;
    throw new ConvertError(code, message, details);
  }
  return reply.result;
}
