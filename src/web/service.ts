/**
 * Page capture by a service the caller names, through GroveConvert's `PageCapture`. A page's address
 * leaves the machine, so each service used is recorded under `<stateDir>/web/services`.
 */
import { bareMediaType } from "../media-type.ts";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConvertError } from "@clockgrove/groveconvert";
import { contextDevCapture, type PageCapture } from "@clockgrove/groveconvert/capture";
import type { CaptureService } from "../contract/conversion.ts";
import { readOptions } from "../deadline.ts";
import { GroveIndexError } from "../errors.ts";
import type { Retention } from "../hosted/route.ts";
import { sha256Hex } from "../source.ts";
import type { Capture } from "./capture.ts";

/** The services `gidx index --capture-with` can name. */
const SERVICES: Record<string, () => PageCapture> = {
  "context-dev": () => contextDevCapture({ keyEnv: "CONTEXT_API_KEY" }),
};

export function namedService(id: string): PageCapture {
  const make = Object.hasOwn(SERVICES, id) ? SERVICES[id] : undefined;
  if (make === undefined) {
    throw new GroveIndexError("invalid_input", `Unknown capture service "${id}".`, {
      hint: `Choose one of: ${Object.keys(SERVICES).join(", ")}.`,
    });
  }
  return make();
}

/** A service that states no terms is taken to keep what it is sent under its own. */
const termsOf = (s: PageCapture): Retention | undefined =>
  s.leavesMachine ? (s.retention ?? "provider-terms") : s.retention;

/** Refuses a service whose own retention terms the caller has not accepted. */
export function checkTerms(service: PageCapture, accepted: Retention | undefined): void {
  if (termsOf(service) !== "provider-terms" || accepted === "provider-terms") return;
  throw new GroveIndexError(
    "invalid_input",
    `${service.id} is sent page addresses under its own retention terms; give retention: "provider-terms"`,
    {
      hint: 'retention: "provider-terms"',
      details: { option: "retention", service: service.id },
    },
  );
}

export function isHtml(mediaType: string): boolean {
  const type = bareMediaType(mediaType);
  return type === "text/html" || type === "application/xhtml+xml";
}

/** The service as a `Capture`. A page that did not come throws the service's `ConvertError`. */
export function serviceCapture(service: PageCapture): Capture {
  return {
    id: service.id,
    async capture(url, { viewport }) {
      const { signal } = readOptions();
      const page = await service.capture(url, {
        picture: "page",
        viewport,
        ...(signal && { signal }),
      });
      if (!isHtml(page.hints.mediaType)) {
        throw new ConvertError("page_failed", `${page.hints.mediaType} is not a web page`, {
          service: service.id,
          reason: "unsupported_content",
        });
      }
      return {
        finalUrl: page.url,
        status: 200,
        headers: {},
        html: Buffer.from(page.bytes).toString("utf8"),
        title: page.title ?? "",
        ...(page.picture && { fullPage: page.picture }),
      };
    },
  };
}

/** The error that stops a run because the service failed, and not the page. */
export function serviceFailure(service: PageCapture, url: string, e: ConvertError): Error {
  const { reason, retryAfterS } = e.details;
  const code =
    e.code === "credential_missing" || reason === "credential_rejected"
      ? "credential_missing"
      : reason === "over_quota"
        ? "rate_limited"
        : e.code === "invalid_input"
          ? "invalid_input"
          : "remote_failed";
  const fix = {
    credential_missing: "Set the service's key variable to a valid key, then index again.",
    rate_limited: "Wait, or raise the service's quota, then index again.",
    invalid_input: "Correct the option in details.",
    remote_failed: "Index again later.",
  }[code];
  return new GroveIndexError(code, `The capture service ${service.id} failed: ${e.message}`, {
    hint: `${fix} The index is unchanged, and the pages captured so far are kept for that run.`,
    details: {
      ...e.details,
      service: service.id,
      url,
      ...(typeof retryAfterS === "number" && { retryAfterMs: retryAfterS * 1000 }),
    },
    cause: e,
  });
}

const servicesDir = (stateDir: string): string => join(stateDir, "web", "services");

export async function recordService(stateDir: string, service: PageCapture): Promise<void> {
  const retention = termsOf(service);
  const used: CaptureService = {
    id: service.id,
    leavesMachine: service.leavesMachine,
    ...(retention !== undefined && { retention }),
  };
  await mkdir(servicesDir(stateDir), { recursive: true });
  await writeFile(
    join(servicesDir(stateDir), `${sha256Hex(service.id)}.json`),
    JSON.stringify(used),
  );
}

/** The services that captured pages with this state directory. */
export async function recordedServices(stateDir: string): Promise<CaptureService[]> {
  const dir = servicesDir(stateDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return Promise.all(
    names.sort().map(async (n) => JSON.parse(await readFile(join(dir, n), "utf8"))),
  );
}
