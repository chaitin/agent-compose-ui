<script lang="ts">
  import { liveEvents } from '$lib/live-events.svelte';
  import { t } from '$lib/i18n.svelte';

  let { showPolling = false }: { showPolling?: boolean } = $props();
</script>

{#if liveEvents.available}
  <span class="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
    <span class="size-1.5 rounded-full bg-emerald-500"></span>
    <span>{t('实时更新')}</span>
  </span>
{:else if showPolling}
  <span class="inline-flex items-center gap-1.5 text-[11px] text-faint">
    <span class="size-1.5 rounded-full bg-faint/60"></span>
    <span>{t('定时刷新')}</span>
  </span>
{/if}
