/** Supplied numbers must stay finite when stored or searched as Float32. */
export function validVector(vector: unknown, dimension: number | undefined): boolean {
  if (!Array.isArray(vector) || (dimension !== undefined && vector.length !== dimension))
    return false;
  for (const value of vector) {
    if (typeof value !== "number" || !Number.isFinite(Math.fround(value))) return false;
  }
  return true;
}
