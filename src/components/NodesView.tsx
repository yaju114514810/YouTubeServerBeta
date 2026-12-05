import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Globe,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type {
  ClusterServerNode,
  InstanceNode,
  InvidiousStats,
  KuroEdgeShieldResponse,
  LiveServerCategory,
  LiveServersResponse,
} from '../types/invidious';
import { probeApi } from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { probeExternalNodeFromBrowser } from '../lib/streamResolver';

interface BypassTestResult {
  blocked: boolean;
  originStatus: number;
  latencyMs: number;
  message: string;
}

export function NodesView() {
  const [settings] = useAppSettings();
  const [stats, setStats] = useState<InvidiousStats | null>(null);
  const [nodes, setNodes] = useState<InstanceNode[]>([]);
  const [clusterNodes, setClusterNodes] = useState<ClusterServerNode[]>([]);
  const [liveReport, setLiveReport] = useState<LiveServersResponse | null>(null);
  const [liveCategory, setLiveCategory] = useState<'all' | LiveServerCategory>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'alive' | 'degraded' | 'dead'>('all');
  const [searchFilter, setSearchFilter] = useState('');
  const [showAllRows, setShowAllRows] = useState(false);

  const [browserProbes, setBrowserProbes] = useState<
    Record<string, { reachable: boolean; latencyMs: number | null }>
  >({});
  const [probingLive, setProbingLive] = useState(false);
  const [shield, setShield] = useState<KuroEdgeShieldResponse | null>(null);

  const [rateLimitInput, setRateLimitInput] = useState<number>(240);
  const [wafStrictInput, setWafStrictInput] = useState<boolean>(true);
  const [stripHeadersInput, setStripHeadersInput] = useState<boolean>(true);

  const [loading, setLoading] = useState(true);
  const [purging, setPurging] = useState(false);
  const [savingRules, setSavingRules] = useState(false);
  const [ruleSavedMsg, setRuleSavedMsg] = useState<string | null>(null);
  const [testingBypass, setTestingBypass] = useState(false);
  const [bypassResult, setBypassResult] = useState<BypassTestResult | null>(null);
  const [testingWaf, setTestingWaf] = useState(false);
  const [wafResult, setWafResult] = useState<{ blocked: boolean; status: number; detail: string } | null>(null);

  const loadShield = async () => {
    const shieldRes = await probeApi<KuroEdgeShieldResponse>('/api/kuro/edge-shield');
    setShield(shieldRes.data);
    setRateLimitInput(shieldRes.data.rules.rateLimitPerMinute);
    setWafStrictInput(shieldRes.data.rules.wafStrictMode);
    setStripHeadersInput(shieldRes.data.rules.stripClientHeaders);
  };

  const runLiveHealthCheck = async (refresh = true) => {
    setProbingLive(true);
    try {
      const qs = new URLSearchParams({ limit: '340' });
      if (refresh) qs.set('refresh', 'true');
      if (settings.customInvidiousUrl) qs.set('customInvidious', settings.customInvidiousUrl);
      if (settings.customZernioUrl) qs.set('customZernio', settings.customZernioUrl);
      const res = await probeApi<LiveServersResponse>(`/api/kuro/live-servers?${qs.toString()}`);
      setLiveReport(res.data);

      const extServers = res.data.servers.filter((s) => s.url.startsWith('http')).slice(0, 24);
      Promise.all(
        extServers.map(async (srv) => {
          const br = await probeExternalNodeFromBrowser(srv.url);
          return [srv.id, br] as const;
        }),
      ).then((entries) => {
        const map: Record<string, { reachable: boolean; latencyMs: number | null }> = {};
        for (const [id, result] of entries) map[id] = result;
        setBrowserProbes(map);
      });
    } finally {
      setProbingLive(false);
    }
  };

  const loadAll = async (refreshCluster = false) => {
    setLoading(true);
    try {
      const liveQs = new URLSearchParams({ limit: '340' });
      if (refreshCluster) liveQs.set('refresh', 'true');
      if (settings.customInvidiousUrl) liveQs.set('customInvidious', settings.customInvidiousUrl);
      if (settings.customZernioUrl) liveQs.set('customZernio', settings.customZernioUrl);

      const [statsRes, nodesRes, clusterRes, shieldRes, liveRes] = await Promise.all([
        probeApi<InvidiousStats>('/api/v1/stats'),
        probeApi<InstanceNode[]>('/api/v1/instances'),
        probeApi<ClusterServerNode[]>(
          `/api/kuro/cluster-nodes${refreshCluster ? '?refresh=true' : ''}`,
        ),
        probeApi<KuroEdgeShieldResponse>('/api/kuro/edge-shield'),
        probeApi<LiveServersResponse>(`/api/kuro/live-servers?${liveQs.toString()}`),
      ]);
      setStats(statsRes.data);
      setNodes(nodesRes.data);
      setClusterNodes(clusterRes.data);
      setShield(shieldRes.data);
      setLiveReport(liveRes.data);
      setRateLimitInput(shieldRes.data.rules.rateLimitPerMinute);
      setWafStrictInput(shieldRes.data.rules.wafStrictMode);
      setStripHeadersInput(shieldRes.data.rules.stripClientHeaders);

      const extServers = liveRes.data.servers.filter((s) => s.url.startsWith('http')).slice(0, 24);
      Promise.all(
        extServers.map(async (srv) => {
          const br = await probeExternalNodeFromBrowser(srv.url);
          return [srv.id, br] as const;
        }),
      ).then((entries) => {
        const map: Record<string, { reachable: boolean; latencyMs: number | null }> = {};
        for (const [id, result] of entries) map[id] = result;
        setBrowserProbes(map);
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.customInvidiousUrl, settings.customZernioUrl]);

  const filteredLiveServers = useMemo(() => {
    if (!liveReport) return [];
    const q = searchFilter.trim().toLowerCase();
    return liveReport.servers.filter((s) => {
      if (liveCategory !== 'all' && s.category !== liveCategory) return false;
      if (statusFilter !== 'all' && s.alive !== statusFilter) return false;
      if (
        q &&
        !s.name.toLowerCase().includes(q) &&
        !s.url.toLowerCase().includes(q) &&
        !s.region.toLowerCase().includes(q) &&
        !(s.note || '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [liveReport, liveCategory, statusFilter, searchFilter]);

  const displayedLiveServers = showAllRows
    ? filteredLiveServers
    : filteredLiveServers.slice(0, 80);

  const handlePurgeCache = async () => {
    setPurging(true);
    try {
      await fetch('/api/v1/cache/purge', { method: 'POST' });
      const statsRes = await probeApi<InvidiousStats>('/api/v1/stats');
      setStats(statsRes.data);
    } finally {
      setPurging(false);
    }
  };

  const handleSaveRules = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingRules(true);
    setRuleSavedMsg(null);
    try {
      const clampedRate = Math.min(2000, Math.max(10, Number(rateLimitInput) || 240));
      await probeApi('/api/kuro/edge-shield/rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rateLimitPerMinute: clampedRate,
          wafStrictMode: wafStrictInput,
          stripClientHeaders: stripHeadersInput,
        }),
      });
      await loadShield();
      setRuleSavedMsg('防御ルールを即時適用しました。');
    } finally {
      setSavingRules(false);
    }
  };

  const handleTestOriginBypass = async () => {
    setTestingBypass(true);
    setBypassResult(null);
    try {
      const res = await fetch('/api/kuro/edge-shield/test-origin-bypass', { method: 'POST' });
      const json = (await res.json()) as {
        blocked: boolean;
        originStatus: number;
        latencyMs: number;
        originResponse?: { error?: string };
      };
      setBypassResult({
        blocked: Boolean(json.blocked),
        originStatus: json.originStatus,
        latencyMs: json.latencyMs,
        message:
          json.originResponse?.error ||
          'Proxy署名ヘッダーが無い直接アクセスをオリジンが拒否しました。',
      });
      await loadShield();
    } finally {
      setTestingBypass(false);
    }
  };

  const handleTestWafProbe = async () => {
    setTestingWaf(true);
    setWafResult(null);
    try {
      const res = await fetch('/api/v1/search?q=../../etc/passwd');
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      setWafResult({
        blocked: res.status === 403,
        status: res.status,
        detail:
          json.error ||
          (res.status === 403
            ? 'パストラバーサルをリバースプロキシ WAF が遮断しました。'
            : 'WAF 厳格検査がオフのため通過しました。'),
      });
      await loadShield();
    } finally {
      setTestingWaf(false);
    }
  };

  const actionLabel = (action: KuroEdgeShieldResponse['recentLogs'][number]['action']) => {
    switch (action) {
      case 'CACHE_HIT':
        return { text: 'キャッシュHIT', cls: 'text-emerald-600 dark:text-emerald-400' };
      case 'WAF_BLOCKED':
        return { text: 'WAF遮断', cls: 'text-red-600 dark:text-red-400' };
      case 'RATE_LIMITED':
        return { text: 'レート制限', cls: 'text-amber-600 dark:text-amber-400' };
      default:
        return { text: '許可・転送', cls: 'text-zinc-700 dark:text-zinc-300' };
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {/* Top 3 Summary KPIs (Zero expiration/TTL clutter) */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="flex flex-col gap-1 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-4">
          <span className="text-xs font-medium text-[#606060] dark:text-[#aaaaaa]">
            YouTube 外部サーバー生存数 (300+並列確認)
          </span>
          <span className="font-mono text-2xl font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
            {liveReport ? `${liveReport.summary.alive} / ${liveReport.summary.total} 台生存` : '探索中...'}
          </span>
          <span className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
            {liveReport
              ? `遅延 ${liveReport.summary.degraded} · 停止 ${liveReport.summary.dead} (${liveReport.elapsedMs || 0} ms)`
              : 'Invidious / Zernio / Piped を検査中'}
          </span>
        </div>

        <div className="flex flex-col gap-1 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-4">
          <span className="text-xs font-medium text-[#606060] dark:text-[#aaaaaa]">
            専用バックエンド (YouTube 15 · ニコニコ 3)
          </span>
          <span className="font-mono text-2xl font-bold text-[#0f0f0f] dark:text-white tabular-nums">
            {clusterNodes.length > 0
              ? `${clusterNodes.filter((n) => n.status === 'online').length} / ${clusterNodes.length} 台稼働`
              : '—'}
          </span>
          <span className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
            高速5 · 安定5 · 高画質5 · ニコニコ3 · プロキシ3
          </span>
        </div>

        <div className="flex flex-col gap-1 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-4">
          <span className="text-xs font-medium text-[#606060] dark:text-[#aaaaaa]">
            L1 エッジキャッシュ ＆ 平均応答
          </span>
          <span className="font-mono text-2xl font-bold text-[#0f0f0f] dark:text-white tabular-nums">
            {stats ? `${stats.performance.hitRatePercent}% (${stats.performance.avgLatencyMs}ms)` : '—'}
          </span>
          <span className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
            {stats ? `${stats.performance.cacheHits} HIT / ${stats.performance.cacheMisses} MISS` : '—'}
          </span>
        </div>
      </div>

      {/* Primary Feature: YouTube External Server Liveness Checker */}
      <div className="flex flex-col rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 dark:border-[#2a2a2a] px-5 py-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0" />
              <h2 className="text-sm sm:text-base font-bold text-[#0f0f0f] dark:text-white">
                YouTube 外部サーバー生存チェッカー (Invidious / Zernio / Piped / PokeTube / Hyperpipe)
              </h2>
            </div>
            <p className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
              {liveReport
                ? `検査候補 ${liveReport.candidatePoolSize || liveReport.summary.total} 台 · 生存 ${liveReport.summary.alive} · 低速 ${liveReport.summary.degraded} · 停止 ${liveReport.summary.dead}`
                : '外部サーバーの死活状態を一斉検査中...'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#606060]" />
              <input
                type="text"
                value={searchFilter}
                onChange={(e) => setSearchFilter(e.target.value)}
                placeholder="サーバー名・URL検索..."
                className="h-10 w-48 sm:w-56 rounded-full border border-zinc-200 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] pl-9 pr-3 text-xs focus:outline-none focus:border-blue-500"
              />
            </div>

            <button
              type="button"
              onClick={() => runLiveHealthCheck(true)}
              disabled={probingLive}
              className="flex h-10 items-center gap-1.5 rounded-full bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${probingLive ? 'animate-spin' : ''}`} />
              <span>{probingLive ? '再チェック中...' : '即時死活チェック'}</span>
            </button>
          </div>
        </div>

        {/* Status Filter Strip (Alive / Degraded / Dead) + Category Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 dark:border-[#2a2a2a] px-5 py-2.5 text-xs">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {(
              [
                { id: 'all', label: 'すべて' },
                { id: 'invidious', label: 'Invidious' },
                { id: 'zernio', label: 'Zernio' },
                { id: 'piped', label: 'Piped' },
                { id: 'poketube', label: 'PokeTube' },
                { id: 'hyperpipe', label: 'Hyperpipe' },
                { id: 'self-cluster', label: '自前YT(15)' },
                { id: 'niconico-cluster', label: 'ニコニコ(3)' },
                { id: 'proxy', label: 'Proxy' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setLiveCategory(tab.id)}
                className={`min-h-[34px] rounded-full px-3 font-medium whitespace-nowrap transition-colors ${
                  liveCategory === tab.id
                    ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] p-1">
            {(
              [
                { id: 'all', label: '全状態' },
                { id: 'alive', label: '生存のみ' },
                { id: 'degraded', label: '遅延' },
                { id: 'dead', label: '停止' },
              ] as const
            ).map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => setStatusFilter(st.id)}
                className={`min-h-[30px] rounded-full px-3 font-semibold transition-colors whitespace-nowrap ${
                  statusFilter === st.id
                    ? st.id === 'alive'
                      ? 'bg-emerald-600 text-white'
                      : st.id === 'dead'
                        ? 'bg-red-600 text-white'
                        : 'bg-[#0f0f0f] text-white dark:bg-white dark:text-black'
                    : 'text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                {st.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-200 dark:border-[#2a2a2a] bg-[#f8f8f8] dark:bg-[#121212] text-[#606060] dark:text-[#aaaaaa]">
                <th className="py-3 px-5 font-medium">区分</th>
                <th className="py-3 px-4 font-medium">サーバー名 / URL</th>
                <th className="py-3 px-4 font-medium">生存状態</th>
                <th className="py-3 px-4 font-medium">ブラウザ疎通</th>
                <th className="py-3 px-4 font-medium">信頼度</th>
                <th className="py-3 px-5 text-right font-medium">応答速度</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-[#262626]">
              {!liveReport || displayedLiveServers.length === 0 ? (
                <tr className="h-12">
                  <td colSpan={6} className="px-5 text-center text-[#606060] dark:text-[#aaaaaa]">
                    {liveReport ? '該当するサーバーはありません。' : '320+サーバーを検査中...'}
                  </td>
                </tr>
              ) : (
                displayedLiveServers.map((srv) => {
                  const br = browserProbes[srv.id];
                  const isExternal = srv.url.startsWith('http');
                  return (
                    <tr key={srv.id} className="h-11 hover:bg-zinc-50 dark:hover:bg-[#222222]">
                      <td className="px-5 font-medium text-[#606060] dark:text-[#aaaaaa] whitespace-nowrap">
                        {srv.categoryLabel}
                      </td>
                      <td className="px-4">
                        <div className="flex flex-col">
                          <span className="font-medium text-[#0f0f0f] dark:text-white">{srv.name}</span>
                          <span className="font-mono text-[11px] text-[#606060] dark:text-[#aaaaaa] truncate max-w-[260px]">
                            {srv.url}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 whitespace-nowrap font-semibold">
                        <span
                          className={`inline-flex items-center gap-1.5 ${
                            srv.alive === 'alive'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : srv.alive === 'degraded'
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              srv.alive === 'alive'
                                ? 'bg-emerald-500'
                                : srv.alive === 'degraded'
                                  ? 'bg-amber-500'
                                  : 'bg-red-500'
                            }`}
                          />
                          {srv.alive === 'alive'
                            ? '生存中'
                            : srv.alive === 'degraded'
                              ? '低速'
                              : '停止中'}
                        </span>
                      </td>
                      <td className="px-4 whitespace-nowrap font-mono">
                        {!isExternal ? (
                          <span className="text-emerald-600 dark:text-emerald-400">直結</span>
                        ) : br ? (
                          br.reachable ? (
                            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                              <Globe className="h-3 w-3" />
                              OK ({br.latencyMs}ms)
                            </span>
                          ) : (
                            <span className="text-[#606060]">制限</span>
                          )
                        ) : (
                          <span className="text-zinc-400">—</span>
                        )}
                      </td>
                      <td className="px-4 font-mono tabular-nums text-[#606060] dark:text-[#aaaaaa]">
                        {srv.reliabilityScore ?? '—'}%
                      </td>
                      <td className="px-5 text-right font-mono tabular-nums text-[#0f0f0f] dark:text-white">
                        {srv.latencyMs !== null ? `${srv.latencyMs} ms` : 'Timeout'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {filteredLiveServers.length > 80 && (
          <div className="flex items-center justify-between border-t border-zinc-100 dark:border-[#2a2a2a] px-5 py-3 text-xs">
            <span className="text-[#606060] dark:text-[#aaaaaa] tabular-nums">
              {filteredLiveServers.length} 件中 {displayedLiveServers.length} 件を表示中
            </span>
            <button
              type="button"
              onClick={() => setShowAllRows((v) => !v)}
              className="min-h-[38px] rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-4 font-semibold hover:opacity-80"
            >
              {showAllRows ? '先頭80件に折りたたむ' : `全 ${filteredLiveServers.length} 件をすべて表示`}
            </button>
          </div>
        )}
      </div>

      {/* 18-Server Internal Cluster Status (Clean table without expiration/TTL clutter) */}
      <div className="flex flex-col rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 dark:border-[#2a2a2a] px-5 py-4">
          <div>
            <h2 className="text-sm font-bold text-[#0f0f0f] dark:text-white">
              内蔵クラスタサーバー稼働一覧 (YouTube 1〜15号機 / ニコニコ 1〜3号機)
            </h2>
            <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
              高速型・安定型・高画質型のマルチポート稼働状態を確認できます。
            </p>
          </div>

          <button
            type="button"
            onClick={() => loadAll(true)}
            disabled={loading}
            className="flex min-h-[40px] items-center gap-1.5 rounded-full bg-[#0f0f0f] dark:bg-white px-4 text-xs font-semibold text-white dark:text-black"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>再計測</span>
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-200 dark:border-[#2a2a2a] bg-[#f8f8f8] dark:bg-[#121212] text-[#606060] dark:text-[#aaaaaa]">
                <th className="py-2.5 px-5 font-medium">区分</th>
                <th className="py-2.5 px-4 font-medium">サーバー名 / Port</th>
                <th className="py-2.5 px-4 font-medium">方式</th>
                <th className="py-2.5 px-4 font-medium">状態</th>
                <th className="py-2.5 px-5 text-right font-medium">応答速度</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-[#262626]">
              {clusterNodes.map((srv) => (
                <tr key={srv.id} className="h-10 hover:bg-zinc-50 dark:hover:bg-[#222222]">
                  <td className="px-5 whitespace-nowrap">
                    <span
                      className={`font-semibold ${
                        srv.platform === 'niconico'
                          ? 'text-purple-600 dark:text-purple-400'
                          : srv.tier === 'fast'
                            ? 'text-blue-600 dark:text-blue-400'
                            : srv.tier === 'stable'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {srv.platform === 'niconico' ? 'ニコニコ · ' : 'YT · '}
                      {srv.tierLabel}
                    </span>
                  </td>
                  <td className="px-4 font-medium text-[#0f0f0f] dark:text-white">
                    <span>{srv.name}</span>
                    {srv.port && (
                      <span className="ml-1.5 font-mono text-[11px] text-[#606060] dark:text-[#aaaaaa]">
                        :{srv.port}
                      </span>
                    )}
                  </td>
                  <td className="px-4 text-[#606060] dark:text-[#aaaaaa] max-w-[220px] truncate">
                    {srv.protocol}
                  </td>
                  <td className="px-4 whitespace-nowrap font-semibold">
                    <span
                      className={
                        srv.status === 'online'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }
                    >
                      {srv.status === 'online' ? 'オンライン' : srv.status}
                    </span>
                  </td>
                  <td className="px-5 text-right font-mono tabular-nums text-[#606060] dark:text-[#aaaaaa]">
                    {srv.latencyMs !== null ? `${srv.latencyMs} ms` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Reverse Proxy Edge Shield & WAF Audit Panel */}
      <div className="flex flex-col rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 dark:border-[#2a2a2a] px-5 py-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <h2 className="text-sm font-bold text-[#0f0f0f] dark:text-white">
                リバースプロキシ防御 ＆ L1キャッシュ管理
              </h2>
            </div>
            <p className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
              {shield
                ? `${shield.proxyAddress} → ${shield.originAddress} · 許可 ${shield.counters.allowed} · HIT ${shield.counters.cacheHits} · WAF遮断 ${shield.counters.wafBlocked}`
                : '読み込み中...'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleTestOriginBypass}
              disabled={testingBypass}
              className="flex min-h-[38px] items-center gap-1.5 rounded-full border border-zinc-200 dark:border-[#303030] px-3.5 text-xs font-medium"
            >
              <Lock className="h-3.5 w-3.5 text-blue-500" />
              <span>{testingBypass ? '検証中...' : 'オリジン遮断テスト'}</span>
            </button>
            <button
              type="button"
              onClick={handleTestWafProbe}
              disabled={testingWaf}
              className="flex min-h-[38px] items-center gap-1.5 rounded-full border border-zinc-200 dark:border-[#303030] px-3.5 text-xs font-medium"
            >
              <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
              <span>{testingWaf ? '検証中...' : 'WAFテスト'}</span>
            </button>
            <button
              type="button"
              onClick={handlePurgeCache}
              disabled={purging}
              className="flex min-h-[38px] items-center gap-1.5 rounded-full border border-zinc-200 dark:border-[#303030] px-3.5 text-xs font-medium"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{purging ? '消去中...' : 'L1キャッシュ消去'}</span>
            </button>
          </div>
        </div>

        {(bypassResult || wafResult) && (
          <div className="flex flex-col gap-1 border-b border-zinc-200 dark:border-[#2a2a2a] bg-[#f8f8f8] dark:bg-[#121212] px-5 py-3 text-xs font-mono">
            {bypassResult && (
              <div>
                <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                  [オリジン隔離 HTTP {bypassResult.originStatus}]
                </span>{' '}
                {bypassResult.message}
              </div>
            )}
            {wafResult && (
              <div>
                <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                  [WAF遮断 HTTP {wafResult.status}]
                </span>{' '}
                {wafResult.detail}
              </div>
            )}
          </div>
        )}

        <form
          onSubmit={handleSaveRules}
          className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-200 dark:border-[#2a2a2a] px-5 py-3 text-xs"
        >
          <div className="flex flex-wrap items-center gap-5">
            <label className="flex items-center gap-2">
              <span>レート制限:</span>
              <input
                type="number"
                min={10}
                max={2000}
                value={rateLimitInput}
                onChange={(e) => setRateLimitInput(Number(e.target.value))}
                className="h-9 w-20 rounded-md border border-zinc-200 dark:border-[#303030] bg-transparent px-2 font-mono"
              />
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={wafStrictInput}
                onChange={(e) => setWafStrictInput(e.target.checked)}
                className="h-4 w-4 accent-blue-600"
              />
              <span>WAF 厳格モード</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={stripHeadersInput}
                onChange={(e) => setStripHeadersInput(e.target.checked)}
                className="h-4 w-4 accent-blue-600"
              />
              <span>識別ヘッダー秘匿</span>
            </label>
          </div>
          <div className="flex items-center gap-2">
            {ruleSavedMsg && (
              <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                {ruleSavedMsg}
              </span>
            )}
            <button
              type="submit"
              disabled={savingRules}
              className="min-h-[38px] rounded-full bg-[#0f0f0f] dark:bg-white px-4 text-xs font-semibold text-white dark:text-black"
            >
              {savingRules ? '適用中...' : '防御ルール適用'}
            </button>
          </div>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-200 dark:border-[#2a2a2a] bg-[#f8f8f8] dark:bg-[#121212] text-[#606060] dark:text-[#aaaaaa]">
                <th className="py-2 px-5 font-medium">時刻 (UTC)</th>
                <th className="py-2 px-4 font-medium">パス</th>
                <th className="py-2 px-4 font-medium">IP</th>
                <th className="py-2 px-4 font-medium">判定</th>
                <th className="py-2 px-5 text-right font-medium">速度</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-[#262626]">
              {!shield || shield.recentLogs.length === 0 ? (
                <tr className="h-10">
                  <td colSpan={5} className="px-5 text-center text-[#606060]">
                    監査ログはありません。
                  </td>
                </tr>
              ) : (
                shield.recentLogs.slice(0, 8).map((entry) => {
                  const badge = actionLabel(entry.action);
                  return (
                    <tr key={entry.id} className="h-9">
                      <td className="px-5 font-mono text-[#606060]">{entry.timestamp.slice(11, 19)}</td>
                      <td className="px-4 font-mono truncate max-w-[300px]">
                        {entry.method} {entry.path}
                      </td>
                      <td className="px-4 font-mono text-[#606060]">{entry.clientIpMasked}</td>
                      <td className={`px-4 font-medium ${badge.cls}`}>{badge.text}</td>
                      <td className="px-5 text-right font-mono tabular-nums">
                        {entry.latencyMs.toFixed(2)} ms
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {nodes.length > 0 && (
          <div className="border-t border-zinc-200 dark:border-[#2a2a2a] px-5 py-3 text-xs text-[#606060] dark:text-[#aaaaaa]">
            公開ノード計測: {nodes.filter((n) => n.status === 'online').length} / {nodes.length} オンライン
          </div>
        )}
      </div>
    </div>
  );
}
