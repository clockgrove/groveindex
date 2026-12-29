import { createHmac } from "node:crypto";

function standIn(value: string): boolean {
  return (
    /^(?:[$<{[(%]|(?:process|env|os)\.|(?:your|my|example|changeme)-)/i.test(value) ||
    /^(.)\1*$/u.test(value) ||
    value.includes("[secret:") ||
    value.includes("[secret]")
  );
}

function looksSecret(value: string): boolean {
  return (
    /\d/.test(value) ||
    [/\p{Ll}/u, /\p{Lu}/u, /[^\p{L}\s]/u].filter((kind) => kind.test(value)).length > 1
  );
}

// Pair markers in one scan even if many BEGIN lines have no matching END.
function privateKeys(text: string, replace: (value: string) => string): string {
  const markers = /-----(BEGIN|END) ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/g;
  let start = 0;
  let label: string | undefined;
  let copied = 0;
  let result = "";
  for (const marker of text.matchAll(markers)) {
    if (marker[1] === "BEGIN") {
      start = marker.index;
      label = marker[2];
    } else if (label === marker[2]) {
      const end = marker.index + marker[0].length;
      result += text.slice(copied, start) + replace(text.slice(start, end));
      copied = end;
      label = undefined;
    }
  }
  return result + text.slice(copied);
}

/** Replace known secret formats locally, counting each occurrence. */
export function redactSecrets(
  text: string,
  { key }: { key?: Uint8Array } = {},
): { text: string; removed: number } {
  let removed = 0;
  function replace(value: string): string {
    if (standIn(value)) return value;
    removed++;
    if (key === undefined) return "[secret]";
    const hash = createHmac("sha256", key).update(value).digest("hex").slice(0, 10);
    return `[secret:${hash}]`;
  }

  text = privateKeys(text, replace);
  text = text.replace(/\bsk-ant-[\w-]{20,}/g, (value) =>
    /\d/.test(value) ? replace(value) : value,
  );
  const providers = [
    /\b(?:gh[pousr]_|npm_)[a-zA-Z0-9]{36}\b/g,
    /\bgithub_pat_\w{60,}\b/g,
    /\bglpat-[\w-]{20,}/g,
    /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g,
    /\bAIza[\w-]{35}/g,
    /\bsk-(?!ant-)[\w-]{20,}/g,
    /\b(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{20,}/g,
    /\bxox[baprs]-[\w-]{20,}/g,
  ];
  for (const format of providers) text = text.replace(format, replace);
  text = text.replace(/\beyJ[\w-]*\.[\w-]+\.[\w-]+/g, replace);

  function credential(_match: string, prefix: string, value: string): string {
    return prefix + replace(value);
  }
  text = text.replace(/(:\/\/[^\s/:@?#]*:)([^\s/@?#]+)(?=@)/g, credential);
  text = text.replace(/(\b(?:Bearer|Basic)[ \t]+)([\w.+~/-]+=*)/gi, credential);
  text = text.replace(/((?:^|\s)-u\s+["']?[^\s:'"]+:)([^\s'"]+)/g, credential);

  const assigned =
    /(\b(?:(?<!\[)secret|token|password|passphrase|credential|signature|(?:api|private|access|secret)[ _-]?key|(?:access|auth|refresh|api|bearer)[ _-]?token|client[ _-]?secret)["']?[ \t]*[:=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"',;&]+))/gi;
  text = text.replace(assigned, (match, prefix, double, single, bare) => {
    const value = double ?? single ?? bare;
    if (!value || !looksSecret(value)) return match;
    const quote = bare ? "" : double !== undefined ? '"' : "'";
    return prefix + quote + replace(value) + quote;
  });
  text = text.replace(
    /([?&](?:sig|hmac|(?:x-amz-|x-goog-)?signature)=)([^&#\s"'<>]+)/gi,
    credential,
  );
  return { text, removed };
}
