<script module lang="ts">
  export type RunLogView = 'structured' | 'raw';
</script>

<script lang="ts">
  import { t } from '$lib/i18n.svelte';

  let {
    value,
    onChange,
  }: {
    value: RunLogView;
    onChange: (next: RunLogView) => void;
  } = $props();
</script>

<div
  role="group"
  aria-label={t('日志视图')}
  class="inline-flex h-8 items-center rounded-lg bg-muted p-0.5 text-xs text-muted-foreground"
>
  <button
    type="button"
    aria-pressed={value === 'structured'}
    class="rounded-md px-2.5 py-1 transition-colors {value === 'structured'
      ? 'bg-background font-medium text-foreground shadow-2xs'
      : 'hover:text-foreground'}"
    onclick={() => onChange('structured')}>{t('结构化')}</button
  >
  <button
    type="button"
    aria-pressed={value === 'raw'}
    class="rounded-md px-2.5 py-1 transition-colors {value === 'raw'
      ? 'bg-background font-medium text-foreground shadow-2xs'
      : 'hover:text-foreground'}"
    onclick={() => onChange('raw')}>{t('原始日志')}</button
  >
</div>
