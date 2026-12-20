import { GroveIndexError } from "../../errors.ts";
import type { RouteFactory } from "../route.ts";

const notImplemented: RouteFactory = () => {
  throw new GroveIndexError("invalid_input", "route not implemented");
};

export const gateway = notImplemented;
export const openrouter = notImplemented;
export const openai = notImplemented;
export const google = notImplemented;
export const mistral = notImplemented;
export const bedrock = notImplemented;
