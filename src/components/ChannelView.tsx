import { useEffect, useState } from 'react';
import { ArrowLeft, Bell, Check, Code2 } from 'lucide-react';
import type { ChannelResponse } from '../types/invidious';
import { formatCompactNumber, probeApi, toProxyImageUrl } from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { toggleFavoriteChannel, useFavorites } from '../lib/favorites';
import { translateTexts } from '../lib/translator';
import { VideoCard } from './VideoCard';

interface ChannelViewProps {
  channelId: string;
  onSelectVideo: (videoId: string) => void;
  onSelectChannel: (channelId: string) => void;
  onInspectInApi: (endpoint: string) => void;
  onBack: () => void;
}

export function ChannelView({
  channelId,
  onSelectVideo,
  onSelectChannel,
  onInspectInApi,
  onBack,
}: ChannelViewProps) {
  const [settings] = useAppSettings();
  const favorites = useFavorites();
  const [channel, setChannel] = useState<ChannelResponse | null>(null);
  const [tab, setTab] = useState<'videos' | 'about'>('videos');
  const [translatedDesc, setTranslatedDesc] = useState<string | null>(null);
  const [translatedTitles, setTranslatedTitles] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const isSubscribed = favorites.youtubeChannels.some((c) => c.channelId === channelId);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    probeApi<ChannelResponse>(`/api/v1/channels/${encodeURIComponent(channelId)}`)
      .then((res) => {
        if (cancelled) return;
        setChannel(res.data);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'チャンネル情報の取得に失敗しました');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [channelId]);

  useEffect(() => {
    if (!channel || !settings.autoTranslateEnabled) {
      setTranslatedDesc(null);
      setTranslatedTitles({});
      return;
    }
    let cancelled = false;
    if (settings.translateDescriptions && channel.description) {
      translateTexts([channel.description], settings.targetLang).then(([tr]) => {
        if (!cancelled && tr && tr !== channel.description) setTranslatedDesc(tr);
      });
    } else {
      setTranslatedDesc(null);
    }
    if (settings.translateTitles && channel.latestVideos.length > 0) {
      translateTexts(
        channel.latestVideos.map((v) => v.title),
        settings.targetLang,
      ).then((trs) => {
        if (cancelled) return;
        const map: Record<string, string> = {};
        channel.latestVideos.forEach((v, idx) => {
          if (trs[idx] && trs[idx] !== v.title) map[v.videoId] = trs[idx];
        });
        setTranslatedTitles(map);
      });
    } else {
      setTranslatedTitles({});
    }
    return () => {
      cancelled = true;
    };
  }, [
    channel,
    settings.autoTranslateEnabled,
    settings.translateDescriptions,
    settings.translateTitles,
    settings.targetLang,
  ]);

  const handleToggleSubscribe = () => {
    if (!channel) return;
    toggleFavoriteChannel({
      channelId: channel.authorId || channelId,
      author: channel.author,
      avatarUrl: channel.authorThumbnails?.[0]?.url,
      subCountText: channel.subCountText,
    });
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={onBack}
          className="flex min-h-[40px] items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-4 py-1.5 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] transition-colors whitespace-nowrap shrink-0"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>動画一覧に戻る</span>
        </button>

        <button
          type="button"
          onClick={() => onInspectInApi(`/api/v1/channels/${channelId}`)}
          className="flex items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 py-1.5 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] transition-colors whitespace-nowrap shrink-0"
        >
          <Code2 className="h-3.5 w-3.5" />
          <span>API JSON確認</span>
        </button>
      </div>

      {loading && (
        <div className="flex flex-col gap-4">
          <div className="h-36 sm:h-48 w-full rounded-xl bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
          <div className="flex items-center gap-4">
            <div className="h-24 w-24 rounded-full bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
            <div className="flex flex-col gap-2">
              <div className="h-6 w-48 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
              <div className="h-4 w-32 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-5 text-sm text-red-700 dark:text-red-400">
          {error}
        </div>
      )}

      {!loading && channel && (
        <>
          {/* Authentic YouTube Channel Banner */}
          {channel.authorBanners?.[0]?.url && (
            <div className="h-36 sm:h-52 w-full overflow-hidden rounded-2xl bg-[#f2f2f2] dark:bg-[#272727]">
              <img
                src={toProxyImageUrl(channel.authorBanners[0].url)}
                alt={`${channel.author} バナー`}
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            </div>
          )}

          {/* Channel Profile Header */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-5">
              {channel.authorThumbnails?.[0]?.url ? (
                <img
                  src={toProxyImageUrl(channel.authorThumbnails[0].url)}
                  alt={channel.author}
                  referrerPolicy="no-referrer"
                  className="h-20 w-20 sm:h-28 sm:w-28 rounded-full object-cover bg-[#f2f2f2] dark:bg-[#272727] shrink-0"
                />
              ) : (
                <div className="flex h-20 w-20 sm:h-28 sm:w-28 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-3xl font-bold text-[#0f0f0f] dark:text-[#f1f1f1] shrink-0">
                  {channel.author.charAt(0).toUpperCase()}
                </div>
              )}

              <div className="flex flex-col gap-1.5 min-w-0">
                <h2 className="font-display text-2xl sm:text-3xl font-bold text-[#0f0f0f] dark:text-white truncate">
                  {channel.author}
                </h2>
                <div className="flex flex-wrap items-center gap-2 text-xs sm:text-sm text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                  <span className="font-mono">{channel.authorId}</span>
                  {channel.subCountText && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{channel.subCountText}</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{channel.latestVideos.length} 本の動画</span>
                </div>
                {channel.description && (
                  <p className="max-w-2xl text-xs sm:text-sm text-[#606060] dark:text-[#aaaaaa] line-clamp-2">
                    {translatedDesc || channel.description}
                  </p>
                )}

                <div className="pt-1">
                  <button
                    type="button"
                    onClick={handleToggleSubscribe}
                    className={`inline-flex items-center gap-2 rounded-full px-5 py-2 text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap shrink-0 ${
                      isSubscribed
                        ? 'bg-[#f2f2f2] text-[#0f0f0f] hover:bg-[#e5e5e5] dark:bg-[#272727] dark:text-[#f1f1f1] dark:hover:bg-[#3f3f3f]'
                        : 'bg-[#0f0f0f] text-white hover:opacity-90 dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    }`}
                  >
                    {isSubscribed ? (
                      <>
                        <Check className="h-4 w-4" />
                        <span>登録済み (お気に入り)</span>
                      </>
                    ) : (
                      <>
                        <Bell className="h-4 w-4" />
                        <span>チャンネル登録</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* YouTube Channel Navigation Tabs */}
          <div className="flex items-center gap-6 border-b border-zinc-200 dark:border-[#272727]">
            <button
              type="button"
              onClick={() => setTab('videos')}
              className={`relative pb-3 text-sm font-semibold transition-colors whitespace-nowrap ${
                tab === 'videos'
                  ? 'text-[#0f0f0f] dark:text-white'
                  : 'text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white'
              }`}
            >
              動画
              {tab === 'videos' && (
                <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[#0f0f0f] dark:bg-white" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setTab('about')}
              className={`relative pb-3 text-sm font-semibold transition-colors whitespace-nowrap ${
                tab === 'about'
                  ? 'text-[#0f0f0f] dark:text-white'
                  : 'text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white'
              }`}
            >
              概要
              {tab === 'about' && (
                <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[#0f0f0f] dark:bg-white" />
              )}
            </button>
          </div>

          {tab === 'videos' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-8">
              {channel.latestVideos.map((v) => (
                <VideoCard
                  key={v.videoId}
                  video={v}
                  displayTitle={translatedTitles[v.videoId]}
                  onSelectVideo={onSelectVideo}
                  onSelectChannel={onSelectChannel}
                />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 rounded-2xl bg-[#f2f2f2] dark:bg-[#1f1f1f] p-6">
              <div className="lg:col-span-2 flex flex-col gap-3">
                <h3 className="text-base font-semibold text-[#0f0f0f] dark:text-white">説明</h3>
                <p className="whitespace-pre-wrap text-sm leading-relaxed text-[#0f0f0f] dark:text-[#f1f1f1]">
                  {translatedDesc || channel.description || 'チャンネル概要はありません。'}
                </p>
              </div>
              <div className="flex flex-col gap-2.5 text-sm text-[#0f0f0f] dark:text-[#f1f1f1]">
                <h3 className="text-base font-semibold">統計情報</h3>
                <div className="flex items-center justify-between border-b border-zinc-300 dark:border-zinc-700 py-2">
                  <span className="text-[#606060] dark:text-[#aaaaaa]">登録者</span>
                  <span className="font-mono tabular-nums">
                    {channel.subCountText || formatCompactNumber(channel.subCount)}
                  </span>
                </div>
                <div className="flex items-center justify-between border-b border-zinc-300 dark:border-zinc-700 py-2">
                  <span className="text-[#606060] dark:text-[#aaaaaa]">総視聴回数</span>
                  <span className="font-mono tabular-nums">
                    {channel.totalViews ? channel.totalViews.toLocaleString() : '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between py-2">
                  <span className="text-[#606060] dark:text-[#aaaaaa]">チャンネルID</span>
                  <span className="font-mono text-xs">{channel.authorId}</span>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
