import type { EquityJob } from './equity-store.js';
import type { EquityAcquisition } from './equity-acquisition.js';
import { fail } from './equity-http.js';

export type EquityTasks = ReturnType<typeof createEquityTasks>;
export function createEquityTasks({ store, safe, options }: EquityAcquisition) {
  let active:
    | {
        id: string;
        controller: AbortController;
        task: Promise<void>;
        job: EquityJob | Record<string, unknown>;
      }
    | undefined;
  let closed = false;
  let accepting = false;
  const lastRefresh = store.refreshJob();
  if (lastRefresh?.status === 'loading')
    store.setRefreshJob({
      ...lastRefresh,
      status: 'interrupted',
      error: '更新已中断；已完成的缓存保留，选择剩余股票后再次更新。',
    });

  function busy() {
    return Boolean(active || accepting || options.externalBusy?.());
  }

  // Reserve the shared slot before the first asynchronous admission check.
  async function admit<T>(action: () => Promise<T>) {
    if (closed) fail(503, '研究服务正在关闭');
    if (busy()) fail(409, '已有研究或更新正在准备或执行');
    accepting = true;
    try {
      return await action();
    } finally {
      accepting = false;
    }
  }
  function start(
    id: string,
    job: EquityJob | Record<string, unknown>,
    work: (signal: AbortSignal) => Promise<void>,
  ) {
    if (active || !accepting) fail(409, '已有研究或更新正在执行');
    const controller = new AbortController();
    const running = { id, controller, task: Promise.resolve(), job };
    active = running;
    running.task = Promise.resolve()
      .then(() => work(controller.signal))
      .catch(() => {
        // Work functions normally persist detailed safe failures themselves.
        if ('researchDomain' in job) {
          const result = job as EquityJob;
          result.status = controller.signal.aborted ? 'cancelled' : 'failed';
          result.error = '运行未完成，已保存的证据保留。';
          store.finish(safe(result));
        } else
          store.setRefreshJob(
            safe({
              ...job,
              status: controller.signal.aborted ? 'cancelled' : 'failed',
              error: '更新未完成，已保存的缓存保留。',
            }),
          );
      })
      .finally(() => {
        if (active === running) active = undefined;
      });
  }

  function cancel(id: string) {
    if (!active || active.id !== id) return false;
    active.controller.abort(Error('User cancelled'));
    return true;
  }
  return {
    busy,
    admit,
    start,
    cancel,
    get activeJob() {
      return active?.job;
    },
    get closed() {
      return closed;
    },
    async wait() {
      await active?.task;
    },
    async close() {
      closed = true;
      active?.controller.abort();
      await active?.task;
    },
  };
}
