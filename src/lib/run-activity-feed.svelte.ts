// 一次运行的活动：读结构化运行日志（运行中则持续跟随），增量折叠成活动行。
// 仅在老 daemon 或历史旧运行没有结构化日志时，隔离降级到 ListRunEvents。
import type { RunSummary } from '../gen/agentcompose/v2/agentcompose_pb.js';
import { followRunLogEntries } from '../api/run-log';
import { listRunEvents, listRunEventsTail } from '../api/runs';
import { RunActivityFolder, runOutcomeActivity } from '../model/run-activity';
import { runActivities, type RunActivity } from '../model/run-list';
import { t } from '$lib/i18n.svelte';

const APPLY_MS = 250;

/** 结构化日志的活动加上结果行（结果来自 RunSummary）。运行已结束时清除未配对工具调用的 pending 态。 */
export function activitiesWithOutcome(feed: RunActivityFeed | null, run: RunSummary | undefined): RunActivity[] {
  if (!feed) return [];
  const outcome = feed.structured && run ? runOutcomeActivity(run) : undefined;
  if (!outcome) return feed.activities;
  const settled = feed.activities.some((item) => item.pending)
    ? feed.activities.map((item) => (item.pending ? { ...item, pending: false } : item))
    : feed.activities;
  return [...settled, outcome];
}

export class RunActivityFeed {
  activities = $state<RunActivity[]>([]);
  /** 活动来自结构化运行日志；为 false 时来自旧 RunEvent（其中已有 STATUS 结果行）。 */
  structured = $state(false);
  /** 没有可展示的结构化活动（例如纯命令输出或旧格式纯文本日志），适合直接看原始日志。 */
  rawOnly = $state(false);
  loaded = $state(false);
  error = $state('');

  private folder: RunActivityFolder;
  private lastSeq = 0n;
  private sawOutput = false;
  private controller: AbortController | null = null;
  private timer = 0;
  private stopped = false;

  /** limit：只保留最后若干条活动（检视面板用）；不传则全部保留。 */
  constructor(
    readonly runId: string,
    readonly projectId: string,
    private readonly limit?: number,
  ) {
    this.folder = new RunActivityFolder(limit);
  }

  /**
   * 读到当前末尾；follow 为 true 时保持连接直到运行结束。可重复调用，从上次读到的位置继续。
   * 运行结束且已知最终序号（RunLogSummary.last_seq）时，若本地已读到该位置则不再多发一次请求。
   */
  async start(follow: boolean, options: { finalSeq?: bigint; hasLogSummary?: boolean } = {}): Promise<void> {
    this.controller?.abort();
    const { finalSeq, hasLogSummary = false } = options;
    if (!follow && finalSeq !== undefined && finalSeq > 0n && this.lastSeq >= finalSeq) {
      this.controller = null;
      this.apply();
      if (this.activities.length === 0 && this.sawOutput) this.rawOnly = true;
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.error = '';
    try {
      const result = await followRunLogEntries(
        this.runId,
        this.projectId,
        (chunk) => {
          if (chunk.entries.some((entry) => entry.entry.case === 'output')) this.sawOutput = true;
          const changed = this.folder.append(chunk.entries);
          this.lastSeq = chunk.lastSeq;
          if (!this.loaded) this.apply();
          else if (changed) this.schedule();
        },
        { follow, startSeq: this.lastSeq, signal: controller.signal },
      );
      if (controller.signal.aborted || this.stopped) return;
      if (result.kind === 'legacy' || (!hasLogSummary && !follow && this.lastSeq === 0n)) {
        const events = this.limit ? await listRunEventsTail(this.runId, this.limit) : await listRunEvents(this.runId);
        if (controller.signal.aborted || this.stopped) return;
        this.activities = this.trim(runActivities(events));
        // 旧事件为空时（如新 daemon 启动前即失败的运行），仍保留 structured=true 以补齐 RunSummary 结果行。
        this.structured = events.length === 0;
        this.rawOnly = result.kind === 'legacy' && events.length === 0;
        this.loaded = true;
        return;
      }
      this.apply();
      if (!follow && this.activities.length === 0 && this.sawOutput) this.rawOnly = true;
    } catch (cause) {
      if (!controller.signal.aborted) {
        this.error = cause instanceof Error ? cause.message : t('活动加载失败');
        this.loaded = true;
      }
    }
  }

  /** 切离页签时暂停跟随流，保留已读位置与活动列表，切回时从 lastSeq 续读。 */
  pause(): void {
    this.controller?.abort();
    this.controller = null;
    window.clearTimeout(this.timer);
    this.timer = 0;
  }

  stop(): void {
    this.stopped = true;
    this.pause();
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
    this.activities = this.folder.snapshot();
    this.structured = true;
    this.loaded = true;
  }

  private trim(activities: RunActivity[]): RunActivity[] {
    return this.limit ? activities.slice(-this.limit) : activities;
  }
}
