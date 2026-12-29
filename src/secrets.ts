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
function privateKeys(text: string, record: (start: number, value: string) => void): void {
  const markers = /-----(BEGIN|END) ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/g;
  let start = 0;
  let label: string | undefined;
  for (const marker of text.matchAll(markers)) {
    if (marker[1] === "BEGIN") {
      start = marker.index;
      label = marker[2];
    } else if (label === marker[2]) {
      const end = marker.index + marker[0].length;
      record(start, text.slice(start, end));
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
    else if (")]}".includes(char) && closing.pop() !== char) return value.slice(0, i);
  }
  return value;
}

/** Replace known secret formats locally, counting each occurrence. */
export function redactSecrets(
  text: string,
  { key }: { key?: Uint8Array } = {},
): { text: string; removed: number } {
  // Match the original text so a nested token cannot hide part of a password.
  const matches: { start: number; value: string }[] = [];
  function record(start: number, value: string) {
    if (value && !standIn(value)) matches.push({ start, value });
  }

  privateKeys(text, record);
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
    /((?:^|\s)-u\s+["']?(?:\[secret(?::[a-f0-9]{10})?\]|[^\s:'"[]+):)([^\s'"]+)/g,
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
    /(\b\w*?(?:(?<!\[)secret|token|password|passphrase|credential|signature|(?:api|private|access|secret)[ _-]?key|(?:access|auth|refresh|api|bearer)[ _-]?token|client[ _-]?secret)["']?[ \t]*[:=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"',;&#]+))/gi;
  for (const match of text.matchAll(assigned)) {
    const [, prefix = "", double, single, bare = ""] = match;
    const value = double ?? single ?? bareValue(bare);
    if (looksSecret(value)) record(match.index + prefix.length + (bare ? 0 : 1), value);
  }
  const signature = /([?&](?:sig|hmac|(?:x-amz-|x-goog-)?signature)=)([^&#\s"'<>]+)/gi;
  for (const match of text.matchAll(signature)) {
    record(match.index + (match[1] ?? "").length, bareValue(match[2] ?? ""));
  }

  // At a shared start the longest value owns all enclosed matches.
  matches.sort((a, b) => a.start - b.start || b.value.length - a.value.length);
  let removed = 0;
  let copied = 0;
  let result = "";
  for (const { start, value } of matches) {
    if (start < copied) continue;
    result += text.slice(copied, start);
    if (key === undefined) result += "[secret]";
    else {
      const hash = createHmac("sha256", key).update(value).digest("hex").slice(0, 10);
      result += `[secret:${hash}]`;
    }
    copied = start + value.length;
    removed++;
  }
  return { text: result + text.slice(copied), removed };
}
