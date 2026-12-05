import { useEffect, useState } from 'react';
import type {
  FavoriteChannelEntry,
  FavoriteStore,
  MangaItem,
  NiconicoVideoItem,
  PixivIllustItem,
  ProxyBookmarkEntry,
  RecommendedVideo,
} from '../types/invidious';

const FAVORITES_KEY = 'kurostream_favorites_v1';
const FAVORITES_EVENT = 'kurostream:favorites-updated';

const EMPTY_STORE: FavoriteStore = {
  youtubeVideos: [],
  youtubeChannels: [],
  pixivIllusts: [],
  niconicoVideos: [],
  mangaItems: [],
  proxyBookmarks: [],
};

export function loadFavorites(): FavoriteStore {
  if (typeof window === 'undefined') return { ...EMPTY_STORE };
  try {
    const raw = window.localStorage.getItem(FAVORITES_KEY);
    if (!raw) return { ...EMPTY_STORE };
    const parsed = JSON.parse(raw) as Partial<FavoriteStore>;
    return {
      youtubeVideos: Array.isArray(parsed.youtubeVideos) ? parsed.youtubeVideos : [],
      youtubeChannels: Array.isArray(parsed.youtubeChannels) ? parsed.youtubeChannels : [],
      pixivIllusts: Array.isArray(parsed.pixivIllusts) ? parsed.pixivIllusts : [],
      niconicoVideos: Array.isArray(parsed.niconicoVideos) ? parsed.niconicoVideos : [],
      mangaItems: Array.isArray(parsed.mangaItems) ? parsed.mangaItems : [],
      proxyBookmarks: Array.isArray(parsed.proxyBookmarks) ? parsed.proxyBookmarks : [],
    };
  } catch {
    return { ...EMPTY_STORE };
  }
}

function saveFavorites(next: FavoriteStore): FavoriteStore {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent(FAVORITES_EVENT, { detail: next }));
    } catch {
      // ignore storage quota errors
    }
  }
  return next;
}

export function toggleFavoriteYouTubeVideo(video: RecommendedVideo): boolean {
  const store = loadFavorites();
  const exists = store.youtubeVideos.some((v) => v.videoId === video.videoId);
  const nextList = exists
    ? store.youtubeVideos.filter((v) => v.videoId !== video.videoId)
    : [video, ...store.youtubeVideos].slice(0, 200);
  saveFavorites({ ...store, youtubeVideos: nextList });
  return !exists;
}

export function toggleFavoriteChannel(entry: Omit<FavoriteChannelEntry, 'addedAt'>): boolean {
  const store = loadFavorites();
  const exists = store.youtubeChannels.some((c) => c.channelId === entry.channelId);
  const nextList = exists
    ? store.youtubeChannels.filter((c) => c.channelId !== entry.channelId)
    : [{ ...entry, addedAt: Date.now() }, ...store.youtubeChannels].slice(0, 120);
  saveFavorites({ ...store, youtubeChannels: nextList });
  return !exists;
}

export function toggleFavoritePixivIllust(illust: PixivIllustItem): boolean {
  const store = loadFavorites();
  const exists = store.pixivIllusts.some((p) => p.id === illust.id);
  const nextList = exists
    ? store.pixivIllusts.filter((p) => p.id !== illust.id)
    : [illust, ...store.pixivIllusts].slice(0, 300);
  saveFavorites({ ...store, pixivIllusts: nextList });
  return !exists;
}

export function toggleFavoriteNiconicoVideo(video: NiconicoVideoItem): boolean {
  const store = loadFavorites();
  const exists = store.niconicoVideos.some((v) => v.contentId === video.contentId);
  const nextList = exists
    ? store.niconicoVideos.filter((v) => v.contentId !== video.contentId)
    : [video, ...store.niconicoVideos].slice(0, 200);
  saveFavorites({ ...store, niconicoVideos: nextList });
  return !exists;
}

export function toggleFavoriteManga(item: MangaItem): boolean {
  const store = loadFavorites();
  const exists = store.mangaItems.some((m) => m.id === item.id);
  const nextList = exists
    ? store.mangaItems.filter((m) => m.id !== item.id)
    : [item, ...store.mangaItems].slice(0, 250);
  saveFavorites({ ...store, mangaItems: nextList });
  return !exists;
}

export function toggleProxyBookmark(
  entry: Omit<ProxyBookmarkEntry, 'addedAt' | 'id'> & { id?: string },
): boolean {
  const store = loadFavorites();
  const normalizedUrl = entry.url.trim();
  const exists = store.proxyBookmarks.some((b) => b.url === normalizedUrl);
  const nextList = exists
    ? store.proxyBookmarks.filter((b) => b.url !== normalizedUrl)
    : [
        {
          id: entry.id || normalizedUrl,
          title: entry.title,
          url: normalizedUrl,
          addedAt: Date.now(),
        },
        ...store.proxyBookmarks,
      ].slice(0, 150);
  saveFavorites({ ...store, proxyBookmarks: nextList });
  return !exists;
}

export function removeProxyBookmark(url: string): void {
  const store = loadFavorites();
  saveFavorites({
    ...store,
    proxyBookmarks: store.proxyBookmarks.filter((b) => b.url !== url),
  });
}

export function clearAllFavorites(): void {
  saveFavorites({ ...EMPTY_STORE });
}

export function useFavorites(): FavoriteStore {
  const [store, setStore] = useState<FavoriteStore>(() => loadFavorites());

  useEffect(() => {
    const onUpdate = (ev: Event) => {
      const detail = (ev as CustomEvent<FavoriteStore>).detail;
      setStore(detail || loadFavorites());
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === FAVORITES_KEY) {
        setStore(loadFavorites());
      }
    };
    window.addEventListener(FAVORITES_EVENT, onUpdate);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(FAVORITES_EVENT, onUpdate);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return store;
}
