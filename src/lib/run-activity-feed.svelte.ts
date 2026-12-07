// 一次运行的活动：读结构化运行日志（运行中则持续跟随），折叠成活动行。
// 没有结构化日志的旧运行或旧 daemon，退回到已弃用的 ListRunEvents。
import type { RunLogEntry, RunSummary } from '../gen/agentcompose/v2/agentcompose_pb.js';
import { followRunLogEntries } from '../api/run-log';
import { listRunEvents, listRunEventsTail } from '../api/runs';
import { activitiesFromLogEntries, runOutcomeActivity } from '../model/run-activity';
import { runActivities, type RunActivity } from '../model/run-list';
import { t } from '$lib/i18n.svelte';

const APPLY_MS = 250;

/** 结构化日志的活动加上结果行（结果来自 RunSummary）。 */
export function activitiesWithOutcome(feed: RunActivityFeed | null, run: RunSummary | undefined): RunActivity[] {
  if (!feed) return [];
  const outcome = feed.structured && run ? runOutcomeActivity(run) : undefined;
  return outcome ? [...feed.activities, outcome] : feed.activities;
}

export class RunActivityFeed {
  activities = $state<RunActivity[]>([]);
  /** 活动来自结构化运行日志；为 false 时来自旧的 RunEvent（其中已经有结果行）。 */
  structured = $state(false);
  loaded = $state(false);
  error = $state('');

  private entries: RunLogEntry[] = [];
  private lastSeq = 0n;
  private controller: AbortController | null = null;
  private timer = 0;
  private stopped = false;

  /** limit：只保留最后若干条活动（检视面板用）；不传则全部保留。 */
  constructor(
    readonly runId: string,
    readonly projectId: string,
    private readonly limit?: number,
  ) {}

  /** 读到当前末尾；follow 为 true 时保持连接直到运行结束。可重复调用，从上次读到的位置继续。 */
  async start(follow: boolean): Promise<void> {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.error = '';
    try {
      const result = await followRunLogEntries(
        this.runId,
        this.projectId,
        (chunk) => {
          // 进程输出和用量不成行（见 activitiesFromLogEntries）：不留在内存里，长时间运行也不会越积越多。
          this.entries.push(...chunk.entries.filter(isActivityEntry));
          this.lastSeq = chunk.lastSeq;
          if (!this.loaded) this.apply();
          else this.schedule();
        },
        { follow, startSeq: this.lastSeq, signal: controller.signal },
      );
      if (controller.signal.aborted || this.stopped) return;
      // 一条都没读到：可能是旧 daemon 上没有日志的运行（应答里既无文本也无条目）。
      if (result.kind === 'legacy' || this.lastSeq === 0n) {
        const events = this.limit ? await listRunEventsTail(this.runId, this.limit) : await listRunEvents(this.runId);
        if (controller.signal.aborted || this.stopped) return;
        this.activities = this.trim(runActivities(events));
        this.structured = false;
        this.loaded = true;
        return;
      }
      this.apply();
    } catch (cause) {
      if (!controller.signal.aborted) {
        this.error = cause instanceof Error ? cause.message : t('活动加载失败');
        this.loaded = true;
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.controller?.abort();
    window.clearTimeout(this.timer);
    this.timer = 0;
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = window.setTimeout(() => {
      this.timer = 0;
      this.apply();
    }, APPLY_MS);
  }

  private apply(): void {
    if (this.stopped) return;
    window.clearTimeout(this.timer);
    this.timer = 0;
    this.activities = this.trim(activitiesFromLogEntries(this.entries));
    this.structured = true;
    this.loaded = true;
  }

  private trim(activities: RunActivity[]): RunActivity[] {
    return this.limit ? activities.slice(-this.limit) : activities;
  }
}

function isActivityEntry(entry: RunLogEntry): boolean {
  return entry.entry.case !== 'output' && entry.entry.case !== 'usage';
}
