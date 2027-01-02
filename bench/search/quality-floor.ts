/** A subset can lose one question's contribution. Picture scores are published to three places. */
export function subsetFloor(value: number, count: number, rounded = false) {
  if (count === 0) return value;
  const loss = rounded ? Math.ceil(1000 / count) / 1000 : 1 / count;
  return value - loss - Number.EPSILON;
}

/** The paired document comparison allows four ten-thousandths of overall MRR at report precision. */
export function documentFloor(value: number, metric: string, count?: number) {
  if (count !== undefined) return subsetFloor(value, count);
  if (metric !== "mrr") return value;
  return (Math.round(value * 10000) - 4.5) / 10000;
}
