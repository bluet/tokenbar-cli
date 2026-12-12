// host-record.ts — test-only: the OpenClaw gateway's account status record, as the host keeps it, so a test sees
// what the host would hold after the plugin's reports. Only the record rules, never the health function.
// Left out: the host's two guards on who may still report. The host ignores a task's report once that task is no
// longer the current one (:742) and a stop's report once the stop's lease is revoked (:959). taskCtx and stopCtx
// here always accept, so a test on this record shows nothing about a retired task or a finished stop.
//
// Mirrors openclaw 2026.11.5 (installed package, read 2026-11-20):
//   dist/server-channels-BBmplMvf.mjs  setRuntime :402-415 (merge; lifecycle kept "blocked" while terminal unless
//                                      "starting" or an explicit ready recovery; else derived from restartPending /
//                                      connected); setRuntimeFromTaskStatus :416-421 (an aborted task's patch is
//                                      stripped first); setStoppedRuntime :422-430; the start record :704-716; the
//                                      task's setStatus :742; stopAccount's own setStatus, unstripped, :959.
//   dist/channel-status-patches-DTtY3k0T.mjs  sanitizeAbortedTaskStatusPatch :55-71.
// The same rules in the published 2026.10.8 package (dist/server-channels-sS8V28T3.mjs :394-422, :755, :988;
// dist/channel-status-patches-KSwTPCE-.mjs :55-71).

export type Record_ = Record<string, unknown>;

export class HostRecord {
  record: Record_;
  /** Every patch the plugin handed to a setStatus, as sent (before any stripping). */
  readonly sent: Record_[] = [];

  constructor(readonly accountId = "default") {
    this.record = { accountId };
  }

  /** setRuntime :402-415. */
  set(patch: Record_): Record_ {
    const cur = this.record;
    const explicitReady = Object.hasOwn(patch, "lifecycle") && patch.lifecycle === "ready" && Object.hasOwn(patch, "terminalDisconnect") && patch.terminalDisconnect === undefined;
    const lifecycle =
      cur.lifecycle === "blocked" && cur.terminalDisconnect === true && patch.lifecycle !== "starting" && !explicitReady
        ? "blocked"
        : (patch.lifecycle ?? (patch.restartPending === true ? "recovering" : patch.connected === true ? "ready" : undefined));
    this.record = { ...cur, ...patch, ...(lifecycle ? { lifecycle } : {}), accountId: this.accountId };
    return this.record;
  }

  /** setRuntimeFromTaskStatus :416-421 with sanitizeAbortedTaskStatusPatch :55-71. */
  fromTask(patch: Record_, signal: AbortSignal): Record_ {
    this.sent.push(patch);
    if (!signal.aborted) return this.set(patch);
    const n: Record_ = { ...patch };
    for (const k of ["running", "restartPending", "reconnectAttempts", "lastStartAt", "lastStopAt", "lifecycle"]) delete n[k];
    if (n.connected === true) for (const k of ["connected", "lastConnectedAt", "lastEventAt", "lastTransportActivityAt"]) delete n[k];
    if (n.lastError === null && this.record.lastError) delete n.lastError;
    return this.set(n);
  }

  /** stopAccount's context: runChannelAccountStop's setStatus is setRuntime itself, not stripped (:959). */
  fromStop(patch: Record_): Record_ {
    this.sent.push(patch);
    return this.set(patch);
  }

  /** The record written just before startAccount is called (:704-716). The host writes no `configured` there. */
  start(now = Date.now()): void {
    this.set({ enabled: true, running: true, lifecycle: "starting", restartPending: false, lastStartAt: now, lastError: null, ingressUnavailable: undefined, terminalDisconnect: undefined, reconnectAttempts: 0 });
  }

  /** setStoppedRuntime :422-430, as the host writes it after a stop (:1020) or after startAccount ends (:784). */
  stopped(extra: Record_ = {}): void {
    this.set({ running: false, lifecycle: extra.restartPending === true ? "recovering" : "stopped", ...(typeof this.record.connected === "boolean" ? { connected: false } : {}), ...extra });
  }

  /** A startAccount context whose setStatus behaves as the host's task callback (:742). */
  taskCtx(account: unknown, signal: AbortSignal): never {
    return {
      cfg: {},
      accountId: this.accountId,
      account,
      runtime: {},
      abortSignal: signal,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      getStatus: () => this.record,
      setStatus: (next: Record_) => this.fromTask(next, signal),
    } as never;
  }

  /** A stopAccount context (runChannelAccountStop: the account context plus the stop's own setStatus, :959). */
  stopCtx(account: unknown, signal: AbortSignal): never {
    return {
      cfg: {},
      accountId: this.accountId,
      account,
      runtime: {},
      abortSignal: signal,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      getStatus: () => this.record,
      setStatus: (next: Record_) => this.fromStop(next),
    } as never;
  }
}
