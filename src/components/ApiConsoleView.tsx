import { useEffect, useState } from 'react';
import { Check, Copy, Play, Zap } from 'lucide-react';
import { formatBytes, probeApi } from '../lib/api';

interface ApiConsoleViewProps {
  initialEndpoint?: string;
}

interface EndpointPreset {
  id: string;
  group: 'custom' | 'media' | 'standard';
  method: 'GET' | 'POST';
  label: string;
  template: string;
  defaultBody?: string;
  description: string;
}

const DEFAULT_BATCH_BODY = JSON.stringify(
  {
    ids: ['aqz-KE-bpKQ', 'uT_hKGxSoSY', 'LXb3EKWsInQ'],
  },
  null,
  2,
);

const PRESETS: EndpointPreset[] = [
  {
    id: 'kuro-live-servers',
    group: 'custom',
    method: 'GET',
    label: 'GET /api/kuro/live-servers?limit=320',
    template: '/api/kuro/live-servers?limit=320',
    description:
      '外部 Invidious / Piped / Zernio / PokeTube / Hyperpipe 等 320+台のサーバーを一斉死活探索します。',
  },
  {
    id: 'kuro-cluster',
    group: 'custom',
    method: 'GET',
    label: 'GET /api/kuro/cluster-nodes',
    template: '/api/kuro/cluster-nodes',
    description:
      '内蔵バックエンド (YouTube 1-15号機 + ニコニコ 1-3号機 + プロキシ 1-3号機) の稼働状態を取得します。',
  },
  {
    id: 'kuro-autofallback',
    group: 'custom',
    method: 'GET',
    label: 'GET /api/kuro/auto-fallback/:id',
    template: '/api/kuro/auto-fallback/aqz-KE-bpKQ?profile=auto&downlink=25',
    description:
      '環境に応じて15台のYouTubeサーバーを自動フォールバック検証し最善ストリームを返します。',
  },
  {
    id: 'kuro-4k',
    group: 'custom',
    method: 'GET',
    label: 'GET /api/kuro/4k-stream/:id',
    template: '/api/kuro/4k-stream/aqz-KE-bpKQ',
    description:
      '4K/60fps映像・音声・FFmpeg Mux URL・base64サムネイルを1リクエストで返却します。',
  },
  {
    id: 'kuro-batch',
    group: 'custom',
    method: 'POST',
    label: 'POST /api/kuro/batch-meta',
    template: '/api/kuro/batch-meta',
    defaultBody: DEFAULT_BATCH_BODY,
    description:
      '最大20本の動画IDを並列解決して一括メタデータを返却します。',
  },
  {
    id: 'kuro-shield',
    group: 'custom',
    method: 'GET',
    label: 'GET /api/kuro/edge-shield',
    template: '/api/kuro/edge-shield',
    description:
      'リバースプロキシ防御状態、オリジン隔離、WAF統計・監査ログを取得します。',
  },
  {
    id: 'pixiv-ranking',
    group: 'media',
    method: 'GET',
    label: 'GET /api/pixiv/ranking',
    template: '/api/pixiv/ranking?mode=all&page=1',
    description: 'Pixivランキング作品 (全年齢 / R-18 / すべて) をプロキシ経由で取得します。',
  },
  {
    id: 'pixiv-search',
    group: 'media',
    method: 'GET',
    label: 'GET /api/pixiv/search',
    template: '/api/pixiv/search?q=初音ミク&mode=all&page=1',
    description: 'Pixivキーワード検索結果 (タグ・作者・ページ数・R-18判定付き) を取得します。',
  },
  {
    id: 'niconico-search',
    group: 'media',
    method: 'GET',
    label: 'GET /api/niconico/search',
    template: '/api/niconico/search?q=VOCALOID&sort=popular',
    description: 'ニコニコ動画スナップショット検索 API を通して人気動画を取得します。',
  },
  {
    id: 'niconico-video',
    group: 'media',
    method: 'GET',
    label: 'GET /api/niconico/video/:id',
    template: '/api/niconico/video/sm9?server=3',
    description: 'ニコニコ動画の視聴情報・3サーバーURL・Domand HLS・弾幕コメントを一括取得します。',
  },
  {
    id: 'manga-list',
    group: 'media',
    method: 'GET',
    label: 'GET /api/manga/list',
    template: '/api/manga/list?source=all&page=1',
    description: 'モモンガッ・同人スマート・イタドウの3サイトから広告なしで漫画一覧を取得します。',
  },
  {
    id: 'proxy-search',
    group: 'media',
    method: 'GET',
    label: 'GET /api/proxy/search',
    template: '/api/proxy/search?q=sushi&srv=2',
    description: 'ステルスプロキシ経由で DuckDuckGo 検索結果を取得します。',
  },
  {
    id: 'proxy-servers',
    group: 'media',
    method: 'GET',
    label: 'GET /api/proxy/servers',
    template: '/api/proxy/servers',
    description: '高速ステルスプロキシ 1〜3号機の稼働・遅延状態を取得します。',
  },
  {
    id: 'niconico-health',
    group: 'media',
    method: 'GET',
    label: 'GET /api/niconico/server/3/health',
    template: '/api/niconico/server/3/health',
    description: 'ニコニコ専用サーバー (1:高速 / 2:安定 / 3:高画質) の死活と応答状態を取得します。',
  },
  {
    id: 'video',
    group: 'standard',
    method: 'GET',
    label: 'GET /api/v1/videos/:id',
    template: '/api/v1/videos/aqz-KE-bpKQ',
    description: '動画メタデータ、UTF-8概要、適応型ストリーム、関連動画を返却します。',
  },
  {
    id: 'search',
    group: 'standard',
    method: 'GET',
    label: 'GET /api/v1/search',
    template: '/api/v1/search?q=4k+japan+hdr&type=video&sort_by=relevance',
    description: 'InnerTube検索結果を文字化けなしのUTF-8で返却します。',
  },
  {
    id: 'comments',
    group: 'standard',
    method: 'GET',
    label: 'GET /api/v1/comments/:id',
    template: '/api/v1/comments/aqz-KE-bpKQ',
    description: 'UTF-8デコード済みコメントスレッドを取得します。',
  },
  {
    id: 'channel',
    group: 'standard',
    method: 'GET',
    label: 'GET /api/v1/channels/:id',
    template: '/api/v1/channels/UCSMOQeBJ2RAnuFungnQOxLg',
    description: 'チャンネルバナー、登録者数、最新動画一覧を高速取得します。',
  },
];

export function ApiConsoleView({ initialEndpoint }: ApiConsoleViewProps) {
  const initialPreset =
    (initialEndpoint && PRESETS.find((p) => initialEndpoint.startsWith(p.template.split('?')[0]))) ||
    PRESETS[0];

  const [method, setMethod] = useState<'GET' | 'POST'>(initialPreset.method);
  const [endpoint, setEndpoint] = useState(initialEndpoint || PRESETS[0].template);
  const [requestBody, setRequestBody] = useState(initialPreset.defaultBody || DEFAULT_BATCH_BODY);
  const [loading, setLoading] = useState(false);
  const [benchmarking, setBenchmarking] = useState(false);
  const [outputTab, setOutputTab] = useState<'json' | 'curl' | 'fetch'>('json');
  const [copied, setCopied] = useState(false);

  const [result, setResult] = useState<{
    status: number;
    latencyMs: number;
    cacheStatus: string;
    upstreamNode: string;
    payloadBytes: number;
    jsonText: string;
  } | null>(null);

  const [benchResult, setBenchResult] = useState<{
    coldMs: number;
    warmMs: number;
    speedup: string;
  } | null>(null);

  const [error, setError] = useState<string | null>(null);

  const buildRequestInit = (targetMethod: 'GET' | 'POST', bodyText: string): RequestInit | undefined => {
    if (targetMethod === 'POST') {
      return {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyText,
      };
    }
    return undefined;
  };

  const runRequest = async (
    targetPath = endpoint,
    targetMethod: 'GET' | 'POST' = method,
    targetBody = requestBody,
  ) => {
    setLoading(true);
    setError(null);
    try {
      if (targetMethod === 'POST') {
        try {
          JSON.parse(targetBody);
        } catch {
          throw new Error('リクエスト JSON の構文が正しくありません。');
        }
      }
      const res = await probeApi<unknown>(targetPath, buildRequestInit(targetMethod, targetBody));
      setResult({
        status: res.status,
        latencyMs: res.latencyMs,
        cacheStatus: res.cacheStatus,
        upstreamNode: res.upstreamNode,
        payloadBytes: res.payloadBytes,
        jsonText: JSON.stringify(res.data, null, 2),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'リクエストに失敗しました');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialEndpoint) {
      const matched = PRESETS.find((p) =>
        initialEndpoint.startsWith(p.template.split('?')[0].replace(':id', '')),
      );
      const nextMethod = matched?.method || 'GET';
      const nextBody = matched?.defaultBody || requestBody;
      setMethod(nextMethod);
      setEndpoint(initialEndpoint);
      if (matched?.defaultBody) setRequestBody(matched.defaultBody);
      runRequest(initialEndpoint, nextMethod, nextBody);
    } else {
      runRequest(PRESETS[0].template, PRESETS[0].method, requestBody);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialEndpoint]);

  const runBenchmark = async () => {
    setBenchmarking(true);
    setError(null);
    setBenchResult(null);
    try {
      if (method === 'POST') {
        const init = buildRequestInit('POST', requestBody);
        const first = await probeApi<unknown>(endpoint, init);
        const second = await probeApi<unknown>(endpoint, init);
        const ratio = second.latencyMs > 0 ? Math.max(1, Math.round(first.latencyMs / second.latencyMs)) : 1;
        setBenchResult({
          coldMs: first.latencyMs,
          warmMs: second.latencyMs,
          speedup: `${ratio}倍 高速化`,
        });
      } else {
        const separator = endpoint.includes('?') ? '&' : '?';
        const cold = await probeApi<unknown>(`${endpoint}${separator}refresh=true`);
        const warm = await probeApi<unknown>(endpoint);
        const ratio = warm.latencyMs > 0 ? Math.max(1, Math.round(cold.latencyMs / warm.latencyMs)) : 1;
        setBenchResult({
          coldMs: cold.latencyMs,
          warmMs: warm.latencyMs,
          speedup: `L1キャッシュで ${ratio}倍 高速化`,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ベンチマークに失敗しました');
    } finally {
      setBenchmarking(false);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const fullUrl = `${origin}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
  const curlSnippet =
    method === 'POST'
      ? `curl -i -X POST "${fullUrl}" -H "Content-Type: application/json" -d '${requestBody.replace(/\n/g, '')}'`
      : `curl -i "${fullUrl}"`;
  const fetchSnippet =
    method === 'POST'
      ? `const res = await fetch("${fullUrl}", {\n  method: "POST",\n  headers: { "Content-Type": "application/json" },\n  body: ${JSON.stringify(requestBody)},\n});\nconsole.log(await res.json());`
      : `const res = await fetch("${fullUrl}");\nconsole.log(await res.json());`;

  const displayedCode =
    outputTab === 'json'
      ? result?.jsonText || '実行結果がここに表示されます。'
      : outputTab === 'curl'
        ? curlSnippet
        : fetchSnippet;

  const handleCopy = () => {
    navigator.clipboard.writeText(displayedCode);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const renderGroup = (title: string, items: EndpointPreset[]) => (
    <div className="flex flex-col gap-1 pt-2 first:pt-0">
      <h2 className="px-2 pb-1 text-xs font-bold uppercase tracking-wider text-[#606060] dark:text-[#aaaaaa]">
        {title}
      </h2>
      {items.map((preset) => {
        const basePath = preset.template.split('?')[0].replace(':id', '');
        const active = endpoint.startsWith(basePath) && method === preset.method;
        return (
          <button
            key={preset.id}
            type="button"
            onClick={() => {
              const nextBody = preset.defaultBody || requestBody;
              setMethod(preset.method);
              setEndpoint(preset.template);
              if (preset.defaultBody) setRequestBody(preset.defaultBody);
              setBenchResult(null);
              runRequest(preset.template, preset.method, nextBody);
            }}
            className={`flex flex-col gap-0.5 rounded-lg p-2.5 text-left transition-colors ${
              active
                ? 'bg-blue-50 dark:bg-blue-950/30 border border-blue-500/30'
                : 'hover:bg-[#f2f2f2] dark:hover:bg-[#222222]'
            }`}
          >
            <span className="font-mono text-xs font-semibold text-[#0f0f0f] dark:text-white">
              {preset.label}
            </span>
            <span className="text-[11px] leading-snug text-[#606060] dark:text-[#aaaaaa]">
              {preset.description}
            </span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <aside className="lg:col-span-4 flex flex-col gap-3 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-4 divide-y divide-zinc-100 dark:divide-[#262626]">
        {renderGroup('外部サーバー監視 · 4K独自API', PRESETS.filter((p) => p.group === 'custom'))}
        {renderGroup('Pixiv · ニコニコ · 漫画 · プロキシ API', PRESETS.filter((p) => p.group === 'media'))}
        {renderGroup('YouTube / Invidious v1 API', PRESETS.filter((p) => p.group === 'standard'))}
      </aside>

      <div className="lg:col-span-8 flex flex-col gap-4">
        <div className="flex flex-col gap-3 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              runRequest(endpoint, method, requestBody);
            }}
            className="flex flex-col sm:flex-row gap-2.5"
          >
            <div className="flex flex-1 items-center rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] overflow-hidden">
              <select
                value={method}
                onChange={(e) => setMethod(e.target.value as 'GET' | 'POST')}
                className="h-9 border-r border-zinc-200 dark:border-[#303030] bg-transparent px-3 font-mono text-xs font-bold focus:outline-none"
              >
                <option value="GET">GET</option>
                <option value="POST">POST</option>
              </select>
              <input
                type="text"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                className="h-9 w-full bg-transparent px-3 font-mono text-xs focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="submit"
                disabled={loading || benchmarking}
                className="flex h-9 items-center gap-1.5 rounded-full bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700"
              >
                <Play className="h-3.5 w-3.5" />
                <span>{loading ? '実行中...' : '送信'}</span>
              </button>
              <button
                type="button"
                disabled={loading || benchmarking}
                onClick={runBenchmark}
                className="flex h-9 items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-semibold"
              >
                <Zap className="h-3.5 w-3.5 text-amber-500" />
                <span>{benchmarking ? '計測中...' : '速度テスト'}</span>
              </button>
            </div>
          </form>

          {method === 'POST' && (
            <textarea
              rows={3}
              value={requestBody}
              onChange={(e) => setRequestBody(e.target.value)}
              spellCheck={false}
              className="w-full rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] p-3 font-mono text-xs"
            />
          )}

          {benchResult && (
            <div className="rounded-lg bg-emerald-50 dark:bg-emerald-950/30 px-3.5 py-2 font-mono text-xs text-emerald-700 dark:text-emerald-300">
              初回: {benchResult.coldMs.toFixed(2)}ms → 2回目: {benchResult.warmMs.toFixed(2)}ms ({benchResult.speedup})
            </div>
          )}

          {result && (
            <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
              <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                HTTP {result.status}
              </span>
              <span>· {result.latencyMs.toFixed(2)} ms</span>
              <span>· {result.cacheStatus}</span>
              <span>· {formatBytes(result.payloadBytes)}</span>
            </div>
          )}
        </div>

        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 dark:bg-red-950/20 p-4 text-xs font-mono text-red-700 dark:text-red-400">
            {error}
          </div>
        )}

        <div className="flex flex-col rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] overflow-hidden">
          <div className="flex items-center justify-between border-b border-zinc-200 dark:border-[#2a2a2a] px-4 py-2.5">
            <div className="flex items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] p-1">
              {(['json', 'curl', 'fetch'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setOutputTab(tab)}
                  className={`rounded-full px-3 py-1 text-xs font-medium ${
                    outputTab === tab ? 'bg-white dark:bg-[#3f3f3f] shadow-xs' : 'text-[#606060] dark:text-[#aaaaaa]'
                  }`}
                >
                  {tab.toUpperCase()}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={handleCopy}
              className="flex items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3 py-1 text-xs font-medium"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copied ? 'コピー済' : 'コピー'}</span>
            </button>
          </div>

          <pre className="kuro-scroll max-h-[540px] overflow-auto bg-[#f8f8f8] dark:bg-[#121212] p-4 font-mono text-xs leading-relaxed">
            <code>{displayedCode}</code>
          </pre>
        </div>
      </div>
    </div>
  );
}
