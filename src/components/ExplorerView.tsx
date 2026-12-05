import { useEffect, useState } from 'react';
import { RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import type { PersonalizedFeedResponse, SearchVideoItem } from '../types/invidious';
import { probeApi, preloadNextVideos } from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { translateTexts } from '../lib/translator';
import { clearWatchHistory, getWatchHistory } from '../lib/watchHistory';
import { VideoCard } from './VideoCard';

interface ExplorerViewProps {
  externalSearchQuery?: string;
  initialCategory?: string;
  onClearExternalSearch?: () => void;
  onSelectVideo: (videoId: string) => void;
  onSelectChannel: (channelId: string) => void;
}

const CATEGORIES = [
  { id: 'Recommended', label: 'すべて / おすすめ' },
  { id: '4K', label: '4K UHD' },
  { id: 'Default', label: '急上昇' },
  { id: 'Music', label: '音楽' },
  { id: 'Gaming', label: 'ゲーム' },
  { id: 'Tech', label: 'テクノロジー' },
] as const;

const REGIONS = [
  { id: 'JP', label: '日本 (JP)' },
  { id: 'US', label: '米国 (US)' },
  { id: 'GB', label: '英国 (GB)' },
  { id: 'DE', label: 'ドイツ (DE)' },
] as const;

const SORT_OPTIONS = [
  { id: 'relevance', label: '関連度順' },
  { id: 'view_count', label: '視聴回数順' },
  { id: 'upload_date', label: 'アップロード日順' },
  { id: 'rating', label: '評価順' },
] as const;

export function ExplorerView({
  externalSearchQuery = '',
  initialCategory,
  onClearExternalSearch,
  onSelectVideo,
  onSelectChannel,
}: ExplorerViewProps) {
  const [category, setCategory] = useState<string>(
    () => initialCategory || (getWatchHistory().length > 0 ? 'Recommended' : '4K'),
  );
  const [region, setRegion] = useState<string>('JP');
  const [sortBy, setSortBy] = useState<string>('relevance');
  const [settings] = useAppSettings();
  const [videos, setVideos] = useState<SearchVideoItem[]>([]);
  const [translatedTitles, setTranslatedTitles] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [algoMeta, setAlgoMeta] = useState<{
    basisTopics: string[];
    basisAuthors: string[];
    summary: string;
    historyCount: number;
  } | null>(null);

  useEffect(() => {
    if (initialCategory) {
      setCategory(initialCategory);
    }
  }, [initialCategory]);

  const loadFeed = async (
    searchTerm: string,
    cat: string,
    reg: string,
    sort: string,
    refresh = false,
  ) => {
    setLoading(true);
    setError(null);
    try {
      if (!searchTerm.trim() && cat === 'Recommended') {
        const history = getWatchHistory().slice(0, 25);
        const res = await probeApi<PersonalizedFeedResponse>('/api/v1/recommendations/feed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ history, region: reg }),
        });
        const feedItems = res.data.items || [];
        setVideos(feedItems);
        preloadNextVideos(feedItems.slice(0, 3).map((v) => v.videoId));
        setAlgoMeta({
          basisTopics: res.data.basisTopics || [],
          basisAuthors: res.data.basisAuthors || [],
          summary: res.data.algorithmSummary || '',
          historyCount: history.length,
        });
        return;
      }

      setAlgoMeta(null);
      const endpoint = searchTerm.trim()
        ? `/api/v1/search?q=${encodeURIComponent(searchTerm.trim())}&type=video&sort_by=${encodeURIComponent(sort)}${refresh ? '&refresh=true' : ''}`
        : `/api/v1/trending?type=${encodeURIComponent(cat)}&region=${encodeURIComponent(reg)}${refresh ? '&refresh=true' : ''}`;

      const res = await probeApi<SearchVideoItem[]>(endpoint);
      setVideos(res.data || []);
      preloadNextVideos((res.data || []).slice(0, 3).map((v) => v.videoId));
    } catch (err) {
      setError(err instanceof Error ? err.message : '動画一覧の取得に失敗しました');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFeed(externalSearchQuery, category, region, sortBy);
  }, [externalSearchQuery, category, region, sortBy]);

  useEffect(() => {
    if (!settings.autoTranslateEnabled || !settings.translateTitles || videos.length === 0) {
      setTranslatedTitles({});
      return;
    }
    let cancelled = false;
    translateTexts(
      videos.map((v) => v.title),
      settings.targetLang,
    ).then((translated) => {
      if (cancelled) return;
      const map: Record<string, string> = {};
      videos.forEach((v, idx) => {
        if (translated[idx] && translated[idx] !== v.title) {
          map[v.videoId] = translated[idx];
        }
      });
      setTranslatedTitles(map);
    });
    return () => {
      cancelled = true;
    };
  }, [videos, settings.autoTranslateEnabled, settings.translateTitles, settings.targetLang]);

  const handleResetHistory = () => {
    clearWatchHistory();
    loadFeed('', 'Recommended', region, sortBy, true);
  };

  return (
    <div className="flex flex-col gap-5">
      {/* YouTube Sticky Category Chip Strip */}
      <div className="sticky top-14 sm:top-16 z-20 -mx-3 sm:-mx-6 bg-[#ffffff]/95 dark:bg-[#0f0f0f]/95 backdrop-blur-sm px-3 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
          {CATEGORIES.map((cat) => {
            const active = !externalSearchQuery.trim() && category === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => {
                  if (externalSearchQuery.trim() && onClearExternalSearch) {
                    onClearExternalSearch();
                  }
                  setCategory(cat.id);
                }}
                className={`min-h-[38px] rounded-lg px-3.5 py-1.5 text-[13px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    : 'bg-[#f2f2f2] text-[#0f0f0f] hover:bg-[#e5e5e5] dark:bg-[#272727] dark:text-[#f1f1f1] dark:hover:bg-[#3f3f3f]'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {externalSearchQuery.trim() ? (
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              aria-label="並び替え"
              className="h-10 rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f2f2f2] dark:bg-[#272727] px-3 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none"
            >
              {SORT_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          ) : (
            <select
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              aria-label="地域選択"
              className="h-10 rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f2f2f2] dark:bg-[#272727] px-3 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none"
            >
              {REGIONS.map((reg) => (
                <option key={reg.id} value={reg.id}>
                  {reg.label}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={() => loadFeed(externalSearchQuery, category, region, sortBy, true)}
            title="フィードを更新"
            className="flex h-10 items-center gap-1.5 rounded-lg bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>更新</span>
          </button>
        </div>
      </div>

      {/* Personalized Feed Subtle Row */}
      {!externalSearchQuery.trim() && category === 'Recommended' && algoMeta && algoMeta.historyCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#f2f2f2] dark:bg-[#1f1f1f] px-4 py-2.5 text-xs text-[#606060] dark:text-[#aaaaaa]">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Sparkles className="h-3.5 w-3.5 text-[#ff0033] shrink-0" />
            <span className="font-medium text-[#0f0f0f] dark:text-[#f1f1f1]">
              あなたへのおすすめ最適化
            </span>
            {algoMeta.basisTopics.length > 0 && (
              <span className="truncate">· {algoMeta.basisTopics.slice(0, 4).join(' · ')}</span>
            )}
          </div>
          <button
            type="button"
            onClick={handleResetHistory}
            className="flex items-center gap-1 text-xs font-medium text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>履歴をリセット</span>
          </button>
        </div>
      )}

      {/* Active Search Result Heading */}
      {externalSearchQuery.trim() && (
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#0f0f0f] dark:text-[#f1f1f1]">
            「{externalSearchQuery}」の検索結果
          </h2>
          {onClearExternalSearch && (
            <button
              type="button"
              onClick={onClearExternalSearch}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline whitespace-nowrap shrink-0"
            >
              動画一覧に戻る
            </button>
          )}
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4">
          <p className="text-sm font-medium text-red-700 dark:text-red-400">{error}</p>
          <button
            type="button"
            onClick={() => loadFeed(externalSearchQuery, category, region, sortBy, true)}
            className="rounded-full bg-[#ff0033] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90"
          >
            再試行
          </button>
        </div>
      )}

      {/* Loading Skeleton (YouTube Grid) */}
      {loading && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-8">
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="flex flex-col gap-3">
              <div className="aspect-video w-full rounded-xl bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
              <div className="flex gap-3">
                <div className="h-9 w-9 shrink-0 rounded-full bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                <div className="flex flex-1 flex-col gap-2">
                  <div className="h-4 w-5/6 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                  <div className="h-3 w-1/2 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Empty */}
      {!loading && !error && videos.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl bg-[#f2f2f2] dark:bg-[#1f1f1f] py-16 px-6 text-center">
          <p className="text-sm font-semibold text-[#0f0f0f] dark:text-[#f1f1f1]">
            動画が見つかりませんでした
          </p>
          <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
            別のキーワードをお試しいただくか、急上昇・4Kフィードへお戻りください。
          </p>
          {onClearExternalSearch && (
            <button
              type="button"
              onClick={onClearExternalSearch}
              className="mt-1 rounded-full bg-[#0f0f0f] dark:bg-[#f1f1f1] px-4 py-2 text-xs font-semibold text-white dark:text-[#0f0f0f]"
            >
              動画一覧に戻る
            </button>
          )}
        </div>
      )}

      {/* YouTube 4-Column Responsive Grid */}
      {!loading && !error && videos.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-8">
          {videos.map((v, idx) => (
            <VideoCard
              key={`${v.videoId}-${idx}`}
              video={v}
              displayTitle={translatedTitles[v.videoId]}
              onSelectVideo={onSelectVideo}
              onSelectChannel={onSelectChannel}
            />
          ))}
        </div>
      )}
    </div>
  );
}
