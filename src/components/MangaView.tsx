import { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Flame,
  Heart,
  RefreshCw,
  Rows3,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  MangaDetail,
  MangaItem,
  MangaListResponse,
  MangaSource,
} from '../types/invidious';
import { probeApi, toProxyImageUrl } from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { formatSafeDate } from '../lib/dateFormat';
import { toggleFavoriteManga, useFavorites } from '../lib/favorites';
import { translateTagsMap, translateTexts } from '../lib/translator';

interface MangaViewProps {
  externalSearchQuery?: string;
  initialMangaRef?: { id: string; source: MangaSource } | null;
}

const SOURCES: { id: 'all' | MangaSource; label: string }[] = [
  { id: 'all', label: 'すべて (4サイト)' },
  { id: 'raw', label: '漫画Raw' },
  { id: 'momonga', label: 'モモンガッ' },
  { id: 'doujinsmart', label: '同人スマート' },
  { id: 'itadou', label: 'イタドウ' },
];

const QUICK_TAGS = [
  'オリジナル',
  'フルカラー',
  'ブルーアーカイブ',
  '原神',
  'ホロライブ',
  '初音ミク',
  '純愛',
] as const;

export function MangaView({ externalSearchQuery = '', initialMangaRef }: MangaViewProps) {
  const [settings] = useAppSettings();
  const favorites = useFavorites();

  const [source, setSource] = useState<'all' | MangaSource>('all');
  const [queryInput, setQueryInput] = useState(externalSearchQuery || '');
  const [activeQuery, setActiveQuery] = useState(externalSearchQuery || '');
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<MangaItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({});

  // Auto-translated titles & tags
  const [translatedTitles, setTranslatedTitles] = useState<Record<string, string>>({});
  const [translatedTags, setTranslatedTags] = useState<Record<string, string>>({});

  // Ad-Free Fast Manga Reader Modal
  const [readerItem, setReaderItem] = useState<MangaItem | null>(null);
  const [readerDetail, setReaderDetail] = useState<MangaDetail | null>(null);
  const [readerLoading, setReaderLoading] = useState(false);
  const [readerError, setReaderError] = useState<string | null>(null);
  const [readerMode, setReaderMode] = useState<'vertical' | 'paged'>('paged');
  const [pageIdx, setPageIdx] = useState(0);

  useEffect(() => {
    if (externalSearchQuery.trim()) {
      setQueryInput(externalSearchQuery);
      setActiveQuery(externalSearchQuery);
      setPage(1);
    }
  }, [externalSearchQuery]);

  const loadFeed = async (src: 'all' | MangaSource, q: string, p: number) => {
    setLoading(true);
    setError(null);
    setBrokenThumbs({});
    try {
      const endpoint = q.trim()
        ? `/api/manga/search?source=${encodeURIComponent(src)}&q=${encodeURIComponent(q.trim())}&page=${p}`
        : `/api/manga/list?source=${encodeURIComponent(src)}&page=${p}`;
      const res = await probeApi<MangaListResponse>(endpoint);
      setItems(res.data.items || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '漫画一覧の取得に失敗しました');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFeed(source, activeQuery, page);
  }, [source, activeQuery, page]);

  // Auto-translate foreign Manga titles and tags
  useEffect(() => {
    if (!settings.autoTranslateEnabled || items.length === 0) {
      setTranslatedTitles({});
      setTranslatedTags({});
      return;
    }
    let cancelled = false;
    if (settings.translateTitles) {
      translateTexts(
        items.map((it) => it.title),
        settings.targetLang,
      ).then((trs) => {
        if (cancelled) return;
        const map: Record<string, string> = {};
        items.forEach((it, idx) => {
          if (trs[idx] && trs[idx] !== it.title) map[it.id] = trs[idx];
        });
        setTranslatedTitles(map);
      });
    }
    const allTags = items.flatMap((it) => it.tags || []);
    if (allTags.length > 0) {
      translateTagsMap(allTags, settings.targetLang).then((tMap) => {
        if (!cancelled) setTranslatedTags(tMap);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [items, settings.autoTranslateEnabled, settings.translateTitles, settings.targetLang]);

  const openReader = async (item: MangaItem, chapterUrl?: string) => {
    setReaderItem(item);
    if (!chapterUrl) {
      setReaderDetail(null);
    }
    setReaderError(null);
    setReaderLoading(true);
    setPageIdx(0);
    try {
      const chParam = chapterUrl ? `&chapterUrl=${encodeURIComponent(chapterUrl)}` : '';
      const res = await probeApi<{ ok: boolean; detail: MangaDetail }>(
        `/api/manga/detail?source=${encodeURIComponent(item.source)}&url=${encodeURIComponent(item.url)}&id=${encodeURIComponent(item.id)}${chParam}`,
      );
      setReaderDetail(res.data.detail);
      if (!res.data.detail?.pages?.length) {
        setReaderError('この作品のページ画像を抽出できませんでした。別作品または別話をお試しください。');
      }
    } catch (err) {
      setReaderError(err instanceof Error ? err.message : '漫画データの取得に失敗しました');
    } finally {
      setReaderLoading(false);
    }
  };

  useEffect(() => {
    if (initialMangaRef?.id) {
      const found = items.find((it) => it.id === initialMangaRef.id);
      if (found) openReader(found);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialMangaRef]);

  // Preload next 3 reader pages in paged mode for instant flipping
  useEffect(() => {
    if (!readerDetail?.pages?.length) return;
    for (let offset = 1; offset <= 3; offset++) {
      const next = readerDetail.pages[pageIdx + offset];
      if (next) {
        const preload = new Image();
        preload.referrerPolicy = 'no-referrer';
        preload.src = toProxyImageUrl(next);
      }
    }
  }, [readerDetail, pageIdx]);

  // Keyboard support inside reader
  useEffect(() => {
    if (!readerItem) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setReaderItem(null);
      } else if (readerMode === 'paged' && readerDetail?.pages?.length) {
        if (e.key === 'ArrowRight' || e.key === ' ') {
          e.preventDefault();
          setPageIdx((p) => Math.min(readerDetail.pages.length - 1, p + 1));
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setPageIdx((p) => Math.max(0, p - 1));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [readerItem, readerMode, readerDetail]);

  const submitSearch = (term?: string) => {
    const clean = (term ?? queryInput).trim();
    setQueryInput(clean);
    setActiveQuery(clean);
    setPage(1);
  };

  const displayReaderTitle = useMemo(() => {
    if (readerDetail?.title && settings.autoTranslateEnabled && translatedTitles[readerItem?.id || '']) {
      return translatedTitles[readerItem?.id || ''];
    }
    return readerDetail?.title || (readerItem ? translatedTitles[readerItem.id] || readerItem.title : '');
  }, [readerDetail, readerItem, translatedTitles, settings.autoTranslateEnabled]);

  return (
    <div className="flex flex-col gap-5">
      {/* Header Control Bar */}
      <div className="flex flex-col gap-3 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <Flame className="h-5 w-5 text-[#ff0033] shrink-0" />
              <span className="font-display text-xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
                広告なし漫画リーダー
              </span>
            </div>

            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="h-4 w-4 shrink-0" />
              <span>モモンガッ · 同人スマート · イタドウ · 漫画Raw (全画像プロキシ経由 · 広告完全除去)</span>
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitSearch();
            }}
            className="flex flex-1 min-w-[240px] max-w-lg items-center rounded-full border border-zinc-300 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] overflow-hidden"
          >
            <input
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="作品名・漫画Raw・サークル・タグを検索..."
              className="h-11 flex-1 min-w-0 bg-transparent px-4 text-sm text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none"
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => {
                  setQueryInput('');
                  setActiveQuery('');
                  setPage(1);
                }}
                aria-label="クリア"
                className="flex h-11 w-10 shrink-0 items-center justify-center text-[#606060] hover:text-[#0f0f0f] dark:text-[#aaaaaa] dark:hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            )}
            <button
              type="submit"
              className="flex h-11 items-center gap-1.5 bg-[#ff0033] px-5 text-xs sm:text-sm font-semibold text-white hover:opacity-90 shrink-0"
            >
              <Search className="h-4 w-4" />
              <span>検索</span>
            </button>
          </form>
        </div>

        {/* Source Switcher + Quick Tag Filter */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-zinc-100 dark:border-[#2a2a2a]">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {SOURCES.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => {
                  setSource(s.id);
                  setPage(1);
                }}
                className={`min-h-[40px] rounded-xl px-3.5 py-2 text-xs sm:text-[13px] font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  source === s.id
                    ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#606060] dark:text-[#cccccc] hover:text-[#0f0f0f] dark:hover:text-white'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {QUICK_TAGS.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => submitSearch(tag)}
                className={`min-h-[36px] rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  activeQuery === tag
                    ? 'bg-[#ff0033] text-white'
                    : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-[#e5e5e5] hover:opacity-80'
                }`}
              >
                #{tag}
              </button>
            ))}

            <button
              type="button"
              onClick={() => loadFeed(source, activeQuery, page)}
              aria-label="再読み込み"
              className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white shrink-0"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4">
          <p className="text-sm font-medium text-red-700 dark:text-red-400">{error}</p>
          <button
            type="button"
            onClick={() => loadFeed(source, activeQuery, page)}
            className="min-h-[40px] rounded-full bg-[#ff0033] px-5 text-xs font-semibold text-white"
          >
            再試行
          </button>
        </div>
      )}

      {/* Grid Skeleton */}
      {loading && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
          {Array.from({ length: 15 }).map((_, i) => (
            <div key={i} className="flex flex-col gap-2">
              <div className="aspect-[3/4] w-full rounded-xl bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
              <div className="h-4 w-4/5 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
              <div className="h-3 w-1/2 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!loading && !error && items.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-[#f2f2f2] dark:bg-[#1a1a1a] py-16 px-6 text-center">
          <BookOpen className="h-8 w-8 text-[#ff0033]" />
          <p className="text-sm font-semibold text-[#0f0f0f] dark:text-white">
            該当する作品が見つかりませんでした
          </p>
          <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
            検索ワードを変更するか、上部タブから別サイトを選択してください。
          </p>
        </div>
      )}

      {/* Manga Card Grid (Optimized for iPad 3-4 cols & PC 5 cols) */}
      {!loading && items.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
          {items.map((item) => {
            const isFav = favorites.mangaItems.some((m) => m.id === item.id);
            const cleanDate = formatSafeDate(item.dateLabel);
            const displayTitle = translatedTitles[item.id] || item.title;
            return (
              <article key={item.id} className="group flex flex-col gap-2">
                <div className="relative aspect-[3/4] w-full overflow-hidden rounded-xl bg-[#f2f2f2] dark:bg-[#222222] border border-zinc-200/70 dark:border-[#2a2a2a]">
                  <button
                    type="button"
                    onClick={() => openReader(item)}
                    className="h-full w-full block text-left"
                  >
                    {!brokenThumbs[item.id] ? (
                      <img
                        src={toProxyImageUrl(item.coverUrl)}
                        alt={displayTitle}
                        loading="lazy"
                        referrerPolicy="no-referrer"
                        onError={() =>
                          setBrokenThumbs((prev) => ({ ...prev, [item.id]: true }))
                        }
                        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-center text-xs text-[#606060] dark:text-[#aaaaaa]">
                        <BookOpen className="h-6 w-6 opacity-60" />
                        <span className="line-clamp-3">{displayTitle}</span>
                      </div>
                    )}
                  </button>

                  {/* Source Label + Date Overlay */}
                  <div className="pointer-events-none absolute top-2 left-2 flex flex-wrap items-center gap-1">
                    <span className="rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      {item.sourceLabel}
                    </span>
                  </div>

                  {/* Touch-friendly >=44px Favorite Button */}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFavoriteManga(item);
                    }}
                    aria-label={isFav ? 'お気に入り解除' : 'お気に入りに追加'}
                    className="absolute bottom-2 right-2 flex h-11 w-11 items-center justify-center rounded-full bg-white/90 dark:bg-black/80 shadow-md transition-transform hover:scale-105"
                  >
                    <Heart
                      className={`h-4 w-4 ${
                        isFav ? 'fill-[#ff0033] text-[#ff0033]' : 'text-zinc-700 dark:text-zinc-200'
                      }`}
                    />
                  </button>
                </div>

                <div className="flex flex-col gap-1 px-0.5">
                  <button
                    type="button"
                    onClick={() => openReader(item)}
                    title={item.title}
                    className="text-left text-xs sm:text-[13px] font-bold leading-snug text-[#0f0f0f] dark:text-[#f1f1f1] hover:text-[#ff0033] line-clamp-2"
                  >
                    {displayTitle}
                  </button>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                    <span className="truncate">
                      {item.tags
                        .slice(0, 2)
                        .map((t) => `#${translatedTags[t] || t}`)
                        .join(' ') || item.sourceLabel}
                    </span>
                    {cleanDate && <span className="shrink-0">{cleanDate}</span>}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {!loading && items.length > 0 && (
        <div className="flex items-center justify-center gap-3 pt-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="flex h-11 items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-5 text-xs font-semibold text-[#0f0f0f] dark:text-white disabled:opacity-40"
          >
            <ChevronLeft className="h-4 w-4" />
            <span>前へ</span>
          </button>
          <span className="font-mono text-xs font-semibold text-[#606060] dark:text-[#aaaaaa] tabular-nums">
            ページ {page}
          </span>
          <button
            type="button"
            onClick={() => setPage((p) => p + 1)}
            className="flex h-11 items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-5 text-xs font-semibold text-[#0f0f0f] dark:text-white"
          >
            <span>次へ</span>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Ad-Free Fullscreen Manga Reader Modal (iPad Touch & PC Keyboard Optimized) */}
      {readerItem && (
        <div
          className="fixed inset-0 z-50 flex flex-col bg-black/95 text-white"
          role="dialog"
          aria-modal="true"
          aria-label={displayReaderTitle}
        >
          {/* Reader Top Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-[#121212] px-4 py-2.5">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <span className="rounded bg-[#ff0033] px-2 py-0.5 text-[11px] font-bold shrink-0">
                {readerItem.sourceLabel}
              </span>
              <h3 className="truncate text-sm sm:text-base font-bold">{displayReaderTitle}</h3>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {readerDetail?.chapters && readerDetail.chapters.length > 0 && (
                <select
                  value={readerDetail.activeChapterUrl || readerDetail.chapters[0].url}
                  onChange={(e) => openReader(readerItem, e.target.value)}
                  aria-label="話数・チャプター選択"
                  className="h-9 max-w-[180px] rounded-full bg-zinc-800 px-3 text-xs font-semibold text-white border border-zinc-700 focus:outline-none"
                >
                  {readerDetail.chapters.map((ch) => (
                    <option key={ch.url} value={ch.url}>
                      {ch.title}
                    </option>
                  ))}
                </select>
              )}

              {readerDetail?.pages?.length ? (
                <span className="font-mono text-xs text-zinc-300 tabular-nums px-2">
                  {readerMode === 'paged'
                    ? `${pageIdx + 1} / ${readerDetail.pages.length} ページ`
                    : `全 ${readerDetail.pages.length} ページ`}
                </span>
              ) : null}

              <div className="flex items-center rounded-full bg-zinc-800 p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setReaderMode('paged')}
                  className={`flex min-h-[36px] items-center gap-1 rounded-full px-3 font-semibold ${
                    readerMode === 'paged' ? 'bg-white text-black' : 'text-zinc-300'
                  }`}
                >
                  <Columns2 className="h-3.5 w-3.5" />
                  <span>ページ送り</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReaderMode('vertical')}
                  className={`flex min-h-[36px] items-center gap-1 rounded-full px-3 font-semibold ${
                    readerMode === 'vertical' ? 'bg-white text-black' : 'text-zinc-300'
                  }`}
                >
                  <Rows3 className="h-3.5 w-3.5" />
                  <span>縦スクロール</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => toggleFavoriteManga(readerItem)}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-zinc-800 hover:bg-zinc-700"
                aria-label="お気に入り"
              >
                <Heart
                  className={`h-4 w-4 ${
                    favorites.mangaItems.some((m) => m.id === readerItem.id)
                      ? 'fill-[#ff0033] text-[#ff0033]'
                      : 'text-white'
                  }`}
                />
              </button>

              <button
                type="button"
                onClick={() => setReaderItem(null)}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-zinc-800 hover:bg-zinc-700"
                aria-label="リーダーを閉じる"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          {/* Reader Viewport */}
          <div className="relative flex-1 overflow-y-auto kuro-scroll flex flex-col items-center">
            {readerLoading && (
              <div className="flex flex-1 items-center justify-center font-mono text-xs text-zinc-400">
                広告を除去してページ画像を高速読み込み中...
              </div>
            )}

            {readerError && !readerLoading && (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-sm text-red-400">{readerError}</p>
                <button
                  type="button"
                  onClick={() => openReader(readerItem)}
                  className="min-h-[44px] rounded-full bg-white px-5 text-xs font-semibold text-black"
                >
                  再試行
                </button>
              </div>
            )}

            {!readerLoading && readerDetail && readerDetail.pages.length > 0 && readerMode === 'paged' && (
              <div className="relative flex h-full w-full items-center justify-center select-none p-2 sm:p-4">
                {/* Tap left / right zones for effortless iPad page flipping */}
                <button
                  type="button"
                  aria-label="前のページ"
                  disabled={pageIdx <= 0}
                  onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                  className="absolute inset-y-0 left-0 z-10 w-1/4 flex items-center justify-start pl-3 sm:pl-6 disabled:opacity-0 group"
                >
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white group-hover:bg-black/85">
                    <ChevronLeft className="h-6 w-6" />
                  </span>
                </button>

                <img
                  key={readerDetail.pages[pageIdx]}
                  src={toProxyImageUrl(readerDetail.pages[pageIdx])}
                  alt={`${displayReaderTitle} - p.${pageIdx + 1}`}
                  referrerPolicy="no-referrer"
                  className="max-h-[calc(100vh-110px)] w-auto max-w-full object-contain"
                />

                <button
                  type="button"
                  aria-label="次のページ"
                  disabled={pageIdx >= readerDetail.pages.length - 1}
                  onClick={() =>
                    setPageIdx((p) => Math.min(readerDetail.pages.length - 1, p + 1))
                  }
                  className="absolute inset-y-0 right-0 z-10 w-1/4 flex items-center justify-end pr-3 sm:pr-6 disabled:opacity-0 group"
                >
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white group-hover:bg-black/85">
                    <ChevronRight className="h-6 w-6" />
                  </span>
                </button>
              </div>
            )}

            {!readerLoading && readerDetail && readerDetail.pages.length > 0 && readerMode === 'vertical' && (
              <div className="flex w-full max-w-3xl flex-col items-center gap-2 py-4 px-2">
                {readerDetail.pages.map((src, idx) => (
                  <img
                    key={`${src}-${idx}`}
                    src={toProxyImageUrl(src)}
                    alt={`Page ${idx + 1}`}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="w-full h-auto rounded bg-zinc-900"
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
