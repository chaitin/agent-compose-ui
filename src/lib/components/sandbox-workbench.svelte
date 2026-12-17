<script lang="ts">
  import { onMount } from 'svelte';
  import * as Tabs from '$lib/components/ui/tabs';
  import { Button } from '$lib/components/ui/button';
  import { Textarea } from '$lib/components/ui/textarea';
  import CopyableText from '$lib/components/copyable-text.svelte';
  import CopyLinkButton from '$lib/components/copy-link-button.svelte';
  import RunLogViewer from '$lib/components/run-log-viewer.svelte';
  import SandboxConversation from '$lib/components/sandbox-conversation.svelte';
  import SandboxLogRuns from '$lib/components/sandbox-log-runs.svelte';
  import SandboxStructuredRuns from '$lib/components/sandbox-structured-runs.svelte';
  import StatusBadge from '$lib/components/status-badge.svelte';
  import Timestamp from '$lib/components/timestamp.svelte';
  import XtermView from '$lib/components/xterm-view.svelte';
  import { runStreams, type AgentStreamState } from '$lib/run-stream.svelte';
  import { t } from '$lib/i18n.svelte';
  import { openInteractiveTerminal, type InteractiveTerminal } from '../../api/exec';
  import {
    getSandboxContext,
    listSandboxHistoryCells,
    listSandboxHistoryEvents,
    refreshSandboxHistoryCells,
    resumeSandboxContext,
    stopSandboxContext,
    watchSandbox,
    type SandboxContextDetail,
    type SandboxHistoryCell,
    type SandboxHistoryEvent,
    type SandboxRunTarget,
  } from '../../api/sessions';
  import { listRuns } from '../../api/runs';
  import { listProjectSummaries } from '../../api/projects';
  import {
    SandboxWatchEventType,
    type RunSummary,
    type WatchSandboxResponse,
  } from '../../gen/agentcompose/v2/agentcompose_pb.js';
  import { compactIdentifier } from '../../model/identifiers';
  import { jupyterEntryHref } from '../../model/jupyter';
  import { stoppedRuntimePresentation } from '../../model/stopped-runtime';
  import { conversationTurns, type ConversationTurn } from '../../model/conversation';
  import type { EventTimelineItem } from '../../model/event-detail';
  import { formatBeijingTime } from '../../time';
  import ExternalLink from '@lucide/svelte/icons/external-link';

  let {
    sandboxId,
    initialTab,
    embedded = false,
    contextLogEntries = [],
  }: {
    sandboxId: string;
    initialTab?: 'conversation' | 'logs' | 'terminal';
    embedded?: boolean;
    contextLogEntries?: EventTimelineItem[];
  } = $props();

  let sandbox = $state<SandboxContextDetail | null>(null);
  let runs = $state<RunSummary[]>([]);
  /** 项目 ID → 项目名。自动化开的 sandbox 里没有智能体运行，项目名只能按 ID 查。 */
  let projectNames = $state<Record<string, string>>({});
  const projectName = $derived(runs[0]?.projectName || projectNames[sandbox?.projectId ?? ''] || '');
  let projectNamesRequested = false;

  $effect(() => {
    if (!sandbox?.projectId || projectName || projectNamesRequested) return;
    projectNamesRequested = true;
    void listProjectSummaries()
      .then((projects) => {
        projectNames = Object.fromEntries(projects.map((project) => [project.projectId, project.name]));
      })
      .catch(() => {
        // 项目名只是辅助信息，查不到时这一栏留空。
      });
  });
  let conversationRuns = $state<RunSummary[]>([]);
  let historyEvents = $state<SandboxHistoryEvent[]>([]);
  let historyCells = $state<SandboxHistoryCell[]>([]);
  let turns = $state<ConversationTurn[]>([]);
  let target = $state<SandboxRunTarget | undefined>();
  let selectedTargetKey = $state('');
  let tab = $state<'conversation' | 'logs' | 'terminal'>('logs');
  let logView = $state<'structured' | 'raw'>('structured');
  let logViewPinned = false;
  let loading = $state(true);
  let action = $state('');
  let error = $state('');
  let message = $state('');
  let submitting = $state(false);
  let loadedSandboxId = '';
  let finalizedOperationId = '';
  let terminal = $state<InteractiveTerminal | null>(null);
  let terminalState = $state('未连接');
  let terminalError = $state('');
  let terminalLines = $state<string[]>([]);
  let terminalConnectionVersion = 0;
  let terminalAutoKey = '';
  let terminalAutoAttempts = 0;
  let terminalRetryTimer: number | undefined;
  let contextLogQuery = $state('');
  let liveEntries = $state<EventTimelineItem[]>([]);
  let liveEntrySeq = 0;
  let discoveringRuns = false;

  const activeStream = $derived(runStreams.forSandbox(sandboxId));
  const hasConversation = $derived(conversationRuns.length > 0 || Boolean(activeStream?.prompt));
  const legacyHistoryEntries = $derived(
    historyCells
      .filter((cell) => (!runs.length || !cell.runId) && (cell.source.trim() || cell.output.trim()))
      .map((cell) => ({
        id: `history-cell-${cell.id}`,
        createdAt: cell.createdAt,
        type: 'history.cell',
        message: [cell.source.trim(), cell.output.trim()].filter(Boolean).join('\n'),
      })),
  );
  const sortedLogEntries = $derived(
    [...contextLogEntries, ...liveEntries, ...historyEvents, ...legacyHistoryEntries].sort(
      (left, right) => sortTime(left) - sortTime(right),
    ),
  );
  const fallbackLogLines = $derived(
    sortedLogEntries.flatMap((entry) => {
      const head = `[${formatBeijingTime(entry.createdAt)}]${entry.type ? ` ${entry.type}` : ''}`;
      const body = entry.message ? entry.message.split('\n') : [];
      return [head, ...body];
    }),
  );
  const targets = $derived.by(() => {
    const values = runs
      .filter((run) => run.projectId && run.agentName)
      .map((run) => ({ projectId: run.projectId, agentName: run.agentName }));
    if (target) values.unshift(target);
    return [...new Map(values.map((value) => [targetKey(value), value])).values()];
  });
  const selectedTarget = $derived(
    targets.find((item) => targetKey(item) === selectedTargetKey) ?? targets[0] ?? target,
  );
  const jupyterHref = $derived(jupyterEntryHref(sandbox));
  const normalizedStatus = $derived(sandbox?.status.trim().toLowerCase() ?? '');
  const runnable = $derived(normalizedStatus === 'running');
  const resumable = $derived(normalizedStatus === 'stopped');
  const terminalAvailable = $derived(normalizedStatus !== 'failed' && normalizedStatus !== 'deleting');
  const stoppedRuntime = $derived(sandbox ? stoppedRuntimePresentation(sandbox) : null);

  onMount(() => () => {
    window.clearTimeout(terminalRetryTimer);
    terminalConnectionVersion += 1;
    terminal?.close();
  });

  $effect(() => {
    const targetSandboxId = sandboxId;
    if (targetSandboxId && targetSandboxId !== loadedSandboxId) {
      loadedSandboxId = targetSandboxId;
      liveEntries = [];
      void load(targetSandboxId);
    }
  });

  $effect(() => {
    const watchedSandboxId = sandboxId;
    if (!watchedSandboxId) return;
    const controller = new AbortController();
    void watchSandbox(
      watchedSandboxId,
      (event) => handleSandboxWatchEvent(watchedSandboxId, event),
      controller.signal,
    ).catch((cause) => {
      if (!controller.signal.aborted) console.warn('sandbox subscription disconnected', cause);
    });
    return () => controller.abort();
  });

  $effect(() => {
    const stream = activeStream;
    if (stream && !stream.running && stream.operationId !== finalizedOperationId) {
      finalizedOperationId = stream.operationId;
      void finalizeStream(stream);
    }
  });

  $effect(() => {
    const key = tab === 'terminal' && runnable && sandbox ? sandboxId : '';
    if (key && key !== terminalAutoKey) {
      terminalAutoKey = key;
      terminalAutoAttempts = 0;
      queueMicrotask(() => connectTerminal(true));
    } else if (!key) {
      terminalAutoKey = '';
      terminalAutoAttempts = 0;
      window.clearTimeout(terminalRetryTimer);
    }
  });

  async function load(targetSandboxId: string): Promise<void> {
    loading = true;
    error = '';
    logView = 'structured';
    logViewPinned = false;
    resetTerminal();
    try {
      const [nextSandbox, nextRuns, nextHistoryEvents, cells] = await Promise.all([
        getSandboxContext(targetSandboxId),
        listRuns({ sandboxId: targetSandboxId, limit: 200 }),
        listSandboxHistoryEvents(targetSandboxId),
        listSandboxHistoryCells(targetSandboxId),
      ]);
      if (loadedSandboxId !== targetSandboxId) return;
      const nextTarget = firstTarget(nextRuns) ?? sandboxTarget(nextSandbox);
      const nextTurns = conversationTurns(cells);
      const nextConversationRuns = conversationRunsFor(nextRuns, nextTurns);
      sandbox = nextSandbox;
      runs = nextRuns;
      conversationRuns = nextConversationRuns;
      historyEvents = nextHistoryEvents;
      historyCells = cells;
      turns = nextTurns;
      target = nextTarget;
      selectedTargetKey = targetKey(nextTarget ?? firstTarget(nextRuns));
      const conversationAvailable = nextConversationRuns.length > 0;
      const logsAvailable =
        nextRuns.length > 0 || nextHistoryEvents.length > 0 || cells.length > 0 || contextLogEntries.length > 0;
      tab =
        initialTab === 'terminal'
          ? 'terminal'
          : initialTab === 'conversation' && conversationAvailable
            ? 'conversation'
            : logsAvailable || !conversationAvailable
              ? 'logs'
              : 'conversation';
    } catch (cause) {
      if (loadedSandboxId !== targetSandboxId) return;
      error = errorMessage(cause);
      sandbox = null;
      runs = [];
      conversationRuns = [];
      historyEvents = [];
      historyCells = [];
      turns = [];
    } finally {
      if (loadedSandboxId === targetSandboxId) loading = false;
    }
  }

  function handleSandboxWatchEvent(watchedSandboxId: string, event: WatchSandboxResponse): void {
    if (watchedSandboxId !== sandboxId) return;
    if (event.eventType === SandboxWatchEventType.CELL_OUTPUT && event.chunk) {
      liveEntries = [
        ...liveEntries,
        { id: `live-${liveEntrySeq++}`, createdAt: new Date().toISOString(), type: '', message: event.chunk },
      ];
      return;
    }
    if (event.eventType === SandboxWatchEventType.CELL_STARTED) {
      void discoverRunsFromWatch(watchedSandboxId, false);
      return;
    }
    if (event.eventType === SandboxWatchEventType.CELL_COMPLETED) {
      void discoverRunsFromWatch(watchedSandboxId, true);
    }
  }

  async function discoverRunsFromWatch(watchedSandboxId: string, refreshCompletedState: boolean): Promise<void> {
    if (discoveringRuns) return;
    discoveringRuns = true;
    try {
      const [nextRuns, cells] = await Promise.all([
        listRuns({ sandboxId: watchedSandboxId, limit: 200 }),
        refreshSandboxHistoryCells(watchedSandboxId),
      ]);
      if (watchedSandboxId !== sandboxId) return;
      const nextTurns = conversationTurns(cells);
      runs = nextRuns;
      historyCells = cells;
      turns = nextTurns;
      conversationRuns = conversationRunsFor(nextRuns, nextTurns);
      if (refreshCompletedState) sandbox = await getSandboxContext(watchedSandboxId);
    } catch (cause) {
      console.warn('refresh runs after sandbox event failed', cause);
    } finally {
      discoveringRuns = false;
    }
  }

  async function sendMessage(): Promise<void> {
    const prompt = message.trim();
    if (!prompt || !selectedTarget || !runnable || submitting || activeStream?.running) return;
    message = '';
    error = '';
    submitting = true;
    tab = 'conversation';
    try {
      await runStreams.start({ ...selectedTarget, prompt, sandboxId });
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      submitting = false;
    }
  }

  function handleComposerKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    void sendMessage();
  }

  function cancelActiveStream(): void {
    if (activeStream?.running) runStreams.cancel(activeStream);
  }

  async function finalizeStream(stream: AgentStreamState): Promise<void> {
    try {
      const [nextRuns, cells, nextSandbox] = await Promise.all([
        listRuns({ sandboxId, limit: 200 }),
        refreshSandboxHistoryCells(sandboxId),
        getSandboxContext(sandboxId),
      ]);
      const nextTurns = conversationTurns(cells);
      const nextConversationRuns = conversationRunsFor(nextRuns, nextTurns);
      runs = nextRuns;
      conversationRuns = nextConversationRuns;
      historyCells = cells;
      turns = nextTurns;
      sandbox = nextSandbox;
      if (activeStream?.prompt) tab = 'conversation';
      error = '';
    } catch (cause) {
      error = t('本轮执行已完成，但刷新运行失败：{error}', { error: errorMessage(cause) });
    } finally {
      if (stream.phase !== 'failed') runStreams.dismiss(stream);
    }
  }

  async function stop(): Promise<void> {
    if (!sandbox || action) return;
    action = 'stop';
    try {
      sandbox = { ...sandbox, ...(await stopSandboxContext(sandboxId)) };
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      action = '';
    }
  }

  async function resume(): Promise<void> {
    if (!sandbox || action) return;
    action = 'resume';
    try {
      sandbox = { ...sandbox, ...(await resumeSandboxContext(sandboxId)) };
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      action = '';
    }
  }

  function connectTerminal(automatic = false): void {
    if (!sandbox || terminal) return;
    window.clearTimeout(terminalRetryTimer);
    if (automatic) terminalAutoAttempts += 1;
    terminalError = '';
    terminalLines = [];
    terminalState = t('连接中');
    const version = ++terminalConnectionVersion;
    let connection: InteractiveTerminal | null = null;
    connection = openInteractiveTerminal(sandboxId, {
      onData: (data) => (terminalLines = [...terminalLines, data]),
      onState: (state) => {
        terminalState = t(state);
        if (state === '已连接') terminalError = '';
      },
      onError: (messageText) => {
        if (version !== terminalConnectionVersion) return;
        const retry = automatic && terminalAutoAttempts < 2 && tab === 'terminal' && runnable;
        terminalConnectionVersion += 1;
        connection?.close();
        terminal = null;
        terminalError = messageText;
        terminalState = t(retry ? '正在重试' : '连接失败');
        if (retry) terminalRetryTimer = window.setTimeout(() => connectTerminal(true), 600);
      },
      onClose: () => {
        if (version === terminalConnectionVersion) terminal = null;
      },
    });
    terminal = connection;
  }

  function resetTerminal(): void {
    window.clearTimeout(terminalRetryTimer);
    terminalConnectionVersion += 1;
    terminal?.close();
    terminal = null;
    terminalState = t('未连接');
    terminalError = '';
    terminalLines = [];
  }

  function downloadContextLog(): void {
    const url = URL.createObjectURL(new Blob([fallbackLogLines.join('\n')], { type: 'text/plain' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `sandbox-${compactIdentifier(sandboxId)}.log`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function firstTarget(items: RunSummary[]): SandboxRunTarget | undefined {
    const run = items.find((item) => item.projectId && item.agentName);
    return run ? { projectId: run.projectId, agentName: run.agentName } : undefined;
  }

  function sandboxTarget(value: SandboxContextDetail): SandboxRunTarget | undefined {
    return value.projectId && value.agentName ? { projectId: value.projectId, agentName: value.agentName } : undefined;
  }

  function targetKey(value: SandboxRunTarget | undefined): string {
    return value ? `${value.projectId}\u0000${value.agentName}` : '';
  }

  function conversationRunsFor(items: RunSummary[], conversationHistory: ConversationTurn[]): RunSummary[] {
    const ids = new Set(conversationHistory.map((turn) => turn.runId).filter(Boolean));
    return items.filter((run) => ids.has(run.runId));
  }

  function sortTime(entry: { createdAt: string }): number {
    const parsed = Date.parse(entry.createdAt);
    return Number.isNaN(parsed) ? 0 : parsed;
  }

  const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : t('请求失败'));
</script>

<section data-sandbox-workbench class="flex min-h-0 min-w-0 flex-1 flex-col {embedded ? 'h-full' : ''}">
  {#if error}<div data-page-error class="mb-3 shrink-0 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
      {error}
    </div>{/if}
  {#if loading}
    <div class="flex min-h-48 flex-1 items-center justify-center text-sm text-muted-foreground">
      {t('正在加载 Sandbox…')}
    </div>
  {:else if sandbox}
    <div
      data-page-header={!embedded ? '' : undefined}
      data-sandbox-context-bar
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 {embedded
        ? 'mb-2'
        : 'mb-3 rounded-lg border border-border bg-card px-3 py-2'}"
    >
      <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 class="truncate text-sm font-semibold">{sandbox.agentName || sandbox.title || t('Sandbox')}</h2>
        <StatusBadge status={sandbox.status} />
        {#if projectName || !sandbox.projectId}<span class="truncate text-xs text-muted-foreground"
            >{projectName || t('未关联项目')}</span
          >{/if}<CopyableText
          value={sandbox.id}
          display={compactIdentifier(sandbox.id)}
          label="Sandbox ID"
          class="font-mono text-xs text-muted-foreground"
        /><Timestamp value={sandbox.updatedAt} class="hidden text-xs text-muted-foreground sm:inline" />
      </div>
      {#if runnable || resumable || jupyterHref || !embedded}<div
          data-sandbox-actions
          class="flex w-full shrink-0 flex-wrap justify-end gap-2 sm:w-auto"
        >
          {#if runnable}<Button variant="outline" size="sm" disabled={Boolean(action)} onclick={stop}
              >{t('停止')}</Button
            >{:else if resumable}<Button class="w-full sm:w-auto" size="sm" disabled={Boolean(action)} onclick={resume}
              >{t('恢复')}</Button
            >{/if}
          {#if jupyterHref}<Button
              variant="outline"
              size="sm"
              href={jupyterHref}
              target="_blank"
              rel="noopener noreferrer">Jupyter <ExternalLink class="size-3.5" /></Button
            >{/if}
          {#if !embedded}<CopyLinkButton />{/if}
        </div>{/if}
    </div>

    {#if stoppedRuntime}<div
        data-stopped-runtime-state
        class="mb-3 flex shrink-0 flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs {stoppedRuntime.status ===
        'failed'
          ? 'border-destructive/30 bg-destructive/10 text-destructive'
          : stoppedRuntime.status === 'pending'
            ? 'border-warning/30 bg-warning/10'
            : 'border-border bg-muted/40 text-muted-foreground'}"
      >
        <StatusBadge status={stoppedRuntime.status} label={stoppedRuntime.label} />
        <span class="min-w-0 break-words">
          {stoppedRuntime.status === 'failed' ? stoppedRuntime.description : t(stoppedRuntime.description)}
        </span>
        {#if sandbox.stoppedRuntimeReleasedAt}<Timestamp
            value={sandbox.stoppedRuntimeReleasedAt}
            class="ml-auto"
          />{/if}
      </div>{/if}

    {#if !embedded}<details class="mb-3 shrink-0 rounded-md border border-border bg-card px-3 py-2 text-xs">
        <summary class="cursor-pointer text-muted-foreground">{t('环境信息')}</summary>
        <dl class="mt-3 grid gap-3 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <dt class="text-muted-foreground">{t('运行方式')}</dt>
            <dd class="mt-1">{sandbox.driver || '—'}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground">{t('镜像')}</dt>
            <dd class="mt-1 break-all">{sandbox.guestImage || '—'}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground">{t('创建时间')}</dt>
            <dd class="mt-1"><Timestamp value={sandbox.createdAt} mode="full" /></dd>
          </div>
          <div>
            <dt class="text-muted-foreground">{t('工作目录')}</dt>
            <dd class="mt-1 break-all font-mono">{sandbox.workspacePath || '—'}</dd>
          </div>
        </dl>
      </details>{/if}

    <Tabs.Root bind:value={tab} class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <Tabs.List data-tab-scroll class="justify-start">
          {#if runs.length || contextLogEntries.length || liveEntries.length || historyEvents.length || historyCells.length}<Tabs.Trigger
              value="logs">{t('运行日志')}</Tabs.Trigger
            >{/if}
          {#if hasConversation || runnable}<Tabs.Trigger value="conversation">{t('对话')}</Tabs.Trigger>{/if}
          {#if terminalAvailable}<Tabs.Trigger value="terminal">{t('终端')}</Tabs.Trigger>{/if}
        </Tabs.List>
        {#if tab === 'logs' && runs.length}
          <div
            role="group"
            aria-label={t('日志视图')}
            class="inline-flex h-8 items-center rounded-lg bg-muted p-0.5 text-xs text-muted-foreground"
          >
            <button
              type="button"
              aria-pressed={logView === 'structured'}
              class="rounded-md px-2.5 py-1 transition-colors {logView === 'structured'
                ? 'bg-background font-medium text-foreground shadow-2xs'
                : 'hover:text-foreground'}"
              onclick={() => {
                logViewPinned = true;
                logView = 'structured';
              }}>{t('结构化')}</button
            >
            <button
              type="button"
              aria-pressed={logView === 'raw'}
              class="rounded-md px-2.5 py-1 transition-colors {logView === 'raw'
                ? 'bg-background font-medium text-foreground shadow-2xs'
                : 'hover:text-foreground'}"
              onclick={() => {
                logViewPinned = true;
                logView = 'raw';
              }}>{t('原始日志')}</button
            >
          </div>
        {/if}
      </div>

      <Tabs.Content value="conversation" class="mt-3 min-h-0 flex-1 overflow-hidden">
        <SandboxConversation runs={conversationRuns} {turns} {activeStream} />
      </Tabs.Content>
      <Tabs.Content value="logs" class="mt-3 min-h-0 flex-1 overflow-hidden">
        {#if runs.length}
          {#if logView === 'raw'}
            <SandboxLogRuns
              {sandboxId}
              {runs}
              {activeStream}
              legacyCells={historyCells.filter((cell) => !cell.runId)}
              onError={(message) => (error = message)}
            />
          {:else}
            <SandboxStructuredRuns
              {sandboxId}
              {runs}
              onRawOnly={() => {
                if (!logViewPinned) logView = 'raw';
              }}
            />
          {/if}
        {:else}<RunLogViewer
            query={contextLogQuery}
            lines={fallbackLogLines}
            loadedLineCount={fallbackLogLines.length}
            onQuery={(value) => (contextLogQuery = value)}
            onDownload={downloadContextLog}
          />{/if}
      </Tabs.Content>

      <Tabs.Content value="terminal" class="mt-3 min-h-0 flex-1 overflow-hidden">
        <div
          data-terminal-panel
          class="flex h-full min-h-[22rem] flex-col overflow-hidden rounded-lg border border-border bg-[#121722]"
        >
          <div
            class="flex shrink-0 items-center justify-between border-b border-white/10 px-3 py-2 text-xs text-white/70"
          >
            <span>{terminalState}</span>{#if runnable && !terminal}<Button
                variant="outline"
                size="sm"
                onclick={() => connectTerminal(false)}
                >{t(terminalState === t('连接失败') ? '重新连接' : '连接')}</Button
              >{:else if !runnable}<span>{t('恢复后可连接')}</span>{/if}
          </div>
          {#if terminalError}<div
              class="shrink-0 border-b border-red-300/15 bg-red-500/10 px-3 py-2 text-xs text-red-100"
            >
              {terminalError}
            </div>{/if}
          <div class="min-h-0 flex-1 p-2">
            <XtermView
              lines={terminalLines}
              fontSize={15}
              interactive
              onData={(data) => terminal?.send(data)}
              onResize={(cols, rows) => terminal?.resize(cols, rows)}
            />
          </div>
        </div>
      </Tabs.Content>
    </Tabs.Root>

    {#if tab === 'conversation' && runnable && selectedTarget}<div
        data-composer
        class="mt-3 flex shrink-0 flex-col gap-2 sm:flex-row"
      >
        {#if targets.length > 1}<select
            bind:value={selectedTargetKey}
            aria-label={t('继续运行的智能体')}
            class="h-9 rounded-md border border-input bg-background px-2 text-sm"
            >{#each targets as item (targetKey(item))}<option value={targetKey(item)}>{item.agentName}</option
              >{/each}</select
          >{/if}
        <Textarea
          bind:value={message}
          class="max-h-40 min-h-10 resize-none py-2"
          rows={1}
          placeholder={t('输入消息，Shift + Enter 换行')}
          disabled={submitting || Boolean(activeStream?.running)}
          onkeydown={handleComposerKeydown}
        />
        <Button
          class="sm:shrink-0"
          variant={activeStream?.running ? 'outline' : 'default'}
          disabled={!activeStream?.running && (!message.trim() || submitting)}
          onclick={() => (activeStream?.running ? cancelActiveStream() : void sendMessage())}
          >{t(activeStream?.running ? '取消本轮' : '发送')}</Button
        >
      </div>{/if}
  {/if}
</section>
