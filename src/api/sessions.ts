import {
  RunEventKind,
  RunMessageRole,
  RunStatus,
  type RunEvent,
  type RunMessage,
  type RunSummary,
  type Sandbox,
  type WatchSandboxResponse,
} from '../gen/agentcompose/v2/agentcompose_pb.js';
import { isUnimplemented } from './run-log';
import { runClient, sandboxClient } from './client';
import { presentAgentOutput } from '../model/agent-output';
import { timestampToISOString as timestampString } from '../model/timestamps';
import { sandboxStatusFromString, sandboxStatusToString } from './proto-enums';

export enum CellType {
  UNSPECIFIED = 0,
  SHELL = 1,
  JAVASCRIPT = 2,
  PYTHON = 3,
  AGENT = 4,
}
export type SandboxContext = {
  id: string;
  title: string;
  status: string;
  driver: string;
  projectId: string;
  agentName: string;
  guestImage: string;
  workspacePath: string;
  triggerSource: string;
  createdAt: string;
  updatedAt: string;
  cellCount: number;
  eventCount: number;
  notebookUrl: string;
  proxyPath: string;
  stoppedRuntimePolicy: string;
  stoppedRuntimeState: string;
  stoppedRuntimeLastError: string;
  stoppedRuntimeReleasedAt: string;
  tags: Array<{ name: string; value: string }>;
};
export type SandboxContextDetail = SandboxContext;
export type SandboxHistoryCell = {
  id: string;
  runId?: string;
  source: string;
  output: string;
  type: CellType;
  exitCode: number;
  success: boolean;
  createdAt: string;
  agent: string;
  agentSessionId: string;
  stopReason: string;
  running: boolean;
  /** 没有消息记录的运行，用它日志的末尾代替；只用于对话的兜底，不进运行日志。 */
  logFallback?: boolean;
};
export type SandboxHistoryEvent = { id: string; type: string; level: string; message: string; createdAt: string };
export type SandboxRunTarget = { projectId: string; agentName: string };

// Temporary source-compatible aliases for older model helpers. New UI code uses the Sandbox names above.
export type WorkSession = SandboxContext;
export type WorkSessionDetail = SandboxContextDetail;
export type WorkSessionCell = SandboxHistoryCell;
export type WorkSessionEvent = SandboxHistoryEvent;
export type WorkSessionRunTarget = SandboxRunTarget;

export const listSandboxContexts = listWorkSessions;
export const getSandboxContext = getWorkSession;
export const stopSandboxContext = stopWorkSession;
export const resumeSandboxContext = resumeWorkSession;
export const listSandboxHistoryCells = listWorkSessionCells;
export const refreshSandboxHistoryCells = refreshWorkSessionCells;
export const listSandboxHistoryEvents = listWorkSessionEvents;
export const getSandboxRunTarget = getWorkSessionRunTarget;

export async function watchSandbox(
  id: string,
  onEvent: (event: WatchSandboxResponse) => void,
  signal?: AbortSignal,
): Promise<void> {
  for await (const event of sandboxClient.watchSandbox({ sandboxId: id }, { signal })) onEvent(event);
}

export async function listWorkSessions(
  limit = 50,
  offset = 0,
  filter: { projectId?: string; status?: string[] } = {},
): Promise<{ sessions: WorkSession[]; hasMore: boolean; totalCount: number }> {
  const response = await sandboxClient.listSandboxes({
    limit: Math.min(500, limit),
    offset,
    projectId: filter.projectId,
    status: (filter.status ?? []).map(sandboxStatusFromString),
  });
  return {
    sessions: response.sandboxes.map(sessionFromSandbox),
    hasMore: offset + response.sandboxes.length < response.total,
    totalCount: response.total,
  };
}
/**
 * ListSandboxes 不能按智能体筛选：需要这种筛选时把符合其它条件的 sandbox 全部读回来，由调用方自己筛。
 * 最多读 maxItems 个；truncated 表示后面还有没读的。
 */
export async function listAllSandboxContexts(
  filter: { projectId?: string; status?: string[] } = {},
  maxItems = 2000,
): Promise<{ sessions: WorkSession[]; truncated: boolean }> {
  const sessions: WorkSession[] = [];
  for (;;) {
    const page = await listWorkSessions(500, sessions.length, filter);
    sessions.push(...page.sessions);
    if (!page.hasMore || !page.sessions.length) return { sessions, truncated: false };
    if (sessions.length >= maxItems) return { sessions, truncated: true };
  }
}
export async function getWorkSession(
  id: string,
  _options: { includeProxy?: boolean } = {},
): Promise<WorkSessionDetail> {
  const response = await sandboxClient.getSandbox({ sandboxId: id });
  if (!response.sandbox) throw new Error('Sandbox 不存在');
  return {
    ...sessionFromSandbox(response.sandbox),
    proxyPath: response.sandbox.proxyPath,
    notebookUrl: response.sandbox.notebookUrl,
  };
}
export async function getWorkSessionProxy(id: string) {
  const value = await getWorkSession(id);
  return { proxyPath: value.proxyPath, notebookUrl: value.notebookUrl };
}
export async function getWorkSessionStatus(id: string): Promise<WorkSession> {
  return getWorkSession(id);
}
export async function stopWorkSession(id: string): Promise<WorkSession> {
  const response = await sandboxClient.stopSandbox({ sandboxId: id });
  if (!response.sandbox) throw new Error('停止 Sandbox 失败');
  return sessionFromSandbox(response.sandbox);
}
export async function resumeWorkSession(id: string): Promise<WorkSession> {
  const response = await sandboxClient.resumeSandbox({ sandboxId: id });
  if (!response.sandbox) throw new Error('恢复 Sandbox 失败');
  return sessionFromSandbox(response.sandbox);
}

type WorkSessionHistory = { cells: WorkSessionCell[]; events: WorkSessionEvent[] };
const historyRequests = new Map<string, Promise<WorkSessionHistory>>();
type SandboxRuns = Awaited<ReturnType<typeof runClient.listRuns>>['runs'];
const sandboxRunRequests = new Map<string, Promise<SandboxRuns>>();

export async function listWorkSessionCells(id: string): Promise<WorkSessionCell[]> {
  return (await workSessionHistory(id)).cells;
}
export async function refreshWorkSessionCells(id: string): Promise<WorkSessionCell[]> {
  historyRequests.delete(id);
  sandboxRunRequests.delete(id);
  return listWorkSessionCells(id);
}
export async function listWorkSessionEvents(id: string): Promise<WorkSessionEvent[]> {
  return (await workSessionHistory(id)).events;
}

/**
 * 已弃用的 ListSandboxRunEvents，只给没有结构化运行日志的运行补充活动和状态。
 * daemon 支持 ListRunMessages 时，结构化日志的文本视图已经包含工具调用与错误；
 * 只有 sandbox 里还有早于运行日志的已结束运行（没有 log_summary）时才需要读。
 */
export async function listSandboxExecutionEvents(id: string): Promise<RunEvent[]> {
  if (await runMessagesSupport(id)) {
    const runs = await runsForSandbox(id);
    if (!runs.some(predatesRunLog)) return [];
  }
  return listSandboxRunEventsPages(id);
}

async function listSandboxRunEventsPages(id: string): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  let offset = 0;
  for (;;) {
    const response = await runClient.listSandboxRunEvents({ sandboxId: id, limit: 500, offset });
    events.push(...response.events);
    if (offset + response.events.length >= response.total || response.events.length === 0) break;
    offset += response.events.length;
  }
  return events;
}

function predatesRunLog(run: RunSummary): boolean {
  const finished = run.status !== RunStatus.PENDING && run.status !== RunStatus.RUNNING;
  return finished && !run.logSummary;
}

/** 首次遇到不支持 ListRunMessages 的 daemon 后记住结果，之后直接走旧接口。 */
let runMessagesSupported: boolean | undefined;

let runMessagesProbe: Promise<boolean> | undefined;

/**
 * 还不知道 daemon 是否支持 ListRunMessages 时，先用只取一条的请求探一次（整个页面只探一次）。
 * 不能等对话历史来判断：两者同时加载，旧 daemon 上正在跑的运行会因此拿不到活动。
 */
function runMessagesSupport(sandboxId: string): Promise<boolean> {
  if (runMessagesSupported !== undefined) return Promise.resolve(runMessagesSupported);
  runMessagesProbe ??= runClient.listRunMessages({ sandboxId, limit: 1 }).then(
    () => (runMessagesSupported = true),
    (cause: unknown) => {
      runMessagesProbe = undefined;
      if (!isUnimplemented(cause)) throw cause;
      return (runMessagesSupported = false);
    },
  );
  return runMessagesProbe;
}

/** sandbox 里所有运行的对话消息；daemon 不支持 ListRunMessages 时返回 null。 */
async function listSandboxMessages(id: string): Promise<RunMessage[] | null> {
  if (runMessagesSupported === false) return null;
  const messages: RunMessage[] = [];
  let pageToken = '';
  try {
    do {
      const response = await runClient.listRunMessages({ sandboxId: id, limit: 500, pageToken });
      messages.push(...response.messages);
      pageToken = response.nextPageToken;
    } while (pageToken);
  } catch (cause) {
    if (!isUnimplemented(cause)) throw cause;
    runMessagesSupported = false;
    return null;
  }
  runMessagesSupported = true;
  return messages;
}

function workSessionHistory(id: string): Promise<WorkSessionHistory> {
  const existing = historyRequests.get(id);
  if (existing) return existing;
  const request = loadWorkSessionHistory(id);
  historyRequests.set(id, request);
  const clear = () => setTimeout(() => historyRequests.delete(id), 1000);
  void request.then(clear, clear);
  return request;
}

async function loadWorkSessionHistory(id: string): Promise<WorkSessionHistory> {
  const runs = await runsForSandbox(id);
  const legacyResponse = await sandboxClient.listSandboxHistory({ sandboxId: id });
  const legacyHistory = historyFromSandboxResponse(legacyResponse);
  if (!runs.length) {
    return legacyHistory;
  }
  const firstV2RunAt = timestampString(runs[0].createdAt);
  const messages = await listSandboxMessages(id);
  const history = messages ? historyFromMessages(runs, messages) : await historyFromRunEvents(id, legacyHistory);
  const { cells, events } = history;
  for (const run of runs) {
    if (!history.runIdsWithMessages.has(run.runId)) {
      const cell = await logFallbackCell(run);
      if (cell) cells.push(cell);
    }
  }
  cells.push(...legacyHistory.cells.filter((cell) => isBeforeV2History(cell.createdAt, firstV2RunAt)));
  events.push(...legacyHistory.events.filter((event) => isBeforeV2History(event.createdAt, firstV2RunAt)));
  cells.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  events.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  return { cells, events };
}

type RunHistory = WorkSessionHistory & { runIdsWithMessages: Set<string> };

/** ListRunMessages：消息本身只有文本；成败和退出码取自运行的结果（RunSummary）。 */
function historyFromMessages(runs: SandboxRuns, messages: RunMessage[]): RunHistory {
  const runById = new Map(runs.map((run) => [run.runId, run]));
  const cells: WorkSessionCell[] = [];
  const events: WorkSessionEvent[] = [];
  const runIdsWithMessages = new Set<string>();
  for (const message of messages) {
    runIdsWithMessages.add(message.runId);
    const run = runById.get(message.runId);
    const user = message.role === RunMessageRole.USER;
    const success = run ? run.status === RunStatus.SUCCEEDED : true;
    cells.push({
      id: message.id,
      runId: message.runId,
      source: user ? message.text : '',
      output: user ? '' : presentAgentOutput(message.text),
      type: CellType.AGENT,
      exitCode: run?.exitCode ?? 0,
      success,
      createdAt: timestampString(message.createdAt),
      agent: message.agent,
      agentSessionId: '',
      stopReason: success || message.stopReason === 'completed' ? '' : message.stopReason,
      running: false,
    });
  }
  for (const run of runs) {
    if (run.status === RunStatus.PENDING || run.status === RunStatus.RUNNING) continue;
    events.push({
      id: `${run.runId}-status`,
      type: 'run.status',
      level: run.status === RunStatus.FAILED ? 'error' : 'info',
      message: run.error || RunStatus[run.status].toLowerCase(),
      createdAt: timestampString(run.completedAt || run.updatedAt),
    });
  }
  return { cells, events, runIdsWithMessages };
}

/** 旧 daemon：从已弃用的 ListSandboxRunEvents 取消息和状态，并把旧 Sandbox 历史里的输出并回对应运行。 */
async function historyFromRunEvents(id: string, legacyHistory: WorkSessionHistory): Promise<RunHistory> {
  const cells: WorkSessionCell[] = [];
  const events: WorkSessionEvent[] = [];
  const runIdsWithMessages = new Set<string>();
  const runIdByLegacyCellId = new Map<string, string>();
  let offset = 0;
  for (;;) {
    const response = await runClient.listSandboxRunEvents({ sandboxId: id, limit: 500, offset });
    for (const runId of response.historyAvailableRunIds) runIdsWithMessages.add(runId);
    for (const item of response.events) {
      if (item.kind === RunEventKind.USER_MESSAGE || item.kind === RunEventKind.AGENT_MESSAGE)
        cells.push({
          id: item.id,
          runId: item.runId,
          source: item.kind === RunEventKind.USER_MESSAGE ? item.text : '',
          output: item.kind === RunEventKind.AGENT_MESSAGE ? presentAgentOutput(item.text) : '',
          type: CellType.AGENT,
          exitCode: item.exitCode,
          success: item.success,
          createdAt: timestampString(item.createdAt),
          agent: item.agent,
          agentSessionId: '',
          stopReason: item.success || item.stopReason === 'completed' ? '' : item.stopReason,
          running: false,
        });
      else if (item.kind === RunEventKind.STATUS) {
        const legacyCellId = statusCellId(item.payloadJson);
        if (legacyCellId) runIdByLegacyCellId.set(legacyCellId, item.runId);
        events.push({
          id: item.id,
          type: 'run.status',
          level: item.success ? 'info' : 'error',
          message: item.stopReason || item.payloadJson,
          createdAt: timestampString(item.createdAt),
        });
      }
    }
    const next = offset + response.events.length;
    if (next >= response.total || response.events.length === 0) break;
    offset = next;
  }
  mergeLegacyRunOutputs(cells, legacyHistory.cells, runIdByLegacyCellId);
  return { cells, events, runIdsWithMessages };
}

/** 没有消息记录的运行：对话里用它日志的末尾 1000 行兜底。运行日志页签自己读日志，不复用这一份。 */
async function logFallbackCell(run: SandboxRuns[number]): Promise<WorkSessionCell | undefined> {
  let logs = '';
  for await (const chunk of runClient.followRunLogs({
    runId: run.runId,
    projectId: run.projectId,
    follow: false,
    tailLines: 1000,
    tailSet: true,
  }))
    logs += chunk.data;
  if (!logs) return undefined;
  return {
    id: `${run.runId}-legacy-log`,
    source: '',
    output: logs,
    type: CellType.AGENT,
    exitCode: 0,
    success: true,
    createdAt: timestampString(run.createdAt),
    agent: run.agentName,
    agentSessionId: '',
    stopReason: '旧运行：仅日志记录',
    running: false,
    logFallback: true,
  };
}

function statusCellId(payloadJson: string): string {
  if (!payloadJson.trim()) return '';
  try {
    const payload = JSON.parse(payloadJson) as { cellId?: unknown };
    return typeof payload.cellId === 'string' ? payload.cellId.trim() : '';
  } catch {
    return '';
  }
}

function mergeLegacyRunOutputs(
  cells: WorkSessionCell[],
  legacyCells: WorkSessionCell[],
  runIdByLegacyCellId: Map<string, string>,
): void {
  for (const legacyCell of legacyCells) {
    const runId = runIdByLegacyCellId.get(legacyCell.id);
    if (!runId) continue;
    const runCells = cells.filter((cell) => cell.runId === runId);
    const hasSource = runCells.some((cell) => cell.source.trim());
    const outputCell = runCells.find((cell) => cell.output.trim());
    const hasOutput = Boolean(outputCell);
    if (
      outputCell &&
      legacyCell.output.length > outputCell.output.length &&
      legacyCell.output.includes(outputCell.output)
    )
      outputCell.output = legacyCell.output;
    if ((hasSource || !legacyCell.source.trim()) && (hasOutput || !legacyCell.output.trim())) continue;
    cells.push({
      ...legacyCell,
      runId,
      source: hasSource ? '' : legacyCell.source,
      output: hasOutput ? '' : legacyCell.output,
    });
  }
}
export async function getWorkSessionRunTarget(id: string): Promise<WorkSessionRunTarget | undefined> {
  const run = await latestRunForSandbox(id);
  if (run) return { projectId: run.projectId, agentName: run.agentName };
  const response = await sandboxClient.getSandbox({ sandboxId: id });
  const projectId = response.sandbox?.projectId.trim() ?? '';
  const agentName = response.sandbox?.agentName.trim() ?? '';
  return projectId && agentName ? { projectId, agentName } : undefined;
}
async function latestRunForSandbox(id: string) {
  const runs = await runsForSandbox(id);
  return runs[runs.length - 1];
}
async function runsForSandbox(id: string) {
  let request = sandboxRunRequests.get(id);
  if (!request) {
    request = loadRunsForSandbox(id);
    sandboxRunRequests.set(id, request);
    const clear = () => setTimeout(() => sandboxRunRequests.delete(id), 1000);
    void request.then(clear, clear);
  }
  return request;
}
async function loadRunsForSandbox(id: string): Promise<SandboxRuns> {
  const runs: SandboxRuns = [];
  let offset = 0;
  for (;;) {
    const response = await runClient.listRuns({ sandboxId: id, limit: 200, offset });
    runs.push(...response.runs);
    if (response.runs.length < 200) break;
    offset += response.runs.length;
  }
  return runs.sort(
    (left, right) =>
      runTimeValue(timestampString(left.createdAt)) - runTimeValue(timestampString(right.createdAt)) ||
      left.runId.localeCompare(right.runId),
  );
}
function legacyCellType(value: string): CellType {
  switch (value.trim().toLowerCase()) {
    case 'shell':
      return CellType.SHELL;
    case 'javascript':
      return CellType.JAVASCRIPT;
    case 'python':
      return CellType.PYTHON;
    default:
      return CellType.AGENT;
  }
}
function historyFromSandboxResponse(
  response: Awaited<ReturnType<typeof sandboxClient.listSandboxHistory>>,
): WorkSessionHistory {
  return {
    cells: response.cells.map((item) => ({
      id: item.id,
      source: item.source,
      output: presentAgentOutput(item.output || [item.stdout, item.stderr].filter(Boolean).join('\n')),
      type: legacyCellType(item.type),
      exitCode: item.exitCode,
      success: item.success,
      createdAt: timestampString(item.createdAt),
      agent: item.agent,
      agentSessionId: item.agentThreadId,
      stopReason: item.success ? '' : item.stopReason || '旧 Sandbox 历史',
      running: item.running,
    })),
    events: response.events.map((item) => ({
      id: item.id,
      type: item.type,
      level: item.level,
      message: item.message,
      createdAt: timestampString(item.createdAt),
    })),
  };
}
function isBeforeV2History(createdAt: string, firstV2RunAt: string): boolean {
  return !createdAt || !firstV2RunAt || runTimeValue(createdAt) < runTimeValue(firstV2RunAt);
}
function runTimeValue(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}
function sessionFromSandbox(item: Sandbox): WorkSession {
  return {
    id: item.sandboxId,
    title: item.title,
    status: sandboxStatusToString(item.status),
    driver: item.driver,
    projectId: item.projectId,
    agentName: item.agentName,
    guestImage: item.image,
    workspacePath: item.workspacePath,
    triggerSource: item.triggerSource,
    createdAt: timestampString(item.createdAt),
    updatedAt: timestampString(item.updatedAt),
    cellCount: item.cellCount,
    eventCount: item.eventCount,
    notebookUrl: item.notebookUrl,
    proxyPath: item.proxyPath,
    stoppedRuntimePolicy: item.stoppedRuntimePolicy,
    stoppedRuntimeState: item.stoppedRuntimeState,
    stoppedRuntimeLastError: item.stoppedRuntimeLastError,
    stoppedRuntimeReleasedAt: timestampString(item.stoppedRuntimeReleasedAt),
    tags: item.tags.map((v) => ({ name: v.name, value: v.value })),
  };
}
