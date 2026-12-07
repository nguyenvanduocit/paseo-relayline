import type { Quota } from "../shared/contracts";

export type ProbeStatus = "ready" | "limited" | "rejected" | "unreachable";
export interface Probe {
  status: ProbeStatus;
  /** When the binding limit lifts, from Anthropic's unified rate-limit headers. */
  resetAt: number | null;
  /** Highest utilization across the reported windows, 0..1. */
  utilization: number | null;
  windows: Quota["windows"];
}

// Haiku keeps each probe to one output token on the account's own subscription.
const models = ["claude-haiku-5-5", "claude-haiku-4-5"];
let model = 0;
const prefix = "anthropic-ratelimit-unified-";
const windows = [["5h", "five_hour", "5 hours"], ["7d", "seven_day", "7 days"]] as const;

function seconds(value: string | null): number | null {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) && parsed > 0 ? parsed * 1_000 : null;
}

export function parseLimits(headers: Headers, status: number, now = Date.now()): Omit<Probe, "status"> & { limited: boolean } {
  const found: Quota["windows"] = [];
  let utilization: number | null = null;
  for (const [key, id, label] of windows) {
    const used = Number(headers.get(`${prefix}${key}-utilization`));
    if (headers.get(`${prefix}${key}-utilization`) === null || !Number.isFinite(used) || used < 0) continue;
    utilization = Math.max(utilization ?? 0, used);
    found.push({ id, label, usedPercent: Math.min(100, Math.round(used * 100)), resetsAt: seconds(headers.get(`${prefix}${key}-reset`)) });
  }
  const limited = status === 429 || headers.get(`${prefix}status`) === "rejected";
  let resetAt = limited ? seconds(headers.get(`${prefix}reset`)) : null;
  if (limited && !resetAt) {
    const retry = Number(headers.get("retry-after"));
    if (Number.isFinite(retry) && retry > 0) resetAt = now + retry * 1_000;
  }
  return { limited, resetAt, utilization, windows: found };
}

/** Sends a one-token Haiku request and reads the account's rate-limit state from the reply. */
export async function probe(token: string): Promise<Probe> {
  const unreachable: Probe = { status: "unreachable", resetAt: null, utilization: null, windows: [] };
  for (let attempt = 0; attempt < models.length; attempt++) {
    const current = model;
    let response: Response;
    try {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01",
          "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json",
        },
        body: JSON.stringify({
          model: models[current], max_tokens: 1,
          system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
          messages: [{ role: "user", content: "." }],
        }),
        signal: AbortSignal.timeout(10_000), redirect: "error",
      });
    } catch {
      return unreachable;
    }
    const body = response.ok ? "" : await response.text().catch(() => "");
    if (response.ok) await response.body?.cancel().catch(() => {});
    if ((response.status === 404 || response.status === 400) && /model/i.test(body) && current + 1 < models.length) {
      if (model === current) model = current + 1;
      continue;
    }
    if (response.status === 401) return { ...unreachable, status: "rejected" };
    const { limited, ...limits } = parseLimits(response.headers, response.status);
    if (limited) return { status: "limited", ...limits };
    return response.ok ? { status: "ready", ...limits } : unreachable;
  }
  return unreachable;
}
