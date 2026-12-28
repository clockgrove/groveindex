const IMAGES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** The case-insensitive media type without its parameters. */
export function bareMediaType(value: string | null | undefined): string {
  return value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** Images and sound are indexed as themselves. GroveConvert reads everything else, or refuses it. */
export function bodyKind(mediaType: string | undefined): "text" | "image" | "audio" {
  const type = bareMediaType(mediaType);
  if (IMAGES.has(type)) return "image";
  return type.startsWith("audio/") ? "audio" : "text";
}
