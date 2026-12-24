/**
 * The area the index bucket is in, such as `wnam`. A bucket that is missing is made near `wanted`
 * first. `wrangler` runs one command and gives what it printed, or throws. Cloudflare takes `wanted`
 * as a wish, and a bucket never moves, so the area is always read and never taken for granted.
 */
export function bucketArea(
  bucket: string,
  wanted: string,
  wrangler: (...args: string[]) => string,
): string {
  const read = () => {
    const said = wrangler("r2", "bucket", "info", bucket, "--json");
    const { location } = JSON.parse(said.slice(said.indexOf("{"))) as { location: string };
    if (!/^[a-z]+$/i.test(location))
      throw new Error(`Cloudflare does not say where the bucket "${bucket}" is.`);
    return location.toLowerCase();
  };
  let unread: unknown;
  try {
    return read();
  } catch (error) {
    unread = error;
  }
  try {
    wrangler("r2", "bucket", "create", bucket, ...(wanted ? ["--location", wanted] : []));
  } catch (error) {
    // It is there, or this account's login may not make it: then the first failure counts too.
    throw new Error(`The bucket "${bucket}" can be neither read nor made. ${unread} ${error}`);
  }
  return read();
}
