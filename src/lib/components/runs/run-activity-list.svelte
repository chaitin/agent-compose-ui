<script lang="ts">
  import { t } from '$lib/i18n.svelte';
  import { activityOffset, RUN_ACTIVITY_LABEL, type RunActivity } from '../../../model/run-list';

  let { activities, startedAt }: { activities: RunActivity[]; startedAt: string } = $props();

  function textClass(item: RunActivity): string {
    if (item.failed) return 'text-destructive';
    if (item.kind === 'status' || item.kind === 'reasoning') return 'text-muted-foreground';
    return 'text-foreground';
  }
</script>

{#snippet row(item: RunActivity)}
  <span class="text-right font-mono text-[11px] text-faint">{activityOffset(item.at, startedAt)}</span>
  <span class="size-1.5 self-center rounded-full {item.failed ? 'bg-destructive' : 'bg-faint/60'}"></span>
  <span class="truncate {textClass(item)}">
    <span class="mr-1 text-faint">{t(RUN_ACTIVITY_LABEL[item.kind])}</span><span
      class={item.kind === 'tool' ? 'font-mono text-[11.5px]' : item.kind === 'reasoning' ? 'italic' : ''}
      >{(item.translate ? t(item.text) : item.text) || '—'}</span
    >
  </span>
  {#if item.failed && item.exitCode !== undefined}<span class="font-mono text-[11px] text-destructive"
      >exit {item.exitCode}</span
    >{:else}<span></span>{/if}
{/snippet}

<ol class="space-y-0.5">
  {#each activities as item (item.id)}
    <li class="text-xs leading-6">
      {#if item.detail}
        <details class="group">
          <summary
            class="grid cursor-pointer list-none grid-cols-[2.75rem_0.5rem_minmax(0,1fr)_auto] items-baseline gap-2 rounded hover:bg-muted/50"
          >
            {@render row(item)}
          </summary>
          <pre
            class="mt-1 mb-2 ml-[3.75rem] max-h-72 overflow-auto rounded-md bg-muted/60 px-3 py-2 font-mono text-[11.5px] leading-relaxed break-all whitespace-pre-wrap {item.failed
              ? 'text-destructive'
              : 'text-foreground/90'}">{item.detail}</pre>
        </details>
      {:else}
        <div class="grid grid-cols-[2.75rem_0.5rem_minmax(0,1fr)_auto] items-baseline gap-2">{@render row(item)}</div>
      {/if}
    </li>
  {:else}
    <li class="text-xs text-muted-foreground">{t('没有记录到活动')}</li>
  {/each}
</ol>
