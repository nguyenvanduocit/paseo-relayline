import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { liveClaudeDirectory, updateClaudeToken } from "./claude-live";
import { competingPlugin, liveConfigured, paseoHome, readHostConfig } from "./setup";
import { credential, decryptAccounts, encryptAccounts } from "./backup";
import { readQuota } from "./quota";
import { probe, type Probe } from "./probe";
import type { Preferences, Quota } from "../shared/contracts";

const storedAccounts = z.array(z.object({
  id: z.string(), label: z.string(), token: credential, parked: z.boolean().default(false),
}));
type Stored = z.infer<typeof storedAccounts>[number];
type Health = "unchecked" | "ready" | "rejected" | "unreachable";
type Route = { accountId: string; directory: string; fingerprint: string };
type Limit = { fingerprint: string; limited: boolean; resetAt: number | null; utilization: number | null; windows: Quota["windows"]; checkedAt: number };
const fingerprint = (token: string) => createHash("sha256").update(token).digest("hex");
const minute = 60_000;
const jitter = (ms: number, spread = 0.2) => Math.round(ms * (1 - spread + Math.random() * spread * 2));
/** Accounts this close to a window limit are used last. */
const nearLimit = 0.9;

export class Pool {
  private readonly health = new Map<string, { status: Health; checkedAt: number; fingerprint: string }>();
  private readonly quotas = new Map<string, { fingerprint: string; data: Quota; retryAt: number }>();
  private readonly cooldown = new Map<string, number>();
  private readonly limits = new Map<string, Limit>();
  private readonly nextProbe = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private probing = false;
  private nextSlot = 0;
  private readonly assignments = new Map<string, Route>();
  private readonly switches = new Set<string>();
  private writes = Promise.resolve();
  private quotaChecks = Promise.resolve();
  private quotaRetryAt = 0;
  private previous: string | undefined;
  private readonly data: string;
  private readonly file: string;

  constructor(private readonly root = paseoHome) {
    this.data = join(root, "relayline");
    this.file = join(this.data, "accounts.json");
  }

  private async read(): Promise<Stored[]> {
    let content: string;
    try {
      content = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("Relayline could not read its local account store.");
    }
    try {
      return storedAccounts.parse(JSON.parse(content));
    } catch {
      throw new Error("Relayline’s local account store is invalid.");
    }
  }

  private mutate<T>(update: (accounts: Stored[]) => T): Promise<T> {
    const task = this.writes.then(async () => {
      const accounts = await this.read();
      const result = update(accounts);
      await mkdir(this.data, { recursive: true, mode: 0o700 });
      const temporary = join(this.data, `accounts-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(accounts), { mode: 0o600, flag: "wx" });
        await rename(temporary, this.file);
      } finally {
        await unlink(temporary).catch(() => {});
      }
      return result;
    });
    this.writes = task.then(() => {}, () => {});
    return task;
  }

  async view(agentId?: string) {
    const now = Date.now();
    const accounts = (await this.read()).map(({ id, label, parked, token }) => {
      const until = this.coolingUntil(id, token, now);
      return { id, label, parked, health: until ? "cooling" as const : this.tokenHealth(id, token),
        availableAt: until, quota: this.quota(id, token) };
    });
    const config = await readHostConfig().catch(() => null);
    return { accounts, activeAccount: agentId ? this.assignments.get(agentId)?.accountId ?? null : null,
      liveReady: await liveConfigured(), blockedByZeroSub: !!config && competingPlugin(config) };
  }

  async save({ id, label, token }: { id?: string; label: string; token: string }, { verifyInBackground = false } = {}) {
    if (token && !credential.safeParse(token).success) throw new Error("Enter a Claude OAuth setup token.");
    const account = await this.mutate((accounts) => {
      const current = accounts.find((candidate) => candidate.id === id);
      if (id && !current) throw new Error("This account is no longer in the pool.");
      if (!token && !current) throw new Error("Enter a Claude OAuth setup token.");
      if (token && accounts.some((candidate) => candidate.token === token && candidate.id !== id)) throw new Error("This token is already in the pool.");
      const account: Stored = { id: current?.id ?? randomUUID(), label, token: token || current!.token, parked: current?.parked ?? false };
      if (current) accounts[accounts.indexOf(current)] = account;
      else accounts.push(account);
      return account;
    });
    if (token) {
      const verification = this.check(account).then(async (status) => {
        if (!id || status !== "ready") return;
        this.cooldown.delete(id);
        const agents = [...this.assignments].filter(([, route]) => route.accountId === id).map(([agentId]) => agentId);
        await Promise.allSettled(agents.map((agentId) => this.move(agentId, id)));
      });
      if (verifyInBackground) void verification.catch(() => {});
      else await verification;
    }
    return this.view();
  }

  async exportBackup(password: string) {
    const data = (await this.read()).map(({ label, token, parked }) => ({ label, token, parked }));
    if (!data.length) throw new Error("Add an account before creating a backup.");
    return { backup: await encryptAccounts(data, password), count: data.length };
  }

  async importBackup(backup: string, password: string) {
    const incoming = await decryptAccounts(backup, password);
    return this.mutate((accounts) => {
      const seen = new Set(accounts.map((account) => account.token));
      let added = 0;
      for (const account of incoming) {
        if (seen.has(account.token)) continue;
        seen.add(account.token);
        accounts.push({ ...account, id: randomUUID() });
        added++;
      }
      return { added, skipped: incoming.length - added };
    });
  }

  async importZeroSub() {
    const existing = await readFile(join(this.root, "zerosub", "state.json"), "utf8").catch(() => null);
    if (!existing) return 0;
    const source = z.object({ accounts: z.array(z.unknown()) }).parse(JSON.parse(existing));
    const candidates: Stored[] = [];
    for (const raw of source.accounts.slice(0, 500)) {
      const parsed = z.object({ family: z.literal("claude"), label: z.string(), home: z.string(), disabled: z.boolean().optional() }).safeParse(raw);
      if (!parsed.success || !isAbsolute(parsed.data.home)) continue;
      const { home: folder, label, disabled } = parsed.data;
      const options = await readFile(join(folder, "settings.account.json"), "utf8").catch(() => null);
      if (!options) continue;
      let settings: unknown;
      try { settings = JSON.parse(options); } catch { continue; }
      const env = z.object({ env: z.object({ ANTHROPIC_AUTH_TOKEN: credential, ANTHROPIC_BASE_URL: z.string().optional() }) }).safeParse(settings);
      if (!env.success) continue;
      const base = env.data.env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, "").toLowerCase();
      if (base && base !== "https://api.anthropic.com") continue;
      candidates.push({ id: randomUUID(), label: label.trim().slice(0, 64) || "Claude account", token: env.data.env.ANTHROPIC_AUTH_TOKEN, parked: disabled === true });
    }
    return this.mutate((accounts) => {
      let count = 0;
      for (const account of candidates) {
        if (accounts.some(({ token }) => token === account.token)) continue;
        accounts.push(account);
        count++;
      }
      return count;
    });
  }

  async edit(id: string, action: "park" | "restore" | "remove" | "check") {
    if (action === "check") {
      const account = (await this.read()).find((candidate) => candidate.id === id);
      if (!account) throw new Error("This account is no longer in the pool.");
      await this.check(account);
    } else {
      await this.mutate((accounts) => {
        const index = accounts.findIndex((account) => account.id === id);
        if (index < 0) throw new Error("This account is no longer in the pool.");
        if (action === "remove") {
          accounts.splice(index, 1);
          for (const state of [this.health, this.quotas, this.cooldown, this.limits, this.nextProbe, this.failures]) state.delete(id);
        } else accounts[index]!.parked = action === "park";
      });
    }
    return this.view();
  }

  /**
   * Probes at most one account per call. Each account keeps its own due time, so checks
   * spread across the interval instead of reaching Anthropic as one burst.
   */
  async tick() {
    const now = Date.now();
    if (this.probing || now < this.nextSlot) return;
    const accounts = (await this.read()).filter((account) => !account.parked);
    let due: Stored | undefined;
    let dueAt = Infinity;
    for (const account of accounts) {
      const at = this.tokenHealth(account.id, account.token) === "unchecked" ? 0 : this.nextProbe.get(account.id) ?? 0;
      if (at <= now && at < dueAt) [due, dueAt] = [account, at];
    }
    if (!due) return;
    this.probing = true;
    try {
      await this.check(due);
    } finally {
      this.probing = false;
      // New accounts get checked quickly; routine probes share a four-minute spread.
      const spacing = dueAt === 0 ? 2_000 : Math.min(30_000, Math.max(5_000, 240_000 / accounts.length));
      this.nextSlot = Date.now() + jitter(spacing, 0.3);
    }
  }

  private limit(id: string, token: string) {
    const current = this.limits.get(id);
    return current?.fingerprint === fingerprint(token) ? current : undefined;
  }

  /** Returns when a cooling account becomes usable, or null when it is not cooling. */
  private coolingUntil(id: string, token: string, now = Date.now()): number | null {
    const limit = this.limit(id, token);
    const limitedUntil = limit?.limited ? limit.resetAt ?? limit.checkedAt + 30 * minute : 0;
    const until = Math.max(this.cooldown.get(id) ?? 0, limitedUntil);
    return until > now ? until : null;
  }

  private usable(account: Stored, now = Date.now()) {
    return !account.parked && this.tokenHealth(account.id, account.token) === "ready" && !this.coolingUntil(account.id, account.token, now);
  }

  private quota(id: string, token: string): Quota | null {
    const usage = this.quotas.get(id);
    const data = usage?.fingerprint === fingerprint(token) ? usage.data : null;
    const limit = this.limit(id, token);
    if (!limit?.windows.length) return data;
    // Probe headers carry the freshest 5-hour and weekly numbers. Model-specific windows come from the usage endpoint.
    const extra = data?.status === "available" ? data.windows.filter((window) => !limit.windows.some(({ id: key }) => key === window.id)) : [];
    return { status: "available", checkedAt: limit.checkedAt, windows: [...limit.windows, ...extra] };
  }

  private schedule(id: string, result: Probe, assigned: boolean) {
    const now = Date.now();
    let delay: number;
    if (result.status === "unreachable") {
      const failures = (this.failures.get(id) ?? 0) + 1;
      this.failures.set(id, failures);
      delay = Math.min(60 * minute, 5 * minute * 2 ** (failures - 1));
    } else {
      this.failures.delete(id);
      if (result.status === "rejected") delay = 6 * 60 * minute;
      else if (result.status === "limited") {
        // Check again shortly after the reset, never sooner than five minutes and never later than six hours.
        const reset = result.resetAt ? result.resetAt - now + 30_000 + Math.random() * 90_000 : 30 * minute;
        delay = Math.min(6 * 60 * minute, Math.max(5 * minute, reset));
      } else {
        const used = result.utilization ?? 0.5;
        delay = used >= nearLimit ? 3 * minute : used < 0.5 && !assigned ? 8 * minute : 5 * minute;
      }
    }
    this.nextProbe.set(id, now + jitter(delay));
  }

  private tokenHealth(id: string, token: string): Health {
    const current = this.health.get(id);
    return current?.fingerprint === fingerprint(token) ? current.status : "unchecked";
  }

  private async check(account: Stored): Promise<Health> {
    const digest = fingerprint(account.token);
    const result = await probe(account.token);
    const stillCurrent = async () => (await this.read()).some(({ id, token }) => id === account.id && token === account.token);
    if (!await stillCurrent()) return result.status === "limited" ? "ready" : result.status;
    const now = Date.now();
    const previous = this.health.get(account.id);
    const assigned = [...this.assignments.values()].some((route) => route.accountId === account.id);
    this.schedule(account.id, result, assigned);
    // A network error keeps a recent good result, so one dropped request does not pull an account out of rotation.
    const status: Health = result.status === "limited" ? "ready"
      : result.status === "unreachable" && previous?.fingerprint === digest && previous.status === "ready" && now - previous.checkedAt < 15 * minute ? "ready"
      : result.status;
    if (result.status !== "unreachable" || status !== "ready") this.health.set(account.id, { status, checkedAt: now, fingerprint: digest });
    if (result.status === "ready" || result.status === "limited") {
      this.limits.set(account.id, { fingerprint: digest, limited: result.status === "limited", resetAt: result.resetAt,
        utilization: result.utilization, windows: result.windows, checkedAt: now });
    }
    if (status === "ready") {
      const headers = { Authorization: `Bearer ${account.token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20" };
      const reading = this.quotaChecks.then(async () => {
        const now = Date.now();
        const previous = this.quotas.get(account.id);
        if (now < this.quotaRetryAt || (previous?.fingerprint === digest && now < previous.retryAt)) return;
        if (!await stillCurrent()) return;
        const { quota, retryAt } = await readQuota(headers);
        if (retryAt) this.quotaRetryAt = retryAt;
        if (!await stillCurrent()) return;
        const data = quota.status === "unavailable" && previous?.fingerprint === digest && previous.data.status === "available"
          ? previous.data : quota;
        // Probes already report the main windows, so the usage endpoint is read sparingly.
        // Permission failures are sticky for a token. A replacement immediately gets its own check.
        const delay = quota.status === "restricted" ? 86_400_000 : 15 * minute;
        this.quotas.set(account.id, { fingerprint: digest, data, retryAt: retryAt ?? Date.now() + delay });
      });
      this.quotaChecks = reading.catch(() => {});
      await reading;
    }
    return status;
  }

  private async select(settings: Preferences, except = new Set<string>(), byHeadroom = false) {
    const now = Date.now();
    const accounts = (await this.read()).filter((account) => !except.has(account.id) && this.usable(account, now));
    const used = (account: Stored) => this.limit(account.id, account.token)?.utilization ?? 0.5;
    if (byHeadroom) {
      accounts.sort((left, right) => used(left) - used(right));
      return accounts[0];
    }
    if (settings.accountPolicy === "spread") {
      const counts = new Map<string, number>();
      for (const assignment of this.assignments.values()) counts.set(assignment.accountId, (counts.get(assignment.accountId) ?? 0) + 1);
      accounts.sort((left, right) => (counts.get(left.id) ?? 0) - (counts.get(right.id) ?? 0));
    } else {
      const last = accounts.findIndex((account) => account.id === this.previous);
      if (last > 0) accounts.unshift(accounts.splice(last, 1)[0]!);
    }
    // Keep policy order, but do not open a session on an account about to hit its limit while others have room.
    return accounts.find((account) => used(account) < nearLimit) ?? accounts[0];
  }

  async open(agentId: string, settings: Preferences) {
    this.clear(agentId);
    if (settings.accountPolicy === "off" || !await liveConfigured()) return;
    const account = await this.select(settings);
    if (!account) return;
    const directory = liveClaudeDirectory();
    this.assignments.set(agentId, { accountId: account.id, directory, fingerprint: fingerprint(account.token) });
    this.previous = account.id;
    return { CLAUDE_CODE_OAUTH_TOKEN: account.token, ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "", RELAYLINE_LIVE_DIR: directory };
  }

  clear(agentId: string) {
    this.assignments.delete(agentId);
  }

  async move(agentId: string, accountId: string) {
    const current = this.assignments.get(agentId);
    if (!current) throw new Error("Open a managed Claude session before switching accounts.");
    if (this.switches.has(agentId)) throw new Error("An account switch is already in progress.");
    this.switches.add(agentId);
    try {
      const account = (await this.read()).find((entry) => entry.id === accountId && !entry.parked);
      if (!account || !this.usable(account)) {
        throw new Error("That account is not ready.");
      }
      const digest = fingerprint(account.token);
      if (account.id === current.accountId && digest === current.fingerprint) return;
      if (this.assignments.get(agentId) !== current || !(await updateClaudeToken(current.directory, account.token))) {
        throw new Error("Claude did not confirm the live account switch.");
      }
      if (this.assignments.get(agentId) === current) {
        this.assignments.set(agentId, { ...current, accountId, fingerprint: digest });
        this.previous = accountId;
      }
    } finally {
      this.switches.delete(agentId);
    }
  }

  async failover(agentId: string, reason: "quota" | "authentication", settings: Preferences) {
    const current = this.assignments.get(agentId);
    if (!current || settings.accountPolicy === "off") return false;
    if (reason === "quota") {
      this.cooldown.set(current.accountId, Date.now() + 30 * minute);
      // The probe learns the real reset time, which for a weekly limit can be days away.
      const failed = (await this.read()).find((account) => account.id === current.accountId);
      if (failed) await this.check(failed).catch(() => {});
    } else this.health.set(current.accountId, { status: "rejected", checkedAt: Date.now(), fingerprint: current.fingerprint });
    const tried = new Set([current.accountId]);
    // Confirm a candidate with a fresh probe before switching, so failover never lands on another limited account.
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = await this.select(settings, tried, true);
      if (!next) return false;
      tried.add(next.id);
      const known = this.limit(next.id, next.token);
      if (!known || Date.now() - known.checkedAt > minute) {
        await this.check(next).catch(() => {});
        // An unreachable probe keeps an old "ready", so require a result from this check before switching.
        const fresh = this.limit(next.id, next.token);
        if (!fresh || Date.now() - fresh.checkedAt > minute || !this.usable(next)) continue;
      }
      await this.move(agentId, next.id);
      return true;
    }
    return false;
  }
}
