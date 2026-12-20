import { packageVersion } from "../version.ts";

/** The User-Agent of every request GroveIndex itself makes for a web source (robots.txt, sitemaps, conditional requests). */
export const WEB_USER_AGENT = `GroveIndex/${packageVersion} (https://github.com/clockgrove/groveindex; web capture)`;

/** The product token robots.txt groups are matched against. */
export const ROBOTS_TOKEN = "GroveIndex";

export interface RobotsRules {
  allows(url: string): boolean;
}

interface Rule {
  allow: boolean;
  pattern: RegExp;
  length: number;
}

function compile(path: string): RegExp {
  const anchored = path.endsWith("$");
  const body = anchored ? path.slice(0, -1) : path;
  const source = body
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`);
}

/** Reads robots.txt (RFC 9309) into the rules that apply to the product token. */
export function parseRobots(text: string, token: string = ROBOTS_TOKEN): RobotsRules {
  const wanted = token.toLowerCase();
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let current: { agents: string[]; rules: Rule[] } | undefined;
  let inAgents = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (!inAgents || current === undefined) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      inAgents = true;
    } else if (field === "allow" || field === "disallow") {
      inAgents = false;
      if (current === undefined || value === "") continue;
      current.rules.push({
        allow: field === "allow",
        pattern: compile(value),
        length: value.length,
      });
    } else {
      inAgents = false;
    }
  }
  const named = groups.filter((group) => group.agents.includes(wanted));
  const applicable = named.length > 0 ? named : groups.filter((g) => g.agents.includes("*"));
  const rules = applicable.flatMap((group) => group.rules);
  return {
    allows(url) {
      const parsed = new URL(url);
      const path = parsed.pathname + parsed.search;
      if (parsed.pathname === "/robots.txt") return true;
      let best: Rule | undefined;
      for (const rule of rules) {
        if (!rule.pattern.test(path)) continue;
        if (
          best === undefined ||
          rule.length > best.length ||
          (rule.length === best.length && rule.allow && !best.allow)
        ) {
          best = rule;
        }
      }
      return best === undefined || best.allow;
    },
  };
}

const ALLOW_ALL: RobotsRules = { allows: () => true };
const DISALLOW_ALL: RobotsRules = { allows: (url) => new URL(url).pathname === "/robots.txt" };

/** Whether robots.txt lets GroveIndex fetch a URL; robots.txt is fetched once per origin and kept. */
export function robotsGate(
  options: { fetch?: typeof fetch } = {},
): (url: string) => Promise<boolean> {
  const doFetch = options.fetch ?? fetch;
  const byOrigin = new Map<string, Promise<RobotsRules>>();
  const load = async (origin: string): Promise<RobotsRules> => {
    try {
      const response = await doFetch(`${origin}/robots.txt`, {
        headers: { "User-Agent": WEB_USER_AGENT },
        redirect: "follow",
      });
      if (response.status >= 200 && response.status < 300) {
        return parseRobots(await response.text());
      }
      if (response.status >= 400 && response.status < 500) {
        await response.body?.cancel();
        return ALLOW_ALL;
      }
      await response.body?.cancel();
      return DISALLOW_ALL;
    } catch {
      return DISALLOW_ALL;
    }
  };
  return async (url) => {
    const origin = new URL(url).origin;
    let rules = byOrigin.get(origin);
    if (rules === undefined) {
      rules = load(origin);
      byOrigin.set(origin, rules);
    }
    return (await rules).allows(url);
  };
}
