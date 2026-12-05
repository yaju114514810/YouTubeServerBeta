import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  BookOpen,
  Code2,
  Flame,
  Globe,
  Heart,
  Home,
  Image as ImageIcon,
  Languages,
  LayoutGrid,
  Menu,
  Moon,
  Search,
  SlidersHorizontal,
  Sun,
  Tv,
  Users,
  X,
} from 'lucide-react';
import {
  PortalHomeView,
  type PortalDestination,
  type PortalSearchTarget,
} from './components/PortalHomeView';
import { ExplorerView } from './components/ExplorerView';
import { PlayerView } from './components/PlayerView';
import { ChannelView } from './components/ChannelView';
import { ApiConsoleView } from './components/ApiConsoleView';
import { NodesView } from './components/NodesView';
import { PixivView } from './components/PixivView';
import { NiconicoView } from './components/NiconicoView';
import { MangaView } from './components/MangaView';
import { ProxyView } from './components/ProxyView';
import { FavoritesView } from './components/FavoritesView';
import { SettingsModal } from './components/SettingsModal';
import { probeApi } from './lib/api';
import { useAppSettings } from './lib/appSettings';
import { useFavorites } from './lib/favorites';
import type { MangaSource, ProxySuggestResponse } from './types/invidious';

type ActiveTab =
  | 'portal'
  | 'explorer'
  | 'trending'
  | 'player'
  | 'channel'
  | 'pixiv'
  | 'niconico'
  | 'manga'
  | 'proxy'
  | 'favorites'
  | 'nodes'
  | 'console';

type SearchPlatform = PortalSearchTarget;

export default function App() {
  const [dark, setDark] = useState(true);
  const [sidebarExpanded, setSidebarExpanded] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>('portal');

  const [selectedVideoId, setSelectedVideoId] = useState('aqz-KE-bpKQ');
  const [selectedChannelId, setSelectedChannelId] = useState('UCSMOQeBJ2RAnuFungnQOxLg');
  const [selectedPixivId, setSelectedPixivId] = useState<string | undefined>(undefined);
  const [selectedNicoId, setSelectedNicoId] = useState<string | undefined>(undefined);
  const [selectedMangaRef, setSelectedMangaRef] = useState<{
    id: string;
    source: MangaSource;
  } | null>(null);
  const [proxyInitialUrl, setProxyInitialUrl] = useState<string | undefined>(undefined);
  const [consoleEndpoint, setConsoleEndpoint] = useState<string | undefined>(undefined);

  // Unified Search Bar State
  const [searchPlatform, setSearchPlatform] = useState<SearchPlatform>('youtube');
  const [headerQuery, setHeaderQuery] = useState('');
  const [submittedYtQuery, setSubmittedYtQuery] = useState('');
  const [submittedProxyQuery, setSubmittedProxyQuery] = useState('');
  const [submittedPixivQuery, setSubmittedPixivQuery] = useState('');
  const [submittedNicoQuery, setSubmittedNicoQuery] = useState('');
  const [submittedMangaQuery, setSubmittedMangaQuery] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState(-1);

  const suggestTimerRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings] = useAppSettings();
  const favorites = useFavorites();

  useEffect(() => {
    const root = document.documentElement;
    if (dark) root.classList.add('dark');
    else root.classList.remove('dark');
  }, [dark]);

  const totalFavoritesCount =
    favorites.youtubeVideos.length +
    favorites.youtubeChannels.length +
    favorites.pixivIllusts.length +
    favorites.niconicoVideos.length +
    favorites.mangaItems.length +
    favorites.proxyBookmarks.length;

  const fetchSuggestions = (rawTerm: string) => {
    if (suggestTimerRef.current) window.clearTimeout(suggestTimerRef.current);
    const trimmed = rawTerm.trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed)) {
      setSuggestions([]);
      setShowSuggestions(false);
      setActiveSuggestionIdx(-1);
      return;
    }
    suggestTimerRef.current = window.setTimeout(async () => {
      try {
        const endpoint =
          searchPlatform === 'youtube'
            ? `/api/v1/search/suggestions?q=${encodeURIComponent(trimmed)}`
            : `/api/proxy/suggest?q=${encodeURIComponent(trimmed)}`;
        const res = await probeApi<{ suggestions?: string[] } & Partial<ProxySuggestResponse>>(
          endpoint,
        );
        const list = (res.data.suggestions || []).filter(Boolean);
        setSuggestions(list);
        setActiveSuggestionIdx(-1);
        setShowSuggestions(list.length > 0);
      } catch {
        setSuggestions([]);
      }
    }, 130);
  };

  const handleHeaderSearchSubmit = (overrideTerm?: string) => {
    const finalTerm = (overrideTerm ?? headerQuery).trim();
    setShowSuggestions(false);
    setActiveSuggestionIdx(-1);
    setHeaderQuery(finalTerm);

    if (searchPlatform === 'proxy') {
      setProxyInitialUrl(undefined);
      setSubmittedProxyQuery(finalTerm);
      setActiveTab('proxy');
    } else if (searchPlatform === 'pixiv') {
      setSubmittedPixivQuery(finalTerm);
      setActiveTab('pixiv');
    } else if (searchPlatform === 'niconico') {
      setSubmittedNicoQuery(finalTerm);
      setActiveTab('niconico');
    } else if (searchPlatform === 'manga') {
      setSubmittedMangaQuery(finalTerm);
      setActiveTab('manga');
    } else {
      setSubmittedYtQuery(finalTerm);
      setActiveTab('explorer');
    }
  };

  const navigateTab = (tab: ActiveTab | PortalDestination) => {
    if (tab === 'explorer') setSubmittedYtQuery('');
    if (tab === 'pixiv') setSearchPlatform('pixiv');
    else if (tab === 'niconico') setSearchPlatform('niconico');
    else if (tab === 'manga') setSearchPlatform('manga');
    else if (tab === 'proxy') setSearchPlatform('proxy');
    else if (tab === 'explorer' || tab === 'trending' || tab === 'channel') {
      setSearchPlatform('youtube');
    }
    setActiveTab(tab);
    setMobileDrawerOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handlePortalQuickSearch = (platform: PortalSearchTarget, query: string) => {
    setSearchPlatform(platform);
    setHeaderQuery(query);
    if (platform === 'proxy') {
      setProxyInitialUrl(undefined);
      setSubmittedProxyQuery(query);
      setActiveTab('proxy');
    } else if (platform === 'pixiv') {
      setSubmittedPixivQuery(query);
      setActiveTab('pixiv');
    } else if (platform === 'niconico') {
      setSubmittedNicoQuery(query);
      setActiveTab('niconico');
    } else if (platform === 'manga') {
      setSubmittedMangaQuery(query);
      setActiveTab('manga');
    } else {
      setSubmittedYtQuery(query);
      setActiveTab('explorer');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSelectVideo = (videoId: string) => {
    setSelectedVideoId(videoId);
    setActiveTab('player');
    setMobileDrawerOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSelectChannel = (channelId: string) => {
    setSelectedChannelId(channelId);
    setActiveTab('channel');
    setMobileDrawerOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleInspectInApi = (endpoint: string) => {
    setConsoleEndpoint(endpoint);
    setActiveTab('console');
    setMobileDrawerOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenPixivIllust = (illustId: string) => {
    setSelectedPixivId(illustId);
    setSearchPlatform('pixiv');
    setActiveTab('pixiv');
    setMobileDrawerOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSelectNiconicoVideo = (contentId: string) => {
    setSelectedNicoId(contentId);
    setSearchPlatform('niconico');
    setActiveTab('niconico');
    setMobileDrawerOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenManga = (id: string, source: MangaSource) => {
    setSelectedMangaRef({ id, source });
    setSearchPlatform('manga');
    setActiveTab('manga');
    setMobileDrawerOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenProxyBookmark = (url: string) => {
    setProxyInitialUrl(url);
    setSearchPlatform('proxy');
    setActiveTab('proxy');
    setMobileDrawerOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const guidePrimary = [
    { id: 'portal' as const, label: 'ポータル', icon: LayoutGrid },
    { id: 'explorer' as const, label: 'YouTube 動画', icon: Home },
    { id: 'trending' as const, label: '急上昇', icon: Flame },
    { id: 'channel' as const, label: 'チャンネル', icon: Users },
    {
      id: 'favorites' as const,
      label: 'お気に入り',
      icon: Heart,
      badge: totalFavoritesCount > 0 ? totalFavoritesCount : undefined,
    },
  ];

  const guidePlatforms = [
    { id: 'pixiv' as const, label: 'Pixiv / R-18', icon: ImageIcon, accent: '#0096fa' },
    { id: 'niconico' as const, label: 'ニコニコ動画', icon: Tv, accent: undefined },
    { id: 'manga' as const, label: '漫画 / Raw (広告なし)', icon: BookOpen, accent: '#ff0033' },
    { id: 'proxy' as const, label: '全画面プロキシブラウザ', icon: Globe, accent: '#2563eb' },
  ];

  const guideSystem = [
    { id: 'nodes' as const, label: '外部サーバー生存確認', icon: Activity },
    { id: 'console' as const, label: 'API コンソール', icon: Code2 },
  ];

  const handleHamburgerToggle = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setMobileDrawerOpen((v) => !v);
    } else {
      setSidebarExpanded((s) => !s);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#ffffff] dark:bg-[#0f0f0f] text-[#0f0f0f] dark:text-[#f1f1f1] transition-colors duration-150">
      {/* Top Sticky Header (iPad + PC Touch Optimized) */}
      <header className="sticky top-0 z-40 h-14 sm:h-16 bg-[#ffffff]/95 dark:bg-[#0f0f0f]/95 backdrop-blur-sm border-b border-zinc-200/70 dark:border-[#272727] px-3 sm:px-5 flex items-center justify-between gap-2 sm:gap-3">
        {/* Left: Hamburger + 寿司tube Custom Brand Mark */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <button
            type="button"
            onClick={handleHamburgerToggle}
            aria-label="メニューを開く・閉じる"
            className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-[#f2f2f2] dark:hover:bg-[#272727] transition-colors"
          >
            <Menu className="h-5 w-5" />
          </button>

          <button
            type="button"
            onClick={() => navigateTab('portal')}
            title="ポータルへ戻る"
            className="flex items-center gap-2 whitespace-nowrap shrink-0 min-h-[44px]"
          >
            <svg viewBox="0 0 34 24" className="h-6 w-8.5 shrink-0" aria-hidden="true">
              <rect width="34" height="24" rx="7" fill="#ff0033" />
              {/* Stylized Sushi Topping + Rice + Play Triangle */}
              <rect x="6" y="13.5" width="14" height="5" rx="2.5" fill="#ffffff" />
              <rect x="5" y="9" width="16" height="5.5" rx="2.75" fill="#ff7849" />
              <polygon points="22.5,7.5 22.5,16.5 29.5,12" fill="#ffffff" />
            </svg>
            <span className="font-display text-lg sm:text-xl font-extrabold tracking-tight text-[#0f0f0f] dark:text-white">
              寿司<span className="text-[#ff0033]">tube</span>
            </span>
          </button>

          {activeTab !== 'portal' && (
            <button
              type="button"
              onClick={() => navigateTab('portal')}
              className="hidden sm:flex h-9 items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#222222] px-3 text-xs font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#323232] transition-colors whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>ポータル</span>
            </button>
          )}
        </div>

        {/* Center: Unified Multi-Platform Search Bar + Predictive Autocomplete */}
        <div className="relative flex flex-1 min-w-0 max-w-[640px] items-center">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleHeaderSearchSubmit();
            }}
            className="flex w-full min-w-0 items-center"
          >
            <select
              value={searchPlatform}
              onChange={(e) => {
                setSearchPlatform(e.target.value as SearchPlatform);
                setShowSuggestions(false);
              }}
              aria-label="検索対象プラットフォーム"
              className="hidden sm:block h-11 rounded-l-full border border-r-0 border-zinc-300 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#1f1f1f] pl-3.5 pr-2 text-xs font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] focus:outline-none shrink-0"
            >
              <option value="youtube">YouTube</option>
              <option value="proxy">Web (DDG)</option>
              <option value="pixiv">Pixiv</option>
              <option value="niconico">ニコニコ</option>
              <option value="manga">漫画</option>
            </select>

            <div className="relative flex flex-1 min-w-0 items-center">
              <input
                type="text"
                value={headerQuery}
                onChange={(e) => {
                  const val = e.target.value;
                  setHeaderQuery(val);
                  if (!isComposingRef.current) fetchSuggestions(val);
                }}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  fetchSuggestions(e.currentTarget.value);
                }}
                onKeyDown={(e) => {
                  if (isComposingRef.current || !showSuggestions || suggestions.length === 0) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveSuggestionIdx((p) => (p + 1) % suggestions.length);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveSuggestionIdx((p) => (p <= 0 ? suggestions.length - 1 : p - 1));
                  } else if (e.key === 'Escape') {
                    setShowSuggestions(false);
                  } else if (
                    e.key === 'Enter' &&
                    activeSuggestionIdx >= 0 &&
                    suggestions[activeSuggestionIdx]
                  ) {
                    e.preventDefault();
                    handleHeaderSearchSubmit(suggestions[activeSuggestionIdx]);
                  }
                }}
                onFocus={() => suggestions.length > 0 && setShowSuggestions(true)}
                onBlur={() => window.setTimeout(() => setShowSuggestions(false), 160)}
                placeholder={
                  searchPlatform === 'proxy'
                    ? 'DuckDuckGo 予測検索または URL...'
                    : searchPlatform === 'pixiv'
                      ? 'Pixivタグ・作品検索...'
                      : searchPlatform === 'niconico'
                        ? 'ニコニコ動画・sm番号...'
                        : searchPlatform === 'manga'
                          ? '漫画タイトル・漫画Raw検索...'
                          : 'YouTube動画を検索...'
                }
                className="h-11 w-full rounded-l-full sm:rounded-l-none border border-zinc-300 dark:border-[#303030] bg-white dark:bg-[#121212] pl-4 pr-9 text-sm text-[#0f0f0f] dark:text-[#f1f1f1] placeholder:text-[#606060] dark:placeholder:text-[#888888] focus:border-blue-500 focus:outline-none"
              />
              {headerQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setHeaderQuery('');
                    setSubmittedYtQuery('');
                    setSuggestions([]);
                  }}
                  aria-label="検索をクリア"
                  className="absolute right-2 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-full text-[#606060] hover:bg-[#f2f2f2] dark:text-[#aaaaaa] dark:hover:bg-[#272727]"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            <button
              type="submit"
              aria-label="検索"
              className="flex h-11 w-14 sm:w-16 items-center justify-center rounded-r-full border border-l-0 border-zinc-300 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#222222] hover:bg-[#f0f0f0] dark:hover:bg-[#303030] transition-colors shrink-0"
            >
              <Search className="h-4 w-4" />
            </button>
          </form>

          {showSuggestions && suggestions.length > 0 && (
            <div
              role="listbox"
              className="absolute left-0 right-0 top-12 z-50 rounded-xl border border-zinc-200 dark:border-[#303030] bg-white dark:bg-[#212121] py-2 shadow-xl"
            >
              {suggestions.map((s, idx) => (
                <button
                  key={`${s}-${idx}`}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleHeaderSearchSubmit(s);
                  }}
                  className={`flex min-h-[44px] w-full items-center gap-3 px-4 py-2 text-left text-sm ${
                    idx === activeSuggestionIdx
                      ? 'bg-[#f2f2f2] dark:bg-[#383838]'
                      : 'hover:bg-[#f2f2f2] dark:hover:bg-[#383838]'
                  }`}
                >
                  <Search className="h-3.5 w-3.5 text-[#606060] shrink-0" />
                  <span className="truncate">{s}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Right Actions: Favorites + Auto-Translate/Settings + Dark Mode */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => navigateTab('favorites')}
            title="お気に入り・ブックマーク"
            className={`relative flex h-11 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'favorites'
                ? 'bg-[#ff0033] text-white'
                : 'bg-[#f2f2f2] dark:bg-[#272727] hover:bg-[#e5e5e5] dark:hover:bg-[#3a3a3a]'
            }`}
          >
            <Heart className={`h-4 w-4 ${totalFavoritesCount > 0 ? 'fill-current' : ''}`} />
            <span className="hidden md:inline">お気に入り</span>
            {totalFavoritesCount > 0 && (
              <span className="font-mono text-[11px] tabular-nums">{totalFavoritesCount}</span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="自動翻訳・Pixiv・システム設定"
            className="flex h-11 items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-medium hover:bg-[#e5e5e5] dark:hover:bg-[#3a3a3a] whitespace-nowrap shrink-0"
          >
            {settings.autoTranslateEnabled ? (
              <Languages className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            ) : (
              <SlidersHorizontal className="h-4 w-4" />
            )}
            <span className="hidden lg:inline">
              {settings.autoTranslateEnabled
                ? `翻訳: ${settings.targetLang.toUpperCase()}`
                : '設定'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setDark((d) => !d)}
            aria-label={dark ? 'ライトモードへ切替' : 'ダークモードへ切替'}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] hover:bg-[#e5e5e5] dark:hover:bg-[#3a3a3a] shrink-0"
          >
            {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>
      </header>

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      {/* iPad & Mobile Slide-Over Navigation Drawer (< 1024px) */}
      {mobileDrawerOpen && (
        <div
          className="lg:hidden fixed inset-0 z-50 flex bg-black/50 backdrop-blur-xs"
          onClick={() => setMobileDrawerOpen(false)}
        >
          <aside
            onClick={(e) => e.stopPropagation()}
            className="flex h-full w-72 flex-col bg-white dark:bg-[#141414] border-r border-zinc-200 dark:border-[#2a2a2a] overflow-y-auto kuro-scroll p-4 gap-4 shadow-2xl"
          >
            <div className="flex items-center justify-between pb-2 border-b border-zinc-200 dark:border-[#2a2a2a]">
              <span className="font-display text-lg font-extrabold">
                寿司<span className="text-[#ff0033]">tube</span> メニュー
              </span>
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(false)}
                aria-label="閉じる"
                className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-[#f2f2f2] dark:hover:bg-[#272727]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex flex-col gap-1">
              {[...guidePrimary, ...guidePlatforms, ...guideSystem].map((item) => {
                const Icon = item.icon;
                const isActive =
                  activeTab === item.id || (activeTab === 'player' && item.id === 'explorer');
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigateTab(item.id)}
                    className={`flex min-h-[46px] items-center gap-3.5 rounded-xl px-3.5 text-sm font-medium transition-colors ${
                      isActive
                        ? 'bg-[#f2f2f2] dark:bg-[#272727] font-bold text-[#0f0f0f] dark:text-white'
                        : 'text-[#0f0f0f] dark:text-[#e5e5e5] hover:bg-[#f2f2f2]/70 dark:hover:bg-[#272727]/60'
                    }`}
                  >
                    <Icon className="h-5 w-5 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          </aside>
        </div>
      )}

      {/* Main Body: PC Collapsible Sidebar + Responsive Viewport */}
      <div className="flex flex-1 min-h-0">
        <aside
          aria-label="ガイドナビゲーション"
          className={`hidden lg:flex flex-col shrink-0 sticky top-16 h-[calc(100vh-4rem)] overflow-y-auto kuro-scroll border-r border-zinc-200/70 dark:border-[#272727] bg-[#ffffff] dark:bg-[#0f0f0f] transition-all duration-150 ${
            sidebarExpanded ? 'w-60 px-3 py-3' : 'w-[76px] px-1.5 py-3'
          }`}
        >
          {/* Section 1: Main */}
          <div className="flex flex-col gap-1 pb-3 border-b border-zinc-200/70 dark:border-[#272727]">
            {guidePrimary.map((item) => {
              const Icon = item.icon;
              const isActive =
                activeTab === item.id || (activeTab === 'player' && item.id === 'explorer');
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTab(item.id)}
                  className={`flex items-center rounded-xl transition-colors ${
                    sidebarExpanded
                      ? 'min-h-[44px] gap-4 px-3 text-sm'
                      : 'flex-col justify-center gap-1 py-2.5 px-1 text-[10px]'
                  } ${
                    isActive
                      ? 'bg-[#f2f2f2] dark:bg-[#272727] font-semibold text-[#0f0f0f] dark:text-white'
                      : 'text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#f2f2f2]/70 dark:hover:bg-[#272727]/60'
                  }`}
                >
                  <Icon className="h-5 w-5 shrink-0" />
                  <span className="truncate">{item.label}</span>
                  {sidebarExpanded && item.badge !== undefined && (
                    <span className="ml-auto rounded-full bg-[#ff0033] px-1.5 py-0.5 font-mono text-[10px] font-bold text-white tabular-nums">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Section 2: Platforms (Pixiv + Niconico + Manga + Proxy) */}
          <div className="flex flex-col gap-1 py-3 border-b border-zinc-200/70 dark:border-[#272727]">
            {sidebarExpanded && (
              <span className="px-3 pb-1 text-xs font-semibold text-[#606060] dark:text-[#aaaaaa]">
                プラットフォーム
              </span>
            )}
            {guidePlatforms.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTab(item.id)}
                  className={`flex items-center rounded-xl transition-colors ${
                    sidebarExpanded
                      ? 'min-h-[44px] gap-4 px-3 text-sm'
                      : 'flex-col justify-center gap-1 py-2.5 px-1 text-[10px]'
                  } ${
                    isActive
                      ? 'bg-[#f2f2f2] dark:bg-[#272727] font-semibold text-[#0f0f0f] dark:text-white'
                      : 'text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#f2f2f2]/70 dark:hover:bg-[#272727]/60'
                  }`}
                >
                  <Icon
                    className="h-5 w-5 shrink-0"
                    style={item.accent && isActive ? { color: item.accent } : undefined}
                  />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>

          {/* Section 3: Servers & API */}
          <div className="flex flex-col gap-1 pt-3">
            {sidebarExpanded && (
              <span className="px-3 pb-1 text-xs font-semibold text-[#606060] dark:text-[#aaaaaa]">
                サーバー &amp; API
              </span>
            )}
            {guideSystem.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTab(item.id)}
                  className={`flex items-center rounded-xl transition-colors ${
                    sidebarExpanded
                      ? 'min-h-[44px] gap-4 px-3 text-sm'
                      : 'flex-col justify-center gap-1 py-2.5 px-1 text-[10px]'
                  } ${
                    isActive
                      ? 'bg-[#f2f2f2] dark:bg-[#272727] font-semibold text-[#0f0f0f] dark:text-white'
                      : 'text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#f2f2f2]/70 dark:hover:bg-[#272727]/60'
                  }`}
                >
                  <Icon className="h-5 w-5 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </aside>

        {/* iPad & Mobile Touch Bottom Navigation Bar (< 1024px) */}
        <nav
          aria-label="タッチナビゲーション"
          className="lg:hidden fixed bottom-0 inset-x-0 z-40 h-16 border-t border-zinc-200 dark:border-[#272727] bg-white/95 dark:bg-[#0f0f0f]/95 backdrop-blur-sm grid grid-cols-5"
        >
          {(
            [
              { id: 'portal' as const, label: 'ポータル', icon: LayoutGrid },
              { id: 'explorer' as const, label: 'YouTube', icon: Home },
              { id: 'pixiv' as const, label: 'Pixiv', icon: ImageIcon },
              { id: 'niconico' as const, label: 'ニコニコ', icon: Tv },
              { id: 'proxy' as const, label: 'ブラウザ', icon: Globe },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const isActive =
              activeTab === item.id || (activeTab === 'player' && item.id === 'explorer');
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTab(item.id)}
                className={`flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${
                  isActive ? 'text-[#ff0033]' : 'text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                <Icon className="h-5 w-5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Main Responsive Content Viewport */}
        <main className="flex-1 min-w-0 px-3 sm:px-6 pt-3 pb-24 lg:pb-10 max-w-[1640px] mx-auto w-full">
          {activeTab === 'portal' && (
            <PortalHomeView
              onNavigate={navigateTab}
              onQuickSearch={handlePortalQuickSearch}
              onSelectYouTubeVideo={handleSelectVideo}
              onOpenPixivIllust={handleOpenPixivIllust}
              onSelectNiconicoVideo={handleSelectNiconicoVideo}
              onOpenManga={handleOpenManga}
              onOpenProxyUrl={handleOpenProxyBookmark}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          )}

          {(activeTab === 'explorer' || activeTab === 'trending') && (
            <ExplorerView
              externalSearchQuery={submittedYtQuery}
              initialCategory={activeTab === 'trending' ? 'Default' : undefined}
              onClearExternalSearch={() => {
                setSubmittedYtQuery('');
                setHeaderQuery('');
              }}
              onSelectVideo={handleSelectVideo}
              onSelectChannel={handleSelectChannel}
            />
          )}

          {activeTab === 'player' && (
            <PlayerView
              videoId={selectedVideoId}
              onSelectVideo={handleSelectVideo}
              onSelectChannel={handleSelectChannel}
              onInspectInApi={handleInspectInApi}
              onBackToExplorer={() => setActiveTab('explorer')}
            />
          )}

          {activeTab === 'channel' && (
            <ChannelView
              channelId={selectedChannelId}
              onSelectVideo={handleSelectVideo}
              onSelectChannel={handleSelectChannel}
              onInspectInApi={handleInspectInApi}
              onBack={() => setActiveTab('explorer')}
            />
          )}

          {activeTab === 'pixiv' && (
            <PixivView
              externalSearchQuery={submittedPixivQuery}
              initialIllustId={selectedPixivId}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          )}

          {activeTab === 'niconico' && (
            <NiconicoView
              externalSearchQuery={submittedNicoQuery}
              initialContentId={selectedNicoId}
            />
          )}

          {activeTab === 'manga' && (
            <MangaView
              externalSearchQuery={submittedMangaQuery}
              initialMangaRef={selectedMangaRef}
            />
          )}

          {activeTab === 'proxy' && (
            <ProxyView
              externalQuery={submittedProxyQuery}
              initialUrl={proxyInitialUrl}
            />
          )}

          {activeTab === 'favorites' && (
            <FavoritesView
              onSelectYouTubeVideo={handleSelectVideo}
              onSelectChannel={handleSelectChannel}
              onOpenPixivIllust={handleOpenPixivIllust}
              onSelectNiconicoVideo={handleSelectNiconicoVideo}
              onOpenManga={handleOpenManga}
              onOpenProxyUrl={handleOpenProxyBookmark}
            />
          )}

          {activeTab === 'nodes' && <NodesView />}

          {activeTab === 'console' && <ApiConsoleView initialEndpoint={consoleEndpoint} />}
        </main>
      </div>
    </div>
  );
}
