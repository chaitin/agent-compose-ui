<script lang="ts">
  import { onMount, type Component } from 'svelte';
  import { ModeWatcher } from 'mode-watcher';
  import AppSidebar from '$lib/components/app-sidebar.svelte';
  import AppTopbar from '$lib/components/app-topbar.svelte';
  import CommandPalette from '$lib/components/command-palette.svelte';
  import SectionTabs from '$lib/components/section-tabs.svelte';
  import { sectionTabs } from '$lib/nav';
  import { router, matchDetail } from '$lib/router.svelte';
  import { i18n, t } from '$lib/i18n.svelte';

  import Sandboxes from './routes/Sandboxes.svelte';
  import Login from './routes/Login.svelte';
  import { getAuthStatus, logout, type AuthStatus } from './api/auth';
  import { getHealthStatus, type HealthStatus } from './api/health';
  import { versionLabel } from './model/presentation';
  import { normalizeAppLocation } from './paths';

  type RouteId =
    | 'sandboxes'
    | 'runs'
    | 'projects'
    | 'automation-run-detail'
    | 'automation-runs'
    | 'automations'
    | 'event-detail'
    | 'events'
    | 'sandbox-detail'
    | 'run-detail'
    | 'caches'
    | 'audit'
    | 'account-tokens'
    | 'account-info'
    | 'settings'
    | 'images'
    | 'capabilities'
    | 'spec-resources';

  type RouteComponent = Component<Record<string, unknown>>;
  type MatchedRoute = { id: RouteId; props: Record<string, unknown>; keyByPath: boolean };

  const routeCache: Partial<Record<RouteId, RouteComponent>> = {
    sandboxes: Sandboxes as RouteComponent,
  };
  const routeLoaders: Record<Exclude<RouteId, 'sandboxes'>, () => Promise<{ default: RouteComponent }>> = {
    runs: () => import('./routes/Runs.svelte') as Promise<{ default: RouteComponent }>,
    projects: () => import('./routes/Projects.svelte') as Promise<{ default: RouteComponent }>,
    'automation-run-detail': () =>
      import('./routes/AutomationRunDetail.svelte') as Promise<{ default: RouteComponent }>,
    'automation-runs': () => import('./routes/AutomationRuns.svelte') as Promise<{ default: RouteComponent }>,
    automations: () => import('./routes/Automations.svelte') as Promise<{ default: RouteComponent }>,
    'event-detail': () => import('./routes/EventDetail.svelte') as Promise<{ default: RouteComponent }>,
    events: () => import('./routes/Events.svelte') as Promise<{ default: RouteComponent }>,
    'sandbox-detail': () => import('./routes/SandboxDetail.svelte') as Promise<{ default: RouteComponent }>,
    'run-detail': () => import('./routes/RunDetail.svelte') as Promise<{ default: RouteComponent }>,
    caches: () => import('./routes/Caches.svelte') as Promise<{ default: RouteComponent }>,
    audit: () => import('./routes/Audit.svelte') as Promise<{ default: RouteComponent }>,
    'account-tokens': () => import('./routes/AccountTokens.svelte') as Promise<{ default: RouteComponent }>,
    'account-info': () => import('./routes/AccountInfo.svelte') as Promise<{ default: RouteComponent }>,
    settings: () => import('./routes/Settings.svelte') as Promise<{ default: RouteComponent }>,
    images: () => import('./routes/Images.svelte') as Promise<{ default: RouteComponent }>,
    capabilities: () => import('./routes/Capabilities.svelte') as Promise<{ default: RouteComponent }>,
    'spec-resources': () => import('./routes/SpecResources.svelte') as Promise<{ default: RouteComponent }>,
  };

  function matchRoute(path: string, runId: string | null, sandboxId: string | null): MatchedRoute {
    if (path === '/agent-runs') return { id: 'runs', props: {}, keyByPath: false };
    if (path.startsWith('/projects') || path.startsWith('/agents'))
      return { id: 'projects', props: {}, keyByPath: false };
    if (path.startsWith('/automation-runs/')) return { id: 'automation-run-detail', props: {}, keyByPath: true };
    if (/^\/automations\/[^/]+\/runs$/.test(path)) return { id: 'automation-runs', props: {}, keyByPath: true };
    if (path.startsWith('/automations')) return { id: 'automations', props: {}, keyByPath: false };
    if (path.startsWith('/events/') || path.startsWith('/tasks/'))
      return { id: 'event-detail', props: {}, keyByPath: false };
    if (path.startsWith('/events')) return { id: 'events', props: {}, keyByPath: false };
    if (sandboxId) return { id: 'sandbox-detail', props: {}, keyByPath: false };
    if (runId) return { id: 'run-detail', props: {}, keyByPath: false };
    if (path.startsWith('/settings/caches')) return { id: 'caches', props: {}, keyByPath: false };
    if (path.startsWith('/audit')) return { id: 'audit', props: {}, keyByPath: false };
    if (path.startsWith('/account/tokens')) return { id: 'account-tokens', props: {}, keyByPath: false };
    if (path === '/account') return { id: 'account-info', props: {}, keyByPath: false };
    if (path.startsWith('/settings')) return { id: 'settings', props: {}, keyByPath: false };
    if (path.startsWith('/images')) return { id: 'images', props: {}, keyByPath: false };
    if (path.startsWith('/capabilities')) return { id: 'capabilities', props: {}, keyByPath: false };
    if (path.startsWith('/mcp')) return { id: 'spec-resources', props: { kind: 'mcp' }, keyByPath: false };
    if (path.startsWith('/skills')) return { id: 'spec-resources', props: { kind: 'skills' }, keyByPath: false };
    return { id: 'sandboxes', props: {}, keyByPath: false };
  }

  const STORAGE_KEY = 'ac.sidebarCollapsed';
  let collapsed = $state(false);
  let auth = $state<AuthStatus | null>(null);
  let authError = $state('');
  let health = $state<HealthStatus | null>(null);
  let healthTimer = 0;
  let mobileNavigationOpen = $state(false);

  onMount(() => {
    redirectLegacyPath();
    i18n.init();
    const stored = localStorage.getItem(STORAGE_KEY);
    collapsed = stored !== null ? stored === '1' : window.innerWidth < 1440;
    const onResize = () => {
      if (window.innerWidth < 1440 && localStorage.getItem(STORAGE_KEY) === null) collapsed = true;
    };
    const onVisible = () => {
      if (!document.hidden && auth && (!auth.enabled || auth.loggedIn)) void refreshHealth();
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisible);
    void bootstrap();
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(healthTimer);
    };
  });

  function redirectLegacyPath(): void {
    const path = router.path.replace(/\/+$/, '') || '/';
    let target = '';
    if (path === '/ui' || path === '/workbench') target = '/';
    else if (path === '/automation-tasks') target = '/automations';
    else if (path === '/agents') target = '/projects';
    else if (path === '/runs') target = '/sandboxes';
    else if (path === '/runs/unlinked') target = '/';
    else if (path.startsWith('/debug/runs/')) target = `/runs/${path.slice('/debug/runs/'.length)}/terminal`;
    if (target) router.replace(target);
  }

  async function bootstrap() {
    try {
      auth = await getAuthStatus();
      if (!auth.enabled || auth.loggedIn) startHealth();
    } catch (cause) {
      authError = cause instanceof Error ? cause.message : t('无法连接 UI server');
    }
  }

  function startHealth() {
    window.clearInterval(healthTimer);
    void refreshHealth();
    healthTimer = window.setInterval(() => {
      if (!document.hidden) void refreshHealth();
    }, 10_000);
  }

  async function refreshHealth(): Promise<void> {
    try {
      health = await getHealthStatus();
    } catch {
      health = null;
    }
  }

  function authenticated(value: AuthStatus) {
    auth = value;
    const next = new URLSearchParams(window.location.search).get('next');
    if (next?.startsWith('/')) {
      history.replaceState({}, '', normalizeAppLocation(next));
      router.sync();
    }
    startHealth();
  }

  async function handleLogout() {
    await logout();
    window.clearInterval(healthTimer);
    auth = await getAuthStatus();
  }

  function toggleSidebar() {
    if (window.matchMedia('(max-width: 1023px)').matches) {
      mobileNavigationOpen = !mobileNavigationOpen;
      return;
    }
    collapsed = !collapsed;
    localStorage.setItem(STORAGE_KEY, collapsed ? '1' : '0');
  }

  const p = $derived(router.path);
  const runDetailId = $derived(matchDetail('/runs', p));
  const sandboxDetailId = $derived(matchDetail('/sandboxes', p));
  const route = $derived(matchRoute(p, runDetailId, sandboxDetailId));
  const tabs = $derived(sectionTabs(p));
  const healthText = $derived(
    health
      ? `${versionLabel(health.version)} · CPU ${health.processCpuPercent.toFixed(0)}% · ${(health.processRssBytes / 1024 / 1024).toFixed(0)}M`
      : t('连接中'),
  );
  let loadedRoute = $state<{ id: RouteId; component: RouteComponent }>({
    id: 'sandboxes',
    component: Sandboxes as RouteComponent,
  });
  let routeError = $state('');

  $effect(() => {
    const id = route.id;
    routeError = '';
    const cached = routeCache[id];
    if (cached) {
      loadedRoute = { id, component: cached };
      return;
    }
    let cancelled = false;
    void routeLoaders[id as Exclude<RouteId, 'sandboxes'>]()
      .then((module) => {
        routeCache[id] = module.default;
        if (!cancelled) loadedRoute = { id, component: module.default };
      })
      .catch((cause) => {
        if (!cancelled) routeError = cause instanceof Error ? cause.message : t('请求失败');
      });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    void p;
    mobileNavigationOpen = false;
  });
</script>

<ModeWatcher />
<svelte:window
  onkeydown={(event) => {
    if (event.key === 'Escape') mobileNavigationOpen = false;
  }}
/>
{#if authError}
  <main class="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
    <div class="max-w-lg rounded-lg border border-destructive/30 bg-card p-6">
      <h1 class="font-semibold">{t('无法启动控制台')}</h1>
      <p class="mt-2 text-sm text-destructive">{authError}</p>
      <button class="mt-4 text-sm text-primary underline" onclick={() => location.reload()}>{t('重试')}</button>
    </div>
  </main>
{:else if !auth}
  <main class="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">
    {t('正在连接 UI server…')}
  </main>
{:else if auth.enabled && !auth.loggedIn}
  <Login status={auth} onAuthenticated={authenticated} />
{:else}
  <CommandPalette />

  <div class="flex h-dvh overflow-hidden bg-background text-foreground">
    <div class="hidden h-full lg:block">
      <AppSidebar
        {collapsed}
        healthy={Boolean(health)}
        {healthText}
        username={auth.user?.displayName || auth.username}
        onLogout={auth.enabled ? handleLogout : undefined}
      />
    </div>

    {#if mobileNavigationOpen}
      <button
        type="button"
        class="fixed inset-0 z-40 bg-black/45 backdrop-blur-[1px] lg:hidden"
        aria-label={t('关闭导航')}
        onclick={() => (mobileNavigationOpen = false)}
      ></button>
      <div class="fixed inset-y-0 left-0 z-50 w-[min(19rem,86vw)] pt-[env(safe-area-inset-top)] lg:hidden">
        <AppSidebar
          collapsed={false}
          onNavigate={() => (mobileNavigationOpen = false)}
          healthy={Boolean(health)}
          {healthText}
          username={auth.user?.displayName || auth.username}
          onLogout={auth.enabled ? handleLogout : undefined}
        />
      </div>
    {/if}

    <div class="flex min-w-0 flex-1 flex-col">
      <AppTopbar onToggleSidebar={toggleSidebar} navigationOpen={mobileNavigationOpen} />
      {#if tabs.length}<SectionTabs {tabs} path={p} />{/if}

      <main
        data-scroll-root
        class="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]"
      >
        {#if routeError}
          <div class="p-6 text-sm text-destructive">
            <p>{routeError}</p>
            <button class="mt-2 text-primary underline" onclick={() => location.reload()}>{t('重试')}</button>
          </div>
        {:else if loadedRoute.id === route.id}
          {@const Page = loadedRoute.component}
          {#if route.keyByPath}
            {#key p}<Page {...route.props} />{/key}
          {:else}
            <Page {...route.props} />
          {/if}
        {:else}
          <div class="flex h-full items-center justify-center text-sm text-muted-foreground">
            {t('正在加载页面…')}
          </div>
        {/if}
      </main>
    </div>
  </div>
{/if}
