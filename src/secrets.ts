import { createHmac } from "node:crypto";

function standIn(value: string): boolean {
  return (
    /^(?:[$<{[(%]|(?:process|env|os)\.|(?:your|my|example|changeme)-)/i.test(value) ||
    /^(.)\1*$/u.test(value) ||
    /\[secret(?::[a-f0-9]{10})?\]/.test(value)
  );
}

/** A digit, a capital inside a word or a sign between letters tells a value from a word. */
const looksSecret = (value: string) => /\d|\p{Ll}\p{Lu}|\p{L}[^\p{L}\s]+\p{L}/u.test(value);

// Pair markers in one scan even if many BEGIN lines have no matching END.
function privateKeys(text: string, record: (start: number, end: number) => void): void {
  const markers = /-----(BEGIN|END) ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----/g;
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

// Markdown can write each underscore as `\_`.
const PROVIDERS = [
  String.raw`\b(?:gh[pousr]_|npm_)[a-zA-Z0-9]{36}\b`,
  String.raw`\bgithub_pat_WORD{60,}\b`,
  String.raw`\bglpat-ANY{20,}`,
  String.raw`\b(?:AKIA|ASIA)[A-Z2-7]{16}\b`,
  String.raw`\bAIzaANY{35}`,
  String.raw`\bsk-(?!ant-)ANY{20,}`,
  String.raw`\b(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{20,}`,
  String.raw`\bxox[baprs]-ANY{20,}`,
  String.raw`(?<![\w-])eyJANY*\.ANY+\.ANY+`,
].map(escapable);

function escapable(pattern: string) {
  const parts = {
    _: String.raw`\\?_`,
    WORD: String.raw`(?:\w|\\_)`,
    ANY: String.raw`(?:[\w-]|\\_)`,
  };
  return new RegExp(
    pattern.replace(/_|WORD|ANY/g, (part) => parts[part as keyof typeof parts]),
    "g",
  );
}

const ANTHROPIC = escapable(String.raw`\bsk-ant-ANY{20,}`);

const NAMES =
  /(?:(?<!\[)secret|token|password|passphrase|credential|signature|(?:api|private|access|secret)SEP?key|(?:access|auth|refresh|api|bearer)SEP?token|clientSEP?secret)/;
/** `=`, `:`, `:=` and `=` after the type of a text. `=>` and `==` are often code, so only before a quote. */
const ASSIGNS =
  /(?::[ \t]*(?:(?:const )?(?:string|str|&(?:'static )?str)|Optional\[str\])(?:[ \t]*\|[ \t]*(?:None|null|undefined))?[ \t]*=|:=|(?:=>|={2,3})(?=[ \t]*\\*["'`])|=(?![=>])|:)/;
// A quoted value can hold escaped quotes. In a text inside JSON the quotes themselves are escaped.
const VALUES = [
  /\\+"(?<v1>[^"\\\r\n]*)\\+"/,
  /"(?<v2>(?:[^"\\\r\n]|\\.)*)"/,
  /"(?<v3>[^"\r\n]*)"/,
  /'(?<v4>(?:[^'\\\r\n]|\\.)*)'/,
  /'(?<v5>[^'\r\n]*)'/,
  /`(?<v6>[^`\r\n]*)`/,
  /(?<bare>[^\s"'`<>,;&#]+)/,
];
const ASSIGNED = new RegExp(
  String.raw`\b\w*?${NAMES.source.replaceAll("SEP", String.raw`(?:[ _-]|\\_)`)}\\*["']?[ \t]*${ASSIGNS.source}[ \t]*(?:${VALUES.map(({ source }) => source).join("|")})`,
  "dgi",
);

function credentialsIn(text: string, record: (start: number, value: string) => void): void {
  for (const match of text.matchAll(ANTHROPIC)) {
    if (/\d/.test(match[0])) record(match.index, match[0]);
  }
  for (const format of PROVIDERS) {
    for (const match of text.matchAll(format)) record(match.index, match[0]);
  }

  const credentials = [
    /(:\/\/(?:\[secret(?::[a-f0-9]{10})?\]|[^\s/:@?#[]*):)([^\s/@?#]+)(?=@)/g,
    // The last `@` before the path ends the password. Outside quotes, as more can follow a link.
    /(:\/\/(?:\[secret(?::[a-f0-9]{10})?\]|[^\s/:@?#[]*):)([^\s/?#"'`<>]+)(?=@)/g,
    /((?:^|\s)-u\s+"(?:\[secret(?::[a-f0-9]{10})?\]|[^\s:'"[]+):)(?!\/\/)([^"\r\n]+)(?=")/g,
    /((?:^|\s)-u\s+'(?:\[secret(?::[a-f0-9]{10})?\]|[^\s:'"[]+):)(?!\/\/)([^'\r\n]+)(?=')/g,
    /((?:^|\s)-u\s+(?:\[secret(?::[a-f0-9]{10})?\]|[^\s:'"[]+):)(?!\/\/)([^\s'"]+)/g,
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

  for (const { groups = {}, indices } of text.matchAll(ASSIGNED)) {
    const [name, found] = Object.entries(groups).find(([, value]) => value !== undefined) ?? [];
    if (name === undefined || found === undefined) continue;
    const value = name === "bare" ? bareValue(found) : found;
    // A link has its own password and signature fields.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) continue;
    if (looksSecret(value)) record(indices!.groups![name]![0], value);
  }
  const signature =
    /((?:[?&]|&(?:amp|#38|#x26);)(?:sig|hmac|(?:x-amz-|x-goog-)?signature)=)([^&#\s"'`<>]+)/gi;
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
