import { createHmac } from "node:crypto";

function standIn(value: string): boolean {
  return (
    /^(?:[$<{[(%]|(?:process|env|os)\.|(?:your|my|example|changeme)-)/i.test(value) ||
    /^(.)\1*$/u.test(value) ||
    /\[secret(?::[a-f0-9]{10})?\]/.test(value)
  );
}

function looksSecret(value: string): boolean {
  return (
    /\d/.test(value) ||
    [/\p{Ll}/u, /\p{Lu}/u, /[^\p{L}\s]/u].filter((kind) => kind.test(value)).length > 1
  );
}

// Pair markers in one scan even if many BEGIN lines have no matching END.
function privateKeys(text: string, record: (start: number, end: number) => void): void {
  const markers = /-----(BEGIN|END) ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/g;
  let start = 0;
  let label: string | undefined;
  for (const marker of text.matchAll(markers)) {
    if (marker[1] === "BEGIN") {
      start = marker.index;
      label = marker[2];
    } else if (label === marker[2]) {
      const end = marker.index + marker[0].length;
      record(start, end);
      label = undefined;
    }
  }
}

// Bare values may contain balanced brackets inside surrounding markup.
function bareValue(value: string): string {
  const closing: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const char = value.charAt(i);
    const open = "([{".indexOf(char);
    if (open >= 0) closing.push(")]}".charAt(open));
    else if (")]}".includes(char) && closing.pop() !== char) {
      value = value.slice(0, i);
      break;
    }
  }
  let end = value.length;
  while (end && ".!?:".includes(value.charAt(end - 1))) end--;
  return value.slice(0, end);
}

function credentialsIn(text: string, record: (start: number, value: string) => void): void {
  for (const match of text.matchAll(/\bsk-ant-[\w-]{20,}/g)) {
    if (/\d/.test(match[0])) record(match.index, match[0]);
  }
  const providers = [
    /\b(?:gh[pousr]_|npm_)[a-zA-Z0-9]{36}\b/g,
    /\bgithub_pat_\w{60,}\b/g,
    /\bglpat-[\w-]{20,}/g,
    /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g,
    /\bAIza[\w-]{35}/g,
    /\bsk-(?!ant-)[\w-]{20,}/g,
    /\b(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{20,}/g,
    /\bxox[baprs]-[\w-]{20,}/g,
    /(?<![\w-])eyJ[\w-]*\.[\w-]+\.[\w-]+/g,
  ];
  for (const format of providers) {
    for (const match of text.matchAll(format)) record(match.index, match[0]);
  }

  const credentials = [
    /(:\/\/(?:\[secret(?::[a-f0-9]{10})?\]|[^\s/:@?#[]*):)([^\s/@?#]+)(?=@)/g,
    /((?:^|\s)-u\s+["']?(?:\[secret(?::[a-f0-9]{10})?\]|[^\s:'"[]+):)(?!\/\/)([^\s'"]+)/g,
  ];
  for (const format of credentials) {
    for (const match of text.matchAll(format))
      record(match.index + (match[1] ?? "").length, match[2] ?? "");
  }
  const authorization = /(\b(Authorization:[ \t]*)?(?:Bearer|Basic)[ \t]+)([\w.+~/-]*[\w+~/-]=*)/gi;
  for (const match of text.matchAll(authorization)) {
    const [, prefix = "", header, value = ""] = match;
    if (header || looksSecret(value)) record(match.index + prefix.length, value);
  }

  const assigned =
    /(\b\w*?(?:(?<!\[)secret|token|password|passphrase|credential|signature|(?:api|private|access|secret)[ _-]?key|(?:access|auth|refresh|api|bearer)[ _-]?token|client[ _-]?secret)["']?[ \t]*[:=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`|([^\s"'`<>,;&#]+))/gi;
  for (const match of text.matchAll(assigned)) {
    const [, prefix = "", double, single, backtick, bare = ""] = match;
    const value = double ?? single ?? backtick ?? bareValue(bare);
    // A link has its own password and signature fields.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) continue;
    if (looksSecret(value)) record(match.index + prefix.length + (bare ? 0 : 1), value);
  }
  const signature = /([?&](?:sig|hmac|(?:x-amz-|x-goog-)?signature)=)([^&#\s"'`<>]+)/gi;
  for (const match of text.matchAll(signature)) {
    record(match.index + (match[1] ?? "").length, bareValue(match[2] ?? ""));
  }
}

/** Replace known secret formats locally, counting each occurrence. */
export function redactSecrets(
  text: string,
  { key }: { key?: Uint8Array } = {},
): { text: string; removed: number } {
  return replaceSecrets(text, key);
}

/** Also report the ranges so canonical segment offsets can follow the replacements. */
export function replaceSecrets(
  text: string,
  key?: Uint8Array,
  replaced?: (start: number, end: number, after: number) => void,
) {
  // Scan only the gaps between keys so a partial assignment cannot claim a PEM header.
  const matches: { start: number; end: number }[] = [];
  let offset = 0;
  function scan(end: number) {
    credentialsIn(text.slice(offset, end), (start, value) => {
      if (value && !standIn(value)) {
        matches.push({ start: offset + start, end: offset + start + value.length });
      }
    });
  }
  privateKeys(text, (start, end) => {
    scan(start);
    matches.push({ start, end });
    offset = end;
  });
  scan(text.length);

  // Cover the union of overlapping values before hashing the original text.
  matches.sort((a, b) => a.start - b.start);
  const spans: typeof matches = [];
  for (const match of matches) {
    const previous = spans.at(-1);
    if (previous && match.start < previous.end) previous.end = Math.max(previous.end, match.end);
    else spans.push(match);
  }

  let copied = 0;
  let result = "";
  for (const { start, end } of spans) {
    const value = text.slice(start, end);
    result += text.slice(copied, start);
    if (key === undefined) result += "[secret]";
    else {
      const hash = createHmac("sha256", key).update(value).digest("hex").slice(0, 10);
      result += `[secret:${hash}]`;
    }
    replaced?.(start, end, result.length);
    copied = end;
  }
  return { text: result + text.slice(copied), removed: spans.length };
}
