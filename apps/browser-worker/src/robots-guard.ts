// Robots Exclusion Protocol (RFC 9309) guard: fetch and evaluate a host's
// robots.txt so the scraper never fetches a path its declared user-agent is
// disallowed from. Pairs with net-guard (SSRF) — that guard answers "is this
// host safe to reach", this one answers "does the site's policy permit it".
//
// Also surfaces Crawl-delay and the machine-readable `Content-Signal:` line
// (search / ai-train / ai-input usage prefs) for logging, but only Allow/
// Disallow produce a hard verdict — Content-Signal and llms.txt are advisory.

export interface RobotsRule {
  type: "allow" | "disallow";
  path: string;
}

export interface RobotsGroup {
  agents: string[]; // lower-cased user-agent tokens for this group
  rules: RobotsRule[];
  crawlDelay?: number;
}

export interface RobotsPolicy {
  groups: RobotsGroup[];
  sitemaps: string[];
  contentSignal?: Record<string, string>;
}

export interface RobotsVerdict {
  allowed: boolean;
  matchedAgent: string; // the group token that matched ("*" if wildcard)
  matchedRule?: string; // "<allow|disallow>:<pattern>" or undefined if no rule
  crawlDelay?: number;
}

/** Parse robots.txt into grouped rules. Tolerant of comments and blank lines. */
export function parseRobots(text: string): RobotsPolicy {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let contentSignal: Record<string, string> | undefined;
  let current: RobotsGroup | undefined;
  // A run of consecutive User-agent lines shares the following rule block.
  let sawRuleSinceAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    switch (field) {
      case "user-agent": {
        if (!current || sawRuleSinceAgent) {
          current = { agents: [], rules: [] };
          groups.push(current);
          sawRuleSinceAgent = false;
        }
        current.agents.push(value.toLowerCase());
        break;
      }
      case "allow":
      case "disallow": {
        if (!current) break;
        sawRuleSinceAgent = true;
        // An empty Disallow means "allow all" — represent as no rule.
        if (field === "disallow" && value === "") break;
        current.rules.push({ type: field, path: value });
        break;
      }
      case "crawl-delay": {
        if (!current) break;
        sawRuleSinceAgent = true;
        const n = Number(value);
        if (Number.isFinite(n) && n >= 0) current.crawlDelay = n;
        break;
      }
      case "sitemap": {
        if (value) sitemaps.push(value);
        break;
      }
      case "content-signal": {
        contentSignal = {};
        for (const part of value.split(",")) {
          const [k, v] = part.split("=").map((s) => s.trim());
          if (k) contentSignal[k] = v ?? "";
        }
        break;
      }
      default:
        break;
    }
  }
  return { groups, sitemaps, contentSignal };
}

// Convert a robots path pattern (supporting `*` wildcard and `$` end-anchor)
// into a RegExp. Everything else is matched literally.
function patternToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") re += ".*";
    else if (c === "$" && i === pattern.length - 1) re += "$";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re);
}

// Pick the group whose agent token best matches `ua`. RFC 9309: case-insensitive
// substring match on the product token; the longest matching token wins; `*` is
// the fallback and never beats a specific match.
function selectGroup(policy: RobotsPolicy, ua: string): RobotsGroup | undefined {
  const uaLc = ua.toLowerCase();
  let best: RobotsGroup | undefined;
  let bestLen = -1;
  let wildcard: RobotsGroup | undefined;
  for (const g of policy.groups) {
    for (const token of g.agents) {
      if (token === "*") {
        wildcard = wildcard ?? g;
        continue;
      }
      if (uaLc.includes(token) && token.length > bestLen) {
        best = g;
        bestLen = token.length;
      }
    }
  }
  return best ?? wildcard;
}

/**
 * Evaluate whether `ua` may fetch `path` under `policy`. Uses the REP
 * longest-match rule: among all matching Allow/Disallow patterns, the longest
 * pattern wins; on a tie, Allow wins. No matching rule => allowed.
 */
export function evaluateRobots(policy: RobotsPolicy, ua: string, path: string): RobotsVerdict {
  const group = selectGroup(policy, ua);
  const matchedAgent = group?.agents.find((a) => a === "*" || ua.toLowerCase().includes(a)) ?? "*";
  if (!group || group.rules.length === 0) {
    return { allowed: true, matchedAgent, crawlDelay: group?.crawlDelay };
  }
  let winner: RobotsRule | undefined;
  let winnerLen = -1;
  for (const rule of group.rules) {
    if (!patternToRegExp(rule.path).test(path)) continue;
    const len = rule.path.length;
    if (len > winnerLen || (len === winnerLen && rule.type === "allow")) {
      winner = rule;
      winnerLen = len;
    }
  }
  if (!winner) return { allowed: true, matchedAgent, crawlDelay: group.crawlDelay };
  return {
    allowed: winner.type === "allow",
    matchedAgent,
    matchedRule: `${winner.type}:${winner.path}`,
    crawlDelay: group.crawlDelay,
  };
}

export interface RobotsGuardOptions {
  userAgent: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  timeoutMs?: number;
}

export interface RobotsGuard {
  check(url: string): Promise<RobotsVerdict & { fetched: boolean }>;
}

/**
 * Host-scoped robots guard: fetches `<origin>/robots.txt` (cached per origin)
 * and evaluates the request path. A missing/unreachable robots.txt is treated
 * as "allow all" (RFC 9309 §2.3.1). URLs without an http(s) host (e.g. data:)
 * are always allowed.
 */
export function createRobotsGuard(opts: RobotsGuardOptions): RobotsGuard {
  const doFetch = opts.fetchImpl ?? fetch;
  const ttl = opts.cacheTtlMs ?? 3_600_000;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const cache = new Map<string, { policy: RobotsPolicy | null; at: number }>();

  async function policyFor(origin: string): Promise<RobotsPolicy | null> {
    const hit = cache.get(origin);
    if (hit && Date.now() - hit.at < ttl) return hit.policy;
    let policy: RobotsPolicy | null = null;
    try {
      const ctrl = AbortSignal.timeout(timeoutMs);
      const res = await doFetch(`${origin}/robots.txt`, {
        headers: { "user-agent": opts.userAgent },
        signal: ctrl,
      });
      // 4xx/5xx (except an outright block) → no restrictions per RFC 9309.
      if (res.ok) policy = parseRobots(await res.text());
    } catch {
      policy = null; // unreachable => allow all
    }
    cache.set(origin, { policy, at: Date.now() });
    return policy;
  }

  return {
    async check(url: string) {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        return { allowed: true, matchedAgent: "*", fetched: false };
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        return { allowed: true, matchedAgent: "*", fetched: false };
      }
      const policy = await policyFor(u.origin);
      if (!policy) return { allowed: true, matchedAgent: "*", fetched: false };
      const verdict = evaluateRobots(policy, opts.userAgent, u.pathname + u.search);
      return { ...verdict, fetched: true };
    },
  };
}
