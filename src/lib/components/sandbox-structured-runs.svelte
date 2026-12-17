<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import StatusBadge from '$lib/components/status-badge.svelte';
  import Timestamp from '$lib/components/timestamp.svelte';
  import RunActivityGantt from '$lib/components/runs/run-activity-gantt.svelte';
  import RunLogFacts from '$lib/components/runs/run-log-facts.svelte';
  import { navigate } from '$lib/router.svelte';
  import { t } from '$lib/i18n.svelte';
  import { activitiesWithOutcome, RunActivityFeed } from '$lib/run-activity-feed.svelte';
  import { sourceName } from '../../api/runs';
  import { RunStatus, type RunSummary } from '../../gen/agentcompose/v2/agentcompose_pb.js';
  import { compactIdentifier } from '../../model/identifiers';
  import { runDuration, runStartedAt, runState } from '../../model/run-list';
  import { timestampToISOString } from '../../model/timestamps';

  const INITIAL_RUN_WINDOW = 10;

  let {
    sandboxId,
    runs,
    onRawOnly,
  }: {
    sandboxId: string;
    runs: RunSummary[];
    onRawOnly?: () => void;
  } = $props();

  let visibleRunCount = $state(INITIAL_RUN_WINDOW);
  let feedsVersion = $state(0);
  let loadVersion = 0;
  let notifiedRawOnly = false;
  // Plain collections to avoid reactive reads inside the subscription effect restarting every stream.
  /* eslint-disable svelte/prefer-svelte-reactivity -- non-reactive stream registry */
  const feeds = new Map<string, RunActivityFeed>();
  const feedStatus = new Map<string, RunStatus>();
  /* eslint-enable svelte/prefer-svelte-reactivity */

  const chronologicalRuns = $derived([...runs].reverse());
  const visibleRuns = $derived.by(() => {
    if (chronologicalRuns.length <= visibleRunCount) return chronologicalRuns;
    const tail = chronologicalRuns.slice(-visibleRunCount);
    const tailIds = new Set(tail.map((run) => run.runId));
    const earlierActive = chronologicalRuns.filter((run) => !tailIds.has(run.runId) && isActive(run));
    return earlierActive.length ? [...earlierActive, ...tail] : tail;
  });
  const hiddenRunCount = $derived(Math.max(0, chronologicalRuns.length - visibleRuns.length));

  function isActive(run: RunSummary): boolean {
    return run.status === RunStatus.RUNNING || run.status === RunStatus.PENDING;
  }

  function feedFor(runId: string): RunActivityFeed | undefined {
    void feedsVersion;
    return feeds.get(runId);
  }

  onMount(() => () => {
    stopAll();
  });

  $effect(() => {
    if (!sandboxId) return;
    untrack(resetForSandbox);
  });

  $effect(() => {
    const waiting = visibleRuns.filter((run) => feedStatus.get(run.runId) !== run.status);
    if (!waiting.length) return;
    untrack(() => void syncFeeds(waiting));
  });

  $effect(() => {
    if (notifiedRawOnly || !visibleRuns.length) return;
    const loadedFeeds = visibleRuns.map((run) => feedFor(run.runId));
    if (loadedFeeds.every((feed) => feed?.loaded && feed.rawOnly)) {
      notifiedRawOnly = true;
      untrack(() => onRawOnly?.());
    }
  });

  function resetForSandbox(): void {
    loadVersion += 1;
    stopAll();
    feedsVersion += 1;
    visibleRunCount = INITIAL_RUN_WINDOW;
    notifiedRawOnly = false;
  }

  function stopAll(): void {
    for (const feed of feeds.values()) feed.stop();
    feeds.clear();
    feedStatus.clear();
  }

  async function syncFeeds(waiting: RunSummary[]): Promise<void> {
    const version = loadVersion;
    for (const run of waiting) {
      if (!feeds.has(run.runId)) feeds.set(run.runId, new RunActivityFeed(run.runId, run.projectId));
      feedStatus.set(run.runId, run.status);
    }
    feedsVersion += 1;
    for (const run of waiting.filter(isActive)) {
      const feed = feeds.get(run.runId);
      if (feed) void feed.start(true, { finalSeq: run.logSummary?.lastSeq, hasLogSummary: Boolean(run.logSummary) });
    }
    for (const run of waiting.filter((item) => !isActive(item))) {
      if (version !== loadVersion) return;
      const feed = feeds.get(run.runId);
      if (feed) await feed.start(false, { finalSeq: run.logSummary?.lastSeq, hasLogSummary: Boolean(run.logSummary) });
    }
  }
</script>

<div data-scroll-pane class="h-full space-y-4 overflow-y-auto pr-1">
  {#if hiddenRunCount > 0}
    <div>
      <button
        type="button"
        class="text-xs text-primary hover:underline"
        onclick={() => (visibleRunCount += INITIAL_RUN_WINDOW)}
        >{t('加载更早的 {count} 次运行', { count: hiddenRunCount })}</button
      >
    </div>
  {/if}

  {#each visibleRuns as run (run.runId)}
    {@const feed = feedFor(run.runId)}
    {@const state = runState(run.status)}
    <section class="space-y-2">
      <header class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
        <StatusBadge status={state} dotOnly />
        <button
          type="button"
          class="font-mono font-medium text-foreground hover:underline"
          onclick={() => navigate(`/runs/${encodeURIComponent(run.runId)}`)}
          >{run.runShortId || compactIdentifier(run.runId)}</button
        >
        <span>{sourceName(run.source)}</span>
        <span class="text-faint">·</span>
        <Timestamp value={runStartedAt(run)} />
        {#if runDuration(run)}
          <span class="text-faint">·</span>
          <span class="tabular-nums">{runDuration(run)}</span>
        {/if}
        <RunLogFacts summary={run.logSummary} incomplete={run.logIncomplete} />
      </header>
      {#if feed?.error}
        <p class="text-xs text-destructive">{feed.error}</p>
      {/if}
      {#if !feed?.loaded}
        <p class="text-xs text-muted-foreground">{t('加载中…')}</p>
      {:else}
        <RunActivityGantt
          activities={activitiesWithOutcome(feed, run)}
          startedAt={runStartedAt(run)}
          completedAt={timestampToISOString(run.completedAt || run.updatedAt)}
          running={isActive(run)}
        />
      {/if}
    </section>
  {/each}
</div>
