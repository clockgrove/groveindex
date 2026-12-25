/** The one percentile of the container bench's reports. */
import { percentile as nearestRank } from "../metrics.ts";

/** The nearest-rank percentile, `p` of 100, or `NaN` of no values. */
export const percentile = (values: number[], p: number): number =>
  values.length ? nearestRank(values, p / 100) : Number.NaN;
