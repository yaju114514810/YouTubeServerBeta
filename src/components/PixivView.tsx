import { useEffect, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Flame,
  Heart,
  Image as ImageIcon,
  Layers,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import type {
  PixivAgeMode,
  PixivIllustDetail,
  PixivIllustItem,
  PixivSearchResponse,
} from '../types/invidious';
import { probeApi, toProxyImageUrl } from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { formatSafeDate } from '../lib/dateFormat';
import { toggleFavoritePixivIllust, useFavorites } from '../lib/favorites';
import { translateTagsMap, translateTexts } from '../lib/translator';

interface PixivViewProps {
  externalSearchQuery?: string;
  initialIllustId?: string;
  onOpenSettings?: () => void;
}

const POPULAR_TAGS = [
  '初音ミク',
  'オリジナル',
  '風景',
  'ホロライブ',
  '原神',
  'ブルーアーカイブ',
  '女の子',
  '背景',
] as const;

function isValidImageUrl(url?: string): boolean {
  if (!url) return false;
  if (/\.(mp4|webm|zip)(\?|$)/i.test(url)) return false;
  if (url.includes('limit_r18') || url.includes('limit_unknown')) return false;
  return true;
}

export function PixivView({
  externalSearchQuery = '',
  initialIllustId,
  onOpenSettings,
}: PixivViewProps) {
  const [settings, updateSettings] = useAppSettings();
  const favorites = useFavorites();

  const [tab, setTab] = useState<'ranking' | 'search'>(() =>
    externalSearchQuery.trim() ? 'search' : 'ranking',
  );
  const [ageMode, setAgeMode] = useState<PixivAgeMode>(() =>
    settings.pixivR18Enabled ? 'all' : 'safe',
  );
  const [blurR18, setBlurR18] = useState<boolean>(false);
  const [queryInput, setQueryInput] = useState(externalSearchQuery || '');
  const [activeQuery, setActiveQuery] = useState(externalSearchQuery || '');
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<PixivIllustItem[]>([]);
  const [authenticated, setAuthenticated] = useState(false);
  const [sourceNote, setSourceNote] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});

  // Auto-translated titles & tags & modal descriptions
  const [translatedTitles, setTranslatedTitles] = useState<Record<string, string>>({});
  const [translatedTags, setTranslatedTags] = useState<Record<string, string>>({});
  const [translatedModalDesc, setTranslatedModalDesc] = useState<string | null>(null);

  // Lightbox Modal
  const [selectedDetail, setSelectedDetail] = useState<PixivIllustDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activePageIdx, setActivePageIdx] = useState(0);
  const [modalImgFailed, setModalImgFailed] = useState(false);

  useEffect(() => {
    if (externalSearchQuery.trim()) {
      setQueryInput(externalSearchQuery);
      setActiveQuery(externalSearchQuery);
      setTab('search');
      setPage(1);
    }
  }, [externalSearchQuery]);

  const loadFeed = async (
    currentTab: 'ranking' | 'search',
    q: string,
    mode: PixivAgeMode,
    p: number,
  ) => {
    setLoading(true);
    setError(null);
    setBrokenImages({});
    try {
      const effectiveMode: PixivAgeMode =
        !settings.pixivR18Enabled && mode === 'r18' ? 'safe' : mode;
      const endpoint =
        currentTab === 'search' && q.trim()
          ? `/api/pixiv/search?q=${encodeURIComponent(q.trim())}&mode=${encodeURIComponent(effectiveMode)}&page=${p}`
          : `/api/pixiv/ranking?mode=${encodeURIComponent(effectiveMode)}&page=${p}`;

      const res = await probeApi<PixivSearchResponse>(endpoint);
      const validItems = (res.data.items || []).filter(
        (it) => isValidImageUrl(it.thumbUrl) && isValidImageUrl(it.regularUrl),
      );
      setItems(validItems);
      setAuthenticated(Boolean(res.data.authenticated));
      setSourceNote(res.data.sourceNote || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pixiv作品の読み込みに失敗しました');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFeed(tab, activeQuery, ageMode, page);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, activeQuery, ageMode, page, settings.pixivR18Enabled]);

  // Auto-translate Pixiv artwork titles and tags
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

  const openIllustModal = async (illust: PixivIllustItem | string) => {
    const id = typeof illust === 'string' ? illust : illust.id;
    setActivePageIdx(0);
    setModalImgFailed(false);
    setTranslatedModalDesc(null);
    setDetailLoading(true);

    if (typeof illust !== 'string') {
      setSelectedDetail({
        ...illust,
        description: '',
        likeCount: illust.bookmarkCount || 0,
        commentCount: 0,
        pages: [
          {
            pageIndex: 0,
            thumbUrl: illust.thumbUrl,
            smallUrl: illust.thumbUrl,
            regularUrl: illust.regularUrl || illust.thumbUrl,
            originalUrl: illust.originalUrl || illust.regularUrl || illust.thumbUrl,
            width: illust.width,
            height: illust.height,
          },
        ],
      });
    }

    try {
      const res = await probeApi<{ ok: boolean; illust: PixivIllustDetail }>(
        `/api/pixiv/illust/${encodeURIComponent(id)}`,
      );
      if (res.data.illust) {
        const d = res.data.illust;
        setSelectedDetail(d);
        if (settings.autoTranslateEnabled && d.description && settings.translateDescriptions) {
          translateTexts([d.description.slice(0, 1200)], settings.targetLang).then(([tr]) => {
            if (tr && tr !== d.description) setTranslatedModalDesc(tr);
          });
        }
        if (settings.autoTranslateEnabled && d.tags?.length) {
          translateTagsMap(d.tags, settings.targetLang).then((tMap) => {
            setTranslatedTags((prev) => ({ ...prev, ...tMap }));
          });
        }
      }
    } catch {
      // Keep optimistic fallback if detail fetch fails
    } finally {
      setDetailLoading(false);
    }
  };

  useEffect(() => {
    if (initialIllustId) {
      openIllustModal(initialIllustId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialIllustId]);

  useEffect(() => {
    if (!selectedDetail) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedDetail(null);
      } else if (selectedDetail.pages.length > 1) {
        if (e.key === 'ArrowRight') {
          setModalImgFailed(false);
          setActivePageIdx((i) => Math.min(selectedDetail.pages.length - 1, i + 1));
        } else if (e.key === 'ArrowLeft') {
          setModalImgFailed(false);
          setActivePageIdx((i) => Math.max(0, i - 1));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedDetail]);

  const submitSearch = (term?: string) => {
    const finalTerm = (term ?? queryInput).trim();
    if (!finalTerm) {
      setTab('ranking');
      setActiveQuery('');
      setPage(1);
      return;
    }
    setQueryInput(finalTerm);
    setActiveQuery(finalTerm);
    setTab('search');
    setPage(1);
  };

  const handleModeChange = (nextMode: PixivAgeMode) => {
    if ((nextMode === 'r18' || nextMode === 'all') && !settings.pixivR18Enabled) {
      updateSettings({ pixivR18Enabled: true });
    }
    setAgeMode(nextMode);
    setPage(1);
  };

  const currentModalPage =
    selectedDetail?.pages?.[activePageIdx] ||
    (selectedDetail
      ? {
          pageIndex: 0,
          thumbUrl: selectedDetail.thumbUrl,
          smallUrl: selectedDetail.thumbUrl,
          regularUrl: selectedDetail.regularUrl,
          originalUrl: selectedDetail.originalUrl || selectedDetail.regularUrl,
          width: selectedDetail.width,
          height: selectedDetail.height,
        }
      : null);

  return (
    <div className="flex flex-col gap-5">
      {/* Pixiv Header Strip (#0096fa) */}
      <div className="flex flex-col gap-4 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="font-display text-2xl font-extrabold tracking-tight text-[#0096fa]">
              pixiv
            </span>

            <div className="flex items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] p-1">
              <button
                type="button"
                onClick={() => {
                  setTab('ranking');
                  setPage(1);
                }}
                className={`flex min-h-[38px] items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                  tab === 'ranking'
                    ? 'bg-[#0096fa] text-white'
                    : 'text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white'
                }`}
              >
                <Flame className="h-3.5 w-3.5" />
                <span>ランキング</span>
              </button>
              <button
                type="button"
                onClick={() => setTab('search')}
                className={`flex min-h-[38px] items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                  tab === 'search'
                    ? 'bg-[#0096fa] text-white'
                    : 'text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white'
                }`}
              >
                <Search className="h-3.5 w-3.5" />
                <span>イラスト検索</span>
              </button>
            </div>
          </div>

          {/* Search Form */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitSearch();
            }}
            className="flex flex-1 min-w-[220px] max-w-md items-center rounded-full border border-zinc-300 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] overflow-hidden"
          >
            <input
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="Pixivタグ・作品名で検索 (例: 初音ミク)"
              className="h-11 flex-1 min-w-0 bg-transparent px-4 text-sm text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none"
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => {
                  setQueryInput('');
                  setActiveQuery('');
                  setTab('ranking');
                }}
                className="flex h-11 w-10 shrink-0 items-center justify-center text-[#606060] hover:text-[#0f0f0f] dark:text-[#aaaaaa] dark:hover:text-white"
                aria-label="クリア"
              >
                <X className="h-4 w-4" />
              </button>
            )}
            <button
              type="submit"
              className="flex h-11 items-center gap-1.5 bg-[#0096fa] px-5 text-xs font-semibold text-white hover:bg-[#0084dc] transition-colors shrink-0"
            >
              <Search className="h-4 w-4" />
              <span>検索</span>
            </button>
          </form>

          {/* Age Filter + Blur Toggle */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="flex items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] p-1 text-xs">
              {(
                [
                  { id: 'all', label: 'すべて' },
                  { id: 'safe', label: '全年齢' },
                  { id: 'r18', label: 'R-18' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => handleModeChange(m.id)}
                  className={`min-h-[36px] rounded-full px-3.5 font-semibold transition-colors whitespace-nowrap ${
                    ageMode === m.id
                      ? m.id === 'r18'
                        ? 'bg-[#ff0033] text-white'
                        : 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                      : 'text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setBlurR18((b) => !b)}
              className={`flex h-10 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors whitespace-nowrap ${
                blurR18
                  ? 'border-amber-500/50 bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300'
                  : 'border-zinc-200 dark:border-[#303030] bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-[#f1f1f1]'
              }`}
              title="R-18サムネイルのぼかし表示切り替え"
            >
              {blurR18 ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              <span>{blurR18 ? 'ぼかし ON' : 'ぼかし OFF'}</span>
            </button>

            <button
              type="button"
              onClick={() => loadFeed(tab, activeQuery, ageMode, page)}
              aria-label="再読み込み"
              className="flex h-10 w-10 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Popular Tag Strip + Auth/Source Note */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-zinc-100 dark:border-[#2a2a2a]">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {POPULAR_TAGS.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => submitSearch(tag)}
                className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  activeQuery === tag && tab === 'search'
                    ? 'bg-[#0096fa] text-white'
                    : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0096fa] hover:bg-[#0096fa]/10'
                }`}
              >
                #{tag}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 text-[11px] text-[#606060] dark:text-[#aaaaaa]">
            {authenticated ? (
              <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                Pixiv Cookie認証有効
              </span>
            ) : (
              onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="hover:underline text-[#0096fa]"
                >
                  {sourceNote || 'Cookie設定(任意)でPixiv公式R-18直結'}
                </button>
              )
            )}
          </div>
        </div>
      </div>

      {error && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4">
          <p className="text-sm font-medium text-red-700 dark:text-red-400">{error}</p>
          <button
            type="button"
            onClick={() => loadFeed(tab, activeQuery, ageMode, page)}
            className="min-h-[40px] rounded-full bg-[#0096fa] px-4 text-xs font-semibold text-white"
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
              <div className="aspect-square w-full rounded-xl bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
              <div className="h-3.5 w-3/4 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
              <div className="h-3 w-1/2 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
            </div>
          ))}
        </div>
      )}

      {!loading && items.length === 0 && !error && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-[#f2f2f2] dark:bg-[#1a1a1a] py-16 px-6 text-center">
          <ShieldAlert className="h-8 w-8 text-[#0096fa]" />
          <p className="text-sm font-semibold text-[#0f0f0f] dark:text-white">
            作品が見つかりませんでした
          </p>
          <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
            タグを変えるか、「すべて / 全年齢 / R-18」を切り替えてお試しください。
          </p>
        </div>
      )}

      {!loading && items.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
          {items.map((item) => {
            const isFav = favorites.pixivIllusts.some((f) => f.id === item.id);
            const shouldBlur = item.isR18 && blurR18;
            const displayTitle = translatedTitles[item.id] || item.title;
            const isBroken = Boolean(brokenImages[item.id]);
            const fallbackUrl = item.regularUrl && item.regularUrl !== item.thumbUrl ? item.regularUrl : '';

            return (
              <article key={item.id} className="group flex flex-col gap-2">
                <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-[#f2f2f2] dark:bg-[#222222]">
                  <button
                    type="button"
                    onClick={() => openIllustModal(item)}
                    className="h-full w-full block text-left"
                  >
                    {!isBroken ? (
                      <img
                        src={toProxyImageUrl(item.thumbUrl)}
                        alt={displayTitle}
                        loading="lazy"
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          const imgEl = e.currentTarget;
                          const proxiedFallback = fallbackUrl ? toProxyImageUrl(fallbackUrl) : '';
                          if (proxiedFallback && !imgEl.dataset.retried) {
                            imgEl.dataset.retried = '1';
                            imgEl.src = proxiedFallback;
                          } else {
                            setBrokenImages((prev) => ({ ...prev, [item.id]: true }));
                          }
                        }}
                        className={`h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03] ${
                          shouldBlur ? 'blur-xl scale-110' : ''
                        }`}
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 p-3 text-center text-xs text-[#606060] dark:text-[#aaaaaa]">
                        <ImageIcon className="h-6 w-6 opacity-60" />
                        <span className="line-clamp-2">{displayTitle}</span>
                      </div>
                    )}
                  </button>

                  <div className="pointer-events-none absolute top-2 left-2 flex items-center gap-1">
                    {item.isR18 && (
                      <span className="rounded bg-[#ff0033] px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-white shadow-xs">
                        R-18
                      </span>
                    )}
                    {item.pageCount > 1 && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold text-white tabular-nums">
                        <Layers className="h-2.5 w-2.5" />
                        {item.pageCount}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFavoritePixivIllust(item);
                    }}
                    title={isFav ? 'お気に入り解除' : 'お気に入りに追加'}
                    className="absolute bottom-2 right-2 flex h-10 w-10 items-center justify-center rounded-full bg-white/90 dark:bg-black/80 shadow-sm transition-transform hover:scale-105"
                  >
                    <Heart
                      className={`h-4 w-4 ${
                        isFav ? 'fill-[#0096fa] text-[#0096fa]' : 'text-zinc-700 dark:text-zinc-200'
                      }`}
                    />
                  </button>
                </div>

                <div className="flex flex-col gap-0.5 px-0.5">
                  <button
                    type="button"
                    onClick={() => openIllustModal(item)}
                    title={item.title}
                    className="text-left text-xs sm:text-[13px] font-bold leading-snug text-[#0f0f0f] dark:text-[#f1f1f1] hover:text-[#0096fa] line-clamp-1"
                  >
                    {displayTitle}
                  </button>
                  <div className="flex items-center justify-between gap-1.5 text-[11px] text-[#606060] dark:text-[#aaaaaa]">
                    <span className="truncate">{item.userName}</span>
                    {item.createDate && (
                      <span className="shrink-0 tabular-nums">{formatSafeDate(item.createDate)}</span>
                    )}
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

      {/* High-Resolution Multi-Page Lightbox Modal (Always-Visible Floating + Mobile Top Close Button) */}
      {selectedDetail && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-2 sm:p-6 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          onClick={() => setSelectedDetail(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative flex max-h-[94vh] w-full max-w-5xl flex-col lg:flex-row overflow-hidden rounded-2xl border border-zinc-700 bg-white dark:bg-[#161616] shadow-2xl"
          >
            {/* Always-Visible Floating Top-Right Close Button (Desktop + iPad + Mobile) */}
            <button
              type="button"
              onClick={() => setSelectedDetail(null)}
              aria-label="閉じる"
              className="hidden lg:flex absolute top-3 right-3 z-30 h-11 w-11 items-center justify-center rounded-full bg-black/80 text-white shadow-lg ring-1 ring-white/25 hover:bg-black transition-colors"
            >
              <X className="h-5 w-5" />
            </button>

            {/* Mobile / iPad Top Modal Header Bar so X is never buried */}
            <div className="flex lg:hidden items-center justify-between gap-3 border-b border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#161616] px-4 py-2.5 shrink-0 z-20">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                {selectedDetail.isR18 && (
                  <span className="rounded bg-[#ff0033] px-1.5 py-0.5 text-[10px] font-bold text-white shrink-0">
                    R-18
                  </span>
                )}
                <span className="truncate text-sm font-bold text-[#0f0f0f] dark:text-white">
                  {translatedTitles[selectedDetail.id] || selectedDetail.title}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedDetail(null)}
                aria-label="閉じる"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Full-Res Image Viewport */}
            <div className="relative flex flex-1 items-center justify-center bg-black min-h-[260px] lg:min-h-[540px] overflow-hidden">
              {currentModalPage && !modalImgFailed ? (
                <img
                  key={`${selectedDetail.id}-${activePageIdx}-${currentModalPage.regularUrl}`}
                  src={toProxyImageUrl(currentModalPage.regularUrl || currentModalPage.originalUrl)}
                  alt={translatedTitles[selectedDetail.id] || selectedDetail.title}
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    const imgEl = e.currentTarget;
                    const proxiedThumb = currentModalPage.thumbUrl
                      ? toProxyImageUrl(currentModalPage.thumbUrl)
                      : '';
                    if (proxiedThumb && imgEl.src !== proxiedThumb && !imgEl.dataset.retried) {
                      imgEl.dataset.retried = '1';
                      imgEl.src = proxiedThumb;
                    } else {
                      setModalImgFailed(true);
                    }
                  }}
                  className="max-h-[55vh] lg:max-h-[90vh] w-auto max-w-full object-contain"
                />
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 p-6 text-zinc-400">
                  <ImageIcon className="h-8 w-8 opacity-60" />
                  <span className="text-xs">画像を読み込めませんでした</span>
                </div>
              )}

              {selectedDetail.pages.length > 1 && (
                <>
                  <button
                    type="button"
                    disabled={activePageIdx <= 0}
                    onClick={() => {
                      setModalImgFailed(false);
                      setActivePageIdx((i) => Math.max(0, i - 1));
                    }}
                    className="absolute left-3 top-1/2 -translate-y-1/2 flex h-11 w-11 items-center justify-center rounded-full bg-black/75 text-white hover:bg-black disabled:opacity-30"
                    aria-label="前のページ"
                  >
                    <ChevronLeft className="h-5 w-5" />
                  </button>
                  <button
                    type="button"
                    disabled={activePageIdx >= selectedDetail.pages.length - 1}
                    onClick={() => {
                      setModalImgFailed(false);
                      setActivePageIdx((i) => Math.min(selectedDetail.pages.length - 1, i + 1));
                    }}
                    className="absolute right-3 top-1/2 -translate-y-1/2 flex h-11 w-11 items-center justify-center rounded-full bg-black/75 text-white hover:bg-black disabled:opacity-30"
                    aria-label="次のページ"
                  >
                    <ChevronRight className="h-5 w-5" />
                  </button>
                  <span className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-black/80 px-3 py-1 font-mono text-xs font-semibold text-white tabular-nums">
                    {activePageIdx + 1} / {selectedDetail.pages.length}
                  </span>
                </>
              )}
            </div>

            {/* Right Sidebar Metadata */}
            <div className="flex w-full lg:w-80 flex-col justify-between border-t lg:border-t-0 lg:border-l border-zinc-200 dark:border-[#2a2a2a] p-5 overflow-y-auto kuro-scroll">
              <div className="flex flex-col gap-4">
                <div className="flex items-start justify-between gap-2 lg:pr-12">
                  <div className="flex flex-col gap-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      {selectedDetail.isR18 && (
                        <span className="rounded bg-[#ff0033] px-1.5 py-0.5 text-[10px] font-bold text-white">
                          R-18
                        </span>
                      )}
                      {selectedDetail.createDate && (
                        <span className="font-mono text-[11px] text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                          {formatSafeDate(selectedDetail.createDate)}
                        </span>
                      )}
                    </div>
                    <h3 className="text-base font-bold leading-snug text-[#0f0f0f] dark:text-white">
                      {translatedTitles[selectedDetail.id] || selectedDetail.title}
                    </h3>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 py-2 border-y border-zinc-100 dark:border-[#2a2a2a]">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[#0096fa]/15 text-xs font-bold text-[#0096fa] shrink-0">
                      {selectedDetail.userName.charAt(0).toUpperCase()}
                    </div>
                    <div className="flex flex-col min-w-0">
                      <span className="text-xs font-bold text-[#0f0f0f] dark:text-white truncate">
                        {selectedDetail.userName}
                      </span>
                      <span className="text-[11px] text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                        ♥ {selectedDetail.likeCount.toLocaleString()} · 閲覧{' '}
                        {(selectedDetail.viewCount || 0).toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>

                {detailLoading && (
                  <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">詳細情報を取得中...</p>
                )}

                {(translatedModalDesc || selectedDetail.description) && (
                  <p className="whitespace-pre-wrap text-xs leading-relaxed text-[#606060] dark:text-[#cccccc] max-h-36 overflow-y-auto kuro-scroll">
                    {translatedModalDesc || selectedDetail.description}
                  </p>
                )}

                <div className="flex flex-wrap gap-1.5">
                  {selectedDetail.tags.slice(0, 14).map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => {
                        setSelectedDetail(null);
                        submitSearch(tag);
                      }}
                      className="min-h-[32px] rounded-md bg-[#f2f2f2] dark:bg-[#272727] px-2.5 py-1 text-[11px] font-medium text-[#0096fa] hover:bg-[#0096fa]/15"
                    >
                      #{translatedTags[tag] || tag}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2 pt-4 mt-4 border-t border-zinc-100 dark:border-[#2a2a2a]">
                <button
                  type="button"
                  onClick={() => toggleFavoritePixivIllust(selectedDetail)}
                  className={`flex min-h-[42px] flex-1 items-center justify-center gap-1.5 rounded-full text-xs font-semibold transition-colors ${
                    favorites.pixivIllusts.some((f) => f.id === selectedDetail.id)
                      ? 'bg-[#0096fa] text-white'
                      : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-white'
                  }`}
                >
                  <Heart
                    className={`h-3.5 w-3.5 ${
                      favorites.pixivIllusts.some((f) => f.id === selectedDetail.id) ? 'fill-white' : ''
                    }`}
                  />
                  <span>
                    {favorites.pixivIllusts.some((f) => f.id === selectedDetail.id)
                      ? 'お気に入り済み'
                      : 'お気に入り'}
                  </span>
                </button>

                {currentModalPage && (
                  <a
                    href={toProxyImageUrl(currentModalPage.originalUrl || currentModalPage.regularUrl)}
                    download={`pixiv-${selectedDetail.id}-p${activePageIdx}.jpg`}
                    className="flex h-[42px] items-center gap-1.5 rounded-full bg-[#0f0f0f] dark:bg-white px-4 text-xs font-semibold text-white dark:text-[#0f0f0f] hover:opacity-90 shrink-0"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>保存</span>
                  </a>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
