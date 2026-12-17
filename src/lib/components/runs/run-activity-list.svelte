<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { t } from '$lib/i18n.svelte';
  import { activityOffset, RUN_ACTIVITY_LABEL, type RunActivity } from '../../../model/run-list';

  const DEFAULT_VISIBLE = 200;

  let { activities, startedAt }: { activities: RunActivity[]; startedAt: string } = $props();

  let showAll = $state(false);

  $effect(() => {
    void startedAt;
    showAll = false;
  });

  const hiddenCount = $derived(showAll ? 0 : Math.max(0, activities.length - DEFAULT_VISIBLE));
  const visible = $derived(hiddenCount > 0 ? activities.slice(-DEFAULT_VISIBLE) : activities);

  function textClass(item: RunActivity): string {
    if (item.failed) return 'text-destructive';
    if (item.kind === 'status' || item.kind === 'reasoning') return 'text-muted-foreground';
    return 'text-foreground';
  }

  function dotClass(item: RunActivity): string {
    if (item.failed) return 'bg-destructive';
    if (item.pending) return 'bg-primary animate-pulse';
    return 'bg-faint/60';
  }
</script>

{#snippet row(item: RunActivity, expandable: boolean)}
  <span class="text-right font-mono text-[11px] text-faint">{activityOffset(item.at, startedAt)}</span>
  <span class="size-1.5 self-center rounded-full {dotClass(item)}"></span>
  <span class="inline-flex min-w-0 items-center gap-1 {textClass(item)}">
    {#if expandable}<ChevronRight
        class="size-3 shrink-0 text-faint transition-transform group-open:rotate-90"
      />{:else}<span class="size-3 shrink-0"></span>{/if}
    <span class="truncate">
      <span class="mr-1 text-faint">{t(RUN_ACTIVITY_LABEL[item.kind])}</span><span
        class={item.kind === 'tool' ? 'font-mono text-[11.5px]' : item.kind === 'reasoning' ? 'italic' : ''}
        >{(item.translate ? t(item.text) : item.text) || '—'}</span
      >
    </span>
  </span>
  {#if item.failed && item.exitCode !== undefined}<span class="font-mono text-[11px] text-destructive"
      >exit {item.exitCode}</span
    >{:else}<span></span>{/if}
{/snippet}

{#if hiddenCount > 0}
  <div class="mb-1.5 pl-[3.75rem]">
    <button type="button" class="text-[11px] text-primary hover:underline" onclick={() => (showAll = true)}
      >{t('显示更早的 {count} 条活动', { count: hiddenCount })}</button
    >
  </div>
{/if}

<ol class="space-y-0.5">
  {#each visible as item (item.id)}
    <li class="text-xs leading-6">
      {#if item.detail}
        <details class="group">
          <summary
            class="grid cursor-pointer list-none grid-cols-[2.75rem_0.5rem_minmax(0,1fr)_auto] items-baseline gap-2 rounded hover:bg-muted/50 [&::-webkit-details-marker]:hidden"
          >
            {@render row(item, true)}
          </summary>
          <pre
            class="mt-1 mb-2 ml-[4.5rem] max-h-72 overflow-auto rounded-md bg-muted/60 px-3 py-2 font-mono text-[11.5px] leading-relaxed break-all whitespace-pre-wrap {item.failed
              ? 'text-destructive'
              : 'text-foreground/90'}">{item.detail}</pre>
        </details>
      {:else}
        <div class="grid grid-cols-[2.75rem_0.5rem_minmax(0,1fr)_auto] items-baseline gap-2">
          {@render row(item, false)}
        </div>
      {/if}
    </li>
  {:else}
    <li class="text-xs text-muted-foreground">{t('没有记录到活动')}</li>
  {/each}
</ol>
