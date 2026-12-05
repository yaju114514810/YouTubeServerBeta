import { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Activity,
  ArrowLeft,
  Flame,
  Heart,
  MessageSquare,
  Play,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  X,
  Zap,
} from 'lucide-react';
import type {
  NiconicoCommentItem,
  NiconicoVideoItem,
  NiconicoWatchResponse,
} from '../types/invidious';
import { formatDuration, probeApi, toProxyImageUrl } from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { formatSafeDate } from '../lib/dateFormat';
import { toggleFavoriteNiconicoVideo, useFavorites } from '../lib/favorites';
import { translateTexts } from '../lib/translator';

interface NiconicoViewProps {
  externalSearchQuery?: string;
  initialContentId?: string;
}

const NICO_GENRES = [
  { id: 'all', label: '総合' },
  { id: 'music', label: '音楽・VOCALOID' },
  { id: 'game', label: 'ゲーム' },
  { id: 'anime', label: 'アニメ' },
  { id: 'tech', label: '技術・作ってみた' },
] as const;

const NICO_SORTS = [
  { id: 'popular', label: '再生数順' },
  { id: 'recent', label: '投稿日時順' },
  { id: 'comment', label: 'コメント順' },
  { id: 'mylist', label: 'マイリスト順' },
] as const;

interface ActiveDanmaku {
  key: string;
  text: string;
  color: string;
  topPct: number;
  progress: number;
  isLarge: boolean;
  isPinned: boolean;
}

function parseDanmakuColor(commands: string[]): string {
  for (const c of commands) {
    const low = c.toLowerCase();
    if (low === 'red') return '#ff3b30';
    if (low === 'pink') return '#ff85a2';
    if (low === 'orange') return '#ff9500';
    if (low === 'yellow') return '#ffd60a';
    if (low === 'green') return '#34c759';
    if (low === 'cyan') return '#32ade6';
    if (low === 'blue') return '#0a84ff';
    if (low === 'purple') return '#bf5af2';
  }
  return '#ffffff';
}

export function NiconicoView({ externalSearchQuery = '', initialContentId }: NiconicoViewProps) {
  const [settings, updateSettings] = useAppSettings();
  const favorites = useFavorites();

  const [modeTab, setModeTab] = useState<'ranking' | 'search'>(() =>
    externalSearchQuery.trim() ? 'search' : 'ranking',
  );
  const [genre, setGenre] = useState('all');
  const [sortBy, setSortBy] = useState('popular');
  const [queryInput, setQueryInput] = useState(externalSearchQuery || '');
  const [activeQuery, setActiveQuery] = useState(externalSearchQuery || '');

  const [listItems, setListItems] = useState<NiconicoVideoItem[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [translatedTitles, setTranslatedTitles] = useState<Record<string, string>>({});
  const [translatedWatchTitle, setTranslatedWatchTitle] = useState<string | null>(null);
  const [translatedWatchDesc, setTranslatedWatchDesc] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<'browse' | 'watch'>(() =>
    initialContentId ? 'watch' : 'browse',
  );
  const [selectedId, setSelectedId] = useState<string>(initialContentId || 'sm9');
  const [selectedServerNum, setSelectedServerNum] = useState<1 | 2 | 3>(3);
  const [watchData, setWatchData] = useState<NiconicoWatchResponse | null>(null);
  const [watchLoading, setWatchLoading] = useState(false);
  const [watchError, setWatchError] = useState<string | null>(null);

  const [currentTimeSec, setCurrentTimeSec] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  useEffect(() => {
    if (initialContentId) {
      setSelectedId(initialContentId);
      setViewMode('watch');
    }
  }, [initialContentId]);

  useEffect(() => {
    if (externalSearchQuery.trim()) {
      setQueryInput(externalSearchQuery);
      setActiveQuery(externalSearchQuery);
      setModeTab('search');
      setViewMode('browse');
    }
  }, [externalSearchQuery]);

  const loadList = async (m: 'ranking' | 'search', g: string, q: string, s: string) => {
    setListLoading(true);
    setListError(null);
    try {
      const endpoint =
        m === 'search' && q.trim()
          ? `/api/niconico/search?q=${encodeURIComponent(q.trim())}&sort=${encodeURIComponent(s)}`
          : `/api/niconico/ranking?genre=${encodeURIComponent(g)}`;
      const res = await probeApi<{ ok: boolean; items: NiconicoVideoItem[] }>(endpoint);
      const loaded = res.data.items || [];
      setListItems(loaded);
      if (!selectedId && loaded[0]) {
        setSelectedId(loaded[0].contentId);
      }
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'ニコニコ動画一覧の取得に失敗しました');
    } finally {
      setListLoading(false);
    }
  };

  useEffect(() => {
    loadList(modeTab, genre, activeQuery, sortBy);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modeTab, genre, activeQuery, sortBy]);

  // Auto-translate foreign titles in grid when targetLang !== 'ja' or titles are English
  useEffect(() => {
    if (!settings.autoTranslateEnabled || !settings.translateTitles || listItems.length === 0) {
      setTranslatedTitles({});
      return;
    }
    let cancelled = false;
    translateTexts(
      listItems.map((it) => it.title),
      settings.targetLang,
    ).then((out) => {
      if (cancelled) return;
      const map: Record<string, string> = {};
      listItems.forEach((it, idx) => {
        if (out[idx] && out[idx] !== it.title) map[it.contentId] = out[idx];
      });
      setTranslatedTitles(map);
    });
    return () => {
      cancelled = true;
    };
  }, [listItems, settings.autoTranslateEnabled, settings.translateTitles, settings.targetLang]);

  const loadWatchVideo = async (contentId: string, srvNum: 1 | 2 | 3) => {
    if (!contentId) return;
    setWatchLoading(true);
    setWatchError(null);
    setCurrentTimeSec(0);
    setTranslatedWatchTitle(null);
    setTranslatedWatchDesc(null);
    try {
      const res = await probeApi<NiconicoWatchResponse>(
        `/api/niconico/video/${encodeURIComponent(contentId)}?server=${srvNum}`,
      );
      setWatchData(res.data);
      if (!res.data.playable && res.data.note) {
        setWatchError(res.data.note);
      }
    } catch (err) {
      setWatchError(err instanceof Error ? err.message : 'ニコニコ動画の読み込みに失敗しました');
    } finally {
      setWatchLoading(false);
    }
  };

  useEffect(() => {
    if (viewMode === 'watch' && selectedId) {
      loadWatchVideo(selectedId, selectedServerNum);
    }
  }, [viewMode, selectedId, selectedServerNum]);

  useEffect(() => {
    if (!settings.autoTranslateEnabled || !watchData?.video) {
      setTranslatedWatchTitle(null);
      setTranslatedWatchDesc(null);
      return;
    }
    let cancelled = false;
    const toTranslate: string[] = [];
    const tIdx = settings.translateTitles ? toTranslate.push(watchData.video.title) - 1 : -1;
    const dIdx =
      settings.translateDescriptions && watchData.video.description
        ? toTranslate.push(watchData.video.description.slice(0, 1200)) - 1
        : -1;
    if (toTranslate.length > 0) {
      translateTexts(toTranslate, settings.targetLang).then((out) => {
        if (cancelled) return;
        if (tIdx >= 0 && out[tIdx] !== watchData.video.title) setTranslatedWatchTitle(out[tIdx]);
        if (dIdx >= 0 && out[dIdx] !== watchData.video.description) setTranslatedWatchDesc(out[dIdx]);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [watchData, settings.autoTranslateEnabled, settings.translateTitles, settings.translateDescriptions, settings.targetLang]);

  const activeServerOption = useMemo(() => {
    if (!watchData?.servers?.length) return null;
    return (
      watchData.servers.find((s) => s.serverNumber === selectedServerNum) || watchData.servers[0]
    );
  }, [watchData, selectedServerNum]);

  const activeStreamUrl = activeServerOption?.streamUrl || watchData?.hlsProxyUrl || '';

  useEffect(() => {
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const vEl = videoRef.current;
    if (!vEl || !activeStreamUrl || !watchData?.playable) return;

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        maxBufferLength: 20,
        maxMaxBufferLength: 50,
        startFragPrefetch: true,
        fragLoadingMaxRetry: 4,
      });
      hlsRef.current = hls;
      hls.loadSource(activeStreamUrl);
      hls.attachMedia(vEl);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        vEl.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
          return;
        }
        if (selectedServerNum === 3) setSelectedServerNum(2);
        else if (selectedServerNum === 2) setSelectedServerNum(1);
        else setWatchError('全3台のニコニコサーバーでストリーム再生がブロックされました。');
      });
    } else if (vEl.canPlayType('application/vnd.apple.mpegurl')) {
      vEl.src = activeStreamUrl;
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStreamUrl, watchData?.playable]);

  const visibleDanmaku = useMemo<ActiveDanmaku[]>(() => {
    if (!settings.danmakuEnabled || !watchData?.comments?.length) return [];
    const curMs = currentTimeSec * 1000;
    const windowMs = 4800;

    return watchData.comments
      .filter((c) => c.vposMs <= curMs && curMs - c.vposMs <= windowMs)
      .slice(-45)
      .map((c: NiconicoCommentItem, idx) => {
        const elapsed = curMs - c.vposMs;
        const progress = Math.min(1, Math.max(0, elapsed / windowMs));
        const cmds = c.commands || [];
        const isUe = cmds.some((x) => x.toLowerCase() === 'ue');
        const isShita = cmds.some((x) => x.toLowerCase() === 'shita');
        const lane = (c.no + idx) % 10;
        const topPct = isUe ? 6 : isShita ? 82 : 8 + lane * 8;
        return {
          key: `${c.id}-${c.no}`,
          text: c.body,
          color: parseDanmakuColor(cmds),
          topPct,
          progress,
          isLarge: cmds.some((x) => x.toLowerCase() === 'big'),
          isPinned: isUe || isShita,
        };
      });
  }, [settings.danmakuEnabled, watchData?.comments, currentTimeSec]);

  const isFav = watchData
    ? favorites.niconicoVideos.some((f) => f.contentId === watchData.video.contentId)
    : false;

  const openWatchPage = (contentId: string) => {
    setSelectedId(contentId);
    setViewMode('watch');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = queryInput.trim();
    if (/^(sm|so|nm)\d+$/i.test(trimmed)) {
      openWatchPage(trimmed);
      return;
    }
    if (!trimmed) {
      setModeTab('ranking');
      setActiveQuery('');
      setViewMode('browse');
      return;
    }
    setActiveQuery(trimmed);
    setModeTab('search');
    setViewMode('browse');
  };

  return (
    <div className="flex flex-col gap-6">
      {/* Top Niconico Control & Search Bar */}
      <div className="flex flex-col gap-3 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {viewMode === 'watch' && (
              <button
                type="button"
                onClick={() => setViewMode('browse')}
                className="flex min-h-[40px] items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-semibold text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3a3a3a] shrink-0"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>一覧に戻る</span>
              </button>
            )}

            <span className="font-display text-xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
              niconico <span className="text-xs font-mono text-emerald-600 dark:text-emerald-400">· プロキシ専用3サーバー</span>
            </span>

            <div className="flex items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] p-1 text-xs">
              <button
                type="button"
                onClick={() => {
                  setModeTab('ranking');
                  setViewMode('browse');
                }}
                className={`flex min-h-[38px] items-center gap-1 rounded-full px-3.5 font-semibold transition-colors ${
                  modeTab === 'ranking' && viewMode === 'browse'
                    ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    : 'text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                <Flame className="h-3.5 w-3.5" />
                <span>人気ランキング</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setModeTab('search');
                  setViewMode('browse');
                }}
                className={`flex min-h-[38px] items-center gap-1 rounded-full px-3.5 font-semibold transition-colors ${
                  modeTab === 'search' && viewMode === 'browse'
                    ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    : 'text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                <Search className="h-3.5 w-3.5" />
                <span>検索</span>
              </button>
            </div>
          </div>

          <form
            onSubmit={submitSearch}
            className="flex flex-1 min-w-[220px] max-w-lg items-center rounded-full border border-zinc-300 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] overflow-hidden"
          >
            <input
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="キーワード検索 または sm番号 (例: sm9, ボカロ)"
              className="h-11 flex-1 min-w-0 bg-transparent px-4 text-sm text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none"
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => {
                  setQueryInput('');
                  setActiveQuery('');
                  setModeTab('ranking');
                  setViewMode('browse');
                }}
                aria-label="クリア"
                className="flex h-11 w-10 shrink-0 items-center justify-center text-[#606060] hover:text-[#0f0f0f] dark:text-[#aaaaaa] dark:hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            )}
            <button
              type="submit"
              className="flex h-11 items-center gap-1.5 bg-[#252525] dark:bg-[#3f3f3f] px-5 text-xs font-semibold text-white hover:opacity-90 shrink-0"
            >
              <Search className="h-4 w-4" />
              <span>検索/読込</span>
            </button>
          </form>
        </div>

        {/* Genre or Sort Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-zinc-100 dark:border-[#2a2a2a]">
          {modeTab === 'ranking' ? (
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {NICO_GENRES.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => setGenre(g.id)}
                  className={`min-h-[38px] rounded-lg px-3.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                    genre === g.id
                      ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                      : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-[#f1f1f1]'
                  }`}
                >
                  {g.label}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-xs overflow-x-auto no-scrollbar">
              <span className="text-[#606060] dark:text-[#aaaaaa] shrink-0">並び順:</span>
              {NICO_SORTS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSortBy(s.id)}
                  className={`min-h-[38px] rounded-lg px-3 font-medium whitespace-nowrap shrink-0 ${
                    sortBy === s.id
                      ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                      : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#606060] dark:text-[#aaaaaa]'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}

          {/* Danmaku Controls */}
          <div className="flex items-center gap-3 text-xs shrink-0">
            <button
              type="button"
              onClick={() => updateSettings({ danmakuEnabled: !settings.danmakuEnabled })}
              className={`min-h-[38px] rounded-full px-3.5 font-semibold transition-colors ${
                settings.danmakuEnabled
                  ? 'bg-emerald-600 text-white'
                  : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#606060] dark:text-[#aaaaaa]'
              }`}
            >
              弾幕: {settings.danmakuEnabled ? 'ON' : 'OFF'}
            </button>

            <label className="flex items-center gap-1.5 text-[#606060] dark:text-[#aaaaaa]">
              <span>透明度</span>
              <input
                type="range"
                min={0.2}
                max={1}
                step={0.1}
                value={settings.danmakuOpacity}
                onChange={(e) => updateSettings({ danmakuOpacity: Number(e.target.value) })}
                className="w-20 accent-[#0f0f0f] dark:accent-white"
              />
            </label>
          </div>
        </div>
      </div>

      {/* Dedicated Watch Theater Page (shown when user picks a video) */}
      {viewMode === 'watch' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div className="lg:col-span-8 flex flex-col gap-3">
            {/* Player Viewport with Danmaku Overlay */}
            <div className="relative aspect-video w-full overflow-hidden rounded-2xl bg-[#141416] border border-zinc-800">
              {watchLoading ? (
                <div className="flex h-full w-full items-center justify-center font-mono text-xs text-zinc-400">
                  ニコニコ専用サーバー #{selectedServerNum} へ接続中 ({selectedId})...
                </div>
              ) : watchData?.playable && activeStreamUrl ? (
                <>
                  <video
                    ref={videoRef}
                    key={`${selectedId}-${selectedServerNum}-${activeStreamUrl}`}
                    controls
                    autoPlay
                    playsInline
                    poster={toProxyImageUrl(watchData.video.thumbnailUrl)}
                    onTimeUpdate={(e) => setCurrentTimeSec(e.currentTarget.currentTime)}
                    className="h-full w-full object-contain bg-black"
                  />

                {settings.danmakuEnabled && (
                  <div
                    className="pointer-events-none absolute inset-0 overflow-hidden"
                    style={{ opacity: settings.danmakuOpacity }}
                  >
                    {visibleDanmaku.map((d) => (
                      <div
                        key={d.key}
                        className={`absolute whitespace-nowrap font-bold select-none ${
                          d.isLarge ? 'text-xl sm:text-2xl' : 'text-sm sm:text-base'
                        }`}
                        style={{
                          top: `${d.topPct}%`,
                          color: d.color,
                          left: d.isPinned ? '50%' : `${102 - d.progress * 145}%`,
                          transform: d.isPinned ? 'translateX(-50%)' : undefined,
                          textShadow:
                            '-1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000',
                        }}
                      >
                        {d.text}
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-sm font-medium text-zinc-300">
                  {watchError || 'この動画のストリームURLを取得できませんでした。'}
                </p>
                <button
                  type="button"
                  onClick={() => loadWatchVideo(selectedId, selectedServerNum)}
                  className="flex min-h-[42px] items-center gap-1.5 rounded-full bg-white px-5 text-xs font-semibold text-black hover:opacity-90"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>再読み込み</span>
                </button>
              </div>
            )}
          </div>

          {/* 3-Server Switcher (No expiration countdown) */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  { num: 1 as const, label: '1号機 · 高速', icon: Zap },
                  { num: 2 as const, label: '2号機 · 安定', icon: ShieldCheck },
                  { num: 3 as const, label: '3号機 · 高画質', icon: Server },
                ] as const
              ).map((srv) => {
                const Icon = srv.icon;
                const active = selectedServerNum === srv.num;
                const info = watchData?.servers?.find((s) => s.serverNumber === srv.num);
                return (
                  <button
                    key={srv.num}
                    type="button"
                    onClick={() => setSelectedServerNum(srv.num)}
                    className={`flex min-h-[40px] items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                        : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#606060] dark:text-[#cccccc] hover:text-[#0f0f0f] dark:hover:text-white'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{srv.label}</span>
                    {info?.qualityLabel && (
                      <span className="font-mono text-[10px] opacity-75">
                        ({info.qualityLabel})
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => loadWatchVideo(selectedId, selectedServerNum)}
              className="flex min-h-[40px] items-center gap-1.5 rounded-lg bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-semibold text-[#0f0f0f] dark:text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>再接続</span>
            </button>
          </div>

          {/* Watch Metadata + Favorite Button */}
          {watchData && (
            <div className="flex flex-col gap-3 rounded-2xl bg-[#f2f2f2] dark:bg-[#1a1a1a] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex flex-col gap-1 min-w-0 flex-1">
                  <h2 className="text-lg sm:text-xl font-bold text-[#0f0f0f] dark:text-white leading-snug">
                    {translatedWatchTitle || watchData.video.title}
                  </h2>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                    <span className="font-mono">{watchData.video.contentId}</span>
                    {watchData.video.startTime && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatSafeDate(watchData.video.startTime)}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>{watchData.video.viewCount.toLocaleString()} 再生</span>
                    <span aria-hidden="true">·</span>
                    <span>コメント {watchData.video.commentCount.toLocaleString()}</span>
                    <span aria-hidden="true">·</span>
                    <span>マイリスト {watchData.video.mylistCount.toLocaleString()}</span>
                    {watchData.video.userName && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-[#0f0f0f] dark:text-white">
                          投稿者: {watchData.video.userName}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => toggleFavoriteNiconicoVideo(watchData.video)}
                  className={`flex min-h-[42px] items-center gap-1.5 rounded-full px-4 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    isFav
                      ? 'bg-[#ff0033] text-white'
                      : 'bg-white dark:bg-[#272727] text-[#0f0f0f] dark:text-white border border-zinc-200 dark:border-[#3a3a3a]'
                  }`}
                >
                  <Heart className={`h-3.5 w-3.5 ${isFav ? 'fill-white' : ''}`} />
                  <span>{isFav ? 'お気に入り済み' : 'お気に入り'}</span>
                </button>
              </div>

              {(translatedWatchDesc || watchData.video.description) && (
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-[#0f0f0f] dark:text-[#d4d4d4] line-clamp-3">
                  {translatedWatchDesc || watchData.video.description}
                </p>
              )}

              {watchData.video.tags?.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {watchData.video.tags.slice(0, 12).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        setQueryInput(t);
                        setActiveQuery(t);
                        setModeTab('search');
                        setViewMode('browse');
                      }}
                      className="min-h-[32px] rounded-md bg-white dark:bg-[#272727] px-2.5 py-1 text-[11px] font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:opacity-80"
                    >
                      #{t}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Column: Live Niconico Comment Stream List */}
        <aside className="lg:col-span-4 flex flex-col rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] overflow-hidden">
          <div className="flex items-center justify-between border-b border-zinc-200 dark:border-[#2a2a2a] px-4 py-3">
            <div className="flex items-center gap-2">
              <MessageSquare className="h-4 w-4 text-[#606060] dark:text-[#aaaaaa]" />
              <h3 className="text-sm font-semibold text-[#0f0f0f] dark:text-white">
                ニコニコ弾幕コメント
              </h3>
            </div>
            <span className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
              {watchData?.comments?.length || 0} 件
            </span>
          </div>

          <div className="kuro-scroll max-h-[460px] overflow-y-auto divide-y divide-zinc-100 dark:divide-[#262626]">
            {!watchData || watchData.comments.length === 0 ? (
              <div className="py-12 text-center text-xs text-[#606060] dark:text-[#aaaaaa]">
                <Activity className="mx-auto mb-2 h-5 w-5 opacity-60" />
                コメント読み込み待機中...
              </div>
            ) : (
              watchData.comments.slice(0, 120).map((c) => {
                const sec = Math.floor(c.vposMs / 1000);
                const isNearNow = Math.abs(sec - currentTimeSec) <= 3;
                return (
                  <button
                    key={`${c.id}-${c.no}`}
                    type="button"
                    onClick={() => {
                      if (videoRef.current) videoRef.current.currentTime = sec;
                    }}
                    className={`flex min-h-[40px] w-full items-start gap-2.5 px-4 py-2 text-left text-xs transition-colors hover:bg-zinc-50 dark:hover:bg-[#222222] ${
                      isNearNow ? 'bg-blue-50/70 dark:bg-blue-950/25' : ''
                    }`}
                  >
                    <span className="font-mono text-[11px] text-[#606060] dark:text-[#aaaaaa] tabular-nums shrink-0 mt-0.5">
                      {formatDuration(sec)}
                    </span>
                    <span className="text-[#0f0f0f] dark:text-[#f1f1f1] break-words flex-1">
                      {c.body}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </aside>
        </div>
      )}

      {/* Browse Grid Page (Primary when viewMode === 'browse', compact Related queue below when watching) */}
      <div className="flex flex-col gap-3">
        <h3 className="text-base font-bold text-[#0f0f0f] dark:text-white">
          {viewMode === 'watch'
            ? '関連・ランキング動画から選んで切り替え'
            : modeTab === 'search' && activeQuery
              ? `「${activeQuery}」の検索結果 (${listItems.length}件)`
              : 'ニコニコ人気動画一覧'}
        </h3>

        {listError && (
          <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4 text-xs text-red-700 dark:text-red-400">
            {listError}
          </div>
        )}

        {listLoading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="flex flex-col gap-2">
                <div className="aspect-video w-full rounded-xl bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                <div className="h-4 w-5/6 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
              </div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
            {listItems.map((item) => {
              const fav = favorites.niconicoVideos.some((f) => f.contentId === item.contentId);
              const titleText = translatedTitles[item.contentId] || item.title;
              return (
                <article key={item.contentId} className="group flex flex-col gap-2">
                  <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-black">
                    <button
                      type="button"
                      onClick={() => openWatchPage(item.contentId)}
                      className="h-full w-full block text-left"
                    >
                      <img
                        src={toProxyImageUrl(item.thumbnailUrl)}
                        alt={titleText}
                        loading="lazy"
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover group-hover:scale-[1.02] transition-transform"
                      />
                    </button>
                    <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-semibold text-white tabular-nums">
                      {formatDuration(item.lengthSeconds)}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFavoriteNiconicoVideo(item);
                      }}
                      className={`absolute top-2 right-2 flex h-9 w-9 items-center justify-center rounded-full bg-black/75 text-white transition-opacity ${
                        fav ? 'opacity-100' : 'opacity-80 sm:opacity-0 sm:group-hover:opacity-100'
                      }`}
                    >
                      <Heart className={`h-4 w-4 ${fav ? 'fill-[#ff0033] text-[#ff0033]' : ''}`} />
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => openWatchPage(item.contentId)}
                    className="flex items-start gap-1.5 text-left text-sm font-semibold leading-snug text-[#0f0f0f] dark:text-[#f1f1f1] hover:text-blue-600 dark:hover:text-blue-400 line-clamp-2"
                  >
                    <Play className="h-3.5 w-3.5 mt-0.5 shrink-0 opacity-60" />
                    <span>{titleText}</span>
                  </button>

                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                    <span className="font-mono">{item.contentId}</span>
                    {item.startTime && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatSafeDate(item.startTime)}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>{item.viewCount.toLocaleString()} 再生</span>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
