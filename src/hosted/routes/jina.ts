import { GroveIndexError } from "../../errors.ts";
import type { RouteFactory } from "../route.ts";

export const jina: RouteFactory = () => {
  throw new GroveIndexError("invalid_input", "route not implemented");
};
