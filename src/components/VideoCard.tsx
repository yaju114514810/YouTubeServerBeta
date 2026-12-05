import { useState } from 'react';
import { CheckCircle2, Heart, Play } from 'lucide-react';
import type { SearchVideoItem } from '../types/invidious';
import { formatDuration, prefetchVideo, toProxyImageUrl } from '../lib/api';
import { formatSafeDate } from '../lib/dateFormat';
import { toggleFavoriteYouTubeVideo, useFavorites } from '../lib/favorites';

interface VideoCardProps {
  video: SearchVideoItem;
  displayTitle?: string;
  onSelectVideo: (videoId: string) => void;
  onSelectChannel: (channelId: string) => void;
}

export function VideoCard({ video, displayTitle, onSelectVideo, onSelectChannel }: VideoCardProps) {
  const [imgError, setImgError] = useState(false);
  const favorites = useFavorites();
  const isFav = favorites.youtubeVideos.some((v) => v.videoId === video.videoId);

  const rawThumbUrl =
    video.thumbnailBase64 ||
    video.videoThumbnails?.[0]?.url ||
    `/api/v1/thumbnail/${video.videoId}/maxresdefault`;
  const thumbUrl = toProxyImageUrl(rawThumbUrl);
  const effectiveTitle = displayTitle && displayTitle !== video.title ? displayTitle : video.title;
  const isTranslated = Boolean(displayTitle && displayTitle !== video.title);
  const avatarUrl = toProxyImageUrl(video.authorThumbnails?.[0]?.url);
  const cleanDate = formatSafeDate(video.publishedText, video.published);

  const handleToggleFav = (e: React.MouseEvent) => {
    e.stopPropagation();
    toggleFavoriteYouTubeVideo({
      videoId: video.videoId,
      title: video.title,
      videoThumbnails: video.videoThumbnails,
      author: video.author,
      authorId: video.authorId,
      lengthSeconds: video.lengthSeconds,
      viewCountText: video.viewCountText,
      viewCount: video.viewCount,
      thumbnailBase64: video.thumbnailBase64,
    });
  };

  return (
    <article
      className="group flex flex-col gap-3"
      onMouseEnter={() => prefetchVideo(video.videoId)}
    >
      {/* 16:9 YouTube Thumbnail */}
      <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-[#f2f2f2] dark:bg-[#272727]">
        <button
          type="button"
          onClick={() => onSelectVideo(video.videoId)}
          className="h-full w-full block text-left focus-visible:outline-2 focus-visible:outline-[#ff0033]"
          aria-label={`${effectiveTitle} を再生`}
        >
          {!imgError ? (
            <img
              src={thumbUrl}
              alt={effectiveTitle}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setImgError(true)}
              className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-zinc-200 dark:bg-zinc-800 p-4 text-center">
              <Play className="h-7 w-7 text-zinc-500 dark:text-zinc-400" />
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400 line-clamp-2">
                {effectiveTitle}
              </span>
            </div>
          )}
        </button>

        {/* Duration / Live Badge */}
        <span
          className={`pointer-events-none absolute bottom-1.5 right-1.5 rounded px-1.5 py-0.5 text-[11px] font-semibold tracking-tight tabular-nums ${
            video.liveNow
              ? 'bg-[#ff0033] text-white'
              : 'bg-black/80 text-white'
          }`}
        >
          {video.liveNow ? 'ライブ' : formatDuration(video.lengthSeconds)}
        </span>

        {/* Favorite Touch & Hover Action */}
        <button
          type="button"
          onClick={handleToggleFav}
          title={isFav ? 'お気に入りから削除' : 'お気に入りに追加'}
          aria-label={isFav ? 'お気に入りから削除' : 'お気に入りに追加'}
          className={`absolute top-2 right-2 flex h-9 w-9 items-center justify-center rounded-full bg-black/75 text-white transition-opacity duration-150 hover:bg-black ${
            isFav ? 'opacity-100' : 'opacity-80 lg:opacity-0 lg:group-hover:opacity-100 lg:focus:opacity-100'
          }`}
        >
          <Heart className={`h-4 w-4 ${isFav ? 'fill-[#ff0033] text-[#ff0033]' : 'text-white'}`} />
        </button>
      </div>

      {/* YouTube Card Metadata Row: Avatar + Title + Channel + Views · Published */}
      <div className="flex items-start gap-3 pr-1">
        {video.authorId ? (
          <button
            type="button"
            onClick={() => onSelectChannel(video.authorId)}
            aria-label={`${video.author} チャンネルを開く`}
            className="mt-0.5 h-9 w-9 shrink-0 overflow-hidden rounded-full bg-[#f2f2f2] dark:bg-[#272727] hover:opacity-90 transition-opacity"
          >
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt={video.author}
                loading="lazy"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            ) : (
              <span className="flex h-full w-full items-center justify-center text-xs font-bold text-zinc-700 dark:text-zinc-200">
                {(video.author || 'Y').charAt(0).toUpperCase()}
              </span>
            )}
          </button>
        ) : (
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-xs font-bold text-zinc-700 dark:text-zinc-200">
            {(video.author || 'Y').charAt(0).toUpperCase()}
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <button
            type="button"
            onClick={() => onSelectVideo(video.videoId)}
            title={isTranslated ? `原文: ${video.title}` : video.title}
            className="text-left text-[15px] font-semibold leading-[1.35] text-[#0f0f0f] dark:text-[#f1f1f1] hover:text-[#ff0033] dark:hover:text-white transition-colors line-clamp-2"
          >
            {effectiveTitle}
          </button>

          {isTranslated && (
            <span className="truncate text-[11px] text-[#606060] dark:text-[#aaaaaa]">
              翻訳 · {video.title}
            </span>
          )}

          <div className="flex flex-col text-[13px] leading-[1.35] text-[#606060] dark:text-[#aaaaaa]">
            {video.authorId ? (
              <button
                type="button"
                onClick={() => onSelectChannel(video.authorId)}
                className="flex w-fit max-w-full items-center gap-1 truncate hover:text-[#0f0f0f] dark:hover:text-white transition-colors"
              >
                <span className="truncate">{video.author}</span>
                {video.authorVerified && (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#606060] dark:text-[#aaaaaa]" />
                )}
              </button>
            ) : (
              <span className="truncate">{video.author}</span>
            )}

            <div className="flex items-center gap-1 truncate tabular-nums">
              <span>{video.viewCountText || '0 回視聴'}</span>
              {cleanDate && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{cleanDate}</span>
                </>
              )}
              {video.is4k && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                    4K
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}
