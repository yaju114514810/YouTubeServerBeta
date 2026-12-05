import { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Activity,
  ArrowLeft,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FastForward,
  GraduationCap,
  Heart,
  KeyRound,
  Languages,
  Maximize2,
  MessageSquare,
  Minimize2,
  RefreshCw,
  Rewind,
  Server,
  Settings2,
  SkipForward,
  ThumbsUp,
} from 'lucide-react';
import type {
  AdaptiveFormat,
  CommentRepliesResponse,
  CommentReplyItem,
  CommentsResponse,
  EduEmbedConfig,
  LiveServersResponse,
  OptimizationMode,
  RecommendedVideo,
  SearchVideoItem,
  StreamConfigStatus,
  VideoResponse,
  YouTubeAuthStatus,
} from '../types/invidious';
import {
  extractVideoId,
  fetchVideoCached,
  formatCompactNumber,
  formatDuration,
  prefetchVideo,
  preloadNextVideos,
  probeApi,
  toProxyImageUrl,
  updateClientVideoCache,
} from '../lib/api';
import { useAppSettings } from '../lib/appSettings';
import { formatSafeDate } from '../lib/dateFormat';
import {
  chooseBestEngineForProfile,
  detectDeviceEnvironment,
  pickOptimalProgressiveTrack,
  pickOptimalVideoTrack,
} from '../lib/environmentOptimizer';
import {
  toggleFavoriteChannel,
  toggleFavoriteYouTubeVideo,
  useFavorites,
} from '../lib/favorites';
import {
  recoverPlaybackFromExternalNodes,
  triggerDirectDownload,
} from '../lib/streamResolver';
import { translateTexts } from '../lib/translator';
import { rankRelatedVideos, recordWatch } from '../lib/watchHistory';

interface PlayerViewProps {
  videoId: string;
  onSelectVideo: (videoId: string) => void;
  onSelectChannel: (channelId: string) => void;
  onInspectInApi: (endpoint: string) => void;
  onBackToExplorer: () => void;
}

type StreamEngineMode =
  | 'googlevideo'
  | 'mux'
  | 'hls'
  | 'progressive'
  | 'sync'
  | 'relay'
  | 'edu-classroom'
  | 'edu-kahoot'
  | 'edu-workspace';

const OPTIMIZATION_PROFILES: { id: OptimizationMode; label: string }[] = [
  { id: 'auto', label: '自動最適化' },
  { id: 'fast', label: '高速型 (1-5号機)' },
  { id: 'hq', label: '高画質型 (11-15号機)' },
  { id: 'stable', label: '安定型 (6-10号機)' },
  { id: 'edu', label: 'Edu再生' },
];

const MANUAL_QUALITY_OPTIONS: { value: 'auto' | number; label: string }[] = [
  { value: 'auto', label: '画質: 自動' },
  { value: 2160, label: '画質: 4K (2160p)' },
  { value: 1440, label: '画質: QHD (1440p)' },
  { value: 1080, label: '画質: FHD (1080p)' },
  { value: 720, label: '画質: HD (720p)' },
  { value: 480, label: '画質: SD (480p)' },
  { value: 360, label: '画質: 軽量 (360p)' },
];

export function PlayerView({
  videoId,
  onSelectVideo,
  onSelectChannel,
  onInspectInApi,
  onBackToExplorer,
}: PlayerViewProps) {
  const [inputId, setInputId] = useState(videoId);
  const [video, setVideo] = useState<VideoResponse | null>(null);
  const [eduConfig, setEduConfig] = useState<EduEmbedConfig | null>(null);
  const [comments, setComments] = useState<CommentsResponse | null>(null);
  const [fallbackRelated, setFallbackRelated] = useState<RecommendedVideo[]>([]);
  const [loading, setLoading] = useState(true);
  const [resolvingBrowser, setResolvingBrowser] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [autoFallbackNote, setAutoFallbackNote] = useState<string | null>(null);
  const [showDesc, setShowDesc] = useState(false);
  const [theaterMode, setTheaterMode] = useState(false);

  const favorites = useFavorites();
  const [settings, updateSettings] = useAppSettings();
  const envProfile = useMemo(() => detectDeviceEnvironment(), []);
  const [optMode, setOptMode] = useState<OptimizationMode>('auto');
  const [manualQuality, setManualQuality] = useState<'auto' | number>('auto');
  const [selectedServerNum, setSelectedServerNum] = useState<'auto' | number>('auto');
  const [engineMode, setEngineMode] = useState<StreamEngineMode>('googlevideo');
  const [selectedVideoItag, setSelectedVideoItag] = useState<string>('');
  const [selectedAudioItag, setSelectedAudioItag] = useState<string>('');
  const [selectedRelayUrl, setSelectedRelayUrl] = useState<string>('');
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [autoPlayNext, setAutoPlayNext] = useState<boolean>(true);
  const [browserResolvedMode, setBrowserResolvedMode] = useState(false);
  const [muxSeekOffsetSec, setMuxSeekOffsetSec] = useState(0);
  const [hlsFallbackToGen, setHlsFallbackToGen] = useState(false);
  const [showDownloadMenu, setShowDownloadMenu] = useState(false);
  const [copiedEduUrl, setCopiedEduUrl] = useState(false);
  const [copiedShareUrl, setCopiedShareUrl] = useState(false);
  const [skipFeedback, setSkipFeedback] = useState<string | null>(null);

  // Auto-translation & comment replies state
  const [showOriginalText, setShowOriginalText] = useState(false);
  const [translatedTitle, setTranslatedTitle] = useState<string | null>(null);
  const [translatedDesc, setTranslatedDesc] = useState<string | null>(null);
  const [translatedComments, setTranslatedComments] = useState<Record<string, string>>({});
  const [translatedRecTitles, setTranslatedRecTitles] = useState<Record<string, string>>({});
  const [expandedReplies, setExpandedReplies] = useState<Record<string, boolean>>({});
  const [repliesByCommentId, setRepliesByCommentId] = useState<Record<string, CommentReplyItem[]>>({});
  const [loadingReplies, setLoadingReplies] = useState<Record<string, boolean>>({});
  const [translatedReplies, setTranslatedReplies] = useState<Record<string, string>>({});
  const [brokenAvatars, setBrokenAvatars] = useState<Record<string, boolean>>({});

  // Live servers & external auto-recovery
  const [liveSummary, setLiveSummary] = useState<LiveServersResponse['summary'] | null>(null);
  const [checkingLive, setCheckingLive] = useState(false);
  const [recoveringExternal, setRecoveringExternal] = useState(false);

  // Config drawer
  const [showConfig, setShowConfig] = useState(false);
  const [streamCfg, setStreamCfg] = useState<StreamConfigStatus | null>(null);
  const [cookieInput, setCookieInput] = useState('');
  const [upstreamInput, setUpstreamInput] = useState('');
  const [proxyInput, setProxyInput] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);

  // YouTube TV Device Auth
  const [authState, setAuthState] = useState<YouTubeAuthStatus>({ status: 'idle' });
  const [startingAuth, setStartingAuth] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const eduIframeRef = useRef<HTMLIFrameElement | null>(null);
  const eduCurrentTimeRef = useRef<number>(0);
  const hlsRef = useRef<Hls | null>(null);
  const triedModesRef = useRef<Set<StreamEngineMode>>(new Set());
  const silentRefreshedRef = useRef(false);
  const externalRecoveryTriedRef = useRef(false);
  const resumeTimeRef = useRef<number>(0);
  const stallTimerRef = useRef<number | null>(null);
  const skipBadgeTimerRef = useRef<number | null>(null);

  const checkLiveServers = async (refresh = false) => {
    setCheckingLive(true);
    try {
      const qs = new URLSearchParams({ limit: '320' });
      if (refresh) qs.set('refresh', 'true');
      if (settings.customInvidiousUrl) qs.set('customInvidious', settings.customInvidiousUrl);
      if (settings.customZernioUrl) qs.set('customZernio', settings.customZernioUrl);
      const res = await probeApi<LiveServersResponse>(`/api/kuro/live-servers?${qs.toString()}`);
      setLiveSummary(res.data.summary);
    } catch {
      // non-fatal
    } finally {
      setCheckingLive(false);
    }
  };

  const loadConfig = async () => {
    try {
      const [cfgRes, authRes] = await Promise.all([
        probeApi<StreamConfigStatus>('/api/v1/config/stream'),
        probeApi<YouTubeAuthStatus>('/api/v1/auth/youtube/status'),
      ]);
      setStreamCfg(cfgRes.data);
      setUpstreamInput(cfgRes.data.customUpstreamUrl || '');
      setProxyInput(cfgRes.data.outboundProxyUrl || '');
      setAuthState(authRes.data);
      return cfgRes.data;
    } catch {
      return null;
    }
  };

  const videoTracks = useMemo<AdaptiveFormat[]>(() => {
    if (!video) return [];
    return video.adaptiveFormats
      .filter((f) => f.type.startsWith('video/'))
      .sort((a, b) => {
        const resA = parseInt(a.qualityLabel || '0', 10) || 0;
        const resB = parseInt(b.qualityLabel || '0', 10) || 0;
        if (resB !== resA) return resB - resA;
        return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
      });
  }, [video]);

  const audioTracks = useMemo<AdaptiveFormat[]>(() => {
    if (!video) return [];
    return video.adaptiveFormats
      .filter((f) => f.type.startsWith('audio/'))
      .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
  }, [video]);

  const rankedRecommendations = useMemo(() => {
    const raw =
      video?.recommendedVideos && video.recommendedVideos.length > 0
        ? video.recommendedVideos
        : fallbackRelated;
    if (!raw || raw.length === 0) return [];
    return rankRelatedVideos(raw, video?.videoId || videoId);
  }, [video, fallbackRelated, videoId]);

  const applyResolvedTracks = (
    data: VideoResponse,
    fromBrowser = false,
    cfg?: StreamConfigStatus | null,
    targetProfile: OptimizationMode = optMode,
    targetQuality: 'auto' | number = manualQuality,
  ) => {
    setBrowserResolvedMode(fromBrowser);
    triedModesRef.current = new Set();

    const vTracks = data.adaptiveFormats
      .filter((f) => f.type.startsWith('video/'))
      .sort((a, b) => {
        const rA = parseInt(a.qualityLabel || '0', 10) || 0;
        const rB = parseInt(b.qualityLabel || '0', 10) || 0;
        if (rB !== rA) return rB - rA;
        return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
      });
    const aTracks = data.adaptiveFormats
      .filter((f) => f.type.startsWith('audio/'))
      .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

    const optVideo = pickOptimalVideoTrack(vTracks, envProfile, targetProfile, targetQuality);
    const optProg = pickOptimalProgressiveTrack(data.formatStreams, envProfile, targetProfile, targetQuality);
    const ffmpegReady = cfg ? cfg.ffmpegAvailable : (streamCfg?.ffmpegAvailable ?? true);

    const chosen = chooseBestEngineForProfile(
      data,
      targetProfile,
      fromBrowser,
      ffmpegReady,
      targetQuality,
    );

    if (chosen === 'googlevideo' || chosen === 'progressive') {
      if (optProg) setSelectedVideoItag(optProg.itag);
      else if (optVideo) setSelectedVideoItag(optVideo.itag);
    } else if (optVideo) {
      setSelectedVideoItag(optVideo.itag);
    } else if (optProg) {
      setSelectedVideoItag(optProg.itag);
    }

    if (aTracks[0]) setSelectedAudioItag(aTracks[0].itag);
    if (data.clientRelayStreams?.[0]) setSelectedRelayUrl(data.clientRelayStreams[0].url);

    triedModesRef.current.add(chosen);
    setEngineMode(chosen);
  };

  const loadVideo = async (id: string, refresh = false, preserveSilentFlag = false) => {
    setLoading(true);
    setError(null);
    setStreamError(null);
    setAutoFallbackNote(null);
    setShowDownloadMenu(false);
    setBrowserResolvedMode(false);
    setMuxSeekOffsetSec(0);
    setHlsFallbackToGen(false);
    setFallbackRelated([]);
    setTranslatedTitle(null);
    setTranslatedDesc(null);
    setTranslatedComments({});
    setTranslatedRecTitles({});
    setExpandedReplies({});
    setRepliesByCommentId({});
    setTranslatedReplies({});
    setBrokenAvatars({});
    resumeTimeRef.current = 0;
    setInputId(id);
    if (!preserveSilentFlag) {
      silentRefreshedRef.current = false;
      externalRecoveryTriedRef.current = false;
    }

    try {
      const [vidRes, commRes, eduRes, latestCfg] = await Promise.allSettled([
        fetchVideoCached(id, refresh),
        probeApi<CommentsResponse>(`/api/v1/comments/${encodeURIComponent(id)}`),
        probeApi<EduEmbedConfig>(`/api/kuro/edu-embed/${encodeURIComponent(id)}`),
        streamCfg ? Promise.resolve(streamCfg) : loadConfig(),
      ]);

      if (vidRes.status === 'rejected') {
        throw vidRes.reason;
      }

      const resolvedCfg = latestCfg.status === 'fulfilled' ? latestCfg.value : streamCfg;
      let data = vidRes.value.data;

      if (eduRes.status === 'fulfilled') {
        setEduConfig(eduRes.value.data);
      } else if (data.eduEmbed) {
        setEduConfig(data.eduEmbed);
      } else {
        const baseEdu = `https://www.youtubeeducation.com/embed/${encodeURIComponent(id)}`;
        setEduConfig({
          videoId: id,
          title: data.title,
          author: data.author,
          classroomUrl: `${baseEdu}?rel=0&playsinline=1&iv_load_policy=3&modestbranding=1&hl=${encodeURIComponent(settings.targetLang)}`,
          kahootUrl: `${baseEdu}?autoplay=1&controls=1&rel=0&playsinline=1&iv_load_policy=3&fs=1&hl=${encodeURIComponent(settings.targetLang)}`,
          nocookieUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1&controls=1&rel=0&playsinline=1&iv_load_policy=3&fs=1&hl=${encodeURIComponent(settings.targetLang)}`,
          educationUrl: `${baseEdu}?rel=0&playsinline=1&iv_load_policy=3&hl=${encodeURIComponent(settings.targetLang)}`,
          embeddable: true,
          providerNote: '正規 YouTube Education (youtubeeducation.com) 埋め込み再生',
        });
      }

      setVideo(data);
      applyResolvedTracks(data, false, resolvedCfg, optMode, manualQuality);

      if (commRes.status === 'fulfilled') {
        setComments(commRes.value.data);
      } else {
        setComments(null);
      }

      if (!data.recommendedVideos || data.recommendedVideos.length === 0) {
        probeApi<SearchVideoItem[]>('/api/v1/trending?type=4K&region=JP')
          .then((tr) => {
            const mapped: RecommendedVideo[] = (tr.data || [])
              .filter((x) => x.videoId !== id)
              .slice(0, 16)
              .map((x) => ({
                videoId: x.videoId,
                title: x.title,
                videoThumbnails: x.videoThumbnails,
                author: x.author,
                authorId: x.authorId,
                lengthSeconds: x.lengthSeconds,
                viewCountText: x.viewCountText,
                viewCount: x.viewCount,
              }));
            if (mapped.length > 0) setFallbackRelated(mapped);
          })
          .catch(() => {});
      }

      recordWatch({
        videoId: data.videoId || id,
        title: data.title,
        author: data.author,
        authorId: data.authorId,
        keywords: data.keywords,
        description: data.description,
      });

      if (!data.directStreamAvailable && optMode !== 'edu') {
        setResolvingBrowser(true);
        const { resolved: recovered } = await recoverPlaybackFromExternalNodes(
          id,
          settings.customInvidiousUrl || resolvedCfg?.customUpstreamUrl || undefined,
          settings.customZernioUrl || undefined,
        );
        setResolvingBrowser(false);
        if (
          recovered &&
          (recovered.adaptiveFormats.length > 0 ||
            recovered.formatStreams.length > 0 ||
            recovered.hlsManifestUrl)
        ) {
          externalRecoveryTriedRef.current = true;
          data = {
            ...data,
            adaptiveFormats: recovered.adaptiveFormats,
            formatStreams: recovered.formatStreams,
            hlsManifestUrl: recovered.hlsManifestUrl || data.hlsManifestUrl,
            hlsProxyUrl: recovered.hlsProxyUrl || data.hlsProxyUrl,
            directStreamAvailable: true,
            streamErrorReason: undefined,
            upstreamSource: recovered.sourceHost,
          };
          setVideo(data);
          updateClientVideoCache(id, data, recovered.sourceHost);
          setAutoFallbackNote(
            `外部サーバー自動復旧 (${recovered.category?.toUpperCase() || 'EXTERNAL'}): 生存中の ${recovered.sourceHost} へ自動切替`,
          );
          applyResolvedTracks(data, true, resolvedCfg, optMode, manualQuality);
        } else {
          setAutoFallbackNote(
            '生ストリームが制限されている環境のため、正規 Edu再生 (youtubeeducation.com) へ自動フォールバックしました',
          );
          setEngineMode('edu-classroom');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '動画データの取得に失敗しました');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadConfig();
    checkLiveServers(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadVideo(videoId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId]);

  // Auto-translate video title, description, comments, and related titles
  useEffect(() => {
    if (!settings.autoTranslateEnabled || !video) {
      setTranslatedTitle(null);
      setTranslatedDesc(null);
      setTranslatedRecTitles({});
      return;
    }
    let cancelled = false;

    const batch: string[] = [];
    const titleIdx = settings.translateTitles && video.title ? batch.push(video.title) - 1 : -1;
    const descIdx =
      settings.translateDescriptions && video.description
        ? batch.push(video.description.slice(0, 1800)) - 1
        : -1;

    if (batch.length > 0) {
      translateTexts(batch, settings.targetLang).then((out) => {
        if (cancelled) return;
        setTranslatedTitle(titleIdx >= 0 && out[titleIdx] !== video.title ? out[titleIdx] : null);
        setTranslatedDesc(
          descIdx >= 0 && out[descIdx] !== video.description.slice(0, 1800) ? out[descIdx] : null,
        );
      });
    } else {
      setTranslatedTitle(null);
      setTranslatedDesc(null);
    }

    if (settings.translateTitles && rankedRecommendations.length > 0) {
      const topRecs = rankedRecommendations.slice(0, 16);
      translateTexts(
        topRecs.map((r) => r.title),
        settings.targetLang,
      ).then((out) => {
        if (cancelled) return;
        const map: Record<string, string> = {};
        topRecs.forEach((r, idx) => {
          if (out[idx] && out[idx] !== r.title) map[r.videoId] = out[idx];
        });
        setTranslatedRecTitles(map);
      });
    } else {
      setTranslatedRecTitles({});
    }

    return () => {
      cancelled = true;
    };
  }, [
    video,
    rankedRecommendations,
    settings.autoTranslateEnabled,
    settings.translateTitles,
    settings.translateDescriptions,
    settings.targetLang,
  ]);

  useEffect(() => {
    if (!settings.autoTranslateEnabled || !settings.translateComments || !comments?.comments?.length) {
      setTranslatedComments({});
      return;
    }
    let cancelled = false;
    const slice = comments.comments.slice(0, 30);
    translateTexts(
      slice.map((c) => c.content),
      settings.targetLang,
    ).then((out) => {
      if (cancelled) return;
      const map: Record<string, string> = {};
      slice.forEach((c, idx) => {
        if (out[idx] && out[idx] !== c.content) map[c.commentId] = out[idx];
      });
      setTranslatedComments(map);
    });
    return () => {
      cancelled = true;
    };
  }, [comments, settings.autoTranslateEnabled, settings.translateComments, settings.targetLang]);

  const handleToggleReplies = async (commentId: string, continuation?: string) => {
    const nextOpen = !expandedReplies[commentId];
    setExpandedReplies((prev) => ({ ...prev, [commentId]: nextOpen }));
    if (!nextOpen || repliesByCommentId[commentId] || !continuation) return;

    setLoadingReplies((prev) => ({ ...prev, [commentId]: true }));
    try {
      const res = await probeApi<CommentRepliesResponse>(
        `/api/v1/comments/${encodeURIComponent(video?.videoId || videoId)}/replies?continuation=${encodeURIComponent(continuation)}`,
      );
      const list = res.data.replies || [];
      setRepliesByCommentId((prev) => ({ ...prev, [commentId]: list }));
      if (settings.autoTranslateEnabled && settings.translateComments && list.length > 0) {
        const out = await translateTexts(
          list.map((r) => r.content),
          settings.targetLang,
        );
        const trMap: Record<string, string> = {};
        list.forEach((r, idx) => {
          if (out[idx] && out[idx] !== r.content) trMap[r.commentId] = out[idx];
        });
        setTranslatedReplies((prev) => ({ ...prev, ...trMap }));
      }
    } catch {
      setRepliesByCommentId((prev) => ({ ...prev, [commentId]: [] }));
    } finally {
      setLoadingReplies((prev) => ({ ...prev, [commentId]: false }));
    }
  };

  useEffect(() => {
    if (!loading && rankedRecommendations.length > 0) {
      const nextIds = rankedRecommendations.slice(0, 3).map((r) => r.videoId);
      preloadNextVideos(nextIds);
      fetch('/api/kuro/prefetch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: nextIds.slice(0, 2) }),
      }).catch(() => {});
    }
  }, [loading, rankedRecommendations]);

  useEffect(() => {
    if (authState.status !== 'pending') return;
    const timer = window.setInterval(async () => {
      try {
        const res = await probeApi<YouTubeAuthStatus>('/api/v1/auth/youtube/status');
        setAuthState(res.data);
        if (res.data.status === 'authorized') {
          window.clearInterval(timer);
          await loadConfig();
          await loadVideo(videoId, true);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 2500);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authState.status, videoId]);

  const handleSelectClusterServer = (val: string) => {
    if (videoRef.current && videoRef.current.currentTime > 0) {
      resumeTimeRef.current = videoRef.current.currentTime + (engineMode === 'mux' ? muxSeekOffsetSec : 0);
    }
    if (val === 'auto') {
      setSelectedServerNum('auto');
      if (video) applyResolvedTracks(video, browserResolvedMode, streamCfg, optMode, manualQuality);
      return;
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n < 1 || n > 15) return;
    setSelectedServerNum(n);
    if (n <= 5) {
      setOptMode('fast');
      setEngineMode('googlevideo');
    } else if (n <= 10) {
      setOptMode('stable');
      setEngineMode('progressive');
    } else if (n === 12 || n === 14) {
      setOptMode('hq');
      setHlsFallbackToGen(false);
      setEngineMode('hls');
    } else {
      setOptMode('hq');
      setMuxSeekOffsetSec(Math.floor(resumeTimeRef.current));
      setEngineMode('mux');
    }
  };

  const handleProfileChange = (nextMode: OptimizationMode) => {
    if (videoRef.current && videoRef.current.currentTime > 0) {
      resumeTimeRef.current = videoRef.current.currentTime + (engineMode === 'mux' ? muxSeekOffsetSec : 0);
    }
    setSelectedServerNum('auto');
    setOptMode(nextMode);
    if (video) {
      applyResolvedTracks(video, browserResolvedMode, streamCfg, nextMode, manualQuality);
    } else if (nextMode === 'edu') {
      setEngineMode('edu-classroom');
    }
  };

  const handleManualQualityChange = (rawVal: string) => {
    const nextQ: 'auto' | number = rawVal === 'auto' ? 'auto' : Number(rawVal);
    if (videoRef.current && videoRef.current.currentTime > 0) {
      resumeTimeRef.current = videoRef.current.currentTime + (engineMode === 'mux' ? muxSeekOffsetSec : 0);
    }
    setManualQuality(nextQ);

    if (!video) return;

    if (engineMode === 'hls' && hlsRef.current && hlsRef.current.levels.length > 0) {
      if (nextQ === 'auto') {
        hlsRef.current.currentLevel = -1;
      } else {
        let bestIdx = 0;
        let bestDiff = Infinity;
        hlsRef.current.levels.forEach((lvl, idx) => {
          const diff = Math.abs((lvl.height || 0) - nextQ);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestIdx = idx;
          }
        });
        hlsRef.current.currentLevel = bestIdx;
      }
      return;
    }

    const optV = pickOptimalVideoTrack(videoTracks, envProfile, optMode, nextQ);
    const optP = pickOptimalProgressiveTrack(video.formatStreams, envProfile, optMode, nextQ);

    if (
      typeof nextQ === 'number' &&
      nextQ >= 1080 &&
      (engineMode === 'googlevideo' || engineMode === 'progressive') &&
      videoTracks.length > 0 &&
      audioTracks.length > 0
    ) {
      if (optV) setSelectedVideoItag(optV.itag);
      setSelectedAudioItag(audioTracks[0].itag);
      setMuxSeekOffsetSec(Math.floor(resumeTimeRef.current));
      setEngineMode(streamCfg?.ffmpegAvailable !== false ? 'mux' : 'sync');
      return;
    }

    if (engineMode === 'googlevideo' || engineMode === 'progressive') {
      if (optP) setSelectedVideoItag(optP.itag);
    } else if (optV) {
      setSelectedVideoItag(optV.itag);
    }
  };

  const activeVideoSrc = useMemo(() => {
    if (!video) return '';
    // Route directly through chosen cluster server 1..15 when explicitly picked
    if (typeof selectedServerNum === 'number') {
      if (selectedServerNum === 12 || selectedServerNum === 14) {
        return `/api/server/${selectedServerNum}/hls/${encodeURIComponent(video.videoId)}/index.m3u8`;
      }
      const tParam =
        (selectedServerNum === 11 || selectedServerNum === 13 || selectedServerNum === 15) &&
        muxSeekOffsetSec > 0
          ? `?t=${muxSeekOffsetSec}`
          : '';
      return `/api/server/${selectedServerNum}/stream/${encodeURIComponent(video.videoId)}${tParam}`;
    }

    if (engineMode === 'googlevideo') {
      const targetProg =
        video.formatStreams.find((f) => f.itag === selectedVideoItag) || video.formatStreams[0];
      if (targetProg || video.adaptiveFormats.length > 0) {
        const chosenItag = targetProg?.itag || selectedVideoItag || '18';
        const srcParam = targetProg?.url ? `&src=${encodeURIComponent(targetProg.url)}` : '';
        return `/api/v1/stream/googlevideo/${encodeURIComponent(video.videoId)}?itag=${encodeURIComponent(chosenItag)}&profile=${optMode === 'stable' ? 'stable' : 'fast'}${srcParam}`;
      }
      return '';
    }
    if (engineMode === 'mux' && selectedVideoItag && selectedAudioItag) {
      const tParam = muxSeekOffsetSec > 0 ? `&t=${muxSeekOffsetSec}` : '';
      return `/api/v1/stream/mux?id=${encodeURIComponent(video.videoId)}&v=${encodeURIComponent(selectedVideoItag)}&a=${encodeURIComponent(selectedAudioItag)}${tParam}`;
    }
    if (engineMode === 'hls') {
      if (hlsFallbackToGen && (video.adaptiveFormats.length > 0 || video.formatStreams.length > 0)) {
        return `/api/v1/stream/hls-gen/${encodeURIComponent(video.videoId)}/index.m3u8`;
      }
      if (video.hlsProxyUrl) {
        return video.hlsProxyUrl;
      }
      if (video.adaptiveFormats.length > 0 || video.formatStreams.length > 0) {
        return `/api/v1/stream/hls-gen/${encodeURIComponent(video.videoId)}/index.m3u8`;
      }
      return '';
    }
    if (engineMode === 'progressive') {
      const targetProg =
        video.formatStreams.find((f) => f.itag === selectedVideoItag) || video.formatStreams[0];
      if (!targetProg) return '';
      const srcParam =
        targetProg.url && targetProg.url.startsWith('http')
          ? `&src=${encodeURIComponent(targetProg.url)}`
          : '';
      return `/api/v1/stream/googlevideo/${encodeURIComponent(video.videoId)}?itag=${encodeURIComponent(targetProg.itag)}&profile=${optMode === 'stable' ? 'stable' : 'fast'}${srcParam}`;
    }
    if (engineMode === 'sync' && selectedVideoItag) {
      const track = video.adaptiveFormats.find((f) => f.itag === selectedVideoItag);
      const srcParam =
        track?.url && track.url.startsWith('http')
          ? `&src=${encodeURIComponent(track.url)}`
          : '';
      return `/latest_version?id=${encodeURIComponent(video.videoId)}&itag=${encodeURIComponent(selectedVideoItag)}${srcParam}`;
    }
    if (engineMode === 'relay' && selectedRelayUrl) {
      return selectedRelayUrl.startsWith('/')
        ? selectedRelayUrl
        : `/latest_version?id=${encodeURIComponent(video.videoId)}&itag=18&src=${encodeURIComponent(selectedRelayUrl)}`;
    }
    return '';
  }, [
    video,
    selectedServerNum,
    engineMode,
    selectedVideoItag,
    selectedAudioItag,
    selectedRelayUrl,
    optMode,
    muxSeekOffsetSec,
    hlsFallbackToGen,
  ]);

  const activeAudioSrc = useMemo(() => {
    if (typeof selectedServerNum === 'number') return '';
    if (!video || engineMode !== 'sync' || !selectedAudioItag) return '';
    const track = video.adaptiveFormats.find((f) => f.itag === selectedAudioItag);
    const srcParam =
      track?.url && track.url.startsWith('http')
        ? `&src=${encodeURIComponent(track.url)}`
        : '';
    return `/latest_version?id=${encodeURIComponent(video.videoId)}&itag=${encodeURIComponent(selectedAudioItag)}${srcParam}`;
  }, [selectedServerNum, video, engineMode, selectedAudioItag]);

  const runExternalAutoRecovery = async (): Promise<boolean> => {
    if (!video || recoveringExternal) return false;
    setRecoveringExternal(true);
    setAutoFallbackNote(
      '再生エラー自動復旧を実行中: 外部の生存 Invidious / Zernio / Piped サーバー (300+) を探索しています...',
    );
    try {
      const { resolved } = await recoverPlaybackFromExternalNodes(
        video.videoId,
        settings.customInvidiousUrl || streamCfg?.customUpstreamUrl || undefined,
        settings.customZernioUrl || undefined,
      );
      if (
        resolved &&
        (resolved.adaptiveFormats.length > 0 ||
          resolved.formatStreams.length > 0 ||
          resolved.hlsManifestUrl)
      ) {
        const updatedVideo: VideoResponse = {
          ...video,
          adaptiveFormats: resolved.adaptiveFormats.length ? resolved.adaptiveFormats : video.adaptiveFormats,
          formatStreams: resolved.formatStreams.length ? resolved.formatStreams : video.formatStreams,
          hlsManifestUrl: resolved.hlsManifestUrl || video.hlsManifestUrl,
          hlsProxyUrl: resolved.hlsProxyUrl || video.hlsProxyUrl,
          directStreamAvailable: true,
          streamErrorReason: undefined,
          upstreamSource: resolved.sourceHost,
        };
        setVideo(updatedVideo);
        updateClientVideoCache(video.videoId, updatedVideo, resolved.sourceHost);
        setAutoFallbackNote(
          `再生エラー自動復旧成功: ${resolved.sourceHost} へ自動接続しました`,
        );
        applyResolvedTracks(updatedVideo, true, streamCfg, optMode, manualQuality);
        setStreamError(null);
        return true;
      }
      return false;
    } finally {
      setRecoveringExternal(false);
    }
  };

  const handleStreamError = () => {
    if (!video) return;

    if (videoRef.current && videoRef.current.currentTime > 0) {
      resumeTimeRef.current = videoRef.current.currentTime + (engineMode === 'mux' ? muxSeekOffsetSec : 0);
    }

    if (typeof selectedServerNum === 'number') {
      const failedNum = selectedServerNum;
      setSelectedServerNum('auto');
      setAutoFallbackNote(
        `サーバー ${failedNum}号機から自動フォールバック (15サーバー監視) へ切り替えました`,
      );
      return;
    }

    const candidates: { mode: StreamEngineMode; label: string }[] = [];
    if (video.formatStreams.length > 0 || video.adaptiveFormats.length > 0) {
      candidates.push({ mode: 'googlevideo', label: 'Googlevideo MP4 (IP偽装)' });
    }
    if (video.formatStreams.length > 0) {
      candidates.push({ mode: 'progressive', label: '標準 MP4' });
    }
    if (video.hlsProxyUrl || video.adaptiveFormats.length > 0 || video.formatStreams.length > 0) {
      candidates.push({ mode: 'hls', label: 'HLS (.m3u8)' });
    }
    if (videoTracks.length > 0 && audioTracks.length > 0) {
      candidates.push({ mode: 'sync', label: '4K 同期ストリーム' });
    }
    if (streamCfg?.ffmpegAvailable && videoTracks.length > 0 && audioTracks.length > 0) {
      candidates.push({ mode: 'mux', label: 'FFmpeg MP4結合' });
    }
    if (video.clientRelayStreams && video.clientRelayStreams.length > 0) {
      candidates.push({ mode: 'relay', label: '外部リレー直結' });
    }

    const next = candidates.find((c) => !triedModesRef.current.has(c.mode));
    if (next) {
      triedModesRef.current.add(next.mode);
      if ((next.mode === 'progressive' || next.mode === 'googlevideo') && video.formatStreams[0]) {
        const optProg = pickOptimalProgressiveTrack(video.formatStreams, envProfile, optMode, manualQuality);
        if (optProg) setSelectedVideoItag(optProg.itag);
      } else if ((next.mode === 'mux' || next.mode === 'sync') && videoTracks[0] && audioTracks[0]) {
        const optV = pickOptimalVideoTrack(videoTracks, envProfile, optMode, manualQuality);
        if (optV) setSelectedVideoItag(optV.itag);
        setSelectedAudioItag(audioTracks[0].itag);
      } else if (next.mode === 'relay' && !selectedRelayUrl && video.clientRelayStreams?.[0]) {
        setSelectedRelayUrl(video.clientRelayStreams[0].url);
      }
      setAutoFallbackNote(`自動フォールバック実行: ${next.label} サーバーへ切り替えました`);
      setEngineMode(next.mode);
      return;
    }

    if (!silentRefreshedRef.current) {
      silentRefreshedRef.current = true;
      setAutoFallbackNote('署名URLを更新して再試行しています...');
      loadVideo(video.videoId, true, true);
      return;
    }

    if (settings.autoExternalRecovery && !externalRecoveryTriedRef.current) {
      externalRecoveryTriedRef.current = true;
      runExternalAutoRecovery().then((recoveredOk) => {
        if (!recoveredOk && !triedModesRef.current.has('edu-classroom')) {
          triedModesRef.current.add('edu-classroom');
          setAutoFallbackNote(
            '外部 Invidious / Zernio でも直接再生不可だったため、正規 Edu再生 (youtubeeducation.com) へ切り替えました',
          );
          setEngineMode('edu-classroom');
        }
      });
      return;
    }

    if (!triedModesRef.current.has('edu-classroom')) {
      triedModesRef.current.add('edu-classroom');
      setAutoFallbackNote(
        '直接ストリームが制限されている環境のため、正規 Edu再生 (youtubeeducation.com) へ自動フォールバックしました',
      );
      setEngineMode('edu-classroom');
      return;
    }

    setAutoFallbackNote(null);
    setStreamError(
      '全15サーバーから直接ストリームを取得できませんでした。Edu再生またはデバイス認証をご利用ください。',
    );
  };

  const performSkip = (deltaSec: number) => {
    if (engineMode.startsWith('edu-') && eduIframeRef.current?.contentWindow) {
      const targetSec = Math.max(
        0,
        Math.min((video?.lengthSeconds || 3600) - 0.5, eduCurrentTimeRef.current + deltaSec),
      );
      eduCurrentTimeRef.current = targetSec;
      try {
        eduIframeRef.current.contentWindow.postMessage(
          JSON.stringify({ event: 'command', func: 'seekTo', args: [targetSec, true] }),
          '*',
        );
      } catch {
        // ignore
      }
      if (skipBadgeTimerRef.current) window.clearTimeout(skipBadgeTimerRef.current);
      setSkipFeedback(`${deltaSec > 0 ? `+${deltaSec}` : deltaSec}秒 (${formatDuration(targetSec)})`);
      skipBadgeTimerRef.current = window.setTimeout(() => setSkipFeedback(null), 1200);
      return;
    }

    const vEl = videoRef.current;
    if (!vEl) return;

    const currentLogical = vEl.currentTime + (engineMode === 'mux' ? muxSeekOffsetSec : 0);
    const maxDur = Number.isFinite(vEl.duration) && vEl.duration > 0 ? vEl.duration : (video?.lengthSeconds || 3600);
    const targetSec = Math.max(0, Math.min(maxDur - 0.5, currentLogical + deltaSec));

    if (skipBadgeTimerRef.current) window.clearTimeout(skipBadgeTimerRef.current);
    setSkipFeedback(`${deltaSec > 0 ? `+${deltaSec}` : deltaSec}秒 (${formatDuration(targetSec)})`);
    skipBadgeTimerRef.current = window.setTimeout(() => setSkipFeedback(null), 1200);

    let isBuffered = false;
    for (let i = 0; i < vEl.buffered.length; i++) {
      const localTarget = targetSec - (engineMode === 'mux' ? muxSeekOffsetSec : 0);
      if (localTarget >= vEl.buffered.start(i) && localTarget <= vEl.buffered.end(i)) {
        isBuffered = true;
        break;
      }
    }

    if (engineMode === 'mux' && !isBuffered) {
      resumeTimeRef.current = 0;
      setMuxSeekOffsetSec(Math.floor(targetSec));
      return;
    }

    const localTime = Math.max(0, targetSec - (engineMode === 'mux' ? muxSeekOffsetSec : 0));
    if (hlsRef.current) {
      vEl.currentTime = localTime;
      hlsRef.current.startLoad(localTime);
    } else {
      vEl.currentTime = localTime;
    }

    if (vEl.paused) {
      vEl.play().catch(() => {});
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') {
        e.preventDefault();
        performSkip(10);
      } else if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
        e.preventDefault();
        performSkip(-10);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineMode, muxSeekOffsetSec, video?.lengthSeconds]);

  useEffect(() => {
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const vEl = videoRef.current;
    if (!vEl || engineMode !== 'hls' || !activeVideoSrc) return;

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        maxBufferLength: 25,
        maxMaxBufferLength: 60,
        backBufferLength: 30,
        maxBufferHole: 0.5,
        nudgeMaxRetry: 6,
        startFragPrefetch: true,
        fragLoadingMaxRetry: 5,
        manifestLoadingMaxRetry: 4,
        levelLoadingMaxRetry: 4,
      });
      hlsRef.current = hls;
      let recoveredMediaOnce = false;

      hls.loadSource(activeVideoSrc);
      hls.attachMedia(vEl);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (typeof manualQuality === 'number' && hls.levels.length > 0) {
          let bestIdx = 0;
          let bestDiff = Infinity;
          hls.levels.forEach((lvl, idx) => {
            const diff = Math.abs((lvl.height || 0) - manualQuality);
            if (diff < bestDiff) {
              bestDiff = diff;
              bestIdx = idx;
            }
          });
          hls.currentLevel = bestIdx;
        }
        if (resumeTimeRef.current > 1) {
          vEl.currentTime = resumeTimeRef.current;
          resumeTimeRef.current = 0;
        }
        vEl.playbackRate = playbackRate;
        vEl.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recoveredMediaOnce) {
          recoveredMediaOnce = true;
          hls.recoverMediaError();
          return;
        }
        hls.destroy();
        hlsRef.current = null;
        if (!hlsFallbackToGen && video && (video.adaptiveFormats.length > 0 || video.formatStreams.length > 0)) {
          setHlsFallbackToGen(true);
          return;
        }
        handleStreamError();
      });
    } else if (vEl.canPlayType('application/vnd.apple.mpegurl')) {
      vEl.src = activeVideoSrc;
    } else {
      handleStreamError();
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineMode, activeVideoSrc]);

  useEffect(() => {
    const vEl = videoRef.current;
    const aEl = audioRef.current;
    if (!vEl || !aEl || engineMode !== 'sync' || typeof selectedServerNum === 'number') return;

    const onPlay = () => {
      if (Math.abs(aEl.currentTime - vEl.currentTime) > 0.2) aEl.currentTime = vEl.currentTime;
      aEl.playbackRate = vEl.playbackRate;
      aEl.play().catch(() => {});
    };
    const onPause = () => aEl.pause();
    const onSeeking = () => aEl.pause();
    const onSeeked = () => {
      aEl.currentTime = vEl.currentTime;
      aEl.playbackRate = vEl.playbackRate;
      if (!vEl.paused) aEl.play().catch(() => {});
    };
    const onWaiting = () => aEl.pause();
    const onPlaying = () => {
      if (Math.abs(aEl.currentTime - vEl.currentTime) > 0.25) aEl.currentTime = vEl.currentTime;
      aEl.playbackRate = vEl.playbackRate;
      aEl.play().catch(() => {});
    };
    const onRateChange = () => {
      aEl.playbackRate = vEl.playbackRate;
    };
    const onTimeUpdate = () => {
      if (vEl.seeking || aEl.seeking || vEl.paused) return;
      if (Math.abs(aEl.currentTime - vEl.currentTime) > 0.35) aEl.currentTime = vEl.currentTime;
    };

    vEl.addEventListener('play', onPlay);
    vEl.addEventListener('pause', onPause);
    vEl.addEventListener('seeking', onSeeking);
    vEl.addEventListener('seeked', onSeeked);
    vEl.addEventListener('waiting', onWaiting);
    vEl.addEventListener('playing', onPlaying);
    vEl.addEventListener('ratechange', onRateChange);
    vEl.addEventListener('timeupdate', onTimeUpdate);

    return () => {
      vEl.removeEventListener('play', onPlay);
      vEl.removeEventListener('pause', onPause);
      vEl.removeEventListener('seeking', onSeeking);
      vEl.removeEventListener('seeked', onSeeked);
      vEl.removeEventListener('waiting', onWaiting);
      vEl.removeEventListener('playing', onPlaying);
      vEl.removeEventListener('ratechange', onRateChange);
      vEl.removeEventListener('timeupdate', onTimeUpdate);
    };
  }, [engineMode, selectedVideoItag, selectedAudioItag, selectedServerNum]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
    if (audioRef.current) audioRef.current.playbackRate = playbackRate;
    if (engineMode.startsWith('edu-') && eduIframeRef.current?.contentWindow) {
      try {
        eduIframeRef.current.contentWindow.postMessage(
          JSON.stringify({ event: 'command', func: 'setPlaybackRate', args: [playbackRate] }),
          '*',
        );
      } catch {
        // ignore
      }
    }
  }, [playbackRate, engineMode]);

  useEffect(() => {
    return () => {
      if (stallTimerRef.current) window.clearTimeout(stallTimerRef.current);
      if (skipBadgeTimerRef.current) window.clearTimeout(skipBadgeTimerRef.current);
    };
  }, [videoId]);

  const clearStallWatchdog = () => {
    if (stallTimerRef.current) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
  };

  const armStallWatchdog = () => {
    clearStallWatchdog();
    const vEl = videoRef.current;
    if (!vEl || vEl.paused) return;
    const tAtArm = vEl.currentTime;
    stallTimerRef.current = window.setTimeout(() => {
      const curEl = videoRef.current;
      if (!curEl || curEl.paused) return;
      if (Math.abs(curEl.currentTime - tAtArm) < 0.05 && curEl.readyState < 3) {
        if (engineMode === 'hls' && hlsRef.current) {
          hlsRef.current.startLoad(curEl.currentTime);
        } else if (engineMode === 'mux') {
          setMuxSeekOffsetSec(Math.floor(curEl.currentTime + muxSeekOffsetSec));
        } else {
          curEl.currentTime = Math.max(0, curEl.currentTime + 0.04);
          curEl.play().catch(() => {});
        }
      }
    }, 3500);
  };

  const handleLoadUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const extracted = extractVideoId(inputId);
    if (extracted) onSelectVideo(extracted);
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingConfig(true);
    try {
      const res = await probeApi<StreamConfigStatus>('/api/v1/config/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cookies: cookieInput,
          customUpstreamUrl: upstreamInput,
          outboundProxyUrl: proxyInput,
        }),
      });
      setStreamCfg(res.data);
      setShowConfig(false);
      await loadVideo(videoId, true);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleStartDeviceAuth = async () => {
    setStartingAuth(true);
    try {
      const res = await probeApi<YouTubeAuthStatus>('/api/v1/auth/youtube/start', {
        method: 'POST',
      });
      setAuthState(res.data);
      if (res.data.status === 'authorized') {
        await loadConfig();
        await loadVideo(videoId, true);
      }
    } catch (err) {
      setAuthState({
        status: 'error',
        error: err instanceof Error ? err.message : '認証コードの発行に失敗しました',
      });
    } finally {
      setStartingAuth(false);
    }
  };

  const handleLogoutDeviceAuth = async () => {
    try {
      await fetch('/api/v1/auth/youtube/logout', { method: 'POST' });
      setAuthState({ status: 'idle' });
      await loadConfig();
      await loadVideo(videoId, true);
    } catch {
      // ignore
    }
  };

  const handleCopyCode = (code: string) => {
    navigator.clipboard.writeText(code);
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  };

  const handleDownload = (dlMode: 'mux' | 'progressive' | 'audio') => {
    if (!video) return;
    setShowDownloadMenu(false);

    if (browserResolvedMode && dlMode === 'audio' && audioTracks[0]?.url) {
      triggerDirectDownload(audioTracks[0].url, `${video.videoId}.m4a`);
      return;
    }

    const qs = new URLSearchParams({ mode: dlMode });
    if (dlMode === 'mux') {
      if (selectedVideoItag) qs.set('v', selectedVideoItag);
      if (selectedAudioItag) qs.set('a', selectedAudioItag);
    } else if (dlMode === 'progressive') {
      const progItag = video.formatStreams[0]?.itag || selectedVideoItag;
      if (progItag) qs.set('v', progItag);
    } else if (dlMode === 'audio') {
      const aItag = selectedAudioItag || audioTracks[0]?.itag;
      if (aItag) qs.set('a', aItag);
    }

    const ext = dlMode === 'audio' ? 'm4a' : 'mp4';
    triggerDirectDownload(
      `/api/v1/download/${encodeURIComponent(video.videoId)}?${qs.toString()}`,
      `${video.videoId}.${ext}`,
    );
  };

  const isEduMode =
    engineMode === 'edu-classroom' ||
    engineMode === 'edu-kahoot' ||
    engineMode === 'edu-workspace';

  const activeEduUrl = useMemo(() => {
    const rawUrl =
      engineMode === 'edu-kahoot'
        ? eduConfig?.kahootUrl ||
          `https://www.youtubeeducation.com/embed/${encodeURIComponent(videoId)}?autoplay=1&controls=1&rel=0&playsinline=1&iv_load_policy=3&fs=1`
        : engineMode === 'edu-workspace'
          ? eduConfig?.nocookieUrl ||
            `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?autoplay=1&controls=1&rel=0&playsinline=1`
          : eduConfig?.classroomUrl ||
            `https://www.youtubeeducation.com/embed/${encodeURIComponent(videoId)}?rel=0&playsinline=1&iv_load_policy=3&modestbranding=1`;

    try {
      const parsed = new URL(rawUrl);
      parsed.searchParams.set('enablejsapi', '1');
      if (typeof window !== 'undefined') {
        parsed.searchParams.set('origin', window.location.origin);
        parsed.searchParams.set('widget_referrer', window.location.href);
      }
      parsed.searchParams.set('hl', settings.targetLang);
      if (settings.autoTranslateEnabled && settings.translateCaptions) {
        parsed.searchParams.set('cc_load_policy', '1');
        parsed.searchParams.set('cc_lang_pref', settings.targetLang);
      } else {
        parsed.searchParams.delete('cc_load_policy');
        parsed.searchParams.delete('cc_lang_pref');
      }
      return parsed.toString();
    } catch {
      return rawUrl;
    }
  }, [engineMode, eduConfig, videoId, settings.autoTranslateEnabled, settings.translateCaptions, settings.targetLang]);

  const nextQueuedVideo = rankedRecommendations[0] || null;

  useEffect(() => {
    if (!isEduMode) return;
    eduCurrentTimeRef.current = 0;

    const sendEduListening = () => {
      try {
        eduIframeRef.current?.contentWindow?.postMessage(
          JSON.stringify({ event: 'listening', id: videoId }),
          '*',
        );
      } catch {
        // ignore
      }
    };

    const handleEduMessage = (event: MessageEvent) => {
      if (
        typeof event.origin === 'string' &&
        !event.origin.includes('youtubeeducation.com') &&
        !event.origin.includes('youtube-nocookie.com') &&
        !event.origin.includes('youtube.com')
      ) {
        return;
      }
      let msg: { event?: string; info?: unknown } | null = null;
      if (typeof event.data === 'string') {
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
      } else if (event.data && typeof event.data === 'object') {
        msg = event.data as { event?: string; info?: unknown };
      }
      if (!msg) return;

      if (msg.event === 'onReady') {
        sendEduListening();
        if (playbackRate !== 1) {
          try {
            eduIframeRef.current?.contentWindow?.postMessage(
              JSON.stringify({ event: 'command', func: 'setPlaybackRate', args: [playbackRate] }),
              '*',
            );
          } catch {
            // ignore
          }
        }
      } else if (msg.event === 'infoDelivery' && msg.info && typeof msg.info === 'object') {
        const infoObj = msg.info as { currentTime?: number; playerState?: number };
        if (typeof infoObj.currentTime === 'number' && Number.isFinite(infoObj.currentTime)) {
          eduCurrentTimeRef.current = infoObj.currentTime;
        }
        if (infoObj.playerState === 0 && autoPlayNext && nextQueuedVideo) {
          onSelectVideo(nextQueuedVideo.videoId);
        }
      } else if (msg.event === 'onStateChange' && msg.info === 0) {
        if (autoPlayNext && nextQueuedVideo) {
          onSelectVideo(nextQueuedVideo.videoId);
        }
      } else if (msg.event === 'onError') {
        const code = Number(msg.info || 152);
        if (engineMode === 'edu-classroom' && !triedModesRef.current.has('edu-kahoot')) {
          triedModesRef.current.add('edu-kahoot');
          setAutoFallbackNote(`Edu 埋め込みエラー (${code}) のため、Kahoot! Edu 経路へ切替しました`);
          setEngineMode('edu-kahoot');
        } else if (video && (video.formatStreams.length > 0 || video.hlsProxyUrl || video.adaptiveFormats.length > 0)) {
          triedModesRef.current.add(engineMode);
          setAutoFallbackNote(`Edu 制限 (${code}) のため、自前プロキシHTML5ストリームへ切替しました`);
          setEngineMode(video.formatStreams.length > 0 ? 'googlevideo' : 'hls');
        } else {
          setAutoFallbackNote(`Edu 制限 (${code}) を検知。外部 Invidious/Zernio 自動復旧を実行中...`);
          runExternalAutoRecovery();
        }
      }
    };

    window.addEventListener('message', handleEduMessage);
    const pulse = window.setInterval(sendEduListening, 1500);
    return () => {
      window.removeEventListener('message', handleEduMessage);
      window.clearInterval(pulse);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEduMode, engineMode, videoId, playbackRate, autoPlayNext, nextQueuedVideo?.videoId]);

  const isVideoFav = video
    ? favorites.youtubeVideos.some((v) => v.videoId === video.videoId)
    : false;
  const isChannelFav = video?.authorId
    ? favorites.youtubeChannels.some((c) => c.channelId === video.authorId)
    : false;

  const videoStageElement = (
    <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-black">
      {loading || resolvingBrowser ? (
        <div className="flex h-full w-full items-center justify-center bg-[#0f0f0f] font-mono text-xs text-zinc-400">
          {resolvingBrowser
            ? '15サーバー自動フォールバック ＆ 外部300+生存サーバー探索中...'
            : 'ストリームと UTF-8 メタデータを取得中...'}
        </div>
      ) : isEduMode ? (
        <iframe
          ref={eduIframeRef}
          key={`${videoId}-${engineMode}`}
          src={activeEduUrl}
          title={video?.title || `Edu Player ${videoId}`}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen; web-share"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
          onLoad={() => {
            try {
              eduIframeRef.current?.contentWindow?.postMessage(
                JSON.stringify({ event: 'listening', id: videoId }),
                '*',
              );
            } catch {
              // ignore
            }
          }}
          className="h-full w-full border-0 bg-black"
        />
      ) : activeVideoSrc ? (
        <>
          <video
            ref={videoRef}
            key={`${video?.videoId || videoId}-${selectedServerNum}-${engineMode}-${engineMode === 'hls' ? (hlsFallbackToGen ? 'hlsgen' : 'hls') : activeVideoSrc}`}
            src={engineMode === 'hls' && Hls.isSupported() ? undefined : activeVideoSrc}
            controls
            autoPlay
            playsInline
            preload="auto"
            poster={toProxyImageUrl(
              video?.thumbnailBase64 || `/api/v1/thumbnail/${videoId}/maxresdefault`,
            )}
            onError={handleStreamError}
            onWaiting={armStallWatchdog}
            onSeeking={armStallWatchdog}
            onSeeked={clearStallWatchdog}
            onPlaying={clearStallWatchdog}
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
              if (resumeTimeRef.current > 1 && engineMode !== 'mux') {
                el.currentTime = resumeTimeRef.current;
                resumeTimeRef.current = 0;
              }
              el.playbackRate = playbackRate;
            }}
            onCanPlay={() => {
              clearStallWatchdog();
              setStreamError(null);
            }}
            onEnded={() => {
              if (autoPlayNext && nextQueuedVideo) {
                onSelectVideo(nextQueuedVideo.videoId);
              }
            }}
            className="h-full w-full object-contain bg-black"
          >
            {settings.autoTranslateEnabled && settings.translateCaptions && (
              <track
                kind="subtitles"
                label={`自動翻訳字幕 (${settings.targetLang.toUpperCase()})`}
                srcLang={settings.targetLang}
                src={`/api/v1/captions/${encodeURIComponent(video?.videoId || videoId)}?lang=${encodeURIComponent(settings.targetLang)}`}
                default
              />
            )}
          </video>
          {engineMode === 'sync' && activeAudioSrc && (
            <audio
              ref={audioRef}
              key={activeAudioSrc}
              src={activeAudioSrc}
              preload="auto"
              onError={handleStreamError}
            />
          )}
          {skipFeedback && (
            <div className="pointer-events-none absolute top-4 right-4 rounded-lg bg-black/80 px-3 py-1.5 font-mono text-xs font-semibold text-white tabular-nums">
              {skipFeedback}
            </div>
          )}
        </>
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-[#141414] p-6 text-center">
          <p className="text-sm font-medium text-zinc-200">
            直接ストリームを取得できませんでした。外部300+サーバー自動復旧または Edu再生へ切り替えできます。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => runExternalAutoRecovery()}
              disabled={recoveringExternal}
              className="flex items-center gap-1.5 rounded-full bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${recoveringExternal ? 'animate-spin' : ''}`} />
              <span>{recoveringExternal ? '検索中...' : '外部サーバー自動復旧'}</span>
            </button>
            <button
              type="button"
              onClick={() => setEngineMode('edu-classroom')}
              className="flex items-center gap-1.5 rounded-full bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
            >
              <GraduationCap className="h-3.5 w-3.5" />
              <span>正規 Edu再生</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      {/* Compact Video URL / ID Quick Loader + Cluster Live Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBackToExplorer}
            className="flex items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3 py-1.5 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] transition-colors whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>ホーム</span>
          </button>

          <form onSubmit={handleLoadUrlSubmit} className="flex items-center gap-1.5">
            <input
              type="text"
              value={inputId}
              onChange={(e) => setInputId(e.target.value)}
              placeholder="YouTube URL / ID"
              className="h-8 w-44 sm:w-60 rounded-full border border-zinc-200 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] px-3 font-mono text-xs text-[#0f0f0f] dark:text-[#f1f1f1] focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              className="h-8 rounded-full bg-[#0f0f0f] dark:bg-[#f1f1f1] px-3 text-xs font-semibold text-white dark:text-[#0f0f0f] hover:opacity-90 whitespace-nowrap"
            >
              再生
            </button>
          </form>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => checkLiveServers(true)}
            disabled={checkingLive}
            className="flex min-h-[40px] items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 py-1.5 text-xs font-mono text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] tabular-nums"
          >
            <Activity className={`h-3.5 w-3.5 text-emerald-500 ${checkingLive ? 'animate-pulse' : ''}`} />
            <span>
              {liveSummary
                ? `外部サーバー生存 ${liveSummary.alive}/${liveSummary.total}`
                : '外部サーバー生存確認'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setTheaterMode((t) => !t)}
            title={theaterMode ? 'デフォルト表示' : 'シアターモード'}
            className="flex h-8 items-center gap-1 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3 text-xs font-medium text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]"
          >
            {theaterMode ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline">{theaterMode ? '標準' : 'シアター'}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowConfig((s) => !s)}
            className={`flex h-8 items-center gap-1 rounded-full px-3 text-xs font-medium transition-colors whitespace-nowrap ${
              showConfig || streamCfg?.oauthAuthorized
                ? 'bg-blue-600 text-white'
                : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-[#f1f1f1]'
            }`}
          >
            <Settings2 className="h-3.5 w-3.5" />
            <span>接続設定</span>
          </button>
        </div>
      </div>

      {/* Stream Connection / Device Auth Config Drawer */}
      {showConfig && (
        <div className="flex flex-col gap-4 rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-100 dark:border-[#2a2a2a]">
            <div>
              <h2 className="text-sm font-semibold text-[#0f0f0f] dark:text-white">
                4K 生ストリーム解除・プロキシ &amp; YouTube TV デバイス認証
              </h2>
              <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                デバイス認証または出口プロキシを設定すると全15サーバーで4K/60fpsストリームを制限なく再生できます。
              </p>
            </div>
            {streamCfg && (
              <span className="font-mono text-xs text-[#606060] dark:text-[#aaaaaa]">
                OAuth: {streamCfg.oauthAuthorized ? '認証済' : '未認証'} · FFmpeg:{' '}
                {streamCfg.ffmpegAvailable ? '可' : '無'}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#f2f2f2] dark:bg-[#222222] p-4">
            <div className="flex items-center gap-2.5">
              <KeyRound className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0" />
              <div className="flex flex-col">
                <span className="text-xs font-semibold text-[#0f0f0f] dark:text-white">
                  YouTube TV デバイス認証 (サーバーIP制限解除)
                </span>
                <span className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                  {authState.status === 'pending' && authState.userCode
                    ? `コード: ${authState.userCode} を google.com/device に入力してください`
                    : 'Cookie不要で4K生ストリームを有効化できます'}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {authState.status === 'pending' && authState.userCode && (
                <>
                  <code className="rounded bg-white dark:bg-black px-2.5 py-1 font-mono text-xs font-bold">
                    {authState.userCode}
                  </code>
                  <button
                    type="button"
                    onClick={() => handleCopyCode(authState.userCode || '')}
                    className="rounded-full bg-white dark:bg-zinc-800 px-2.5 py-1 text-xs font-medium"
                  >
                    {copiedCode ? 'コピー済' : 'コピー'}
                  </button>
                  <a
                    href={authState.verificationUrl || 'https://www.google.com/device'}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded-full bg-[#0f0f0f] dark:bg-white px-3 py-1 text-xs font-semibold text-white dark:text-black"
                  >
                    <span>google.com/device</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </>
              )}
              {authState.status === 'authorized' || streamCfg?.oauthAuthorized ? (
                <button
                  type="button"
                  onClick={handleLogoutDeviceAuth}
                  className="rounded-full bg-white dark:bg-[#333333] px-3.5 py-1.5 text-xs font-semibold"
                >
                  認証解除
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStartDeviceAuth}
                  disabled={startingAuth}
                  className="rounded-full bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {startingAuth ? '発行中...' : '認証コード発行'}
                </button>
              )}
            </div>
          </div>

          <form onSubmit={handleSaveConfig} className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <input
              type="text"
              value={proxyInput}
              onChange={(e) => setProxyInput(e.target.value)}
              placeholder="出口プロキシ URL (http://... / socks5://...)"
              className="h-9 rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] px-3 font-mono text-xs"
            />
            <input
              type="password"
              value={cookieInput}
              onChange={(e) => setCookieInput(e.target.value)}
              placeholder="YouTube Cookie (任意・メモリ保持)"
              className="h-9 rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] px-3 font-mono text-xs"
            />
            <div className="flex gap-2">
              <input
                type="url"
                value={upstreamInput}
                onChange={(e) => setUpstreamInput(e.target.value)}
                placeholder="優先 Invidious URL"
                className="h-9 flex-1 rounded-lg border border-zinc-200 dark:border-[#303030] bg-[#f8f8f8] dark:bg-[#121212] px-3 font-mono text-xs"
              />
              <button
                type="submit"
                disabled={savingConfig}
                className="h-9 rounded-lg bg-[#0f0f0f] dark:bg-white px-4 text-xs font-semibold text-white dark:text-black whitespace-nowrap"
              >
                {savingConfig ? '保存中' : '適用'}
              </button>
            </div>
          </form>
        </div>
      )}

      {error && (
        <div className="flex items-center justify-between rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 p-4">
          <p className="text-sm font-medium text-red-700 dark:text-red-400">{error}</p>
          <button
            type="button"
            onClick={() => loadVideo(videoId, true)}
            className="rounded-full bg-[#ff0033] px-4 py-1.5 text-xs font-semibold text-white"
          >
            再試行
          </button>
        </div>
      )}

      {/* Full-width Theater Player Stage when theaterMode === true */}
      {theaterMode && <div className="w-full">{videoStageElement}</div>}

      {/* Authentic YouTube Watch 2-Column Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Main Column */}
        <div className="lg:col-span-8 flex flex-col gap-3">
          {!theaterMode && videoStageElement}

          {autoFallbackNote && (
            <div className="rounded-xl bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900/50 px-4 py-2 text-xs text-blue-700 dark:text-blue-300">
              {autoFallbackNote}
            </div>
          )}

          {isEduMode && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/25 border border-emerald-200 dark:border-emerald-900/50 px-4 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-emerald-800 dark:text-emerald-300">
                  Edu再生:
                </span>
                <button
                  type="button"
                  onClick={() => setEngineMode('edu-classroom')}
                  className={`rounded-md px-2 py-1 font-medium ${
                    engineMode === 'edu-classroom'
                      ? 'bg-emerald-600 text-white'
                      : 'bg-white dark:bg-[#272727]'
                  }`}
                >
                  Classroom Edu
                </button>
                <button
                  type="button"
                  onClick={() => setEngineMode('edu-kahoot')}
                  className={`rounded-md px-2 py-1 font-medium ${
                    engineMode === 'edu-kahoot'
                      ? 'bg-emerald-600 text-white'
                      : 'bg-white dark:bg-[#272727]'
                  }`}
                >
                  Kahoot! Edu
                </button>
                <button
                  type="button"
                  onClick={() => runExternalAutoRecovery()}
                  disabled={recoveringExternal}
                  className="rounded-md bg-blue-600 px-2 py-1 font-medium text-white"
                >
                  {recoveringExternal ? '復旧中...' : '外部サーバー再復旧'}
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(activeEduUrl);
                  setCopiedEduUrl(true);
                  window.setTimeout(() => setCopiedEduUrl(false), 1500);
                }}
                className="font-mono underline text-emerald-700 dark:text-emerald-300"
              >
                {copiedEduUrl ? 'コピー済' : 'Edu URLコピー'}
              </button>
            </div>
          )}

          {video && !isEduMode && (!video.directStreamAvailable || streamError) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-900/50 px-4 py-2.5 text-xs text-amber-900 dark:text-amber-200">
              <span>{streamError || video.streamErrorReason}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEngineMode('edu-classroom')}
                  className="rounded-full bg-emerald-600 px-3 py-1 font-semibold text-white"
                >
                  Edu再生へ
                </button>
                <button
                  type="button"
                  onClick={handleStartDeviceAuth}
                  className="rounded-full bg-blue-600 px-3 py-1 font-semibold text-white"
                >
                  TV認証
                </button>
              </div>
            </div>
          )}

          {/* Video Title (YouTube Typography) */}
          {video && (
            <div className="flex flex-col gap-3 pt-1">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <h1 className="font-display text-lg sm:text-xl font-bold leading-snug text-[#0f0f0f] dark:text-white">
                    {!showOriginalText && translatedTitle ? translatedTitle : video.title}
                  </h1>
                  {!showOriginalText && translatedTitle && (
                    <span className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                      原文: {video.title}
                    </span>
                  )}
                </div>

                {(translatedTitle || translatedDesc || Object.keys(translatedComments).length > 0) && (
                  <button
                    type="button"
                    onClick={() => setShowOriginalText((v) => !v)}
                    className="flex items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3 py-1.5 text-xs font-medium text-[#0f0f0f] dark:text-white hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]"
                  >
                    <Languages className="h-3.5 w-3.5" />
                    <span>{showOriginalText ? '翻訳を表示' : '原文を表示'}</span>
                  </button>
                )}
              </div>

              {/* Authentic YouTube Channel Bar + Action Pills */}
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => video.authorId && onSelectChannel(video.authorId)}
                    className="h-10 w-10 shrink-0 overflow-hidden rounded-full bg-[#f2f2f2] dark:bg-[#272727]"
                  >
                    {video.authorThumbnails?.[0]?.url ? (
                      <img
                        src={toProxyImageUrl(video.authorThumbnails[0].url)}
                        alt={video.author}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <span className="flex h-full w-full items-center justify-center font-bold text-sm">
                        {video.author.charAt(0).toUpperCase()}
                      </span>
                    )}
                  </button>

                  <div className="flex flex-col min-w-0">
                    <button
                      type="button"
                      onClick={() => video.authorId && onSelectChannel(video.authorId)}
                      className="flex items-center gap-1 text-left text-sm sm:text-base font-semibold text-[#0f0f0f] dark:text-white hover:opacity-80"
                    >
                      <span className="truncate">{video.author}</span>
                      {video.authorVerified && (
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#606060] dark:text-[#aaaaaa] shrink-0" />
                      )}
                    </button>
                    {video.subCountText && (
                      <span className="text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                        {video.subCountText}
                      </span>
                    )}
                  </div>

                  {video.authorId && (
                    <button
                      type="button"
                      onClick={() =>
                        toggleFavoriteChannel({
                          channelId: video.authorId,
                          author: video.author,
                          avatarUrl: video.authorThumbnails?.[0]?.url,
                          subCountText: video.subCountText,
                        })
                      }
                      className={`ml-2 flex h-9 items-center gap-1.5 rounded-full px-4 text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap ${
                        isChannelFav
                          ? 'bg-[#f2f2f2] text-[#0f0f0f] hover:bg-[#e5e5e5] dark:bg-[#272727] dark:text-white dark:hover:bg-[#3f3f3f]'
                          : 'bg-[#0f0f0f] text-white hover:opacity-90 dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                      }`}
                    >
                      {isChannelFav ? <Check className="h-4 w-4" /> : <Bell className="h-4 w-4" />}
                      <span>{isChannelFav ? '登録済み' : 'チャンネル登録'}</span>
                    </button>
                  )}
                </div>

                {/* YouTube Right Action Pills: Favorite, Share, Download, 10s Skip */}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      toggleFavoriteYouTubeVideo({
                        videoId: video.videoId,
                        title: video.title,
                        videoThumbnails: video.videoThumbnails,
                        author: video.author,
                        authorId: video.authorId,
                        lengthSeconds: video.lengthSeconds,
                        viewCountText:
                          video.viewCountText || `${formatCompactNumber(video.viewCount)} 回視聴`,
                        viewCount: video.viewCount,
                        thumbnailBase64: video.thumbnailBase64,
                      })
                    }
                    className={`flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold transition-colors whitespace-nowrap ${
                      isVideoFav
                        ? 'bg-[#ff0033] text-white'
                        : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]'
                    }`}
                  >
                    <Heart className={`h-4 w-4 ${isVideoFav ? 'fill-white' : ''}`} />
                    <span>{isVideoFav ? 'お気に入り済み' : 'お気に入り'}</span>
                    {video.likeCount > 0 && (
                      <span className="font-mono opacity-80 tabular-nums">
                        · {formatCompactNumber(video.likeCount)}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(`https://www.youtube.com/watch?v=${video.videoId}`);
                      setCopiedShareUrl(true);
                      window.setTimeout(() => setCopiedShareUrl(false), 1600);
                    }}
                    className="flex h-9 items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f]"
                  >
                    {copiedShareUrl ? <Check className="h-4 w-4 text-emerald-500" /> : <Copy className="h-4 w-4" />}
                    <span>{copiedShareUrl ? 'コピー済' : '共有'}</span>
                  </button>

                  <div className="relative">
                    <button
                      type="button"
                      disabled={!video.directStreamAvailable && video.formatStreams.length === 0 && videoTracks.length === 0}
                      onClick={() => setShowDownloadMenu((s) => !s)}
                      className="flex h-9 items-center gap-1.5 rounded-full bg-[#f2f2f2] dark:bg-[#272727] px-3.5 text-xs font-semibold text-[#0f0f0f] dark:text-[#f1f1f1] hover:bg-[#e5e5e5] dark:hover:bg-[#3f3f3f] disabled:opacity-40"
                    >
                      <Download className="h-4 w-4" />
                      <span>オフライン保存</span>
                    </button>

                    {showDownloadMenu && (
                      <div className="absolute right-0 top-10 z-30 w-60 rounded-xl border border-zinc-200 dark:border-[#333333] bg-white dark:bg-[#222222] p-1.5 shadow-xl">
                        <button
                          type="button"
                          onClick={() => handleDownload('mux')}
                          className="flex w-full flex-col rounded-lg px-3 py-2 text-left hover:bg-[#f2f2f2] dark:hover:bg-[#333333]"
                        >
                          <span className="text-xs font-semibold">高画質 MP4 (映像+音声)</span>
                          <span className="font-mono text-[11px] opacity-70">4K / 1080p 結合</span>
                        </button>
                        {video.formatStreams.length > 0 && (
                          <button
                            type="button"
                            onClick={() => handleDownload('progressive')}
                            className="flex w-full flex-col rounded-lg px-3 py-2 text-left hover:bg-[#f2f2f2] dark:hover:bg-[#333333]"
                          >
                            <span className="text-xs font-semibold">標準 MP4</span>
                            <span className="font-mono text-[11px] opacity-70">高速単一保存</span>
                          </button>
                        )}
                        {audioTracks.length > 0 && (
                          <button
                            type="button"
                            onClick={() => handleDownload('audio')}
                            className="flex w-full flex-col rounded-lg px-3 py-2 text-left hover:bg-[#f2f2f2] dark:hover:bg-[#333333]"
                          >
                            <span className="text-xs font-semibold">音声のみ (M4A)</span>
                            <span className="font-mono text-[11px] opacity-70">BGM用高音質</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Rounded Server / Engine / Quality / ±10s Skip Strip */}
              <div className="flex flex-col gap-2.5 rounded-xl bg-[#f2f2f2] dark:bg-[#1f1f1f] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {/* Profile Tabs */}
                  <div className="flex flex-wrap items-center gap-1">
                    {OPTIMIZATION_PROFILES.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => handleProfileChange(p.id)}
                        className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                          optMode === p.id && selectedServerNum === 'auto'
                            ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                            : 'bg-white/70 dark:bg-[#2b2b2b] text-[#0f0f0f] dark:text-[#e5e5e5] hover:bg-white dark:hover:bg-[#383838]'
                        }`}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>

                  {/* 15 Server Direct Picker + Quality + ±10s Skip */}
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1 rounded-lg bg-white/80 dark:bg-[#2b2b2b] px-2 h-8">
                      <Server className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                      <select
                        value={String(selectedServerNum)}
                        onChange={(e) => handleSelectClusterServer(e.target.value)}
                        aria-label="15サーバー手動選択"
                        className="bg-transparent font-mono text-xs font-semibold text-[#0f0f0f] dark:text-white focus:outline-none"
                      >
                        <option value="auto">サーバー: 自動15台フォールバック</option>
                        <optgroup label="高速型 (1〜5号機 Range MP4)">
                          {[1, 2, 3, 4, 5].map((n) => (
                            <option key={n} value={n}>
                              サーバー {n}号機 · 高速 (:{3000 + n})
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="安定型 (6〜10号機 H.264)">
                          {[6, 7, 8, 9, 10].map((n) => (
                            <option key={n} value={n}>
                              サーバー {n}号機 · 安定 (:{3000 + n})
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="高画質型 (11〜15号機 4K/HLS)">
                          {[11, 12, 13, 14, 15].map((n) => (
                            <option key={n} value={n}>
                              サーバー {n}号機 · {n === 12 || n === 14 ? 'HLS' : '4K Mux'} (:{3000 + n})
                            </option>
                          ))}
                        </optgroup>
                      </select>
                    </div>

                    <select
                      value={String(manualQuality)}
                      onChange={(e) => handleManualQualityChange(e.target.value)}
                      aria-label="手動・自動画質"
                      className="h-8 rounded-lg bg-white/80 dark:bg-[#2b2b2b] px-2.5 font-mono text-xs font-semibold text-[#0f0f0f] dark:text-white focus:outline-none"
                    >
                      {MANUAL_QUALITY_OPTIONS.map((q) => (
                        <option key={String(q.value)} value={String(q.value)}>
                          {q.label}
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => performSkip(-10)}
                      title="10秒戻す (← / J)"
                      className="flex h-8 items-center gap-1 rounded-lg bg-white/80 dark:bg-[#2b2b2b] px-2.5 font-mono text-xs font-medium hover:opacity-80"
                    >
                      <Rewind className="h-3.5 w-3.5" />
                      <span>-10秒</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => performSkip(10)}
                      title="10秒進める (→ / L)"
                      className="flex h-8 items-center gap-1 rounded-lg bg-white/80 dark:bg-[#2b2b2b] px-2.5 font-mono text-xs font-medium hover:opacity-80"
                    >
                      <span>+10秒</span>
                      <FastForward className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Engine Fine-Tuning Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-zinc-200/70 dark:border-[#303030] text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'googlevideo' as const, label: 'Googlevideo MP4' },
                        { id: 'mux' as const, label: '4K結合' },
                        { id: 'hls' as const, label: 'HLS' },
                        { id: 'progressive' as const, label: '標準MP4' },
                        { id: 'sync' as const, label: '4K同期' },
                        { id: 'edu-classroom' as const, label: 'Classroom Edu' },
                        { id: 'edu-kahoot' as const, label: 'Kahoot! Edu' },
                      ] as const
                    ).map((eng) => (
                      <button
                        key={eng.id}
                        type="button"
                        onClick={() => {
                          setSelectedServerNum('auto');
                          if (videoRef.current?.currentTime) {
                            if (eng.id === 'mux') {
                              setMuxSeekOffsetSec(Math.floor(videoRef.current.currentTime));
                            } else {
                              resumeTimeRef.current = videoRef.current.currentTime;
                            }
                          }
                          setEngineMode(eng.id);
                        }}
                        className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          engineMode === eng.id
                            ? 'bg-blue-600 text-white'
                            : 'text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white'
                        }`}
                      >
                        {eng.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-2">
                    {(engineMode === 'sync' || engineMode === 'mux') && videoTracks.length > 0 && (
                      <select
                        value={selectedVideoItag}
                        onChange={(e) => setSelectedVideoItag(e.target.value)}
                        className="h-7 rounded bg-white/80 dark:bg-[#2b2b2b] px-2 font-mono text-[11px]"
                      >
                        {videoTracks.map((f, idx) => (
                          <option key={`${f.itag}-${idx}`} value={f.itag}>
                            {f.qualityLabel || f.resolution} ({f.container})
                          </option>
                        ))}
                      </select>
                    )}

                    {!isEduMode && (
                      <select
                        value={playbackRate}
                        onChange={(e) => setPlaybackRate(Number(e.target.value))}
                        className="h-7 rounded bg-white/80 dark:bg-[#2b2b2b] px-2 font-mono text-[11px]"
                      >
                        {[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => (
                          <option key={rate} value={rate}>
                            {rate}x
                          </option>
                        ))}
                      </select>
                    )}

                    <button
                      type="button"
                      onClick={() => runExternalAutoRecovery()}
                      disabled={recoveringExternal}
                      className="rounded px-2 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 hover:underline"
                    >
                      {recoveringExternal ? '復旧中...' : '外部300+復旧'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onInspectInApi(`/api/kuro/auto-fallback/${video.videoId}`)}
                      className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[#606060] dark:text-[#aaaaaa] hover:text-[#0f0f0f] dark:hover:text-white"
                    >
                      <Code2 className="h-3 w-3" />
                      <span>JSON</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Authentic YouTube Rounded Description Box (UTF-8 Decoded) */}
              <div
                onClick={() => !showDesc && setShowDesc(true)}
                className={`rounded-xl bg-[#f2f2f2] dark:bg-[#272727] p-3.5 text-sm text-[#0f0f0f] dark:text-[#f1f1f1] transition-colors ${
                  !showDesc ? 'cursor-pointer hover:bg-[#e8e8e8] dark:hover:bg-[#303030]' : ''
                }`}
              >
                <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs sm:text-sm font-semibold tabular-nums">
                  <span>{video.viewCountText || `${formatCompactNumber(video.viewCount)} 回視聴`}</span>
                  {(video.publishedText || video.published > 0) && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{formatSafeDate(video.publishedText, video.published)}</span>
                    </>
                  )}
                  {video.maxResolution && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-blue-600 dark:text-blue-400">
                        {video.maxResolution}
                      </span>
                    </>
                  )}
                </div>

                {video.description ? (
                  <>
                    <p
                      className={`whitespace-pre-wrap text-[13px] leading-relaxed ${
                        showDesc ? '' : 'line-clamp-3'
                      }`}
                    >
                      {!showOriginalText && translatedDesc ? translatedDesc : video.description}
                    </p>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowDesc((s) => !s);
                      }}
                      className="mt-2 inline-flex items-center gap-1 text-xs font-bold hover:opacity-80"
                    >
                      {showDesc ? (
                        <>
                          <span>一部を表示</span>
                          <ChevronUp className="h-3.5 w-3.5" />
                        </>
                      ) : (
                        <>
                          <span>...もっと見る</span>
                          <ChevronDown className="h-3.5 w-3.5" />
                        </>
                      )}
                    </button>
                  </>
                ) : (
                  <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">概要欄はありません。</p>
                )}
              </div>

              {/* YouTube Comments Section (UTF-8, Avatars, Clean Dates, Likes & Replies) */}
              {comments && (
                <div className="flex flex-col gap-4 pt-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-bold text-[#0f0f0f] dark:text-white tabular-nums">
                      {(comments.commentCount || comments.comments.length).toLocaleString()} 件のコメント
                    </h3>
                    <button
                      type="button"
                      onClick={() =>
                        updateSettings({ autoTranslateEnabled: !settings.autoTranslateEnabled })
                      }
                      className="min-h-[36px] text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      自動翻訳: {settings.autoTranslateEnabled ? `${settings.targetLang.toUpperCase()} ON` : 'OFF'}
                    </button>
                  </div>

                  {comments.comments.length === 0 ? (
                    <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">コメントはありません。</p>
                  ) : (
                    <div className="flex flex-col gap-5">
                      {comments.comments.slice(0, 30).map((c, idx) => {
                        const avatarSrc = toProxyImageUrl(c.authorThumbnails?.[0]?.url);
                        const cleanCommentDate = formatSafeDate(c.publishedText, c.published);
                        const isReplyOpen = Boolean(expandedReplies[c.commentId]);
                        const replyList = repliesByCommentId[c.commentId] || [];
                        const isReplyLoading = Boolean(loadingReplies[c.commentId]);

                        return (
                          <div key={`${c.commentId}-${idx}`} className="flex gap-3">
                            {avatarSrc && !brokenAvatars[c.commentId] ? (
                              <img
                                src={avatarSrc}
                                alt={c.author}
                                referrerPolicy="no-referrer"
                                onError={() =>
                                  setBrokenAvatars((prev) => ({ ...prev, [c.commentId]: true }))
                                }
                                className="h-10 w-10 rounded-full object-cover bg-[#f2f2f2] dark:bg-[#272727] shrink-0"
                              />
                            ) : (
                              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-xs font-bold shrink-0">
                                {(c.author || '投').charAt(0).toUpperCase()}
                              </div>
                            )}

                            <div className="flex flex-col gap-1.5 min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span
                                  className={`font-semibold truncate ${
                                    c.authorIsChannelOwner
                                      ? 'rounded-full bg-[#606060] dark:bg-[#d4d4d4] px-2 py-0.5 text-white dark:text-[#0f0f0f]'
                                      : 'text-[#0f0f0f] dark:text-white'
                                  }`}
                                >
                                  {c.author}
                                </span>
                                {cleanCommentDate && (
                                  <span className="text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                                    {cleanCommentDate}
                                  </span>
                                )}
                                {c.isEdited && (
                                  <span className="text-[11px] text-[#606060] dark:text-[#aaaaaa]">
                                    (編集済み)
                                  </span>
                                )}
                              </div>

                              <p className="text-sm leading-relaxed text-[#0f0f0f] dark:text-[#f1f1f1] whitespace-pre-wrap break-words">
                                {!showOriginalText && translatedComments[c.commentId]
                                  ? translatedComments[c.commentId]
                                  : c.content}
                              </p>

                              <div className="flex flex-wrap items-center gap-4 pt-0.5 text-xs text-[#606060] dark:text-[#aaaaaa]">
                                <span className="inline-flex items-center gap-1.5 font-mono tabular-nums">
                                  <ThumbsUp className="h-3.5 w-3.5" />
                                  <span>{formatCompactNumber(c.likeCount || 0)}</span>
                                </span>

                                {c.replies && c.replies.replyCount > 0 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleToggleReplies(c.commentId, c.replies?.continuation)
                                    }
                                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full px-2.5 text-xs font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30"
                                  >
                                    <MessageSquare className="h-3.5 w-3.5" />
                                    <span>
                                      {isReplyOpen
                                        ? '返信を隠す'
                                        : `${c.replies.replyCount} 件の返信を表示`}
                                    </span>
                                  </button>
                                )}
                              </div>

                              {/* Expanded Replies List */}
                              {isReplyOpen && (
                                <div className="mt-2 flex flex-col gap-3 border-l-2 border-zinc-200 dark:border-[#303030] pl-3.5">
                                  {isReplyLoading ? (
                                    <span className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                                      返信を読み込み中...
                                    </span>
                                  ) : replyList.length === 0 ? (
                                    <span className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                                      表示できる返信はありません。
                                    </span>
                                  ) : (
                                    replyList.map((rep, rIdx) => (
                                      <div key={`${rep.commentId}-${rIdx}`} className="flex gap-2.5">
                                        {rep.authorThumbnails?.[0]?.url && !brokenAvatars[rep.commentId] ? (
                                          <img
                                            src={toProxyImageUrl(rep.authorThumbnails[0].url)}
                                            alt={rep.author}
                                            referrerPolicy="no-referrer"
                                            onError={() =>
                                              setBrokenAvatars((prev) => ({
                                                ...prev,
                                                [rep.commentId]: true,
                                              }))
                                            }
                                            className="h-7 w-7 rounded-full object-cover bg-[#f2f2f2] dark:bg-[#272727] shrink-0"
                                          />
                                        ) : (
                                          <div className="flex h-7 w-7 items-center justify-center rounded-full bg-[#f2f2f2] dark:bg-[#272727] text-[10px] font-bold shrink-0">
                                            {(rep.author || '返').charAt(0).toUpperCase()}
                                          </div>
                                        )}
                                        <div className="flex flex-col gap-1 min-w-0 flex-1">
                                          <div className="flex flex-wrap items-center gap-2 text-xs">
                                            <span className="font-semibold text-[#0f0f0f] dark:text-white truncate">
                                              {rep.author}
                                            </span>
                                            <span className="text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                                              {formatSafeDate(rep.publishedText)}
                                            </span>
                                          </div>
                                          <p className="text-xs sm:text-[13px] leading-relaxed text-[#0f0f0f] dark:text-[#f1f1f1] whitespace-pre-wrap break-words">
                                            {!showOriginalText && translatedReplies[rep.commentId]
                                              ? translatedReplies[rep.commentId]
                                              : rep.content}
                                          </p>
                                          <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                                            <ThumbsUp className="h-3 w-3" />
                                            <span>{formatCompactNumber(rep.likeCount || 0)}</span>
                                          </span>
                                        </div>
                                      </div>
                                    ))
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Column: Authentic YouTube Up Next Queue */}
        <aside className="lg:col-span-4 flex flex-col gap-3">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-sm font-bold text-[#0f0f0f] dark:text-white">
              次の動画 ({rankedRecommendations.length})
            </h3>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setAutoPlayNext((v) => !v)}
                className={`rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  autoPlayNext
                    ? 'bg-[#0f0f0f] text-white dark:bg-[#f1f1f1] dark:text-[#0f0f0f]'
                    : 'bg-[#f2f2f2] dark:bg-[#272727] text-[#606060] dark:text-[#aaaaaa]'
                }`}
              >
                自動再生: {autoPlayNext ? 'ON' : 'OFF'}
              </button>
              {nextQueuedVideo && (
                <button
                  type="button"
                  onClick={() => onSelectVideo(nextQueuedVideo.videoId)}
                  className="flex items-center gap-1 rounded-full bg-[#ff0033] px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90"
                >
                  <SkipForward className="h-3 w-3" />
                  <span>次へ</span>
                </button>
              )}
            </div>
          </div>

          {loading ? (
            <div className="flex flex-col gap-2.5">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="flex gap-2.5">
                  <div className="h-24 w-40 rounded-lg bg-[#f2f2f2] dark:bg-[#272727] animate-pulse shrink-0" />
                  <div className="flex-1 space-y-2 py-1">
                    <div className="h-3.5 w-full rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                    <div className="h-3 w-2/3 rounded bg-[#f2f2f2] dark:bg-[#272727] animate-pulse" />
                  </div>
                </div>
              ))}
            </div>
          ) : rankedRecommendations.length === 0 ? (
            <p className="py-8 text-center text-xs text-[#606060] dark:text-[#aaaaaa]">
              関連動画を読み込み中...
            </p>
          ) : (
            <div className="flex flex-col gap-2.5">
              {rankedRecommendations.map((rec, idx) => (
                <button
                  key={`${rec.videoId}-${idx}`}
                  type="button"
                  onMouseEnter={() => prefetchVideo(rec.videoId)}
                  onClick={() => onSelectVideo(rec.videoId)}
                  className="group flex items-start gap-2.5 rounded-xl p-1 text-left hover:bg-[#f2f2f2] dark:hover:bg-[#1f1f1f] transition-colors"
                >
                  <div className="relative h-[94px] w-[168px] overflow-hidden rounded-lg bg-[#f2f2f2] dark:bg-[#272727] shrink-0">
                    <img
                      src={toProxyImageUrl(
                        rec.thumbnailBase64 ||
                          rec.videoThumbnails?.[0]?.url ||
                          `/api/v1/thumbnail/${rec.videoId}/hqdefault`,
                      )}
                      alt={rec.title}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover"
                    />
                    <span className="absolute bottom-1 right-1 rounded bg-black/80 px-1 py-0.5 font-mono text-[10px] font-semibold text-white tabular-nums">
                      {formatDuration(rec.lengthSeconds)}
                    </span>
                  </div>
                  <div className="flex flex-col gap-1 min-w-0 pr-1">
                    <span className="text-sm font-semibold leading-snug text-[#0f0f0f] dark:text-[#f1f1f1] line-clamp-2">
                      {!showOriginalText && translatedRecTitles[rec.videoId]
                        ? translatedRecTitles[rec.videoId]
                        : rec.title}
                    </span>
                    <span className="truncate text-xs text-[#606060] dark:text-[#aaaaaa]">
                      {rec.author}
                    </span>
                    <span className="text-xs text-[#606060] dark:text-[#aaaaaa] tabular-nums">
                      {rec.viewCountText}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
