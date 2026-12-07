<script lang="ts">
  import { t } from '$lib/i18n.svelte';
  import type { RunLogSummary } from '../../../gen/agentcompose/v2/agentcompose_pb.js';
  import { runLogFacts } from '../../../model/run-activity';

  let { summary, class: className = '' }: { summary: RunLogSummary | undefined; class?: string } = $props();

  const facts = $derived(runLogFacts(summary));
</script>

{#if facts.length || summary?.truncated}
  <span class="inline-flex flex-wrap items-center gap-x-3 gap-y-1 {className}">
    {#each facts as fact (fact.label)}
      <span
        >{t(fact.label)}
        <span class="tabular-nums {fact.failed ? 'text-destructive' : 'text-foreground/80'}">{fact.value}</span></span
      >
    {/each}
    {#if summary?.truncated}<span class="text-amber-600 dark:text-amber-400">{t('日志有缺失')}</span>{/if}
  </span>
{/if}
