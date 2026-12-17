<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { t } from '$lib/i18n.svelte';
  import { buildActivityGantt, type ActivityGanttRow } from '../../../model/run-activity';
  import { RUN_ACTIVITY_LABEL, type RunActivity } from '../../../model/run-list';

  const DEFAULT_VISIBLE = 200;

  let {
    activities,
    startedAt,
    completedAt = '',
    running = false,
  }: {
    activities: RunActivity[];
    startedAt: string;
    completedAt?: string;
    running?: boolean;
  } = $props();

  let showAll = $state(false);
  let nowMs = $state(Date.now());

  $effect(() => {
    void startedAt;
    showAll = false;
  });

  $effect(() => {
    if (!running) return;
    nowMs = Date.now();
    const timer = window.setInterval(() => {
      if (!document.hidden) nowMs = Date.now();
    }, 250);
    return () => window.clearInterval(timer);
  });

  const hiddenCount = $derived(showAll ? 0 : Math.max(0, activities.length - DEFAULT_VISIBLE));
  const visible = $derived(hiddenCount > 0 ? activities.slice(-DEFAULT_VISIBLE) : activities);
  const timeline = $derived(
    buildActivityGantt(visible, startedAt, {
      completedAt: completedAt || undefined,
      running,
      nowMs: running ? nowMs : undefined,
    }),
  );

  function textClass(item: RunActivity): string {
    if (item.failed) return 'text-destructive';
    if (item.kind === 'status' || item.kind === 'reasoning') return 'text-muted-foreground';
    return 'text-foreground';
  }

  function dotClass(item: RunActivity): string {
    if (item.failed) return 'bg-destructive';
    if (item.pending) return 'bg-primary animate-pulse';
    if (item.kind === 'tool') return 'bg-sky-500 dark:bg-sky-400';
    if (item.kind === 'reasoning') return 'bg-violet-500/80 dark:bg-violet-400/80';
    if (item.kind === 'reply') return 'bg-emerald-500/80 dark:bg-emerald-400/80';
    return 'bg-faint/70';
  }

  function barClass(item: RunActivity): string {
    if (item.failed) return 'bg-destructive/80';
    if (item.pending) return 'bg-primary/80 animate-pulse';
    if (item.kind === 'tool') return 'bg-sky-500/75 dark:bg-sky-400/75';
    if (item.kind === 'reasoning') return 'bg-violet-500/75 dark:bg-violet-400/75';
    if (item.kind === 'reply') return 'bg-emerald-500/75 dark:bg-emerald-400/75';
    return 'bg-muted-foreground/50';
  }

  function rowText(item: RunActivity): string {
    return (item.translate ? t(item.text) : item.text) || '—';
  }

  function badgeText(row: ActivityGanttRow): string {
    const parts: string[] = [];
    if (row.durationLabel) parts.push(row.durationLabel);
    else parts.push(row.offsetLabel);
    if (row.item.failed && row.item.exitCode !== undefined) parts.push(`exit ${row.item.exitCode}`);
    return parts.join(' · ');
  }
</script>

{#snippet ganttRow(row: ActivityGanttRow, expandable: boolean)}
  {@const item = row.item}
  {@const text = rowText(item)}
  {@const depth = item.depth ?? 0}
  {@const badge = badgeText(row)}
  <div
    class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-2.5 py-1 md:grid-cols-[minmax(0,1.15fr)_minmax(15rem,1fr)]"
  >
    <div class="flex min-w-0 items-center gap-1.5" style={depth ? `padding-left: ${depth * 14}px` : undefined}>
      {#if expandable}
        <ChevronRight class="size-3 shrink-0 text-faint transition-transform group-open:rotate-90" />
      {:else}
        <span class="size-3 shrink-0"></span>
      {/if}
      <span class="size-1.5 shrink-0 rounded-full {dotClass(item)}"></span>
      <span class="shrink-0 text-[11px] text-faint">{t(RUN_ACTIVITY_LABEL[item.kind])}</span>
      <span
        title={text}
        class="min-w-0 truncate {textClass(item)} {item.kind === 'tool'
          ? 'font-mono text-[11.5px]'
          : item.kind === 'reasoning'
            ? 'italic'
            : ''}">{text}</span
      >
    </div>

    <span
      class="shrink-0 font-mono text-[11px] tabular-nums md:hidden {item.failed
        ? 'text-destructive'
        : 'text-muted-foreground'}">{badge}</span
    >

    <div class="relative hidden h-6 items-center md:flex">
      <span class="pointer-events-none absolute inset-y-0 left-1/4 border-l border-border/45"></span>
      <span class="pointer-events-none absolute inset-y-0 left-1/2 border-l border-border/45"></span>
      <span class="pointer-events-none absolute inset-y-0 left-3/4 border-l border-border/45"></span>
      {#if row.hasSpan}
        <span
          class="absolute h-3.5 min-w-[4px] rounded-[3px] {barClass(item)}"
          style="left: {row.leftPct}%; width: {row.widthPct}%;"
        ></span>
        <span
          class="pointer-events-none absolute font-mono text-[10.5px] whitespace-nowrap tabular-nums {item.failed
            ? 'text-destructive'
            : 'text-muted-foreground'}"
          style={row.labelOnLeft
            ? `right: calc(${100 - row.leftPct}% + 6px);`
            : `left: calc(${row.leftPct + row.widthPct}% + 6px);`}>{badge}</span
        >
      {:else}
        <span
          class="absolute h-3.5 w-1.5 -translate-x-1/2 rounded-full {barClass(item)}"
          style="left: {Math.min(99.5, Math.max(0.5, row.leftPct))}%;"
        ></span>
        <span
          class="pointer-events-none absolute font-mono text-[10.5px] whitespace-nowrap tabular-nums {item.failed
            ? 'text-destructive'
            : 'text-faint'}"
          style={row.labelOnLeft ? `right: calc(${100 - row.leftPct}% + 7px);` : `left: calc(${row.leftPct}% + 7px);`}
          >{badge}</span
        >
      {/if}
    </div>
  </div>
{/snippet}

{#if !activities.length}
  <p class="py-3 text-xs text-muted-foreground">{t('没有记录到活动')}</p>
{:else}
  <div class="overflow-hidden rounded-lg border border-border bg-card/30">
    <div
      class="sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-border bg-muted/60 px-2.5 py-1.5 text-[11px] text-faint backdrop-blur-xs md:grid-cols-[minmax(0,1.15fr)_minmax(15rem,1fr)]"
    >
      <div class="flex items-center gap-2">
        <span>{t('步骤')}</span>
        <span class="tabular-nums text-muted-foreground/80">{activities.length}</span>
      </div>
      <span class="font-mono tabular-nums md:hidden">{timeline.totalLabel}</span>
      <div class="relative hidden h-4 items-center font-mono text-[10.5px] tabular-nums md:flex">
        {#each timeline.ticks as tick (tick.pct)}
          <span
            class="absolute whitespace-nowrap {tick.pct === 0
              ? 'left-0'
              : tick.pct === 100
                ? 'right-0'
                : '-translate-x-1/2'}"
            style={tick.pct > 0 && tick.pct < 100 ? `left: ${tick.pct}%;` : undefined}>{tick.label}</span
          >
        {/each}
      </div>
    </div>

    {#if hiddenCount > 0}
      <div class="border-b border-border/60 bg-muted/20 px-3 py-1.5">
        <button type="button" class="text-[11px] text-primary hover:underline" onclick={() => (showAll = true)}
          >{t('显示更早的 {count} 条活动', { count: hiddenCount })}</button
        >
      </div>
    {/if}

    <ol class="divide-y divide-border/40">
      {#each timeline.rows as row (row.item.id)}
        <li class="text-xs leading-6">
          {#if row.item.detail}
            <details class="group">
              <summary class="cursor-pointer list-none hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
                {@render ganttRow(row, true)}
              </summary>
              <pre
                class="mx-3 mt-1 mb-2.5 max-h-80 overflow-auto rounded-md border border-border/60 bg-muted/50 px-3 py-2 font-mono text-[11.5px] leading-relaxed break-all whitespace-pre-wrap {row
                  .item.failed
                  ? 'text-destructive'
                  : 'text-foreground/90'}">{row.item.detail}</pre>
            </details>
          {:else}
            <div class="hover:bg-muted/25">
              {@render ganttRow(row, false)}
            </div>
          {/if}
        </li>
      {/each}
    </ol>
  </div>
{/if}
