/**
 * The oldest release whose server knows every setting this template gives it. Raise it together with
 * a change that needs a newer server: until that one is released and named in the Dockerfile, no
 * deploy goes through.
 */
export const NEEDS = "1.0.0";

const older = (a: string, b: string) =>
  a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }) < 0;

/**
 * What to say when a Dockerfile names a release that is older than the template needs. An image named
 * by its digest alone or by another tag, such as one built from a commit, is taken as it is.
 */
export function imageProblem(dockerfile: string): string | undefined {
  const named = dockerfile.matchAll(
    /^FROM \S*\bgroveindex:(\d+\.\d+\.\d+)(?:-(?:slim|text))?(?=[@\s]|$)/gm,
  );
  for (const [, version] of named)
    if (older(version!, NEEDS))
      return `The Dockerfile names the image of GroveIndex ${version}, and this template needs ${NEEDS} or later. An older server ignores the settings it does not know: it would keep the index on the Container's disk alone, where a restart loses it. Nothing was deployed. Get the template from the main branch again once ${NEEDS} is released there, or name a later image in the Dockerfile.`;
}

/** Only an explicit FROM text overrides the template's automatic selection. */
export function selectedImage(dockerfile: string, current?: unknown, next?: unknown) {
  if (/^FROM text$/m.test(dockerfile)) return "text";
  const embedder = String(current ?? "");
  return embedder === "" || [embedder, next].includes("siglip2") ? "full" : "slim";
}
