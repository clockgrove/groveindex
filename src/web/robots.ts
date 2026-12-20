import robotsParser from "robots-parser";
import { packageVersion } from "../version.ts";

/** The User-Agent of every request GroveIndex itself makes for a web source (robots.txt, sitemaps, conditional requests). */
export const WEB_USER_AGENT = `GroveIndex/${packageVersion} (https://github.com/clockgrove/groveindex; web capture)`;

/** The product token robots.txt groups are matched against. */
export const ROBOTS_TOKEN = "GroveIndex";

export interface RobotsRules {
  allows(url: string): boolean;
}

/** Reads robots.txt (RFC 9309, with `robots-parser`) into the rules that apply to the product token. robots.txt itself is always allowed. */
export function parseRobots(text: string, token: string = ROBOTS_TOKEN): RobotsRules {
  const byOrigin = new Map<string, ReturnType<typeof robotsParser>>();
  return {
    allows(url) {
      const parsed = new URL(url);
      if (parsed.pathname === "/robots.txt") return true;
      let robot = byOrigin.get(parsed.origin);
      if (robot === undefined) {
        robot = robotsParser(`${parsed.origin}/robots.txt`, text);
        byOrigin.set(parsed.origin, robot);
      }
      return robot.isAllowed(url, token) !== false;
    },
  };
}

/** What robots.txt says of a URL: `unavailable` when robots.txt answered 5xx or could not be reached (RFC 9309 then disallows the whole host). */
export type RobotsVerdict = "allowed" | "disallowed" | "unavailable";

type Loaded = RobotsRules | "unavailable";

/** What robots.txt says of each URL; robots.txt is fetched once per origin and kept. A 4xx allows everything. */
export function robotsGate(
  options: { fetch?: typeof fetch } = {},
): (url: string) => Promise<RobotsVerdict> {
  const doFetch = options.fetch ?? fetch;
  const byOrigin = new Map<string, Promise<Loaded>>();
  const load = async (origin: string): Promise<Loaded> => {
    try {
      const response = await doFetch(`${origin}/robots.txt`, {
        headers: { "User-Agent": WEB_USER_AGENT },
        redirect: "follow",
      });
      if (response.status >= 200 && response.status < 300) {
        return parseRobots(await response.text());
      }
      await response.body?.cancel();
      if (response.status >= 400 && response.status < 500) return { allows: () => true };
      return "unavailable";
    } catch {
      return "unavailable";
    }
  };
  return async (url) => {
    const origin = new URL(url).origin;
    let rules = byOrigin.get(origin);
    if (rules === undefined) {
      rules = load(origin);
      byOrigin.set(origin, rules);
    }
    const loaded = await rules;
    if (loaded === "unavailable") return "unavailable";
    return loaded.allows(url) ? "allowed" : "disallowed";
  };
}
