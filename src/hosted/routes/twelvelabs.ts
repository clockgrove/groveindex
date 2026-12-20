import { GroveIndexError } from "../../errors.ts";
import type { RouteFactory } from "../route.ts";

export const twelvelabs: RouteFactory = () => {
  throw new GroveIndexError("invalid_input", "route not implemented");
};
