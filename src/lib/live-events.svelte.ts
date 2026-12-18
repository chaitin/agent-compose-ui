// 实时变更通知：整个页面只开一条 SSE（UI server 的 /api/ui/v1/events/stream），
// UI server 再用一条 WatchEvents 订阅 daemon。通知只说「哪个运行 / sandbox / 自动化变了」，
// 页面收到后自己重取。available 为 false 时（daemon 不支持、未开启或连接中断）页面照常轮询。
import { apiPath } from '../paths';

export type LiveNotice = {
  type: string;
  project_id?: string;
  agent_name?: string;
  run_id?: string;
  scheduler_id?: string;
  scheduler_run_id?: string;
  sandbox_ids?: string[];
};

export type LiveListener = {
  onNotice?: (notice: LiveNotice) => void;
  /** 可能漏了通知（断线、daemon 要求重新同步，或刚恢复实时）：重取页面上的数据。 */
  onResync?: () => void;
};

const STREAM_PATH = '/api/ui/v1/events/stream';
/** 页面切换时先退订再订阅，留一会儿避免反复重连。 */
const LINGER_MS = 5_000;
/** 服务端拒绝（未登录、旧版本 UI server 没有这个接口）后，隔一段时间再试。 */
const RETRY_CLOSED_MS = 60_000;

class LiveEvents {
  available = $state(false);

  private source: EventSource | null = null;
  private listeners = new Set<LiveListener>();
  private lingerTimer = 0;
  private retryTimer = 0;
  /** 首次建连成功时不触发全量 onResync；只有曾建连后中断/不可用再恢复时才补同步。 */
  private hasConnected = false;
  private needsResync = false;

  subscribe(listener: LiveListener): () => void {
    this.listeners.add(listener);
    window.clearTimeout(this.lingerTimer);
    if (!this.source && !this.retryTimer) this.open();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      window.clearTimeout(this.lingerTimer);
      this.lingerTimer = window.setTimeout(() => this.close(), LINGER_MS);
    };
  }

  private open(): void {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource(apiPath(STREAM_PATH));
    this.source = source;
    source.addEventListener('state', (event) => {
      const { available } = parse<{ available?: boolean }>(event);
      const next = Boolean(available);
      const resumed = next && !this.available && this.needsResync;
      if (next) {
        this.hasConnected = true;
        this.needsResync = false;
      } else if (this.hasConnected) {
        this.needsResync = true;
      }
      this.available = next;
      // 断线或上游中断后恢复实时：中间的变化可能没收到，通知页面重取。
      if (resumed) this.emit((listener) => listener.onResync?.());
    });
    source.addEventListener('notice', (event) => {
      const notice = parse<LiveNotice>(event);
      const type = notice.type;
      if (type) this.emit((listener) => listener.onNotice?.({ ...notice, type }));
    });
    source.addEventListener('resync', () => this.emit((listener) => listener.onResync?.()));
    source.onerror = () => {
      // 网络中断时 EventSource 自己重连（CONNECTING）；非 200 应答则不再重连（CLOSED）。
      if (this.available || this.hasConnected) this.needsResync = true;
      this.available = false;
      if (source.readyState !== EventSource.CLOSED) return;
      this.source = null;
      if (this.listeners.size)
        this.retryTimer = window.setTimeout(() => {
          this.retryTimer = 0;
          if (this.listeners.size && !this.source) this.open();
        }, RETRY_CLOSED_MS);
    };
  }

  private close(): void {
    this.source?.close();
    this.source = null;
    window.clearTimeout(this.retryTimer);
    this.retryTimer = 0;
    this.available = false;
    this.hasConnected = false;
    this.needsResync = false;
  }

  private emit(call: (listener: LiveListener) => void): void {
    for (const listener of [...this.listeners]) call(listener);
  }
}

function parse<T>(event: Event): Partial<T> {
  try {
    return JSON.parse((event as MessageEvent<string>).data) as Partial<T>;
  } catch {
    return {};
  }
}

export const liveEvents = new LiveEvents();

/** 合并一小段时间内的多次调用：一批通知只触发一次重取。 */
export function debounce(call: () => void, ms: number): { (): void; cancel(): void } {
  let timer = 0;
  const run = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(call, ms);
  };
  run.cancel = () => window.clearTimeout(timer);
  return run;
}

export type LiveRefreshOptions = {
  /** 过滤关心的实时通知；返回 true 才触发刷新。可在回调中记录变更的资源 ID。 */
  match: (notice: LiveNotice) => boolean;
  /** 断线重连或服务端要求重新同步时的钩子（在触发刷新前调用）。 */
  onResync?: () => void;
  /** 执行实际刷新；运行期间若再次收到通知，会在本次结束后自动补刷一次。 */
  refresh: () => void | Promise<void>;
  /** 当前页面正在主加载或手动刷新时返回 true：延后重试而不是丢弃通知。 */
  isBusy?: () => boolean;
  /** 防抖间隔（ms），同时用作 busy 态重试间隔。 */
  debounceMs: number;
};

/**
 * 统一的列表页实时刷新订阅：集中处理 debounce、后台挂起切回前台补刷、
 * 在途防重入与 trailing rerun，避免各页面重复样板以及并发覆盖/漏通知。
 */
export function subscribeLiveRefresh(options: LiveRefreshOptions): () => void {
  let disposed = false;
  let inFlight = false;
  let pending = false;
  let staleWhileHidden = false;
  let retryTimer = 0;

  const run = async (): Promise<void> => {
    if (disposed) return;
    if (document.hidden) {
      staleWhileHidden = true;
      return;
    }
    if (inFlight) {
      pending = true;
      return;
    }
    if (options.isBusy?.()) {
      pending = true;
      window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => void run(), options.debounceMs);
      return;
    }
    staleWhileHidden = false;
    pending = false;
    inFlight = true;
    try {
      await options.refresh();
    } finally {
      inFlight = false;
      if (!disposed && pending) {
        pending = false;
        schedule();
      }
    }
  };

  const schedule = debounce(() => void run(), options.debounceMs);
  const unsubscribe = liveEvents.subscribe({
    onNotice: (notice) => {
      if (options.match(notice)) schedule();
    },
    onResync: () => {
      options.onResync?.();
      schedule();
    },
  });
  const onVisible = () => {
    if (!document.hidden && (staleWhileHidden || pending)) schedule();
  };
  document.addEventListener('visibilitychange', onVisible);

  return () => {
    disposed = true;
    unsubscribe();
    schedule.cancel();
    window.clearTimeout(retryTimer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
