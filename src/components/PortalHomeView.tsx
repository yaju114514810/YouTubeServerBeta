import { useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  Code2,
  Flame,
  Globe,
  Heart,
  Image as ImageIcon,
  Play,
  Search,
  SlidersHorizontal,
  Tv,
  Users,
  X,
} from 'lucide-react';
import type { MangaSource, ProxySuggestResponse } from '../types/invidious';
import { probeApi, toProxyImageUrl } from '../lib/api';
import { useFavorites } from '../lib/favorites';
import { getWatchHistory } from '../lib/watchHistory';

export type PortalDestination =
  | 'explorer'
  | 'trending'
  | 'channel'
  | 'pixiv'
  | 'niconico'
  | 'manga'
  | 'proxy'
  | 'favorites'
  | 'nodes'
  | 'console';

export type PortalSearchTarget = 'youtube' | 'proxy' | 'pixiv' | 'niconico' | 'manga';

interface PortalHomeViewProps {
  onNavigate: (dest: PortalDestination) => void;
  onQuickSearch: (platform: PortalSearchTarget, query: string) => void;
  onSelectYouTubeVideo: (videoId: string) => void;
  onOpenPixivIllust: (illustId: string) => void;
  onSelectNiconicoVideo: (contentId: string) => void;
  onOpenManga: (id: string, source: MangaSource) => void;
  onOpenProxyUrl: (url: string) => void;
  onOpenSettings: () => void;
}

const DESTINATION_CARDS: {
  id: PortalDestination;
  title: string;
  subtitle: string;
  badgeText?: string;
  accentBg: string;
  accentText: string;
  icon: typeof Play;
}[] = [
  {
    id: 'explorer',
    title: 'YouTube 動画',
    subtitle: '4K高画質再生・自動翻訳・コメント・15台クラスタ自動復旧',
    accentBg: 'bg-[#ff0033]/10 dark:bg-[#ff0033]/15',
    accentText: 'text-[#ff0033]',
    icon: Play,
  },
  {
    id: 'trending',
    title: 'YouTube 急上昇',
    subtitle: '日本・米国・世界各地域の人気急上昇ランキング',
    accentBg: 'bg-orange-500/10 dark:bg-orange-500/15',
    accentText: 'text-orange-600 dark:text-orange-400',
    icon: Flame,
  },
  {
    id: 'pixiv',
    title: 'Pixiv / R-18',
    subtitle: 'イラストランキング・タグ検索・マルチページ＆ぼかし切替',
    accentBg: 'bg-[#0096fa]/10 dark:bg-[#0096fa]/15',
    accentText: 'text-[#0096fa]',
    icon: ImageIcon,
  },
  {
    id: 'niconico',
    title: 'ニコニコ動画',
    subtitle: '弾幕コメント・ジャンル別ランキング・3専用サーバー切替',
    accentBg: 'bg-zinc-900/10 dark:bg-white/10',
    accentText: 'text-[#0f0f0f] dark:text-white',
    icon: Tv,
  },
  {
    id: 'manga',
    title: '漫画リーダー / 漫画Raw',
    subtitle: '漫画Raw・モモンガッ・同人スマート・イタドウ統合（全画像プロキシ・広告除去）',
    accentBg: 'bg-rose-500/10 dark:bg-rose-500/15',
    accentText: 'text-rose-600 dark:text-rose-400',
    icon: BookOpen,
  },
  {
    id: 'proxy',
    title: '全画面ステルス Web ブラウザ',
    subtitle: '全画面対応・DuckDuckGo検索・フォーム/Bot回避・全画像プロキシ経由表示',
    accentBg: 'bg-blue-600/10 dark:bg-blue-500/15',
    accentText: 'text-blue-600 dark:text-blue-400',
    icon: Globe,
  },
];

const UTILITY_CARDS: {
  id: PortalDestination;
  title: string;
  subtitle: string;
  icon: typeof Heart;
}[] = [
  {
    id: 'channel',
    title: 'チャンネルビュー',
    subtitle: '登録チャンネルや動画投稿者の一覧・概要を確認',
    icon: Users,
  },
  {
    id: 'favorites',
    title: 'お気に入り・ブックマーク',
    subtitle: '保存した動画・Pixiv・ニコニコ・漫画・Webサイトを整理',
    icon: Heart,
  },
  {
    id: 'nodes',
    title: '外部サーバー生存確認',
    subtitle: 'Invidious / Zernio / Piped 等300+ノードと専用サーバー検査',
    icon: Activity,
  },
  {
    id: 'console',
    title: 'API コンソール',
    subtitle: 'エンドポイントのレスポンスJSONを直接検証',
    icon: Code2,
  },
];

const QUICK_PLATFORMS: { id: PortalSearchTarget; label: string; placeholder: string }[] = [
  { id: 'youtube', label: 'YouTube', placeholder: 'YouTube で動画やチャンネルを検索...' },
  { id: 'proxy', label: 'Web検索', placeholder: 'DuckDuckGo で検索、または https://... URL を開く' },
  { id: 'pixiv', label: 'Pixiv', placeholder: 'Pixiv のタグ・作品名で検索 (例: 初音ミク)' },
  { id: 'niconico', label: 'ニコニコ', placeholder: 'ニコニコ動画を検索、または sm番号 を入力' },
  { id: 'manga', label: '漫画', placeholder: '作品名・サークル名・タグを検索...' },
];

export function PortalHomeView({
  onNavigate,
  onQuickSearch,
  onSelectYouTubeVideo,
  onOpenPixivIllust,
  onSelectNiconicoVideo,
  onOpenManga,
  onOpenProxyUrl,
  onOpenSettings,
}: PortalHomeViewProps) {
  const favorites = useFavorites();
  const watchHistory = getWatchHistory();

  const [platform, setPlatform] = useState<PortalSearchTarget>('youtube');
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [showSug, setShowSug] = useState(false);
  const [activeSugIdx, setActiveSugIdx] = useState(-1);

  const suggestTimerRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);

  const activePlatformMeta =
    QUICK_PLATFORMS.find((p) => p.id === platform) || QUICK_PLATFORMS[0];

  const totalSaved =
    favorites.youtubeVideos.length +
    favorites.youtubeChannels.length +
    favorites.pixivIllusts.length +
    favorites.niconicoVideos.length +
    favorites.mangaItems.length +
    favorites.proxyBookmarks.length;

  const fetchSuggestions = (term: string) => {
    if (suggestTimerRef.current) window.clearTimeout(suggestTimerRef.current);
    const clean = term.trim();
    if (!clean || /^https?:\/\//i.test(clean)) {
      setSuggestions([]);
      setShowSug(false);
      return;
    }
    suggestTimerRef.current = window.setTimeout(async () => {
      try {
        const endpoint =
          platform === 'youtube'
            ? `/api/v1/search/suggestions?q=${encodeURIComponent(clean)}`
            : `/api/proxy/suggest?q=${encodeURIComponent(clean)}`;
        const res = await probeApi<{ suggestions?: string[] } & Partial<ProxySuggestResponse>>(
          endpoint,
        );
        const list = (res.data.suggestions || []).filter(Boolean).slice(0, 6);
        setSuggestions(list);
        setActiveSugIdx(-1);
        setShowSug(list.length > 0);
      } catch {
        setSuggestions([]);
      }
    }, 130);
  };

  const submitSearch = (override?: string) => {
    const clean = (override ?? query).trim();
    setShowSug(false);
    if (!clean) return;
    onQuickSearch(platform, clean);
  };

  const hasResumeItems =
    watchHistory.length > 0 ||
    favorites.youtubeVideos.length > 0 ||
    favorites.pixivIllusts.length > 0 ||
    favorites.niconicoVideos.length > 0 ||
    favorites.mangaItems.length > 0 ||
    favorites.proxyBookmarks.length > 0;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-8 py-2 sm:py-5">
      {/* Authentic Portal Hero & Multi-Platform Search Hub */}
      <section className="flex flex-col items-center gap-5 rounded-3xl border border-zinc-200/80 dark:border-[#272727] bg-zinc-50/70 dark:bg-[#161616] px-4 py-7 sm:px-8 sm:py-10">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex items-center gap-3">
            <svg viewBox="0 0 34 24" className="h-8 w-11 shrink-0" aria-hidden="true">
              <rect width="34" height="24" rx="7" fill="#ff0033" />
              <rect x="6" y="13.5" width="14" height="5" rx="2.5" fill="#ffffff" />
              <rect x="5" y="9" width="16" height="5.5" rx="2.75" fill="#ff7849" />
              <polygon points="22.5,7.5 22.5,16.5 29.5,12" fill="#ffffff" />
            </svg>
            <h1 className="font-display text-3xl sm:text-4xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
              寿司<span className="text-[#ff0033]">tube</span>
            </h1>
          </div>
          <p className="max-w-xl text-xs sm:text-sm text-[#606060] dark:text-[#aaaaaa]">
            観たいサービスを選ぶか、下の検索バーから各専用ページへそのまま移動できます。すべての画像は安全にプロキシ経由で表示されます。
          </p>
        </div>

        {/* Platform Switcher + Quick Search Bar */}
        <div className="flex w-full max-w-2xl flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {QUICK_PLATFORMS.map((p) => {
              const active = platform === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setPlatform(p.id);
                    setSuggestions([]);
                  }}
                  className={`min-h-[38px] rounded-full px-4 text-xs font-semibold transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#0f0f0f] text-white dark:bg-white dark:text-[#0f0f0f]'
                      : 'bg-white dark:bg-[#242424] text-[#606060] dark:text-[#bbbbbb] border border-zinc-200 dark:border-[#303030] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          <div className="relative w-full">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submitSearch();
              }}
              className="flex h-12 sm:h-13 w-full items-center rounded-full border border-zinc-300 dark:border-[#343434] bg-white dark:bg-[#0f0f0f] shadow-xs focus-within:border-blue-500 overflow-hidden"
            >
              <input
                type="text"
                value={query}
                onChange={(e) => {
                  const v = e.target.value;
                  setQuery(v);
                  if (!isComposingRef.current) fetchSuggestions(v);
                }}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  fetchSuggestions(e.currentTarget.value);
                }}
                onKeyDown={(e) => {
                  if (isComposingRef.current || !showSug || suggestions.length === 0) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveSugIdx((p) => (p + 1) % suggestions.length);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveSugIdx((p) => (p <= 0 ? suggestions.length - 1 : p - 1));
                  } else if (e.key === 'Escape') {
                    setShowSug(false);
                  } else if (e.key === 'Enter' && activeSugIdx >= 0 && suggestions[activeSugIdx]) {
                    e.preventDefault();
                    submitSearch(suggestions[activeSugIdx]);
                  }
                }}
                onFocus={() => suggestions.length > 0 && setShowSug(true)}
                onBlur={() => window.setTimeout(() => setShowSug(false), 160)}
                placeholder={activePlatformMeta.placeholder}
                className="h-full flex-1 min-w-0 bg-transparent pl-5 pr-2 text-sm text-[#0f0f0f] dark:text-white placeholder:text-[#707070] focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    setSuggestions([]);
                  }}
                  aria-label="検索をクリア"
                  className="flex h-11 w-10 shrink-0 items-center justify-center text-[#606060] hover:text-[#0f0f0f] dark:text-[#aaaaaa] dark:hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
              <button
                type="submit"
                className="flex h-full items-center gap-2 bg-[#ff0033] px-5 sm:px-6 text-xs sm:text-sm font-semibold text-white hover:opacity-90 transition-opacity shrink-0"
              >
                <Search className="h-4 w-4" />
                <span>開く / 検索</span>
              </button>
            </form>

            {showSug && suggestions.length > 0 && (
              <div className="absolute left-0 right-0 top-14 z-30 rounded-2xl border border-zinc-200 dark:border-[#303030] bg-white dark:bg-[#202020] py-2 shadow-xl">
                {suggestions.map((s, idx) => (
                  <button
                    key={`${s}-${idx}`}
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      submitSearch(s);
                    }}
                    className={`flex min-h-[44px] w-full items-center gap-3 px-4 py-2 text-left text-sm ${
                      idx === activeSugIdx
                        ? 'bg-[#f2f2f2] dark:bg-[#323232]'
                        : 'hover:bg-[#f2f2f2] dark:hover:bg-[#323232]'
                    }`}
                  >
                    <Search className="h-3.5 w-3.5 text-[#606060] shrink-0" />
                    <span className="truncate">{s}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Primary Destination Launcher Buttons */}
      <section className="flex flex-col gap-4">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-base sm:text-lg font-bold text-[#0f0f0f] dark:text-white">
            サービスを選んでページを開く
          </h2>
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex min-h-[38px] items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#222222] px-3.5 text-xs font-medium text-[#0f0f0f] dark:text-[#e5e5e5] hover:bg-[#e5e5e5] dark:hover:bg-[#303030]"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>自動翻訳・R-18設定</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {DESTINATION_CARDS.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => onNavigate(card.id)}
                className="group flex min-h-[116px] items-start justify-between gap-4 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#171717] p-5 text-left transition-all hover:border-zinc-400 dark:hover:border-[#444444] hover:-translate-y-0.5 hover:shadow-md"
              >
                <div className="flex items-start gap-4 min-w-0">
                  <div
                    className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl ${card.accentBg} ${card.accentText}`}
                  >
                    <Icon className="h-6 w-6" />
                  </div>
                  <div className="flex flex-col gap-1 min-w-0">
                    <h3 className="text-base font-bold text-[#0f0f0f] dark:text-white group-hover:text-[#ff0033] transition-colors">
                      {card.title}
                    </h3>
                    <p className="text-xs leading-relaxed text-[#606060] dark:text-[#aaaaaa]">
                      {card.subtitle}
                    </p>
                  </div>
                </div>
                <ArrowUpRight className="h-5 w-5 shrink-0 text-zinc-400 group-hover:text-[#0f0f0f] dark:group-hover:text-white transition-colors" />
              </button>
            );
          })}
        </div>
      </section>

      {/* Secondary Tools & Management Buttons */}
      <section className="flex flex-col gap-3">
        <h2 className="px-1 text-sm font-bold text-[#606060] dark:text-[#aaaaaa]">
          ライブラリ・ツール
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {UTILITY_CARDS.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => onNavigate(card.id)}
                className="group flex min-h-[78px] items-center gap-3.5 rounded-2xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#151515] p-4 text-left transition-colors hover:border-zinc-400 dark:hover:border-[#404040]"
              >
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#f2f2f2] dark:bg-[#242424] text-[#0f0f0f] dark:text-[#f1f1f1]">
                  <Icon className="h-5 w-5" />
                </div>
                <div className="flex flex-col min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-[#0f0f0f] dark:text-white truncate">
                      {card.title}
                    </span>
                    {card.id === 'favorites' && totalSaved > 0 && (
                      <span className="font-mono text-xs font-semibold text-[#ff0033] tabular-nums shrink-0">
                        {totalSaved}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-[#606060] dark:text-[#aaaaaa] line-clamp-1">
                    {card.subtitle}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Quick Resume Strip (Only rendered when user has saved items or watch history) */}
      {hasResumeItems && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-sm font-bold text-[#0f0f0f] dark:text-white">
              最近の視聴・保存アイテムからすぐ開く
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('favorites')}
              className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
            >
              すべて見る
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {watchHistory.slice(0, 2).map((h) => (
              <button
                key={`yt-hist-${h.videoId}`}
                type="button"
                onClick={() => onSelectYouTubeVideo(h.videoId)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#171717] p-2.5 text-left hover:border-zinc-400 dark:hover:border-[#444444] transition-colors"
              >
                <img
                  src={toProxyImageUrl(`/api/v1/thumbnail/${h.videoId}/hqdefault`)}
                  alt={h.title}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-14 w-24 rounded-lg object-cover bg-black shrink-0"
                />
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-semibold text-[#ff0033]">YouTube 履歴</span>
                  <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white line-clamp-2">
                    {h.title}
                  </span>
                </div>
              </button>
            ))}

            {favorites.pixivIllusts.slice(0, 1).map((p) => (
              <button
                key={`pixiv-fav-${p.id}`}
                type="button"
                onClick={() => onOpenPixivIllust(p.id)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#171717] p-2.5 text-left hover:border-zinc-400 dark:hover:border-[#444444] transition-colors"
              >
                <img
                  src={toProxyImageUrl(p.thumbUrl)}
                  alt={p.title}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-14 w-14 rounded-lg object-cover bg-zinc-200 dark:bg-zinc-800 shrink-0"
                />
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-semibold text-[#0096fa]">Pixiv お気に入り</span>
                  <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white line-clamp-2">
                    {p.title}
                  </span>
                </div>
              </button>
            ))}

            {favorites.niconicoVideos.slice(0, 1).map((n) => (
              <button
                key={`nico-fav-${n.contentId}`}
                type="button"
                onClick={() => onSelectNiconicoVideo(n.contentId)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#171717] p-2.5 text-left hover:border-zinc-400 dark:hover:border-[#444444] transition-colors"
              >
                <img
                  src={toProxyImageUrl(n.thumbnailUrl)}
                  alt={n.title}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-14 w-24 rounded-lg object-cover bg-black shrink-0"
                />
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-semibold text-[#606060] dark:text-[#aaaaaa]">
                    ニコニコ 保存済
                  </span>
                  <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white line-clamp-2">
                    {n.title}
                  </span>
                </div>
              </button>
            ))}

            {favorites.mangaItems.slice(0, 1).map((m) => (
              <button
                key={`manga-fav-${m.id}`}
                type="button"
                onClick={() => onOpenManga(m.id, m.source)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#171717] p-2.5 text-left hover:border-zinc-400 dark:hover:border-[#444444] transition-colors"
              >
                <img
                  src={toProxyImageUrl(m.coverUrl)}
                  alt={m.title}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-14 w-12 rounded-lg object-cover bg-zinc-200 dark:bg-zinc-800 shrink-0"
                />
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-semibold text-rose-600 dark:text-rose-400">
                    漫画 保存済
                  </span>
                  <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white line-clamp-2">
                    {m.title}
                  </span>
                </div>
              </button>
            ))}

            {favorites.proxyBookmarks.slice(0, 1).map((bm) => (
              <button
                key={`bm-${bm.url}`}
                type="button"
                onClick={() => onOpenProxyUrl(bm.url)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200 dark:border-[#262626] bg-white dark:bg-[#171717] p-2.5 text-left hover:border-zinc-400 dark:hover:border-[#444444] transition-colors"
              >
                <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-blue-600/10 shrink-0">
                  <Globe className="h-5 w-5 text-blue-600 dark:text-blue-400" />
                </div>
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-semibold text-blue-600 dark:text-blue-400">
                    プロキシ ブックマーク
                  </span>
                  <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white line-clamp-2">
                    {bm.title}
                  </span>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
