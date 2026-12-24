import type { Retention } from "../hosted/route.ts";
import type { Price } from "./sync.ts";

/** Conversion work a sync would run, forecast without converting. */
export interface ConversionForecast {
  /** Files that would be converted: no conversion of them by their converter's current revision is kept. */
  files: number;
  /** Their pages, as each converter counts or estimates them. */
  pages: number;
  /** Conversions a hosted converter would run, by converter; it runs only when named. */
  hosted: { converter: string; files: number; pages: number; price: Price }[];
  /** The ids of the documents that would be converted. */
  ids: string[];
}

/** Pages a sync would have a service capture, counted without asking it. */
export interface CaptureForecast {
  /** The service's id. */
  service: string;
  pages: number;
  /** What the service charges for them. */
  price: Price;
  /** The ids of the documents that would be captured. */
  ids: string[];
}

/** A service that captured web pages. */
export interface CaptureService {
  id: string;
  /** True when it was sent the pages' addresses. */
  leavesMachine: boolean;
  /** The terms under which it keeps what it is sent. */
  retention?: Retention;
}

/** A converter that would improve results but cannot run here, and the command that installs what it needs. */
export interface MissingConverter {
  converter: string;
  peer: string;
  version: string;
  install: string;
  reason?: string;
}

/** A warning or failure one file's conversion reported. */
export interface ConversionWarning {
  id: string;
  code: string;
  message: string;
  converter?: string;
  /** Structured facts about the warning, e.g. the baseline piece a fix needs. */
  details?: Record<string, unknown>;
}

/** A conversion made by an older revision of its converter. */
export interface StaleConversion {
  id: string;
  converter: string;
  revision: string;
  current: string;
  reason: "converter_revised";
  message: string;
}

/** What a source's conversions report. */
export interface ConversionStatus {
  /** The converters that can run here. */
  converters: string[];
  missing: MissingConverter[];
  warnings: ConversionWarning[];
  stale: StaleConversion[];
  /** The retention terms each hosted converter that converted documents worked under: "provider-terms" if any of its conversions did. Absent when none ran. */
  retention?: { converter: string; retention: Retention }[];
}
