import { useMemo, useState } from 'react';
import {
  BookOpen,
  Heart,
  Image as ImageIcon,
  Play,
  Search,
  Star,
  Trash2,
  Tv,
  Users,
} from 'lucide-react';
import type { MangaSource } from '../types/invidious';
import { formatDuration, toProxyImageUrl } from '../lib/api';
import {
  clearAllFavorites,
  removeProxyBookmark,
  toggleFavoriteChannel,
  toggleFavoriteManga,
  toggleFavoriteNiconicoVideo,
  toggleFavoritePixivIllust,
  toggleFavoriteYouTubeVideo,
  useFavorites,
} from '../lib/favorites';

interface FavoritesViewProps {
  onSelectYouTubeVideo: (videoId: string) => void;
  onSelectChannel: (channelId: string) => void;
  onOpenPixivIllust: (illustId: string) => void;
  onSelectNiconicoVideo: (contentId: string) => void;
  onOpenManga: (id: string, source: MangaSource) => void;
  onOpenProxyUrl: (url: string) => void;
}

type FavTab = 'youtube' | 'channels' | 'pixiv' | 'niconico' | 'manga' | 'bookmarks';

export function FavoritesView({
  onSelectYouTubeVideo,
  onSelectChannel,
  onOpenPixivIllust,
  onSelectNiconicoVideo,
  onOpenManga,
  onOpenProxyUrl,
}: FavoritesViewProps) {
  const store = useFavorites();
  const [tab, setTab] = useState<FavTab>('youtube');
  const [filterText, setFilterText] = useState('');

  const q = filterText.trim().toLowerCase();

  const filteredYt = useMemo(
    () =>
      store.youtubeVideos.filter(
        (v) =>
          !q || v.title.toLowerCase().includes(q) || (v.author || '').toLowerCase().includes(q),
      ),
    [store.youtubeVideos, q],
  );

  const filteredChannels = useMemo(
    () =>
      store.youtubeChannels.filter(
        (c) =>
          !q ||
          c.author.toLowerCase().includes(q) ||
          c.channelId.toLowerCase().includes(q),
      ),
    [store.youtubeChannels, q],
  );

  const filteredPixiv = useMemo(
    () =>
      store.pixivIllusts.filter(
        (p) =>
          !q ||
          p.title.toLowerCase().includes(q) ||
          p.userName.toLowerCase().includes(q) ||
          p.tags.some((t) => t.toLowerCase().includes(q)),
      ),
    [store.pixivIllusts, q],
  );

  const filteredNico = useMemo(
    () =>
      store.niconicoVideos.filter(
        (n) =>
          !q ||
          n.title.toLowerCase().includes(q) ||
          (n.userName || '').toLowerCase().includes(q) ||
          n.contentId.toLowerCase().includes(q),
      ),
    [store.niconicoVideos, q],
  );

  const filteredManga = useMemo(
    () =>
      store.mangaItems.filter(
        (m) =>
          !q ||
          m.title.toLowerCase().includes(q) ||
          m.sourceLabel.toLowerCase().includes(q) ||
          m.tags.some((t) => t.toLowerCase().includes(q)),
      ),
    [store.mangaItems, q],
  );

  const filteredBookmarks = useMemo(
    () =>
      store.proxyBookmarks.filter(
        (b) => !q || b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q),
      ),
    [store.proxyBookmarks, q],
  );

  const totalCount =
    store.youtubeVideos.length +
    store.youtubeChannels.length +
    store.pixivIllusts.length +
    store.niconicoVideos.length +
    store.mangaItems.length +
    store.proxyBookmarks.length;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="font-display text-2xl font-bold text-[#0f0f0f] dark:text-white">
            お気に入り・ブックマーク
          </h2>
          <p className="text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
            合計 {totalCount} 件の保存済みコンテンツ (ブラウザ内に即時保存)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-0 sm:flex-none">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#606060] dark:text-[#aaaaaa]" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="お気に入り内を検索..."
              className="h-10 w-full sm:w-56 min-w-0 rounded-full border border-zinc-200 dark:border-[#303030] bg-[#f2f2f2] dark:bg-[#1f1f1f] pl-9 pr-3 text-xs text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none focus:border-blue-500"
            />
          </div>

          {totalCount > 0 && (
            <button
              type="button"
              onClick={clearAllFavorites}
              className="flex h-10 items-center gap-1.5 rounded-full border border-zinc-200 dark:border-[#303030] px-4 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors whitespace-nowrap"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>すべて削除</span>
            </button>
          )}
        </div>
      </div>

      {/* Category Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
        {(
          [
            { id: 'youtube', label: `YouTube (${store.youtubeVideos.length})`, icon: Play },
            { id: 'channels', label: `チャンネル (${store.youtubeChannels.length})`, icon: Users },
            { id: 'pixiv', label: `Pixiv (${store.pixivIllusts.length})`, icon: ImageIcon },
            { id: 'niconico', label: `ニコニコ (${store.niconicoVideos.length})`, icon: Tv },
            { id: 'manga', label: `エロ漫画 (${store.mangaItems.length})`, icon: BookOpen },
            { id: 'bookmarks', label: `プロキシBM (${store.proxyBookmarks.length})`, icon: Star },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`flex min-h-[40px] items-center gap-2 rounded-lg px-3.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                  : 'bg-[#f2f2f2] text-[#0f0f0f] hover:bg-[#e5e5e5] dark:bg-[#272727] dark:text-[#f1f1f1] dark:hover:bg-[#3f3f3f]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: YouTube Videos */}
      {tab === 'youtube' && (
        filteredYt.length === 0 ? (
          <div className="rounded-2xl bg-[#f2f2f2] dark:bg-[#1f1f1f] py-14 text-center text-sm text-[#606060] dark:text-[#aaaaaa]">
            保存されたYouTube動画はありません。
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
            {filteredYt.map((v) => (
              <div
                key={v.videoId}
                className="group flex flex-col gap-2.5 rounded-xl bg-[#f9f9f9] dark:bg-[#1a1a1a] p-2.5 border border-zinc-200/70 dark:border-[#2a2a2a]"
              >
                <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-black">
                  <button
                    type="button"
                    onClick={() => onSelectYouTubeVideo(v.videoId)}
                    className="h-full w-full block"
                  >
                    <img
                      src={toProxyImageUrl(
                        v.thumbnailBase64 ||
                          v.videoThumbnails?.[0]?.url ||
                          `/api/v1/thumbnail/${v.videoId}/hqdefault`,
                      )}
                      alt={v.title}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover group-hover:scale-[1.02] transition-transform"
                    />
                  </button>
                  <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-semibold text-white tabular-nums">
                    {formatDuration(v.lengthSeconds)}
                  </span>
                  <button
                    type="button"
                    onClick={() => toggleFavoriteYouTubeVideo(v)}
                    title="お気に入り解除"
                    className="absolute top-2 right-2 flex h-9 w-9 items-center justify-center rounded-full bg-black/75 text-[#ff0033] hover:bg-black"
                  >
                    <Heart className="h-4 w-4 fill-[#ff0033]" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => onSelectYouTubeVideo(v.videoId)}
                  className="text-left text-sm font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] line-clamp-2 hover:text-[#ff0033]"
                >
                  {v.title}
                </button>
                <div className="flex items-center justify-between text-xs text-[#606060] dark:text-[#aaaaaa]">
                  <span className="truncate">{v.author}</span>
                  <span className="tabular-nums shrink-0">{v.viewCountText}</span>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {/* Tab 2: Channels */}
      {tab === 'channels' && (
        filteredChannels.length === 0 ? (
          <div className="rounded-2xl bg-[#f2f2f2] dark:bg-[#1f1f1f] py-14 text-center text-sm text-[#606060] dark:text-[#aaaaaa]">
            登録チャンネルはありません。
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredChannels.map((c) => (
              <div
                key={c.channelId}
                className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#1a1a1a] p-4"
              >
                <button
                  type="button"
                  onClick={() => onSelectChannel(c.channelId)}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left"
                >
                  {c.avatarUrl ? (
                    <img
                      src={toProxyImageUrl(c.avatarUrl)}
                      alt={c.author}
                      referrerPolicy="no-referrer"
                      className="h-12 w-12 rounded-full object-cover shrink-0"
                    />
                  ) : (
                    <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] font-bold text-sm shrink-0">
                      {c.author.charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div className="flex flex-col min-w-0">
                    <span className="font-semibold text-sm text-[#0f0f0f] dark:text-white truncate">
                      {c.author}
                    </span>
                    <span className="text-xs text-[#606060] dark:text-[#aaaaaa] truncate">
                      {c.subCountText || c.channelId}
                    </span>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => toggleFavoriteChannel(c)}
                  className="min-h-[38px] rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40 shrink-0"
                >
                  解除
                </button>
              </div>
            ))}
          </div>
        )
      )}

      {/* Tab 3: Pixiv */}
      {tab === 'pixiv' && (
        filteredPixiv.length === 0 ? (
          <div className="rounded-2xl bg-[#f2f2f2] dark:bg-[#1f1f1f] py-14 text-center text-sm text-[#606060] dark:text-[#aaaaaa]">
            お気に入りのPixiv作品はまだありません。
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
            {filteredPixiv.map((item) => (
              <div
                key={item.id}
                className="group relative flex flex-col gap-2 rounded-xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#1a1a1a] p-2"
              >
                <div className="relative aspect-square w-full overflow-hidden rounded-lg bg-[#f2f2f2] dark:bg-[#272727]">
                  <button
                    type="button"
                    onClick={() => onOpenPixivIllust(item.id)}
                    className="h-full w-full block"
                  >
                    <img
                      src={toProxyImageUrl(item.thumbUrl)}
                      alt={item.title}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover group-hover:scale-[1.03] transition-transform"
                    />
                  </button>
                  {item.isR18 && (
                    <span className="absolute top-1.5 left-1.5 rounded bg-[#ff0033] px-1.5 py-0.5 text-[10px] font-bold text-white">
                      R-18
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => toggleFavoritePixivIllust(item)}
                    className="absolute top-1.5 right-1.5 flex h-9 w-9 items-center justify-center rounded-full bg-black/75 text-[#0096fa]"
                    title="お気に入り解除"
                  >
                    <Heart className="h-4 w-4 fill-[#0096fa]" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenPixivIllust(item.id)}
                  className="text-left text-xs font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] line-clamp-1 hover:text-[#0096fa]"
                >
                  {item.title}
                </button>
                <span className="text-[11px] text-[#606060] dark:text-[#aaaaaa] truncate">
                  {item.userName}
                </span>
              </div>
            ))}
          </div>
        )
      )}

      {/* Tab 4: Niconico */}
      {tab === 'niconico' && (
        filteredNico.length === 0 ? (
          <div className="rounded-2xl bg-[#f2f2f2] dark:bg-[#1f1f1f] py-14 text-center text-sm text-[#606060] dark:text-[#aaaaaa]">
            お気に入りのニコニコ動画はありません。
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
            {filteredNico.map((v) => (
              <div
                key={v.contentId}
                className="group flex flex-col gap-2.5 rounded-xl bg-[#f9f9f9] dark:bg-[#1a1a1a] p-2.5 border border-zinc-200/70 dark:border-[#2a2a2a]"
              >
                <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-black">
                  <button
                    type="button"
                    onClick={() => onSelectNiconicoVideo(v.contentId)}
                    className="h-full w-full block"
                  >
                    <img
                      src={toProxyImageUrl(v.thumbnailUrl)}
                      alt={v.title}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover group-hover:scale-[1.02] transition-transform"
                    />
                  </button>
                  <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-semibold text-white tabular-nums">
                    {formatDuration(v.lengthSeconds)}
                  </span>
                  <button
                    type="button"
                    onClick={() => toggleFavoriteNiconicoVideo(v)}
                    title="お気に入り解除"
                    className="absolute top-2 right-2 flex h-9 w-9 items-center justify-center rounded-full bg-black/75 text-[#ff0033]"
                  >
                    <Heart className="h-4 w-4 fill-[#ff0033]" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => onSelectNiconicoVideo(v.contentId)}
                  className="text-left text-sm font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] line-clamp-2 hover:text-blue-500"
                >
                  {v.title}
                </button>
                <div className="flex items-center justify-between text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                  <span className="font-mono">{v.contentId}</span>
                  <span>{v.viewCount.toLocaleString()} 再生</span>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {/* Tab 5: Manga */}
      {tab === 'manga' && (
        filteredManga.length === 0 ? (
          <div className="rounded-2xl bg-[#f2f2f2] dark:bg-[#1f1f1f] py-14 text-center text-sm text-[#606060] dark:text-[#aaaaaa]">
            お気に入りの漫画はありません。漫画タブのハートボタンから追加できます。
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
            {filteredManga.map((m) => (
              <div
                key={m.id}
                className="group relative flex flex-col gap-2 rounded-xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#1a1a1a] p-2"
              >
                <div className="relative aspect-[3/4] w-full overflow-hidden rounded-lg bg-[#f2f2f2] dark:bg-[#272727]">
                  <button
                    type="button"
                    onClick={() => onOpenManga(m.id, m.source)}
                    className="h-full w-full block"
                  >
                    <img
                      src={toProxyImageUrl(m.coverUrl)}
                      alt={m.title}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover"
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleFavoriteManga(m)}
                    title="お気に入り解除"
                    className="absolute top-1.5 right-1.5 flex h-9 w-9 items-center justify-center rounded-full bg-black/75 text-[#ff0033]"
                  >
                    <Heart className="h-4 w-4 fill-[#ff0033]" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenManga(m.id, m.source)}
                  className="text-left text-xs font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] line-clamp-2 hover:text-[#ff0033]"
                >
                  {m.title}
                </button>
                <span className="text-[11px] text-[#606060] dark:text-[#aaaaaa]">
                  {m.sourceLabel}
                </span>
              </div>
            ))}
          </div>
        )
      )}

      {/* Tab 6: Proxy Bookmarks */}
      {tab === 'bookmarks' && (
        filteredBookmarks.length === 0 ? (
          <div className="rounded-2xl bg-[#f2f2f2] dark:bg-[#1f1f1f] py-14 text-center text-sm text-[#606060] dark:text-[#aaaaaa]">
            プロキシのブックマークはありません。プロキシタブの★ボタンから保存できます。
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {filteredBookmarks.map((bm) => (
              <div
                key={bm.url}
                className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#1a1a1a] p-4"
              >
                <button
                  type="button"
                  onClick={() => onOpenProxyUrl(bm.url)}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left"
                >
                  <img
                    src={toProxyImageUrl(
                      `https://www.google.com/s2/favicons?domain=${encodeURIComponent(
                        (() => {
                          try {
                            return new URL(bm.url).hostname;
                          } catch {
                            return 'example.com';
                          }
                        })(),
                      )}&sz=32`,
                      2,
                    )}
                    alt=""
                    loading="lazy"
                    className="h-5 w-5 rounded shrink-0 bg-[#f2f2f2] dark:bg-[#272727]"
                    onError={(e) => {
                      e.currentTarget.style.display = 'none';
                    }}
                  />
                  <div className="flex flex-col min-w-0">
                    <span className="font-semibold text-sm text-[#0f0f0f] dark:text-white truncate">
                      {bm.title}
                    </span>
                    <span className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa] truncate">
                      {bm.url}
                    </span>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => removeProxyBookmark(bm.url)}
                  className="min-h-[38px] rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-medium hover:text-red-500 shrink-0"
                >
                  削除
                </button>
              </div>
            ))}
          </div>
        )
      )}
    </div>
  );
}
