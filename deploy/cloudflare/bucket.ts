/** Every area Cloudflare keeps buckets in: https://developers.cloudflare.com/r2/reference/data-location/ */
const AREA = /^(apac|eeur|enam|oc|weur|wnam)$/i;

/**
 * The area the index bucket is in, such as `wnam`. A bucket that is missing is made near `wanted`
 * first. Cloudflare takes that as a wish, and a bucket never moves, so the area is always read and
 * never taken for granted. `wrangler` runs one command and gives what it printed, or throws.
 * `api` reads the bucket's `location` from Cloudflare's API, for when Wrangler does not say it.
 */
export async function bucketArea(
  bucket: string,
  wanted: string,
  wrangler: (...args: string[]) => string,
  api: () => Promise<string | undefined>,
): Promise<string> {
  const info = () => wrangler("r2", "bucket", "info", bucket, "--json");
  let said: string;
  try {
    said = info();
  } catch (unread) {
    try {
      wrangler("r2", "bucket", "create", bucket, ...(wanted ? ["--location", wanted] : []));
    } catch (unmade) {
      throw new Error(`The bucket "${bucket}" can be neither read nor made. ${unread} ${unmade}`);
    }
    said = info();
  }
  let area = /"location":\s*"([^"]*)"/.exec(said)?.[1] ?? "";
  if (!AREA.test(area)) area = (await api()) ?? "";
  if (!AREA.test(area))
    throw new Error(`Cloudflare does not say where the bucket "${bucket}" is: ${said}`);
  return area.toLowerCase();
}
