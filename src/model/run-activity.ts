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

/**
 * 把运行日志条目折叠成活动行：工具调用与它的结果合成一行，进程输出和用量不单独成行
 * （输出在「运行日志」页签，用量由 RunSummary.log_summary 汇总）。
 */
export function activitiesFromLogEntries(entries: RunLogEntry[]): RunActivity[] {
  const activities: RunActivity[] = [];
  const toolRows = new Map<string, RunActivity>();
  for (const entry of entries) {
    const base = { id: `log-${entry.seq}`, at: timestampToISOString(entry.createdAt) };
    const item = entry.entry;
    switch (item.case) {
      case 'userInput':
        activities.push({ ...base, kind: 'input', text: item.value.text, failed: false });
        break;
      case 'text':
        activities.push({ ...base, kind: 'reply', text: item.value.text, failed: false });
        break;
      case 'reasoning':
        activities.push({ ...base, kind: 'reasoning', text: item.value.text, failed: false });
        break;
      case 'toolCall': {
        const row: RunActivity = { ...base, kind: 'tool', text: toolCallText(item.value), failed: false };
        toolRows.set(toolKey(entry, item.value.id), row);
        activities.push(row);
        break;
      }
      case 'toolResult': {
        const call = toolRows.get(toolKey(entry, item.value.id));
        const row = call ?? { ...base, kind: 'tool' as const, text: item.value.name, failed: false };
        applyToolResult(row, item.value);
        if (!call) activities.push(row);
        break;
      }
      case 'error':
        activities.push({
          ...base,
          kind: 'error',
          text: item.value.code ? `${item.value.code}: ${item.value.message}` : item.value.message,
          failed: item.value.severity !== 'warning',
        });
        break;
      case 'turnEnd':
        if (item.value.stopReason)
          activities.push({ ...base, kind: 'status', text: item.value.stopReason, failed: false });
        break;
      case 'truncated':
        activities.push({
          ...base,
          kind: 'status',
          text: item.value.reasoning ? '推理已达记录上限，之后的推理不再记录' : '这里有一段日志缺失',
          translate: true,
          failed: false,
        });
        break;
      default:
        break;
    }
  }
  return activities;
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

function applyToolResult(row: RunActivity, result: RunLogToolResult): void {
  row.exitCode = result.exitCode;
  row.failed = result.ok === false || (result.exitCode !== undefined && result.exitCode !== 0) || Boolean(result.error);
  const detail = [result.error, result.output].filter(Boolean).join('\n\n');
  if (detail) row.detail = detail;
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
