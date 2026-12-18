// 结构化运行日志 → 活动行。只读 RunLogEntry 的结构化字段，不解析日志文本。
import type {
  RunLogEntry,
  RunLogSummary,
  RunLogToolCall,
  RunLogToolResult,
} from '../gen/agentcompose/v2/agentcompose_pb.js';
import { RunStatus, type RunSummary } from '../gen/agentcompose/v2/agentcompose_pb.js';
import { RUN_STATE_LABEL, runState, type RunActivity } from './run-list';
import { timestampToISOString } from './timestamps';

const DETAIL_THRESHOLD = 96;
const MAX_NESTING_DEPTH = 4;

/**
 * 增量把结构化运行日志条目折叠成活动行：工具调用与它的结果合成一行（保留起止时间与嵌套层级），
 * 进程输出和用量不单独成行（输出在「原始日志」视图，用量由 RunSummary.log_summary 汇总）。
 * 传入 limit（如检视面板）时只保留末尾窗口，避免长运行在内存里无限累积历史条目。
 */
export class RunActivityFolder {
  private rows: RunActivity[] = [];
  private toolRows = new Map<string, { row: RunActivity; input?: string; depth: number }>();
  private toolDepths = new Map<string, number>();
  private rowToolKeys = new Map<RunActivity, string>();
  private readonly retainLimit: number | undefined;

  constructor(private readonly limit?: number) {
    // 保留略宽于展示上限的窗口，保证尾部尚未配对的 toolCall 仍能匹配到它的 toolResult。
    this.retainLimit = limit ? Math.max(limit * 4, 24) : undefined;
  }

  append(entries: RunLogEntry[]): boolean {
    let changed = false;
    for (const entry of entries) {
      if (this.pushEntry(entry)) changed = true;
    }
    if (changed && this.retainLimit && this.rows.length > this.retainLimit) {
      const removed = this.rows.splice(0, this.rows.length - this.retainLimit);
      for (const row of removed) {
        const key = this.rowToolKeys.get(row);
        if (!key) continue;
        this.rowToolKeys.delete(row);
        this.toolRows.delete(key);
        this.toolDepths.delete(key);
      }
    }
    return changed;
  }

  snapshot(): RunActivity[] {
    const view = this.limit ? this.rows.slice(-this.limit) : this.rows;
    return view.map((row) => ({ ...row }));
  }

  private pushEntry(entry: RunLogEntry): boolean {
    const base = { id: `log-${entry.seq}`, at: timestampToISOString(entry.createdAt) };
    const item = entry.entry;
    switch (item.case) {
      case 'userInput':
        this.rows.push({ ...base, kind: 'input', ...textWithDetail(item.value.text), failed: false });
        return true;
      case 'text':
        this.rows.push({ ...base, kind: 'reply', ...textWithDetail(item.value.text), failed: false });
        return true;
      case 'reasoning':
        this.rows.push({ ...base, kind: 'reasoning', ...textWithDetail(item.value.text), failed: false });
        return true;
      case 'toolCall': {
        const key = toolKey(entry, item.value.id);
        const parentDepth = item.value.parentId ? this.toolDepths.get(toolKey(entry, item.value.parentId)) : undefined;
        const depth = parentDepth !== undefined ? Math.min(parentDepth + 1, MAX_NESTING_DEPTH) : 0;
        const input = !item.value.command ? formatToolInput(item.value.inputJson) : undefined;
        const row: RunActivity = {
          ...base,
          depth: depth || undefined,
          toolKind: item.value.kind || undefined,
          kind: 'tool',
          text: toolCallText(item.value),
          detail: input,
          pending: true,
          failed: false,
        };
        this.toolRows.set(key, { row, input, depth });
        this.toolDepths.set(key, depth);
        this.rowToolKeys.set(row, key);
        this.rows.push(row);
        return true;
      }
      case 'toolResult': {
        const key = toolKey(entry, item.value.id);
        const entryRow = this.toolRows.get(key);
        const row = entryRow?.row ?? { ...base, kind: 'tool' as const, text: item.value.name, failed: false };
        applyToolResult(row, item.value, base.at, entryRow?.input);
        if (!entryRow) this.rows.push(row);
        else this.toolRows.delete(key);
        return true;
      }
      case 'error': {
        const raw = item.value.code ? `${item.value.code}: ${item.value.message}` : item.value.message;
        this.rows.push({
          ...base,
          kind: 'error',
          ...textWithDetail(raw),
          failed: item.value.severity !== 'warning',
        });
        return true;
      }
      case 'turnEnd':
        if (!item.value.stopReason) return false;
        this.rows.push({ ...base, kind: 'status', text: item.value.stopReason, failed: false });
        return true;
      case 'truncated':
        this.rows.push({
          ...base,
          kind: 'status',
          text: item.value.reasoning ? '推理已达记录上限，之后的推理不再记录' : '这里有一段日志缺失',
          translate: true,
          failed: false,
        });
        return true;
      default:
        return false;
    }
  }
}

/**
 * 运行日志只记录过程，结果在 RunSummary 里：已结束的运行在活动末尾补一行结果。
 * （旧的 RunEvent 里有 STATUS 事件，不需要这一行。）
 */
export function runOutcomeActivity(run: RunSummary): RunActivity | undefined {
  if (run.status === RunStatus.PENDING || run.status === RunStatus.RUNNING || run.status === RunStatus.UNSPECIFIED)
    return undefined;
  const failed = run.status === RunStatus.FAILED;
  return {
    id: `outcome-${run.runId}`,
    at: timestampToISOString(run.completedAt || run.updatedAt),
    kind: 'status',
    text: run.error || RUN_STATE_LABEL[runState(run.status)],
    translate: !run.error,
    failed,
    exitCode: failed ? run.exitCode : undefined,
  };
}

/** 工具调用的 ID 只在同一次调用（invocation）和同一轮（turn）内唯一。 */
function toolKey(entry: RunLogEntry, id: string): string {
  return `${entry.invocationId}\u0000${entry.turn}\u0000${id}`;
}

function toolCallText(call: RunLogToolCall): string {
  if (call.command) return call.command;
  const paths = call.changes.map((change) => change.path).filter(Boolean);
  return paths.length ? `${call.name} ${paths.join(', ')}` : call.name;
}

function applyToolResult(row: RunActivity, result: RunLogToolResult, endAt: string, input?: string): void {
  row.pending = false;
  if (endAt) row.endAt = endAt;
  row.exitCode = result.exitCode;
  row.failed = result.ok === false || (result.exitCode !== undefined && result.exitCode !== 0) || Boolean(result.error);
  const output = [result.error, result.output].filter(Boolean).join('\n\n');
  const detail = [input, output].filter(Boolean).join('\n\n---\n\n');
  if (detail) row.detail = detail;
}

function textWithDetail(raw: string): { text: string; detail?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: '' };
  const singleLine = trimmed.replace(/\s+/g, ' ');
  if (trimmed.includes('\n') || singleLine.length > DETAIL_THRESHOLD) return { text: singleLine, detail: trimmed };
  return { text: singleLine };
}

function formatToolInput(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '{}') return undefined;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
}

export type RunLogFact = { label: string; value: string; failed?: boolean };

/**
 * 运行日志的汇总（RunSummary.log_summary，运行结束后才有）→ 展示用的几项。
 * label 是界面文案，展示时翻译。
 */
export function runLogFacts(summary: RunLogSummary | undefined): RunLogFact[] {
  if (!summary) return [];
  const facts: RunLogFact[] = [];
  if (summary.turns) facts.push({ label: '轮次', value: String(summary.turns) });
  if (summary.toolCalls)
    facts.push({
      label: '工具调用',
      value: summary.toolFailures ? `${summary.toolCalls} / ✕${summary.toolFailures}` : String(summary.toolCalls),
      failed: summary.toolFailures > 0,
    });
  if (summary.inputTokens + summary.outputTokens + summary.reasoningTokens > 0n) {
    const parts = [`↑${compactCount(summary.inputTokens)}`, `↓${compactCount(summary.outputTokens)}`];
    if (summary.cachedTokens > 0n) parts.push(`⟳${compactCount(summary.cachedTokens)}`);
    facts.push({ label: 'Token', value: parts.join(' ') });
  }
  if (summary.costUsd > 0)
    facts.push({ label: '费用', value: `$${summary.costUsd.toFixed(summary.costUsd < 1 ? 4 : 2)}` });
  return facts;
}

function compactCount(value: bigint): string {
  const n = Number(value);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export type ActivityGanttRow = {
  item: RunActivity;
  /** 起止时间相对运行开始的时间偏移（ms）。 */
  startMs: number;
  durationMs: number;
  hasSpan: boolean;
  /** 在时间轴轨道上的百分比位置与宽度（0..100）。 */
  leftPct: number;
  widthPct: number;
  offsetLabel: string;
  durationLabel: string;
  /** 时间条太靠右时把时长标签摆到条的左侧，避免溢出裁切。 */
  labelOnLeft: boolean;
};

export type ActivityGanttTimeline = {
  totalMs: number;
  totalLabel: string;
  ticks: Array<{ pct: number; label: string }>;
  rows: ActivityGanttRow[];
};

export function formatSpanDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1_000) return `${Math.round(safe)}ms`;
  if (safe < 10_000) return `${(safe / 1_000).toFixed(2)}s`;
  if (safe < 60_000) return `${(safe / 1_000).toFixed(1)}s`;
  const totalSeconds = Math.round(safe / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

export function formatTimelineTick(ms: number): string {
  if (ms <= 0) return '0s';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const totalSeconds = Math.round(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}m${String(totalSeconds % 60).padStart(2, '0')}s`;
}

function parseMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * 把一组活动行投影到统一的时间轴（甘特图 / Trace 瀑布图）。
 * 工具调用使用精确的 [toolCall.createdAt, toolResult.createdAt] 区间；运行中未完成的工具延伸至 nowMs。
 */
export function buildActivityGantt(
  activities: RunActivity[],
  startedAt: string,
  options: { completedAt?: string; running?: boolean; nowMs?: number } = {},
): ActivityGanttTimeline {
  let minStart: number | undefined;
  let maxEnd: number | undefined;
  const noteStart = (ms: number | undefined): void => {
    if (ms !== undefined && (minStart === undefined || ms < minStart)) minStart = ms;
  };
  const noteEnd = (ms: number | undefined): void => {
    if (ms !== undefined && (maxEnd === undefined || ms > maxEnd)) maxEnd = ms;
  };

  noteStart(parseMs(startedAt));
  noteEnd(parseMs(options.completedAt));
  if (options.running) noteEnd(options.nowMs);

  for (const item of activities) {
    const at = parseMs(item.at);
    noteStart(at);
    noteEnd(at);
    noteEnd(parseMs(item.endAt));
  }

  const originMs = minStart ?? options.nowMs ?? 0;
  const maxEndMs = maxEnd ?? originMs + 1_000;
  const totalMs = Math.max(maxEndMs - originMs, 100);

  const ticks = [0, 25, 50, 75, 100].map((pct) => ({
    pct,
    label: formatTimelineTick((totalMs * pct) / 100),
  }));

  const rows: ActivityGanttRow[] = activities.map((item) => {
    const atMs = parseMs(item.at);
    const startMs = atMs !== undefined ? Math.min(totalMs, Math.max(0, atMs - originMs)) : 0;
    const endAtMs = parseMs(item.endAt);
    const hasSpan = Boolean(endAtMs !== undefined || (item.pending && options.running));
    const finishMs =
      endAtMs !== undefined
        ? Math.min(totalMs, Math.max(startMs, endAtMs - originMs))
        : item.pending && options.running
          ? totalMs
          : startMs;
    const durationMs = Math.max(0, finishMs - startMs);
    const leftPct = (startMs / totalMs) * 100;
    const rawWidthPct = hasSpan ? (durationMs / totalMs) * 100 : 0;
    const widthPct = hasSpan ? Math.min(100 - leftPct, Math.max(rawWidthPct, 0.7)) : 0;
    const rightEdgePct = leftPct + widthPct;
    return {
      item,
      startMs,
      durationMs,
      hasSpan,
      leftPct,
      widthPct,
      offsetLabel: startMs <= 0 ? '0s' : `+${formatTimelineTick(startMs)}`,
      durationLabel: hasSpan ? formatSpanDuration(durationMs) : '',
      labelOnLeft: rightEdgePct > 76,
    };
  });

  return {
    totalMs,
    totalLabel: formatSpanDuration(totalMs),
    ticks,
    rows,
  };
}

export function activityTextClass(item: RunActivity): string {
  if (item.failed) return 'text-destructive';
  if (item.kind === 'status' || item.kind === 'reasoning') return 'text-muted-foreground';
  return 'text-foreground';
}

export function activityDotClass(item: RunActivity, semantic = true): string {
  if (item.failed) return 'bg-destructive';
  if (item.pending) return 'bg-primary animate-pulse';
  if (semantic) {
    if (item.kind === 'tool') return 'bg-sky-500 dark:bg-sky-400';
    if (item.kind === 'reasoning') return 'bg-violet-500/80 dark:bg-violet-400/80';
    if (item.kind === 'reply') return 'bg-emerald-500/80 dark:bg-emerald-400/80';
  }
  return 'bg-faint/70';
}

export function activityBarClass(item: RunActivity): string {
  if (item.failed) return 'bg-destructive/80';
  if (item.pending) return 'bg-primary/80 animate-pulse';
  if (item.kind === 'tool') return 'bg-sky-500/75 dark:bg-sky-400/75';
  if (item.kind === 'reasoning') return 'bg-violet-500/75 dark:bg-violet-400/75';
  if (item.kind === 'reply') return 'bg-emerald-500/75 dark:bg-emerald-400/75';
  return 'bg-muted-foreground/50';
}

export function activityContentClass(kind: RunActivity['kind']): string {
  if (kind === 'tool') return 'font-mono text-[11.5px]';
  if (kind === 'reasoning') return 'italic';
  return '';
}

export function activityDisplayText(item: RunActivity, translate: (text: string) => string): string {
  return (item.translate ? translate(item.text) : item.text) || '—';
}
