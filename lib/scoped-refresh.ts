/** One controller belongs to one immutable account/company/permission scope. */
export class ScopedRefreshError extends Error {
  readonly code: "refresh_disabled" | "refresh_scope_ended";
  constructor(code: "refresh_disabled" | "refresh_scope_ended", message: string) {
    super(message);
    this.name = "ScopedRefreshError";
    this.code = code;
  }
}

type Completion = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void };
function completion(): Completion {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  // A lifecycle cleanup may reject before an awaiting UI handler resumes.
  // Observe the original promise without turning its public result into success.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

export function createScopedRefresh<T>(options: {
  enabled: boolean;
  load: (signal: AbortSignal) => Promise<T>;
  onStart: () => void;
  onData: (data: T) => void;
  onError: (error: unknown) => void;
}) {
  type Run = { epoch: number; controller: AbortController; done: Completion };
  let live = false;
  let epoch = 0;
  let active: Run | null = null;
  let trailing: Completion | null = null;
  const current = (run: Run) => live && run.epoch === epoch && active === run;

  function start(done: Completion): Promise<void> {
    const run: Run = { epoch, controller: new AbortController(), done };
    active = run;
    void (async () => {
      try {
        options.onStart();
        const data = await options.load(run.controller.signal);
        if (!current(run)) return;
        options.onData(data);
        done.resolve();
      } catch (error) {
        if (!current(run)) return;
        run.controller.abort();
        try { options.onError(error); } finally { done.reject(error); }
      } finally {
        // An aborted, slow response must not unlock a newer scope/run.
        if (current(run)) {
          active = null;
          const next = trailing;
          trailing = null;
          if (next) start(next);
        }
      }
    })().catch(() => {});
    return done.promise;
  }

  function request(strict: boolean): Promise<void> {
    if (!options.enabled) return Promise.reject(new ScopedRefreshError("refresh_disabled", "当前账号未启用可刷新的业务数据，无法确认刷新结果"));
    if (!live) return Promise.reject(new ScopedRefreshError("refresh_scope_ended", "页面、公司或账号权限已切换，请在当前页面重新查看数据"));
    if (!active) return start(completion());
    if (!strict) return active.done.promise;
    // A read started before a mutation cannot certify post-mutation freshness.
    // Calls queued before the next read starts may share that next read only.
    trailing ??= completion();
    return trailing.promise;
  }

  return {
    activate() { if (!live) { live = true; epoch++; } },
    dispose() {
      live = false;
      epoch++;
      const previous = active;
      const next = trailing;
      active = null;
      trailing = null;
      const error = new ScopedRefreshError("refresh_scope_ended", "页面、公司或账号权限已切换，原刷新已停止");
      previous?.controller.abort();
      previous?.done.reject(error);
      next?.reject(error);
    },
    refresh: async () => { try { await request(false); } catch { /* Legacy background callers stay silent. */ } },
    refreshRequired: () => request(true),
  };
}

/** Do not treat a successful HTML/login page or malformed JSON as fresh data. */
export async function readRefreshJson(response: Response, fallback: string): Promise<Record<string, unknown>> {
  let payload: unknown;
  try { payload = await response.json(); } catch { throw new Error(response.ok ? "刷新返回的数据格式无效，请重新加载" : fallback); }
  if (!response.ok) throw new Error(payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string" ? payload.error : fallback);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("刷新返回的数据格式无效，请重新加载");
  return payload as Record<string, unknown>;
}

export function refreshRows(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("刷新返回的数据列表不完整，请重新加载");
  return value as Array<Record<string, unknown>>;
}
