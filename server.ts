import express from 'express';
import cors from 'cors';
import compression from 'compression';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { Innertube, Platform, UniversalCache, Log } from 'youtubei.js';
import { BotGuardClient } from 'bgutils-js/botguard';
import { buildURL, parseLooseJSON, getHeaders, USER_AGENT } from 'bgutils-js/utils';
import { WebPoMinter } from 'bgutils-js/webpo';
import { JSDOM } from 'jsdom';
import { Agent, ProxyAgent, Socks5ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { GoogleGenAI, Type } from '@google/genai';
import dns from 'dns/promises';
import net from 'net';
import type {
  AdaptiveFormat,
  AutoFallbackStreamResponse,
  ChannelResponse,
  ClusterServerNode,
  CommentItem,
  CommentRepliesResponse,
  CommentReplyItem,
  CommentsResponse,
  EduEmbedConfig,
  ExternalRecoveryAttempt,
  ExternalRecoveryResponse,
  FallbackAttempt,
  FormatStream,
  InstanceNode,
  InvidiousStats,
  Kuro4kStreamResponse,
  KuroBatchMetaItem,
  KuroBatchMetaResponse,
  KuroEdgeShieldResponse,
  LiveServerCheckItem,
  LiveServersResponse,
  MangaChapter,
  MangaDetail,
  MangaItem,
  MangaListResponse,
  MangaSource,
  NiconicoCommentItem,
  NiconicoServerOption,
  NiconicoVideoItem,
  NiconicoWatchResponse,
  PersonalizedFeedResponse,
  PixivAgeMode,
  PixivIllustDetail,
  PixivIllustItem,
  PixivPageItem,
  PixivSearchResponse,
  ProxyInspectResponse,
  ProxySearchResponse,
  ProxySearchResult,
  ProxyServerNode,
  ProxySuggestResponse,
  RecommendedVideo,
  SearchVideoItem,
  ServerHealthState,
  ServerTier,
  ServerTtlSnapshot,
  ShieldAuditEntry,
  ShieldRules,
  StreamConfigStatus,
  TranslateResponse,
  VideoResponse,
  VideoThumbnail,
  WatchHistoryEntry,
  YouTubeAuthStatus,
} from './src/types/invidious.ts';

// Keep youtubei.js parser warnings quiet in production logs
Log.setLevel(Log.Level.NONE);

// Enable JS player deciphering in youtubei.js
// eslint-disable-next-line @typescript-eslint/no-explicit-any
Platform.shim.eval = async (data: any) => new Function(data.output)();

const FFMPEG_BIN = fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg';
const FFMPEG_AVAILABLE = fs.existsSync('/usr/bin/ffmpeg');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = 3000;
const START_TIME = Date.now();

// ---------------------------------------------------------------------------
// Ultra-Fast L1 LRU Memory Cache + Metrics
// ---------------------------------------------------------------------------
interface CacheEntry<T = unknown> {
  data: T;
  expiresAt: number;
  staleUntil: number;
  source: string;
}

const CACHE_MAX_ITEMS = 600;
const edgeCache = new Map<string, CacheEntry>();

const metrics = {
  hits: 0,
  misses: 0,
  totalLatencyMs: 0,
  totalRequests: 0,
};

function cacheGet<T>(key: string): { hit: boolean; stale: boolean; data?: T; source?: string } {
  const entry = edgeCache.get(key);
  if (!entry) return { hit: false, stale: false };
  const now = Date.now();
  if (now > entry.staleUntil) {
    edgeCache.delete(key);
    return { hit: false, stale: false };
  }
  // Refresh LRU order
  edgeCache.delete(key);
  edgeCache.set(key, entry);
  return {
    hit: true,
    stale: now > entry.expiresAt,
    data: entry.data as T,
    source: entry.source,
  };
}

function cacheSet<T>(key: string, data: T, ttlMs: number, source: string): void {
  if (edgeCache.size >= CACHE_MAX_ITEMS) {
    const oldestKey = edgeCache.keys().next().value;
    if (oldestKey !== undefined) edgeCache.delete(oldestKey);
  }
  const now = Date.now();
  edgeCache.set(key, {
    data,
    expiresAt: now + ttlMs,
    staleUntil: now + ttlMs * 3,
    source,
  });
}

// ---------------------------------------------------------------------------
// Stream Runtime Config & BotGuard PO Token Minter + Singleton InnerTube
// ---------------------------------------------------------------------------
const OAUTH_CACHE_FILE = '/tmp/kurostream-oauth.json';

const streamConfig = {
  cookies: process.env.YT_COOKIES || '',
  pixivCookie: (process.env.PIXIV_PHPSESSID || '').trim(),
  customUpstreamUrl: (process.env.INVIDIOUS_UPSTREAM_URL || '').replace(/\/+$/, ''),
  outboundProxyUrl: (process.env.YT_PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim(),
};

const keepAliveDispatcher = new Agent({
  connections: 128,
  pipelining: 2,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
});

const probeDispatcher = new Agent({
  connections: 256,
  pipelining: 1,
  connectTimeout: 1300,
  keepAliveTimeout: 5_000,
});

let outboundDispatcher: Dispatcher | undefined;
let cachedProxyUrl = '';

function getOutboundDispatcher(): Dispatcher {
  const url = streamConfig.outboundProxyUrl;
  if (!url) {
    outboundDispatcher = undefined;
    cachedProxyUrl = '';
    return keepAliveDispatcher;
  }
  if (outboundDispatcher && cachedProxyUrl === url) {
    return outboundDispatcher;
  }
  try {
    outboundDispatcher = url.toLowerCase().startsWith('socks')
      ? new Socks5ProxyAgent(url)
      : new ProxyAgent(url);
    cachedProxyUrl = url;
    return outboundDispatcher;
  } catch {
    outboundDispatcher = undefined;
    cachedProxyUrl = '';
    return keepAliveDispatcher;
  }
}

async function normalizeUndiciFetchInput(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<{ url: string | URL; opts: Record<string, unknown> }> {
  const opts: Record<string, unknown> = { ...(init || {}) };
  if (typeof input === 'object' && input !== null && !(input instanceof URL) && 'url' in input) {
    const reqObj = input as Request;
    if (!opts.method && reqObj.method) opts.method = reqObj.method;
    if (!opts.headers && reqObj.headers) {
      const merged: Record<string, string> = {};
      reqObj.headers.forEach((v, k) => {
        merged[k] = v;
      });
      opts.headers = merged;
    }
    if (!opts.body && reqObj.body && reqObj.method !== 'GET' && reqObj.method !== 'HEAD') {
      try {
        opts.body = Buffer.from(await reqObj.clone().arrayBuffer());
      } catch {
        // body already consumed
      }
    }
    if (!opts.signal && reqObj.signal) opts.signal = reqObj.signal;
    return { url: reqObj.url, opts };
  }
  return { url: input instanceof URL ? input : String(input), opts };
}

async function proxiedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const dispatcher = getOutboundDispatcher();
  const { url, opts } = await normalizeUndiciFetchInput(input, init);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (undiciFetch as any)(url, {
    ...opts,
    dispatcher,
  }) as Promise<Response>;
}

async function probeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const dispatcher = streamConfig.outboundProxyUrl ? getOutboundDispatcher() : probeDispatcher;
  const { url, opts } = await normalizeUndiciFetchInput(input, init);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (undiciFetch as any)(url, {
    ...opts,
    dispatcher,
  }) as Promise<Response>;
}

const PRIVACY_USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
];

function getUpstreamUaForUrl(targetUrl?: string): string {
  if (targetUrl) {
    if (/[?&]c=IOS(?:&|$)/i.test(targetUrl)) {
      return 'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)';
    }
    if (/[?&]c=ANDROID(?:_VR)?(?:&|$)/i.test(targetUrl)) {
      return 'com.google.android.youtube/19.29.37 (Linux; U; Android 14) gzip';
    }
  }
  return PRIVACY_USER_AGENTS[0];
}

function buildMaskedUpstreamHeaders(rangeHeader?: string, targetUrl?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': getUpstreamUaForUrl(targetUrl),
    Accept: '*/*',
    'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    'Sec-Fetch-Dest': 'video',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Site': 'cross-site',
  };
  if (rangeHeader) {
    headers['Range'] = rangeHeader;
  }
  return headers;
}

function isBlockedIpAddress(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '').toLowerCase();
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map((n) => parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('ff')) {
      return true;
    }
    return false;
  }
  return false;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === 'metadata.google.internal' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.localhost')
  ) {
    return true;
  }
  if (net.isIP(h)) {
    return isBlockedIpAddress(h);
  }
  return false;
}

async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('HTTP/HTTPS 以外のプロトコルは許可されていません');
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error('ローカルまたはプライベートネットワークへのアクセスは拒否されました');
  }
  if (!net.isIP(parsed.hostname)) {
    try {
      const lookups = await dns.lookup(parsed.hostname, { all: true });
      for (const rec of lookups) {
        if (isBlockedIpAddress(rec.address)) {
          throw new Error('プライベートIPアドレスへの接続はブロックされました');
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('ブロック')) throw err;
      // Ignore transient DNS lookup error; proxiedFetch enforces network rules
    }
  }
  return parsed;
}

function buildEduEmbedConfig(
  videoId: string,
  title = '',
  author = '',
  embeddable = true,
  lang = 'ja',
  reqOrigin?: string,
): EduEmbedConfig {
  const baseParams: Record<string, string> = {
    enablejsapi: '1',
    rel: '0',
    playsinline: '1',
    iv_load_policy: '3',
    modestbranding: '1',
    hl: lang,
    cc_lang_pref: lang,
  };
  if (reqOrigin && /^https?:\/\//i.test(reqOrigin)) {
    baseParams.origin = reqOrigin;
    baseParams.widget_referrer = reqOrigin;
  }

  const classroomParams = new URLSearchParams(baseParams);
  const kahootParams = new URLSearchParams({
    ...baseParams,
    autoplay: '1',
    controls: '1',
    fs: '1',
  });
  const eduParams = new URLSearchParams(baseParams);
  const nocookieParams = new URLSearchParams({
    ...baseParams,
    autoplay: '1',
    controls: '1',
    fs: '1',
  });

  const baseEduUrl = `https://www.youtubeeducation.com/embed/${encodeURIComponent(videoId)}`;

  return {
    videoId,
    title: title || `Video ${videoId}`,
    author: author || 'YouTube Education',
    classroomUrl: `${baseEduUrl}?${classroomParams.toString()}`,
    kahootUrl: `${baseEduUrl}?${kahootParams.toString()}`,
    nocookieUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?${nocookieParams.toString()}`,
    educationUrl: `${baseEduUrl}?${eduParams.toString()}`,
    embeddable,
    proxyFallbackAvailable: true,
    providerNote:
      '正規 YouTube Education (youtubeeducation.com) + IFrame API連携 + サーバープロキシEduフォールバック対応',
  };
}

let oauthState: YouTubeAuthStatus = { status: 'idle' };

function loadSavedOAuthTokens() {
  try {
    if (!fs.existsSync(OAUTH_CACHE_FILE)) return null;
    const raw = fs.readFileSync(OAUTH_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.access_token && parsed.refresh_token) return parsed;
  } catch {
    // ignore corrupt token cache
  }
  return null;
}

function saveOAuthTokens(tokens: unknown): void {
  try {
    fs.writeFileSync(OAUTH_CACHE_FILE, JSON.stringify(tokens), { mode: 0o600 });
  } catch {
    // ignore fs errors
  }
}

function clearSavedOAuthTokens(): void {
  try {
    if (fs.existsSync(OAUTH_CACHE_FILE)) fs.unlinkSync(OAUTH_CACHE_FILE);
  } catch {
    // ignore
  }
}

function clearVideoAndStreamCaches(): void {
  for (const key of edgeCache.keys()) {
    if (key.startsWith('video:') || key.startsWith('stream:') || key.startsWith('kuro4k:')) {
      edgeCache.delete(key);
    }
  }
}

interface MinterState {
  minter: WebPoMinter;
  visitorData: string;
  coldPot: string;
}

let minterPromise: Promise<MinterState | null> | null = null;
let minterReady = false;

function getWebPoMinter(): Promise<MinterState | null> {
  if (!minterPromise) {
    minterPromise = (async (): Promise<MinterState | null> => {
      try {
        const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
          url: 'https://www.youtube.com',
          referrer: 'https://www.youtube.com/',
        });
        const pageHtml = await (
          await proxiedFetch('https://www.youtube.com', {
            headers: { accept: '*/*', 'user-agent': USER_AGENT },
            signal: AbortSignal.timeout(5000),
          })
        ).text();

        const ytConfigStr = pageHtml.match(/ytcfg\.set\(({.+?})\);/s)?.[1];
        if (!ytConfigStr) return null;
        const ytCfg = JSON.parse(ytConfigStr);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (dom.window as any).yt = { config_: ytCfg };
        Object.assign(globalThis, {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          yt: (dom.window as any).yt,
          window: dom.window,
          document: dom.window.document,
          location: dom.window.location,
          origin: dom.window.origin,
        });
        if (!('navigator' in globalThis)) {
          Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator });
        }

        const initialAttestationData = pageHtml.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/);
        if (!initialAttestationData) return null;
        const json = parseLooseJSON(initialAttestationData[1]);
        const challengeResponse = json?.R;
        const interpreterUrl =
          challengeResponse?.bgChallenge?.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        if (!interpreterUrl) return null;

        const interpreterJs = await (
          await proxiedFetch(`https:${interpreterUrl}`, { signal: AbortSignal.timeout(5000) })
        ).text();
        new Function(interpreterJs)();

        const bg = await BotGuardClient.create({
          program: challengeResponse.bgChallenge.program,
          globalName: challengeResponse.bgChallenge.globalName,
          globalObject: globalThis,
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const webPoSignalOutput: any[] = [];
        const bgRes = await bg.snapshot({ webPoSignalOutput });
        const itRes = (await (
          await proxiedFetch(buildURL('GenerateIT', true), {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify(['O43z0dpjhgX20SCx4KAo', bgRes]),
            signal: AbortSignal.timeout(5000),
          })
        ).json()) as [string, number, number, string];

        const minter = await WebPoMinter.create(
          {
            integrityToken: itRes[0],
            estimatedTtlSecs: itRes[1],
            mintRefreshThreshold: itRes[2],
            websafeFallbackToken: itRes[3],
          },
          webPoSignalOutput,
        );
        const visitorData = String(ytCfg.VISITOR_DATA || '');
        const coldPot = visitorData ? await minter.mintAsWebsafeString(visitorData).catch(() => '') : '';
        minterReady = true;
        return {
          minter,
          visitorData,
          coldPot,
        };
      } catch {
        return null;
      }
    })();
  }
  return minterPromise;
}

let ytPromise: Promise<Innertube> | null = null;

function resetYtSession(): void {
  ytPromise = null;
  minterPromise = null;
  minterReady = false;
  clearVideoAndStreamCaches();
}

function attachOAuthListeners(yt: Innertube): void {
  yt.session.on('auth', (data) => {
    saveOAuthTokens(data.credentials);
    oauthState = { status: 'authorized' };
    clearVideoAndStreamCaches();
  });
  yt.session.on('update-credentials', (data) => {
    saveOAuthTokens(data.credentials);
    oauthState = { status: 'authorized' };
  });
  yt.session.on('auth-error', (err) => {
    oauthState = {
      status: 'error',
      error: err instanceof Error ? err.message : 'YouTube OAuth 認証に失敗しました',
    };
  });
}

function getYt(): Promise<Innertube> {
  if (!ytPromise) {
    ytPromise = (async () => {
      const po = await getWebPoMinter().catch(() => null);
      const yt = await Innertube.create({
        cache: new UniversalCache(false),
        generate_session_locally: true,
        lang: 'ja',
        location: 'JP',
        cookie: streamConfig.cookies || undefined,
        visitor_data: po?.visitorData || undefined,
        po_token: po?.coldPot || undefined,
        fetch: proxiedFetch,
      });
      attachOAuthListeners(yt);

      const savedTokens = loadSavedOAuthTokens();
      if (savedTokens) {
        try {
          await yt.session.signIn(savedTokens);
          if (yt.session.logged_in) {
            oauthState = { status: 'authorized' };
          }
        } catch {
          clearSavedOAuthTokens();
          oauthState = { status: 'idle' };
        }
      }
      return yt;
    })().catch((err) => {
      ytPromise = null;
      throw err;
    });
  }
  return ytPromise;
}

// Warm up immediately on boot so the first API call is fast
getYt().catch(() => {});

// ---------------------------------------------------------------------------
// Base64 Thumbnail Engine + In-Memory Stream Edge Ring Cache
// ---------------------------------------------------------------------------
const THUMB_BASE64_MAX = 2000;
const thumbBase64Cache = new Map<string, { dataUri: string; base64: string; buf: Buffer; expiresAt: number }>();
const thumbInFlight = new Map<string, Promise<{ dataUri: string; base64: string; buf: Buffer } | null>>();

function getCachedThumbBase64(videoId: string, quality: string): { dataUri: string; base64: string; buf: Buffer } | null {
  const key = `${videoId}:${quality}`;
  const entry = thumbBase64Cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    thumbBase64Cache.delete(key);
    return null;
  }
  thumbBase64Cache.delete(key);
  thumbBase64Cache.set(key, entry);
  return entry;
}

function setCachedThumbBase64(videoId: string, quality: string, buf: Buffer): { dataUri: string; base64: string; buf: Buffer } {
  const key = `${videoId}:${quality}`;
  if (thumbBase64Cache.size >= THUMB_BASE64_MAX) {
    const oldest = thumbBase64Cache.keys().next().value;
    if (oldest !== undefined) thumbBase64Cache.delete(oldest);
  }
  const base64 = buf.toString('base64');
  const dataUri = `data:image/jpeg;base64,${base64}`;
  const entry = { dataUri, base64, buf, expiresAt: Date.now() + 1_800_000 };
  thumbBase64Cache.set(key, entry);
  return entry;
}

async function fetchThumbnailBase64(
  videoId: string,
  requested = 'mqdefault',
): Promise<{ dataUri: string; base64: string; buf: Buffer } | null> {
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) return null;
  const cached = getCachedThumbBase64(videoId, requested);
  if (cached) return cached;

  const flightKey = `${videoId}:${requested}`;
  const existing = thumbInFlight.get(flightKey);
  if (existing) return existing;

  const job = (async () => {
    const order =
      requested === 'maxresdefault' || requested === 'maxres'
        ? ['maxresdefault', 'sddefault', 'hqdefault', 'mqdefault']
        : requested === 'sddefault'
          ? ['sddefault', 'hqdefault', 'mqdefault']
          : requested === 'hqdefault' || requested === 'high'
            ? ['hqdefault', 'mqdefault']
            : [requested, 'mqdefault', 'hqdefault'];

    for (const q of order) {
      try {
        const upstream = await proxiedFetch(`https://i.ytimg.com/vi/${videoId}/${q}.jpg`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(2200),
        });
        if (upstream.ok) {
          const buf = Buffer.from(await upstream.arrayBuffer());
          if (buf.length > 300) {
            return setCachedThumbBase64(videoId, requested, buf);
          }
        }
      } catch {
        // try fallback quality
      }
    }

    const invMirrors = getRankedExternalCandidates(
      'invidious',
      FALLBACK_INVIDIOUS_HOSTS.slice(0, 3).map((h) => `https://${h}`),
    ).slice(0, 2);
    for (const host of invMirrors) {
      try {
        const upstream = await proxiedFetch(`${host}/vi/${videoId}/mqdefault.jpg`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(2000),
        });
        if (upstream.ok) {
          const buf = Buffer.from(await upstream.arrayBuffer());
          if (buf.length > 300) {
            return setCachedThumbBase64(videoId, requested, buf);
          }
        }
      } catch {
        // continue
      }
    }
    return null;
  })().finally(() => {
    thumbInFlight.delete(flightKey);
  });

  thumbInFlight.set(flightKey, job);
  return job;
}

function buildThumbnails(videoId: string, dataUri?: string): VideoThumbnail[] {
  if (dataUri) {
    return [
      { quality: 'maxres', url: dataUri, width: 1280, height: 720 },
      { quality: 'maxresdefault', url: dataUri, width: 1280, height: 720 },
      { quality: 'sddefault', url: dataUri, width: 640, height: 480 },
      { quality: 'high', url: dataUri, width: 480, height: 360 },
      { quality: 'medium', url: dataUri, width: 320, height: 180 },
      { quality: 'default', url: dataUri, width: 120, height: 90 },
    ];
  }
  return [
    { quality: 'maxres', url: `/api/v1/thumbnail/${videoId}/maxresdefault`, width: 1280, height: 720 },
    { quality: 'maxresdefault', url: `/api/v1/thumbnail/${videoId}/maxresdefault`, width: 1280, height: 720 },
    { quality: 'sddefault', url: `/api/v1/thumbnail/${videoId}/sddefault`, width: 640, height: 480 },
    { quality: 'high', url: `/api/v1/thumbnail/${videoId}/hqdefault`, width: 480, height: 360 },
    { quality: 'medium', url: `/api/v1/thumbnail/${videoId}/mqdefault`, width: 320, height: 180 },
    { quality: 'default', url: `/api/v1/thumbnail/${videoId}/default`, width: 120, height: 90 },
  ];
}

async function hydrateBase64Thumbnails<T extends { videoId: string; videoThumbnails: VideoThumbnail[]; thumbnailBase64?: string }>(
  items: T[],
  quality = 'mqdefault',
): Promise<T[]> {
  if (!items.length) return items;
  const CONCURRENCY = 16;
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx];
      if (!item?.videoId) continue;
      if (item.thumbnailBase64?.startsWith('data:image/')) {
        item.videoThumbnails = buildThumbnails(item.videoId, item.thumbnailBase64);
        continue;
      }
      const thumb = await fetchThumbnailBase64(item.videoId, quality).catch(() => null);
      if (thumb) {
        item.thumbnailBase64 = thumb.dataUri;
        item.videoThumbnails = buildThumbnails(item.videoId, thumb.dataUri);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker()));
  return items;
}

const STREAM_CHUNK_BYTES = 262_144; // 256 KB ultra-fast RAM blocks
const STREAM_CHUNK_MAX = 384; // ~96 MB RAM ring cache
interface CachedStreamChunk {
  buf: Buffer;
  totalSize: number;
  contentType: string;
  expiresAt: number;
}
const streamChunkCache = new Map<string, CachedStreamChunk>();
const streamMetaInfo = new Map<string, { totalSize: number; contentType: string; expiresAt: number }>();
const streamChunkInFlight = new Map<string, Promise<CachedStreamChunk | null>>();

function getStreamChunkCached(videoId: string, itag: string, chunkIdx: number): CachedStreamChunk | null {
  const key = `${videoId}:${itag}:${chunkIdx}`;
  const entry = streamChunkCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    streamChunkCache.delete(key);
    return null;
  }
  streamChunkCache.delete(key);
  streamChunkCache.set(key, entry);
  return entry;
}

function setStreamChunkCached(
  videoId: string,
  itag: string,
  chunkIdx: number,
  buf: Buffer,
  totalSize: number,
  contentType: string,
): CachedStreamChunk {
  const key = `${videoId}:${itag}:${chunkIdx}`;
  if (streamChunkCache.size >= STREAM_CHUNK_MAX) {
    const oldest = streamChunkCache.keys().next().value;
    if (oldest !== undefined) streamChunkCache.delete(oldest);
  }
  const expiresAt = Date.now() + 900_000;
  const entry: CachedStreamChunk = { buf, totalSize, contentType, expiresAt };
  streamChunkCache.set(key, entry);
  if (totalSize > 0) {
    streamMetaInfo.set(`${videoId}:${itag}`, { totalSize, contentType, expiresAt });
  }
  return entry;
}

function proxyMediaUrl(rawUrl?: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  if (rawUrl.startsWith('/api/') || rawUrl.startsWith('data:')) return rawUrl;
  const normalized = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
  if (!/^https?:\/\//i.test(normalized)) return '';
  return `/api/v1/media-proxy?url=${encodeURIComponent(normalized)}`;
}

function parseDurationToSeconds(text?: string | number | null): number {
  if (typeof text === 'number' && Number.isFinite(text)) return text;
  if (!text || typeof text !== 'string') return 0;
  const parts = text.trim().split(':').map((p) => Number(p.replace(/[^\d]/g, '')));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function parseViewCount(text?: string | number | null): number {
  if (typeof text === 'number' && Number.isFinite(text)) return text;
  if (!text || typeof text !== 'string') return 0;
  const cleaned = text.replace(/,/g, '').trim();
  const numMatch = cleaned.match(/([\d.]+)\s*(万|億|K|M|B)?/i);
  if (!numMatch) {
    const digits = Number(cleaned.replace(/[^\d]/g, ''));
    return Number.isFinite(digits) ? digits : 0;
  }
  const base = parseFloat(numMatch[1]);
  const unit = (numMatch[2] || '').toUpperCase();
  if (unit === '万') return Math.round(base * 10_000);
  if (unit === '億') return Math.round(base * 100_000_000);
  if (unit === 'K') return Math.round(base * 1_000);
  if (unit === 'M') return Math.round(base * 1_000_000);
  if (unit === 'B') return Math.round(base * 1_000_000_000);
  return Math.round(base);
}

function decodeHtmlEntitiesDeep(raw: string): string {
  if (!raw) return '';
  let out = raw;
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    '#39': "'",
    '#039': "'",
    nbsp: ' ',
    ensp: ' ',
    emsp: ' ',
    hellip: '…',
    mdash: '—',
    ndash: '–',
    laquo: '«',
    raquo: '»',
    yen: '¥',
    copy: '©',
    reg: '®',
  };
  for (let pass = 0; pass < 3; pass++) {
    const next = out
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#(\d+);/g, (_, dec) => {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&([a-z0-9#]+);/gi, (full, key) => {
        const mapped = named[key.toLowerCase()];
        return mapped !== undefined ? mapped : full;
      });
    if (next === out) break;
    out = next;
  }
  return out.replace(/\uFFFD+/g, '').trim();
}

function decodeBufferTextSafe(buf: Buffer, contentTypeHeader = ''): { text: string; charset: string } {
  const ctMatch = /charset=([a-zA-Z0-9._-]+)/i.exec(contentTypeHeader);
  let charset = (ctMatch?.[1] || '').toLowerCase();
  if (!charset) {
    const headLatin = buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1');
    const metaMatch =
      headLatin.match(/<meta[^>]+charset=["']?([a-zA-Z0-9._-]+)/i) ||
      headLatin.match(/content=["'][^"']*charset=([a-zA-Z0-9._-]+)/i);
    charset = (metaMatch?.[1] || 'utf-8').toLowerCase();
  }
  const normalized =
    charset === 'shift-jis' || charset === 'shift_jis' || charset === 'sjis' || charset === 'x-sjis'
      ? 'shift_jis'
      : charset === 'euc-jp' || charset === 'euc_jp'
        ? 'euc-jp'
        : charset === 'iso-8859-1' || charset === 'latin1'
          ? 'iso-8859-1'
          : 'utf-8';
  try {
    return {
      text: new TextDecoder(normalized, { fatal: false }).decode(buf),
      charset: normalized,
    };
  } catch {
    return {
      text: buf.toString('utf8'),
      charset: 'utf-8',
    };
  }
}

function formatJapaneseDateFromMs(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${y}/${String(m).padStart(2, '0')}/${String(day).padStart(2, '0')}`;
}

function formatRelativeAgoFromMs(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'たった今';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}時間前`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)}日前`;
  if (diffSec < 86400 * 365) return `${Math.floor(diffSec / (86400 * 30))}か月前`;
  return `${Math.floor(diffSec / (86400 * 365))}年前`;
}

function formatCleanDateLabel(rawInput?: string | number | null, fallbackEpochSec?: number): string {
  const raw = rawInput == null ? '' : decodeHtmlEntitiesDeep(String(rawInput)).replace(/\s+/g, ' ').trim();

  if (raw) {
    // Reject obvious mojibake or non-JP/non-Latin garbled relative strings (like Arabic "2 السنة منذ" or "????")
    const hasGarbled = /[\uFFFD?]/.test(raw) && !/^https?:/i.test(raw);
    const hasNonJpLatinScript = /[\u0600-\u06FF\u0400-\u04FF\u0590-\u05FF\u0900-\u097F]/.test(raw);

    if (!hasGarbled && !hasNonJpLatinScript) {
      // ISO timestamp or YYYY-MM-DD / YYYY/MM/DD
      if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(raw)) {
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed)) {
          return formatJapaneseDateFromMs(parsed);
        }
      }
      // Standard Japanese relative date: e.g. "2 年前", "3日前", "5か月前", "1時間前"
      const jpRel = raw.match(/(\d+)\s*(秒|分|時間|日|週間|か?月|年)\s*前/);
      if (jpRel) {
        return `${jpRel[1]}${jpRel[2].replace('か月', 'か月')}前`;
      }
      if (/^\d{4}年\d{1,2}月\d{1,2}日/.test(raw)) {
        return raw.replace(/年0?(\d{1,2})月0?(\d{1,2})日/, '年$1月$2日');
      }
      // English relative date: e.g. "2 years ago", "3 days ago", "edited 1 month ago"
      const enRel = raw.match(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago/i);
      if (enRel) {
        const unitMap: Record<string, string> = {
          second: '秒前',
          minute: '分前',
          hour: '時間前',
          day: '日前',
          week: '週間前',
          month: 'か月前',
          year: '年前',
        };
        const suffix = unitMap[enRel[2].toLowerCase()] || '前';
        const edited = /edited/i.test(raw) ? ' (編集済み)' : '';
        return `${enRel[1]}${suffix}${edited}`;
      }
      // English Streamed/Premiered date e.g. "Oct 12, 2023"
      const parsedEn = Date.parse(raw);
      if (Number.isFinite(parsedEn) && parsedEn > 946_684_800_000) {
        return formatJapaneseDateFromMs(parsedEn);
      }
      // Clean pure JP/alphanumeric date string
      if (/^[\u3040-\u30FF\u4E00-\u9FFFa-zA-Z0-9\s/.\-:()年月日]+$/.test(raw)) {
        return raw;
      }
    }
  }

  if (typeof fallbackEpochSec === 'number' && Number.isFinite(fallbackEpochSec) && fallbackEpochSec > 946_684_800) {
    const ms = fallbackEpochSec > 1e12 ? fallbackEpochSec : fallbackEpochSec * 1000;
    return formatRelativeAgoFromMs(ms);
  }
  return '';
}

function asText(val: unknown): string {
  if (typeof val === 'string') return decodeHtmlEntitiesDeep(val);
  if (val && typeof val === 'object') {
    const obj = val as { text?: unknown; content?: unknown; toString?: () => string };
    if (typeof obj.text === 'string') return decodeHtmlEntitiesDeep(obj.text);
    if (obj.text !== undefined) return asText(obj.text);
    if (typeof obj.content === 'string') return decodeHtmlEntitiesDeep(obj.content);
    if (typeof obj.toString === 'function') {
      const s = obj.toString();
      if (s && s !== '[object Object]') return decodeHtmlEntitiesDeep(s);
    }
  }
  return val == null ? '' : decodeHtmlEntitiesDeep(String(val));
}

function escapeHtml(str: unknown): string {
  return asText(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function textToHtml(text: unknown): string {
  return escapeHtml(text).replace(/\n/g, '<br>');
}

function formatViewsLabel(count: number): string {
  if (!count) return '0 views';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M views`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K views`;
  return `${count.toLocaleString()} views`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapRawVideoItem(v: any): SearchVideoItem | null {
  if (!v) return null;

  // Handle YouTube LockupView (used by modern watch_next_feed / related videos)
  if (v.type === 'LockupView' || v.content_id) {
    if (v.content_type && v.content_type !== 'VIDEO') return null;
    const lockupId = typeof v.content_id === 'string' ? v.content_id : '';
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(lockupId)) return null;

    const title = asText(v?.metadata?.title) || 'Untitled Video';
    const rows = Array.isArray(v?.metadata?.metadata?.metadata_rows)
      ? v.metadata.metadata.metadata_rows
      : [];
    const author = asText(rows[0]?.metadata_parts?.[0]?.text) || 'YouTube Creator';
    const authorId =
      asText(v?.metadata?.image?.decorated_avatar_view_model?.renderer_context?.command_context?.on_tap?.innertube_command?.browse_endpoint?.browse_id) ||
      asText(rows[0]?.metadata_parts?.[0]?.text?.endpoint?.payload?.browseId) ||
      '';
    const metaParts = Array.isArray(rows[1]?.metadata_parts) ? rows[1].metadata_parts : [];
    const viewText = asText(metaParts[0]?.text) || '';
    const publishedText = formatCleanDateLabel(asText(metaParts[1]?.text));
    const viewCount = parseViewCount(viewText);

    let durationText = '';
    const overlays = Array.isArray(v?.content_image?.overlays) ? v.content_image.overlays : [];
    for (const ov of overlays) {
      const badgeText = asText(ov?.badges?.[0]?.text);
      if (badgeText && /\d+:\d+/.test(badgeText)) {
        durationText = badgeText;
        break;
      }
    }
    const lengthSeconds = parseDurationToSeconds(durationText);
    const is4k = /\b(4k|8k|2160p|uhd|hdr)\b/i.test(title);

    return {
      type: 'video',
      title,
      videoId: lockupId,
      author,
      authorId,
      authorUrl: authorId ? `/channel/${authorId}` : '',
      authorVerified: false,
      videoThumbnails: buildThumbnails(lockupId),
      description: '',
      descriptionHtml: '',
      viewCount,
      viewCountText: viewText || formatViewsLabel(viewCount),
      published: Math.floor(Date.now() / 1000),
      publishedText,
      lengthSeconds,
      liveNow: durationText.toUpperCase() === 'LIVE',
      is4k,
      authorThumbnails: [],
    };
  }

  const videoId = v?.id || v?.video_id;
  if (!videoId || typeof videoId !== 'string') return null;

  const title = asText(v?.title) || 'Untitled Video';
  const author = asText(v?.author?.name || v?.author) || 'Unknown Creator';
  const authorId = asText(v?.author?.id);
  const viewText =
    asText(v?.view_count?.text ?? v?.short_view_count?.text) ||
    (typeof v?.view_count === 'number' ? formatViewsLabel(v.view_count) : '');
  const viewCount = parseViewCount(viewText || v?.view_count);
  const lengthSeconds =
    typeof v?.duration?.seconds === 'number'
      ? v.duration.seconds
      : parseDurationToSeconds(asText(v?.duration));
  const publishedText = formatCleanDateLabel(asText(v?.published));
  const desc = asText(v?.description_snippet) || asText(v?.snippets?.[0]?.text);
  const badges: string[] = Array.isArray(v?.badges)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ? v.badges.map((b: any) => asText(b?.label || b?.text)).filter(Boolean)
    : [];
  const is4k =
    /\b(4k|8k|2160p|uhd|hdr)\b/i.test(title) ||
    badges.some((b) => /4k|uhd|hdr/i.test(b));

  const authorThumb = v?.author?.thumbnails?.[0]?.url;

  return {
    type: 'video',
    title,
    videoId,
    author,
    authorId,
    authorUrl: authorId ? `/channel/${authorId}` : '',
    authorVerified: Boolean(v?.author?.is_verified || v?.author?.is_verified_artist),
    videoThumbnails: buildThumbnails(videoId),
    description: desc,
    descriptionHtml: textToHtml(desc),
    viewCount,
    viewCountText: viewText || formatViewsLabel(viewCount),
    published: Math.floor(Date.now() / 1000),
    publishedText,
    lengthSeconds,
    liveNow: Boolean(v?.is_live),
    is4k,
    authorThumbnails: authorThumb
      ? [{ url: proxyMediaUrl(authorThumb), width: 68, height: 68 }]
      : [],
  };
}

// ---------------------------------------------------------------------------
// High-Performance Multi-Source Invidious + Zernio + Piped Live Node Engine
// ---------------------------------------------------------------------------
const FALLBACK_INVIDIOUS_HOSTS = [
  'inv.nadeko.net',
  'invidious.nerdvpn.de',
  'yewtu.be',
  'invidious.fdn.fr',
  'invidious.perennialte.ch',
  'iv.melmac.space',
  'yt.chocolatemoo53.com',
  'invidious.jing.rocks',
  'inv.tux.pizza',
  'invidious.protokolla.fi',
  'iv.datura.network',
  'invidious.lunar.icu',
  'invidious.materialio.us',
  'invidious.snopyta.org',
  'invidious.tiekoetter.com',
  'inv.in.projectsegfau.lt',
  'invidious.projectsegfau.lt',
  'inv.us.projectsegfau.lt',
  'invidious.privacydev.net',
  'vid.puffyan.us',
  'yt.artemislena.eu',
  'invidious.flokinet.to',
  'invidious.drgns.space',
  'inv.bp.projectsegfau.lt',
  'invidious.esmailelbob.xyz',
  'invidious.einfachzocken.eu',
  'invidious.io.lol',
  'inv.riverside.rocks',
  'yt.funami.tech',
  'invidious.private.coffee',
  'inv.zzls.xyz',
  'invidious.kavin.rocks',
  'invidious.namazso.eu',
  'yt.oelrichsgarcia.de',
  'invidious.dhusch.de',
  'invidious.no-logs.com',
  'inv.vern.cc',
  'invidious.baczek.me',
  'inv.odyssey346.dev',
  'invidious.sethforprivacy.com',
];

const CURATED_PIPED_NODES = [
  { name: 'Piped Kavin', url: 'https://pipedapi.kavin.rocks', region: 'EU-Global' },
  { name: 'Piped Kavin Libre', url: 'https://pipedapi-libre.kavin.rocks', region: 'EU-Global' },
  { name: 'Piped Leptons', url: 'https://pipedapi.leptons.xyz', region: 'EU-DE' },
  { name: 'Piped AdminForge', url: 'https://pipedapi.adminforge.de', region: 'EU-DE' },
  { name: 'Piped PrivateCoffee', url: 'https://api.piped.private.coffee', region: 'EU-AT' },
  { name: 'Piped Ducks', url: 'https://pipedapi.ducks.party', region: 'EU' },
  { name: 'Piped MooMoo', url: 'https://pipedapi.moomoo.me', region: 'US' },
  { name: 'Piped Darkness', url: 'https://pipedapi.darkness.services', region: 'EU' },
  { name: 'Piped ReallyAwesome', url: 'https://pipedapi.reallyaweso.me', region: 'EU' },
  { name: 'Piped PrivacyDE', url: 'https://piped-api.privacy.com.de', region: 'EU-DE' },
  { name: 'Piped SMNZ', url: 'https://pipedapi.smnz.de', region: 'EU-DE' },
  { name: 'Piped Syncpundit', url: 'https://pipedapi.syncpundit.io', region: 'US' },
  { name: 'Piped ProjectSegfault', url: 'https://api.piped.projectsegfau.lt', region: 'EU' },
  { name: 'Piped Segfault IN', url: 'https://pipedapi.in.projectsegfau.lt', region: 'IN' },
  { name: 'Piped Drgns', url: 'https://pipedapi.drgns.space', region: 'US' },
  { name: 'Piped Owo', url: 'https://pipedapi.owo.si', region: 'EU' },
  { name: 'Piped Codespace', url: 'https://piped-api.codespace.cz', region: 'EU-CZ' },
  { name: 'Piped OrangeNet', url: 'https://pipedapi.orangenet.cc', region: 'EU' },
  { name: 'Piped YT', url: 'https://api.piped.yt', region: 'EU' },
  { name: 'Piped Nosebs', url: 'https://pipedapi.nosebs.ru', region: 'RU' },
  { name: 'Piped Tokhmi', url: 'https://pipedapi.tokhmi.xyz', region: 'US' },
  { name: 'Piped R4fo', url: 'https://pipedapi.r4fo.com', region: 'EU' },
];

const CURATED_POKETUBE_AND_HYPERS = [
  { id: 'poketube-main', name: 'PokeTube (poketube.fun)', url: 'https://poketube.fun', category: 'poketube' as const, probePath: '/api/video/download?v=aqz-KE-bpKQ&q=18', region: 'Global' },
  { id: 'poketube-comp', name: 'PokeTube Companion (invid-api.poketube.fun)', url: 'https://invid-api.poketube.fun/companion', category: 'poketube' as const, probePath: '/api/manifest/dash/id/aqz-KE-bpKQ', region: 'Global' },
  { id: 'viewtube-main', name: 'ViewTube (viewtube.io)', url: 'https://viewtube.io', category: 'proxy' as const, probePath: '/api/v1/stats', region: 'Global' },
  { id: 'viewtube-ch', name: 'ViewTube CH (vt.ra-phi.ch)', url: 'https://vt.ra-phi.ch', category: 'proxy' as const, probePath: '/', region: 'CH' },
  { id: 'cloudtube-moe', name: 'CloudTube (tube.cadence.moe)', url: 'https://tube.cadence.moe', category: 'proxy' as const, probePath: '/', region: 'Global' },
  { id: 'cloudtube-de', name: 'CloudTube DE (tube.boritsch.de)', url: 'https://tube.boritsch.de', category: 'proxy' as const, probePath: '/', region: 'DE' },
  { id: 'piped-web-kavin', name: 'Piped Frontend (piped.video)', url: 'https://piped.video', category: 'piped' as const, probePath: '/', region: 'Global' },
  { id: 'piped-web-admin', name: 'Piped AdminForge Web', url: 'https://piped.adminforge.de', category: 'piped' as const, probePath: '/', region: 'DE' },
  { id: 'piped-web-ducks', name: 'Piped Ducks Web', url: 'https://piped.ducks.party', category: 'piped' as const, probePath: '/', region: 'EU' },
  { id: 'piped-web-coffee', name: 'Piped PrivateCoffee Web', url: 'https://piped.private.coffee', category: 'piped' as const, probePath: '/', region: 'AT' },
  { id: 'hyperpipe-surge', name: 'Hyperpipe Surge', url: 'https://hyperpipe.surge.sh', category: 'hyperpipe' as const, probePath: '/', region: 'Global' },
  { id: 'hyperpipe-admin', name: 'Hyperpipe AdminForge', url: 'https://music.adminforge.de', category: 'hyperpipe' as const, probePath: '/', region: 'DE' },
  { id: 'hyperpipe-pfcd', name: 'Hyperpipe PFCD', url: 'https://music.pfcd.me', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
  { id: 'hyperpipe-drgns', name: 'Hyperpipe Drgns', url: 'https://hyperpipe.drgns.space', category: 'hyperpipe' as const, probePath: '/', region: 'US' },
  { id: 'hyperpipe-segfault', name: 'Hyperpipe Segfault', url: 'https://hyperpipe.projectsegfau.lt', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
  { id: 'hyperpipe-ggtyler', name: 'Hyperpipe GGTyler', url: 'https://hp.ggtyler.dev', category: 'hyperpipe' as const, probePath: '/', region: 'US' },
  { id: 'hyperpipe-lunar', name: 'Hyperpipe Lunar', url: 'https://hyperpipe.lunar.icu', category: 'hyperpipe' as const, probePath: '/', region: 'DE' },
  { id: 'hyperpipe-ngn', name: 'Hyperpipe NGN', url: 'https://hp.ngn.tf', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
  { id: 'hyperpipe-ducks', name: 'Hyperpipe Ducks', url: 'https://hyperpipe.ducks.party', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
  { id: 'hyperpipe-darkness', name: 'Hyperpipe Darkness', url: 'https://hyperpipe.darkness.services', category: 'hyperpipe' as const, probePath: '/', region: 'EU' },
];

const ZERNIO_DISCOVERY_BASES = [
  { id: 'zernio-api', name: 'Zernio API (api.zernio.com)', url: 'https://api.zernio.com', region: 'Global' },
  { id: 'zernio-web', name: 'Zernio Gateway (zernio.com)', url: 'https://zernio.com', region: 'Global' },
  { id: 'zernio-app', name: 'Zernio Edge (app.zernio.com)', url: 'https://app.zernio.com', region: 'Global' },
];

interface ExternalNodeHealthRecord {
  url: string;
  category: 'invidious' | 'zernio' | 'piped' | 'poketube' | 'hyperpipe' | 'proxy';
  alive: boolean;
  streamVerified: boolean;
  latencyMs: number;
  score: number;
  statusCode: number | null;
  lastCheckedAt: number;
  consecutiveFailures: number;
  region?: string;
  version?: string;
  cors?: boolean;
  note?: string;
}

const externalNodeRegistry = new Map<string, ExternalNodeHealthRecord>();

function recordExternalNodeOutcome(
  url: string,
  category: ExternalNodeHealthRecord['category'],
  ok: boolean,
  streamVerified: boolean,
  latencyMs: number,
  statusCode: number | null,
  extra?: Partial<ExternalNodeHealthRecord>,
): void {
  const cleanUrl = url.replace(/\/+$/, '');
  const prev = externalNodeRegistry.get(cleanUrl);
  const failures = ok ? 0 : (prev?.consecutiveFailures ?? 0) + 1;
  const ewmaLatency = prev && prev.latencyMs > 0 ? Math.round(prev.latencyMs * 0.4 + latencyMs * 0.6) : latencyMs;

  let score = 0;
  if (ok) {
    score = 55;
    if (streamVerified) score += 35;
    if (ewmaLatency < 400) score += 10;
    else if (ewmaLatency < 1000) score += 6;
    else if (ewmaLatency < 2000) score += 2;
  } else if (statusCode === 401 || statusCode === 403) {
    score = category === 'zernio' ? 40 : Math.max(0, 15 - failures * 5);
  } else {
    score = Math.max(0, (prev?.score ?? 10) - failures * 15);
  }

  externalNodeRegistry.set(cleanUrl, {
    url: cleanUrl,
    category,
    alive: ok,
    streamVerified: streamVerified || Boolean(ok && prev?.streamVerified),
    latencyMs: ewmaLatency,
    score: Math.min(100, Math.max(0, score)),
    statusCode,
    lastCheckedAt: Date.now(),
    consecutiveFailures: failures,
    region: extra?.region ?? prev?.region,
    version: extra?.version ?? prev?.version,
    cors: extra?.cors ?? prev?.cors ?? true,
    note: extra?.note ?? prev?.note,
  });
}

async function discoverDynamicExternalPools(customInvidiousUrl?: string, customZernioUrl?: string): Promise<{
  invidious: { domain: string; uri: string; region: string; cors: boolean; uptimeHint: number }[];
  piped: { name: string; url: string; region: string }[];
  zernio: { id: string; name: string; url: string; region: string }[];
  other: { id: string; name: string; url: string; category: 'poketube' | 'hyperpipe' | 'proxy' | 'piped'; probePath: string; region: string }[];
}> {
  const invMap = new Map<string, { domain: string; uri: string; region: string; cors: boolean; uptimeHint: number }>();
  const seenUrls = new Set<string>();

  if (customInvidiousUrl && /^https?:\/\//i.test(customInvidiousUrl)) {
    const clean = customInvidiousUrl.replace(/\/+$/, '');
    seenUrls.add(clean);
    invMap.set(clean, { domain: `${clean.replace(/^https?:\/\//, '')} (カスタム)`, uri: clean, region: 'Custom', cors: true, uptimeHint: 100 });
  }
  if (streamConfig.customUpstreamUrl && /^https?:\/\//i.test(streamConfig.customUpstreamUrl)) {
    const clean = streamConfig.customUpstreamUrl.replace(/\/+$/, '');
    seenUrls.add(clean);
    invMap.set(clean, { domain: `${clean.replace(/^https?:\/\//, '')} (接続設定)`, uri: clean, region: 'Custom', cors: true, uptimeHint: 99 });
  }

  const pipedMap = new Map<string, { name: string; url: string; region: string }>();
  for (const p of CURATED_PIPED_NODES) {
    pipedMap.set(p.url, p);
    seenUrls.add(p.url);
  }

  const otherMap = new Map<string, { id: string; name: string; url: string; category: 'poketube' | 'hyperpipe' | 'proxy' | 'piped'; probePath: string; region: string }>();
  for (const o of CURATED_POKETUBE_AND_HYPERS) {
    otherMap.set(o.url, o);
    seenUrls.add(o.url);
  }

  const [invRes, invMdRes, pipedMdRes, libRedirectRes, mendelRes] = await Promise.allSettled([
    probeFetch('https://api.invidious.io/instances.json?sort_by=health', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2500),
    }),
    probeFetch('https://raw.githubusercontent.com/iv-org/documentation/master/docs/instances.md', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2500),
    }),
    probeFetch('https://raw.githubusercontent.com/TeamPiped/documentation/main/content/docs/public-instances/index.md', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2500),
    }),
    probeFetch('https://raw.githubusercontent.com/libredirect/instances/main/data.json', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2800),
    }),
    probeFetch('https://raw.githubusercontent.com/mendel5/alternative-front-ends/main/README.md', {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(2500),
    }),
  ]);

  if (invRes.status === 'fulfilled' && invRes.value.ok) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const list = (await invRes.value.json()) as [string, any][];
      for (const [domain, meta] of list) {
        if (meta?.type === 'https') {
          const uri = String(meta.uri || `https://${domain}`).replace(/\/+$/, '');
          const ratio = Number(meta?.monitor?.['30dRatio']?.ratio ?? meta?.monitor?.['7dRatio']?.ratio ?? 90);
          if (!invMap.has(uri)) {
            seenUrls.add(uri);
            invMap.set(uri, {
              domain,
              uri,
              region: String(meta.region || 'Global'),
              cors: Boolean(meta.cors),
              uptimeHint: Number.isFinite(ratio) ? ratio : 85,
            });
          }
        }
      }
    } catch {
      // ignore json error
    }
  }

  if (invMdRes.status === 'fulfilled' && invMdRes.value.ok) {
    try {
      const md = await invMdRes.value.text();
      const matches = md.match(/https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      for (const m of matches) {
        const clean = m.replace(/\/+$/, '');
        if (/github|wikipedia|invidious\.io|uptime\./i.test(clean)) continue;
        if (!invMap.has(clean)) {
          seenUrls.add(clean);
          invMap.set(clean, { domain: clean.replace(/^https?:\/\//, ''), uri: clean, region: 'Global', cors: true, uptimeHint: 80 });
        }
      }
    } catch {
      // ignore
    }
  }

  if (pipedMdRes.status === 'fulfilled' && pipedMdRes.value.ok) {
    try {
      const md = await pipedMdRes.value.text();
      const matches = md.match(/https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      for (const m of matches) {
        const clean = m.replace(/\/+$/, '');
        if (/github|piped\.video/i.test(clean)) continue;
        if (!pipedMap.has(clean)) {
          seenUrls.add(clean);
          pipedMap.set(clean, { name: `Piped (${clean.replace(/^https?:\/\//, '')})`, url: clean, region: 'Global' });
        }
      }
    } catch {
      // ignore
    }
  }

  if (libRedirectRes.status === 'fulfilled' && libRedirectRes.value.ok) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const lr = (await libRedirectRes.value.json()) as Record<string, { clearnet?: string[] }>;
      const addFromLr = (
        key: string,
        handler: (clean: string) => void,
      ) => {
        const arr = lr?.[key]?.clearnet;
        if (!Array.isArray(arr)) return;
        for (const raw of arr) {
          if (typeof raw !== 'string' || !raw.startsWith('https://')) continue;
          const clean = raw.replace(/\/+$/, '');
          if (seenUrls.has(clean)) continue;
          seenUrls.add(clean);
          handler(clean);
        }
      };

      addFromLr('invidious', (clean) => {
        invMap.set(clean, { domain: clean.replace(/^https?:\/\//, ''), uri: clean, region: 'Global', cors: true, uptimeHint: 80 });
      });
      addFromLr('piped', (clean) => {
        pipedMap.set(clean, { name: `Piped (${clean.replace(/^https?:\/\//, '')})`, url: clean, region: 'Global' });
      });
      addFromLr('hyperpipe', (clean) => {
        otherMap.set(clean, { id: `hp-${otherMap.size}`, name: `Hyperpipe (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'hyperpipe', probePath: '/', region: 'Global' });
      });
      addFromLr('poketube', (clean) => {
        otherMap.set(clean, { id: `pt-${otherMap.size}`, name: `PokeTube (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'poketube', probePath: '/', region: 'Global' });
      });
      for (const k of ['materialious', 'pipedMaterial', 'viewtube', 'cloudtube']) {
        addFromLr(k, (clean) => {
          otherMap.set(clean, { id: `ytfe-${otherMap.size}`, name: `${k} (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'proxy', probePath: '/', region: 'Global' });
        });
      }
      // Fill up external search/proxy pool to 420+ candidates across LibRedirect privacy relays
      const extraLrKeys = [
        'searxng',
        'librey',
        'whoogle',
        'mozhi',
        'lingva',
        'libreTranslate',
        'simplyTranslate',
        'pixivFe',
        'rimgo',
        'nitter',
        'redlib',
        'proxiTok',
        'proxigram',
        'scribe',
        'quetre',
        'anonymousOverflow',
        'breezeWiki',
        'dumb',
        'safetwitch',
        'send',
        ...Object.keys(lr || {}),
      ];
      for (const k of extraLrKeys) {
        addFromLr(k, (clean) => {
          if (invMap.size + pipedMap.size + otherMap.size >= 430) return;
          otherMap.set(clean, { id: `proxy-${otherMap.size}`, name: `Public Relay (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'proxy', probePath: '/', region: 'Global' });
        });
      }
    } catch {
      // ignore
    }
  }

  if (mendelRes.status === 'fulfilled' && mendelRes.value.ok) {
    try {
      const md = await mendelRes.value.text();
      const ytSec = md.slice(Math.max(0, md.indexOf('YouTube')), Math.max(0, md.indexOf('YouTube')) + 12000);
      const matches = ytSec.match(/https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      for (const m of matches) {
        const clean = m.replace(/\/+$/, '');
        if (/github|codeberg|gitlab|f-droid|twitter|reddit|invent\.kde/i.test(clean)) continue;
        if (!seenUrls.has(clean)) {
          seenUrls.add(clean);
          otherMap.set(clean, { id: `alt-${otherMap.size}`, name: `AltFrontend (${clean.replace(/^https?:\/\//, '')})`, url: clean, category: 'proxy', probePath: '/', region: 'Global' });
        }
      }
    } catch {
      // ignore
    }
  }

  for (const host of FALLBACK_INVIDIOUS_HOSTS) {
    const uri = `https://${host}`;
    if (!invMap.has(uri)) {
      invMap.set(uri, { domain: host, uri, region: 'Global', cors: true, uptimeHint: 75 });
    }
  }

  const zernio = [...ZERNIO_DISCOVERY_BASES];
  if (customZernioUrl && /^https?:\/\//i.test(customZernioUrl)) {
    const clean = customZernioUrl.replace(/\/+$/, '');
    zernio.unshift({
      id: 'zernio-custom',
      name: `カスタム Zernio サーバー (${clean.replace(/^https?:\/\//, '')})`,
      url: clean,
      region: 'Custom',
    });
  }

  return {
    invidious: [...invMap.values()],
    piped: [...pipedMap.values()],
    zernio,
    other: [...otherMap.values()],
  };
}

function getRankedExternalCandidates(category: 'invidious' | 'zernio' | 'piped', fallbackUrls: string[]): string[] {
  const combined = new Set<string>(fallbackUrls.map((u) => u.replace(/\/+$/, '')));
  for (const rec of externalNodeRegistry.values()) {
    if (rec.category === category && (rec.alive || rec.streamVerified)) {
      combined.add(rec.url);
    }
  }
  return [...combined].sort((a, b) => {
    const ra = externalNodeRegistry.get(a);
    const rb = externalNodeRegistry.get(b);
    const sa = ra ? (ra.streamVerified ? 200 : 0) + ra.score : 30;
    const sb = rb ? (rb.streamVerified ? 200 : 0) + rb.score : 30;
    if (sb !== sa) return sb - sa;
    return (ra?.latencyMs ?? 1500) - (rb?.latencyMs ?? 1500);
  });
}

async function discoverUpstreamNodes(): Promise<InstanceNode[]> {
  const cached = cacheGet<InstanceNode[]>('instances:list');
  if (cached.hit && !cached.stale && cached.data) return cached.data;

  const pools = await discoverDynamicExternalPools();
  const probed = await Promise.all(
    pools.invidious.slice(0, 12).map(async (node): Promise<InstanceNode> => {
      const t0 = performance.now();
      try {
        const res = await proxiedFetch(`${node.uri}/api/v1/stats`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(2500),
        });
        const latencyMs = Math.round(performance.now() - t0);
        if (!res.ok) {
          recordExternalNodeOutcome(node.uri, 'invidious', false, false, latencyMs, res.status, { region: node.region, cors: node.cors });
          return {
            domain: node.domain,
            uri: node.uri,
            region: node.region,
            type: 'https',
            apiEnabled: true,
            cors: node.cors,
            status: 'degraded',
            latencyMs,
          };
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const json = (await res.json()) as any;
        const ver = json?.software?.version || '2.x';
        recordExternalNodeOutcome(node.uri, 'invidious', true, false, latencyMs, res.status, {
          region: node.region,
          cors: node.cors,
          version: ver,
        });
        return {
          domain: node.domain,
          uri: node.uri,
          region: node.region,
          type: 'https',
          apiEnabled: true,
          cors: node.cors,
          status: latencyMs < 1200 ? 'online' : 'degraded',
          latencyMs,
          version: ver,
        };
      } catch {
        recordExternalNodeOutcome(node.uri, 'invidious', false, false, 2500, null, { region: node.region, cors: node.cors });
        return {
          domain: node.domain,
          uri: node.uri,
          region: node.region,
          type: 'https',
          apiEnabled: true,
          cors: node.cors,
          status: 'offline',
          latencyMs: null,
        };
      }
    }),
  );

  const selfNode: InstanceNode = {
    domain: '0.0.0.0:3000 → 127.0.0.1:3001-3005 (5ストリームサーバー構成)',
    uri: '',
    region: 'JP-Edge (5-Server Stream Cluster)',
    type: 'https',
    apiEnabled: true,
    cors: true,
    status: 'online',
    latencyMs: 1,
    version: '3.0.0-headless-5x',
    isSelf: true,
  };

  const finalNodes = [selfNode, ...probed.sort((a, b) => (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999))];
  cacheSet('instances:list', finalNodes, 60_000, 'node-prober');
  return finalNodes;
}

// Proxy-First External Invidious + Piped + Zernio Video/Search/Comments/Channel Extractors
async function fetchVideoViaExternalProxy(videoId: string): Promise<Partial<VideoResponse> | null> {
  const defaultInv = [
    ...(streamConfig.customUpstreamUrl ? [streamConfig.customUpstreamUrl] : []),
    ...FALLBACK_INVIDIOUS_HOSTS.slice(0, 8).map((h) => `https://${h}`),
  ];
  const invCandidates = getRankedExternalCandidates('invidious', defaultInv).slice(0, 8);
  const pipedCandidates = getRankedExternalCandidates(
    'piped',
    CURATED_PIPED_NODES.slice(0, 6).map((p) => p.url),
  ).slice(0, 5);

  const invTasks = invCandidates.map(async (baseUrl) => {
    const t0 = performance.now();
    const res = await proxiedFetch(`${baseUrl}/api/v1/videos/${encodeURIComponent(videoId)}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(3000),
    });
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) {
      recordExternalNodeOutcome(baseUrl, 'invidious', false, false, ms, res.status);
      throw new Error(`HTTP ${res.status}`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = (await res.json()) as any;
    const hasMeta = Boolean(data && data.title);
    const hasStreams = Boolean(data?.adaptiveFormats?.length || data?.formatStreams?.length || data?.hlsUrl);
    if (!hasMeta && !hasStreams) throw new Error('Incomplete payload');
    recordExternalNodeOutcome(baseUrl, 'invidious', true, hasStreams, ms, res.status);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawAdaptive: AdaptiveFormat[] = (data.adaptiveFormats || []).filter((f: any) => f?.url).map(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (f: any): AdaptiveFormat => ({
        bitrate: String(f.bitrate || '0'),
        url: String(f.url),
        proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag || ''))}`,
        itag: String(f.itag || ''),
        type: String(f.type || ''),
        container: String(f.container || 'webm'),
        encoding: String(f.encoding || 'vp9'),
        qualityLabel: String(f.qualityLabel || ''),
        resolution: String(f.resolution || f.qualityLabel || ''),
        fps: typeof f.fps === 'number' ? f.fps : undefined,
        audioQuality: f.audioQuality,
        audioChannels: f.audioChannels,
      }),
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawFormats: FormatStream[] = (data.formatStreams || []).filter((f: any) => f?.url).map(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (f: any): FormatStream => ({
        url: String(f.url),
        proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(f.itag || ''))}`,
        itag: String(f.itag || ''),
        type: String(f.type || ''),
        quality: String(f.quality || ''),
        container: String(f.container || 'mp4'),
        encoding: String(f.encoding || 'h264'),
        qualityLabel: String(f.qualityLabel || ''),
        resolution: String(f.resolution || f.qualityLabel || ''),
      }),
    );

    const recommendedVideos: RecommendedVideo[] = (Array.isArray(data.recommendedVideos) ? data.recommendedVideos : [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((r: any) => r?.videoId && r.videoId !== videoId)
      .slice(0, 20)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((r: any): RecommendedVideo => ({
        videoId: String(r.videoId),
        title: decodeHtmlEntitiesDeep(String(r.title || 'Untitled Video')),
        videoThumbnails: buildThumbnails(String(r.videoId)),
        author: decodeHtmlEntitiesDeep(String(r.author || 'YouTube Creator')),
        authorId: String(r.authorId || ''),
        lengthSeconds: Number(r.lengthSeconds || 0),
        viewCountText: String(r.viewCountText || formatViewsLabel(Number(r.viewCount || 0))),
        viewCount: Number(r.viewCount || 0),
      }));

    return {
      title: data.title ? asText(data.title) : undefined,
      author: data.author ? asText(data.author) : undefined,
      authorId: data.authorId ? String(data.authorId) : undefined,
      description: data.description ? asText(data.description) : undefined,
      viewCount: typeof data.viewCount === 'number' ? data.viewCount : undefined,
      lengthSeconds: typeof data.lengthSeconds === 'number' ? data.lengthSeconds : undefined,
      publishedText: data.publishedText
        ? formatCleanDateLabel(asText(data.publishedText), typeof data.published === 'number' ? data.published : undefined)
        : undefined,
      authorThumbnails: data.authorThumbnails?.[0]?.url
        ? [{ url: proxyMediaUrl(String(data.authorThumbnails[0].url)), width: 88, height: 88 }]
        : undefined,
      recommendedVideos,
      adaptiveFormats: rawAdaptive,
      formatStreams: rawFormats,
      hlsManifestUrl: typeof data.hlsUrl === 'string' && data.hlsUrl ? data.hlsUrl : undefined,
      directStreamAvailable: rawAdaptive.length > 0 || rawFormats.length > 0 || Boolean(data.hlsUrl),
      upstreamSource: `invidious-proxy:${baseUrl.replace(/^https?:\/\//, '')}`,
    } as Partial<VideoResponse>;
  });

  const pipedTasks = pipedCandidates.map(async (baseUrl) => {
    const t0 = performance.now();
    const res = await proxiedFetch(`${baseUrl}/streams/${encodeURIComponent(videoId)}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(3000),
    });
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) {
      recordExternalNodeOutcome(baseUrl, 'piped', false, false, ms, res.status);
      throw new Error(`HTTP ${res.status}`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = (await res.json()) as any;
    const vList = Array.isArray(d?.videoStreams) ? d.videoStreams : [];
    const aList = Array.isArray(d?.audioStreams) ? d.audioStreams : [];
    const hlsUrl = typeof d?.hls === 'string' && d.hls ? d.hls : undefined;
    if (!d?.title && !vList.length && !aList.length && !hlsUrl) throw new Error('Empty Piped response');
    const hasStreams = vList.length > 0 || aList.length > 0 || Boolean(hlsUrl);
    recordExternalNodeOutcome(baseUrl, 'piped', true, hasStreams, ms, res.status);

    const formatStreams: FormatStream[] = vList
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((v: any) => !v.videoOnly && v.url)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((v: any) => ({
        url: String(v.url),
        proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(v.itag || v.quality || '22'))}`,
        itag: String(v.itag || v.quality || '22'),
        type: String(v.mimeType || 'video/mp4'),
        quality: String(v.quality || ''),
        container: String(v.format || 'mp4').toLowerCase(),
        encoding: String(v.codec || 'h264'),
        qualityLabel: String(v.quality || ''),
        resolution: String(v.quality || ''),
      }));

    const adaptiveFormats: AdaptiveFormat[] = [
      ...vList
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((v: any) => v.videoOnly && v.url)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((v: any) => ({
          bitrate: String(v.bitrate || '0'),
          url: String(v.url),
          proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(v.itag || `v_${v.quality}`))}`,
          itag: String(v.itag || `v_${v.quality}`),
          type: String(v.mimeType || 'video/mp4'),
          container: String(v.format || 'mp4').toLowerCase(),
          encoding: String(v.codec || ''),
          qualityLabel: String(v.quality || ''),
          resolution: String(v.quality || ''),
          fps: typeof v.fps === 'number' ? v.fps : undefined,
        })),
      ...aList
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((a: any) => a.url)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((a: any) => ({
          bitrate: String(a.bitrate || '0'),
          url: String(a.url),
          proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(a.itag || `a_${a.bitrate}`))}`,
          itag: String(a.itag || `a_${a.bitrate}`),
          type: String(a.mimeType || 'audio/mp4'),
          container: String(a.format || 'm4a').toLowerCase(),
          encoding: String(a.codec || 'opus'),
          qualityLabel: String(a.quality || 'Audio'),
          resolution: '',
          audioQuality: String(a.quality || 'AUDIO_QUALITY_MEDIUM'),
        })),
    ];

    const recommendedVideos: RecommendedVideo[] = (Array.isArray(d.relatedStreams) ? d.relatedStreams : [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((r: any) => typeof r?.url === 'string' && r.url.includes('v='))
      .slice(0, 20)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((r: any): RecommendedVideo => {
        const rid = String(r.url).split('v=')[1]?.split('&')[0] || '';
        return {
          videoId: rid,
          title: String(r.title || 'Untitled Video'),
          videoThumbnails: buildThumbnails(rid),
          author: String(r.uploaderName || 'YouTube Creator'),
          authorId: typeof r.uploaderUrl === 'string' ? r.uploaderUrl.split('/').pop() || '' : '',
          lengthSeconds: Number(r.duration || 0),
          viewCountText: formatViewsLabel(Number(r.views || 0)),
          viewCount: Number(r.views || 0),
        };
      })
      .filter((r: RecommendedVideo) => /^[a-zA-Z0-9_-]{6,20}$/.test(r.videoId) && r.videoId !== videoId);

    return {
      title: d.title ? String(d.title) : undefined,
      author: d.uploader ? String(d.uploader) : undefined,
      authorId: typeof d.uploaderUrl === 'string' ? d.uploaderUrl.split('/').pop() || '' : undefined,
      description: d.description ? String(d.description) : undefined,
      viewCount: typeof d.views === 'number' ? d.views : undefined,
      lengthSeconds: typeof d.duration === 'number' ? d.duration : undefined,
      publishedText: d.uploadDate ? formatCleanDateLabel(String(d.uploadDate)) : undefined,
      authorThumbnails: d.uploaderAvatar
        ? [{ url: proxyMediaUrl(String(d.uploaderAvatar)), width: 88, height: 88 }]
        : undefined,
      recommendedVideos,
      adaptiveFormats,
      formatStreams,
      hlsManifestUrl: hlsUrl,
      directStreamAvailable: hasStreams,
      upstreamSource: `piped-proxy:${baseUrl.replace(/^https?:\/\//, '')}`,
    } as Partial<VideoResponse>;
  });

  try {
    return await Promise.any([...invTasks, ...pipedTasks]);
  } catch {
    return null;
  }
}

async function searchViaExternalProxy(q: string, type = 'video', sortBy = 'relevance'): Promise<SearchVideoItem[]> {
  const invCandidates = getRankedExternalCandidates(
    'invidious',
    FALLBACK_INVIDIOUS_HOSTS.slice(0, 6).map((h) => `https://${h}`),
  ).slice(0, 5);
  const pipedCandidates = getRankedExternalCandidates(
    'piped',
    CURATED_PIPED_NODES.slice(0, 5).map((p) => p.url),
  ).slice(0, 4);

  const tasks: Promise<SearchVideoItem[]>[] = [
    ...invCandidates.map(async (baseUrl) => {
      const res = await proxiedFetch(
        `${baseUrl}/api/v1/search?q=${encodeURIComponent(q)}&type=${encodeURIComponent(type)}&sort_by=${encodeURIComponent(sortBy)}`,
        { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(3000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const arr = (await res.json()) as any[];
      if (!Array.isArray(arr) || arr.length === 0) throw new Error('empty');
      return arr
        .filter((item) => item?.videoId)
        .slice(0, 24)
        .map((item): SearchVideoItem => ({
          type: 'video',
          title: decodeHtmlEntitiesDeep(String(item.title || 'Untitled Video')),
          videoId: String(item.videoId),
          author: decodeHtmlEntitiesDeep(String(item.author || 'YouTube Creator')),
          authorId: String(item.authorId || ''),
          authorUrl: item.authorId ? `/channel/${item.authorId}` : '',
          authorVerified: Boolean(item.authorVerified),
          videoThumbnails: buildThumbnails(String(item.videoId)),
          description: decodeHtmlEntitiesDeep(String(item.description || '')),
          descriptionHtml: textToHtml(item.description || ''),
          viewCount: Number(item.viewCount || 0),
          viewCountText: String(item.viewCountText || formatViewsLabel(Number(item.viewCount || 0))),
          published: Number(item.published || Math.floor(Date.now() / 1000)),
          publishedText: formatCleanDateLabel(item.publishedText, Number(item.published || 0) || undefined),
          lengthSeconds: Number(item.lengthSeconds || 0),
          liveNow: Boolean(item.liveNow),
          is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(item.title || '')),
          authorThumbnails: [],
        }));
    }),
    ...pipedCandidates.map(async (baseUrl) => {
      const res = await proxiedFetch(
        `${baseUrl}/search?q=${encodeURIComponent(q)}&filter=videos`,
        { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(3000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const d = (await res.json()) as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const items: any[] = Array.isArray(d?.items) ? d.items : [];
      if (items.length === 0) throw new Error('empty');
      return items
        .filter((it) => typeof it?.url === 'string' && it.url.includes('v='))
        .slice(0, 24)
        .map((it): SearchVideoItem => {
          const vid = String(it.url).split('v=')[1]?.split('&')[0] || '';
          return {
            type: 'video',
            title: decodeHtmlEntitiesDeep(String(it.title || 'Untitled Video')),
            videoId: vid,
            author: decodeHtmlEntitiesDeep(String(it.uploaderName || 'YouTube Creator')),
            authorId: typeof it.uploaderUrl === 'string' ? it.uploaderUrl.split('/').pop() || '' : '',
            authorUrl: '',
            authorVerified: Boolean(it.uploaderVerified),
            videoThumbnails: buildThumbnails(vid),
            description: decodeHtmlEntitiesDeep(String(it.shortDescription || '')),
            descriptionHtml: textToHtml(it.shortDescription || ''),
            viewCount: Number(it.views || 0),
            viewCountText: formatViewsLabel(Number(it.views || 0)),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(it.uploadedDate),
            lengthSeconds: Number(it.duration || 0),
            liveNow: Number(it.duration) <= 0,
            is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(it.title || '')),
            authorThumbnails: it.uploaderAvatar
              ? [{ url: proxyMediaUrl(String(it.uploaderAvatar)), width: 68, height: 68 }]
              : [],
          };
        })
        .filter((x) => /^[a-zA-Z0-9_-]{6,20}$/.test(x.videoId));
    }),
  ];

  try {
    return await Promise.any(tasks);
  } catch {
    return [];
  }
}

async function fetchCommentsViaExternalProxy(videoId: string): Promise<CommentsResponse | null> {
  const invCandidates = getRankedExternalCandidates(
    'invidious',
    FALLBACK_INVIDIOUS_HOSTS.slice(0, 6).map((h) => `https://${h}`),
  ).slice(0, 5);
  const pipedCandidates = getRankedExternalCandidates(
    'piped',
    CURATED_PIPED_NODES.slice(0, 4).map((p) => p.url),
  ).slice(0, 3);

  try {
    return await Promise.any([
      ...invCandidates.map(async (baseUrl): Promise<CommentsResponse> => {
        const res = await proxiedFetch(`${baseUrl}/api/v1/comments/${encodeURIComponent(videoId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9' },
          signal: AbortSignal.timeout(3500),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (await res.json()) as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const list: CommentItem[] = (Array.isArray(d?.comments) ? d.comments : []).map((c: any, idx: number) => {
          const textBody = decodeHtmlEntitiesDeep(String(c.content || ''));
          const pubEpoch = Number(c.published || 0);
          const cleanPub = formatCleanDateLabel(c.publishedText, pubEpoch > 0 ? pubEpoch : undefined);
          const rawAuthor = decodeHtmlEntitiesDeep(String(c.author || ''));
          const thumbUrl = c.authorThumbnails?.[c.authorThumbnails.length - 1]?.url || c.authorThumbnails?.[0]?.url || '';
          const replyCount = Number(c.replies?.replyCount || 0);
          const replyCont = typeof c.replies?.continuation === 'string' ? c.replies.continuation : undefined;
          return {
            author: rawAuthor && rawAuthor !== 'N/A' ? rawAuthor : '投稿者',
            authorThumbnails: thumbUrl
              ? [{ url: proxyMediaUrl(String(thumbUrl)), width: 48, height: 48 }]
              : [],
            authorId: String(c.authorId || ''),
            authorUrl: c.authorId ? `/channel/${c.authorId}` : '',
            isEdited: Boolean(c.isEdited),
            content: textBody,
            contentHtml: textToHtml(textBody),
            published: pubEpoch || Math.floor(Date.now() / 1000),
            publishedText: cleanPub,
            likeCount: Number(c.likeCount || 0),
            commentId: String(c.commentId || `${videoId}_inv_${idx}`),
            authorIsChannelOwner: Boolean(c.authorIsChannelOwner),
            replies: replyCount > 0 ? { replyCount, continuation: replyCont } : undefined,
          };
        });
        if (!list.length) throw new Error('empty');
        return { commentCount: Number(d.commentCount || list.length), videoId, comments: list };
      }),
      ...pipedCandidates.map(async (baseUrl): Promise<CommentsResponse> => {
        const res = await proxiedFetch(`${baseUrl}/comments/${encodeURIComponent(videoId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9' },
          signal: AbortSignal.timeout(3500),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (await res.json()) as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const list: CommentItem[] = (Array.isArray(d?.comments) ? d.comments : []).map((c: any, idx: number) => {
          const textBody = decodeHtmlEntitiesDeep(String(c.commentText || ''));
          const replyCount = Number(c.replyCount || 0);
          return {
            author: decodeHtmlEntitiesDeep(String(c.author || '投稿者')),
            authorThumbnails: c.thumbnail
              ? [{ url: proxyMediaUrl(String(c.thumbnail)), width: 48, height: 48 }]
              : [],
            authorId: typeof c.commentorUrl === 'string' ? c.commentorUrl.split('/').pop() || '' : '',
            authorUrl: '',
            isEdited: false,
            content: textBody,
            contentHtml: textToHtml(textBody),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(c.commentedTime),
            likeCount: Number(c.likeCount || 0),
            commentId: String(c.commentId || `${videoId}_pip_${idx}`),
            authorIsChannelOwner: Boolean(c.hearted),
            replies: replyCount > 0
              ? { replyCount, continuation: typeof c.repliesPage === 'string' ? c.repliesPage : undefined }
              : undefined,
          };
        });
        if (!list.length) throw new Error('empty');
        return { commentCount: list.length, videoId, comments: list };
      }),
    ]);
  } catch {
    return null;
  }
}

async function fetchChannelViaExternalProxy(channelId: string): Promise<ChannelResponse | null> {
  const invCandidates = getRankedExternalCandidates(
    'invidious',
    FALLBACK_INVIDIOUS_HOSTS.slice(0, 6).map((h) => `https://${h}`),
  ).slice(0, 5);
  const pipedCandidates = getRankedExternalCandidates(
    'piped',
    CURATED_PIPED_NODES.slice(0, 5).map((p) => p.url),
  ).slice(0, 4);

  try {
    return await Promise.any([
      ...invCandidates.map(async (baseUrl): Promise<ChannelResponse> => {
        const res = await proxiedFetch(`${baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(3200),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ch = (await res.json()) as any;
        if (!ch?.author) throw new Error('empty');
        const chAuthor = decodeHtmlEntitiesDeep(String(ch.author));
        const chDesc = decodeHtmlEntitiesDeep(String(ch.description || ''));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const latestVideos: SearchVideoItem[] = (Array.isArray(ch.latestVideos) ? ch.latestVideos : []).slice(0, 24).map((v: any) => ({
          type: 'video',
          title: decodeHtmlEntitiesDeep(String(v.title || 'Untitled Video')),
          videoId: String(v.videoId || ''),
          author: chAuthor,
          authorId: channelId,
          authorUrl: `/channel/${channelId}`,
          authorVerified: Boolean(ch.authorVerified),
          videoThumbnails: buildThumbnails(String(v.videoId || '')),
          description: '',
          descriptionHtml: '',
          viewCount: Number(v.viewCount || 0),
          viewCountText: String(v.viewCountText || formatViewsLabel(Number(v.viewCount || 0))),
          published: Number(v.published || Math.floor(Date.now() / 1000)),
          publishedText: formatCleanDateLabel(v.publishedText, Number(v.published || 0) || undefined),
          lengthSeconds: Number(v.lengthSeconds || 0),
          liveNow: Boolean(v.liveNow),
          is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(v.title || '')),
          authorThumbnails: [],
        }));
        return {
          author: chAuthor,
          authorId: channelId,
          authorUrl: `/channel/${channelId}`,
          authorBanners: ch.authorBanners?.[0]?.url
            ? [{ url: proxyMediaUrl(String(ch.authorBanners[0].url)), width: 1280, height: 240 }]
            : [],
          authorThumbnails: ch.authorThumbnails?.[0]?.url
            ? [{ url: proxyMediaUrl(String(ch.authorThumbnails[0].url)), width: 176, height: 176 }]
            : [],
          subCount: Number(ch.subCount || 0),
          subCountText: decodeHtmlEntitiesDeep(String(ch.subCountText || '')),
          totalViews: Number(ch.totalViews || 0),
          joined: Number(ch.joined || 0),
          autoGenerated: false,
          isFamilyFriendly: Boolean(ch.isFamilyFriendly ?? true),
          description: chDesc,
          descriptionHtml: textToHtml(chDesc),
          latestVideos,
        };
      }),
      ...pipedCandidates.map(async (baseUrl): Promise<ChannelResponse> => {
        const res = await proxiedFetch(`${baseUrl}/channel/${encodeURIComponent(channelId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(3200),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ch = (await res.json()) as any;
        if (!ch?.name) throw new Error('empty');
        const chName = decodeHtmlEntitiesDeep(String(ch.name));
        const chDesc = decodeHtmlEntitiesDeep(String(ch.description || ''));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const latestVideos: SearchVideoItem[] = (Array.isArray(ch.relatedStreams) ? ch.relatedStreams : []).slice(0, 24).map((v: any) => {
          const vid = typeof v?.url === 'string' && v.url.includes('v=') ? v.url.split('v=')[1].split('&')[0] : '';
          const vDesc = decodeHtmlEntitiesDeep(String(v.shortDescription || ''));
          return {
            type: 'video',
            title: decodeHtmlEntitiesDeep(String(v.title || 'Untitled Video')),
            videoId: vid,
            author: chName,
            authorId: channelId,
            authorUrl: `/channel/${channelId}`,
            authorVerified: Boolean(ch.verified),
            videoThumbnails: buildThumbnails(vid),
            description: vDesc,
            descriptionHtml: textToHtml(vDesc),
            viewCount: Number(v.views || 0),
            viewCountText: formatViewsLabel(Number(v.views || 0)),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(v.uploadedDate),
            lengthSeconds: Number(v.duration || 0),
            liveNow: false,
            is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(String(v.title || '')),
            authorThumbnails: [],
          };
        }).filter((x: SearchVideoItem) => /^[a-zA-Z0-9_-]{6,20}$/.test(x.videoId));
        return {
          author: chName,
          authorId: String(ch.id || channelId),
          authorUrl: `/channel/${ch.id || channelId}`,
          authorBanners: ch.bannerUrl ? [{ url: proxyMediaUrl(String(ch.bannerUrl)), width: 1280, height: 240 }] : [],
          authorThumbnails: ch.avatarUrl ? [{ url: proxyMediaUrl(String(ch.avatarUrl)), width: 176, height: 176 }] : [],
          subCount: Number(ch.subscriberCount || 0),
          subCountText: ch.subscriberCount ? `${Number(ch.subscriberCount).toLocaleString()} subscribers` : '',
          totalViews: 0,
          joined: 0,
          autoGenerated: false,
          isFamilyFriendly: true,
          description: chDesc,
          descriptionHtml: textToHtml(chDesc),
          latestVideos,
        };
      }),
    ]);
  } catch {
    return null;
  }
}

function extractBalancedJsonObject(html: string, anchor: string): Record<string, unknown> | null {
  const idx = html.indexOf(anchor);
  if (idx < 0) return null;
  const scanFrom = html.indexOf('{', idx);
  if (scanFrom < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let endIdx = -1;
  for (let i = scanFrom; i < html.length; i++) {
    const ch = html[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\' && inStr) { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (!inStr) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { endIdx = i + 1; break; }
      }
    }
  }
  if (endIdx <= scanFrom) return null;
  try {
    return JSON.parse(html.slice(scanFrom, endIdx)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface WatchPageSnapshot {
  related: RecommendedVideo[];
  title?: string;
  author?: string;
  authorId?: string;
  authorThumb?: string;
  subCountText?: string;
  viewCount?: number;
  viewText?: string;
  publishedText?: string;
  description?: string;
}

async function extractWatchPageSnapshot(videoId: string): Promise<WatchPageSnapshot> {
  try {
    const r = await proxiedFetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) return { related: [] };
    const html = await r.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = extractBalancedJsonObject(html, 'var ytInitialData =') || extractBalancedJsonObject(html, 'ytInitialData =');
    if (!data) return { related: [] };

    const primContents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const primaryInfo = primContents.find((c: any) => c?.videoPrimaryInfoRenderer)?.videoPrimaryInfoRenderer;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const secondaryInfo = primContents.find((c: any) => c?.videoSecondaryInfoRenderer)?.videoSecondaryInfoRenderer;

    const title = primaryInfo?.title?.runs?.map((x: { text?: string }) => x.text || '').join('') || primaryInfo?.title?.simpleText || '';
    const viewText =
      primaryInfo?.viewCount?.videoViewCountRenderer?.viewCount?.simpleText ||
      primaryInfo?.viewCount?.videoViewCountRenderer?.shortViewCount?.simpleText ||
      '';
    const viewCount = parseViewCount(viewText);
    const publishedText = primaryInfo?.dateText?.simpleText || '';
    const owner = secondaryInfo?.owner?.videoOwnerRenderer;
    const author = owner?.title?.runs?.[0]?.text || '';
    const authorId = owner?.navigationEndpoint?.browseEndpoint?.browseId || '';
    const authorThumb = owner?.thumbnail?.thumbnails?.[0]?.url || '';
    const subCountText = owner?.subscriberCountText?.simpleText || owner?.subscriberCountText?.runs?.[0]?.text || '';
    const description =
      secondaryInfo?.attributedDescription?.content ||
      secondaryInfo?.description?.runs?.map((x: { text?: string }) => x.text || '').join('') ||
      '';

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawResults: any[] =
      data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results || [];
    // Unwrap itemSectionRenderer containers recursively
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results: any[] = [];
    for (const entry of rawResults) {
      if (Array.isArray(entry?.itemSectionRenderer?.contents)) {
        results.push(...entry.itemSectionRenderer.contents);
      } else {
        results.push(entry);
      }
    }

    const recs: RecommendedVideo[] = [];
    const seen = new Set<string>([videoId]);

    for (const entry of results) {
      const cvr = entry?.compactVideoRenderer;
      if (cvr?.videoId && !seen.has(cvr.videoId)) {
        seen.add(cvr.videoId);
        const rTitle = cvr.title?.simpleText || cvr.title?.runs?.map((x: { text?: string }) => x.text || '').join('') || 'Untitled Video';
        const authorRun = cvr.longBylineText?.runs?.[0] || cvr.shortBylineText?.runs?.[0];
        const rAuthor = authorRun?.text || 'YouTube Creator';
        const rAuthorId = authorRun?.navigationEndpoint?.browseEndpoint?.browseId || '';
        const rViewText = cvr.shortViewCountText?.simpleText || cvr.viewCountText?.simpleText || '';
        const lengthText = cvr.lengthText?.simpleText || '';
        recs.push({
          videoId: String(cvr.videoId),
          title: decodeHtmlEntitiesDeep(String(rTitle)),
          videoThumbnails: buildThumbnails(String(cvr.videoId)),
          author: decodeHtmlEntitiesDeep(String(rAuthor)),
          authorId: String(rAuthorId),
          lengthSeconds: parseDurationToSeconds(lengthText),
          viewCountText: decodeHtmlEntitiesDeep(String(rViewText || formatViewsLabel(parseViewCount(rViewText)))),
          viewCount: parseViewCount(rViewText),
        });
      }

      const lvm = entry?.lockupViewModel;
      if (lvm?.contentId && !seen.has(lvm.contentId) && /^[a-zA-Z0-9_-]{6,20}$/.test(lvm.contentId)) {
        seen.add(lvm.contentId);
        const rTitle = lvm.metadata?.lockupMetadataViewModel?.title?.content || 'Untitled Video';
        const rows = lvm.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows || [];
        const rAuthor = rows[0]?.metadataParts?.[0]?.text?.content || 'YouTube Creator';
        const rViewText = rows[1]?.metadataParts?.[0]?.text?.content || '';
        const rAuthorId = lvm.metadata?.lockupMetadataViewModel?.image?.decoratedAvatarViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.browseEndpoint?.browseId || '';
        const overlays = lvm.contentImage?.thumbnailViewModel?.overlays || [];
        let durationText = '';
        for (const ov of overlays) {
          const b = ov?.thumbnailBottomOverlayViewModel?.badges?.[0]?.thumbnailBadgeViewModel?.text;
          if (b && /\d+:\d+/.test(b)) { durationText = b; break; }
        }
        recs.push({
          videoId: String(lvm.contentId),
          title: decodeHtmlEntitiesDeep(String(rTitle)),
          videoThumbnails: buildThumbnails(String(lvm.contentId)),
          author: decodeHtmlEntitiesDeep(String(rAuthor)),
          authorId: String(rAuthorId),
          lengthSeconds: parseDurationToSeconds(durationText),
          viewCountText: decodeHtmlEntitiesDeep(String(rViewText || formatViewsLabel(parseViewCount(rViewText)))),
          viewCount: parseViewCount(rViewText),
        });
      }
      if (recs.length >= 24) break;
    }

    return {
      related: recs,
      title: title ? decodeHtmlEntitiesDeep(String(title)) : undefined,
      author: author ? decodeHtmlEntitiesDeep(String(author)) : undefined,
      authorId: authorId ? String(authorId) : undefined,
      authorThumb: authorThumb ? String(authorThumb) : undefined,
      subCountText: subCountText ? decodeHtmlEntitiesDeep(String(subCountText)) : undefined,
      viewCount: viewCount > 0 ? viewCount : undefined,
      viewText: viewText ? decodeHtmlEntitiesDeep(String(viewText)) : undefined,
      publishedText: publishedText ? decodeHtmlEntitiesDeep(String(publishedText)) : undefined,
      description: description ? decodeHtmlEntitiesDeep(String(description)) : undefined,
    };
  } catch {
    return { related: [] };
  }
}

async function extractWatchPageRelatedVideos(videoId: string): Promise<RecommendedVideo[]> {
  const snap = await extractWatchPageSnapshot(videoId);
  return snap.related;
}

async function fetchChannelFromYouTubeHtml(channelRef: string): Promise<ChannelResponse | null> {
  try {
    const cleanRef = channelRef.replace(/^\/+/, '').replace(/^https?:\/\/(www\.)?youtube\.com\//i, '');
    const targetUrl = cleanRef.startsWith('UC')
      ? `https://www.youtube.com/channel/${encodeURIComponent(cleanRef)}/videos`
      : cleanRef.startsWith('@')
        ? `https://www.youtube.com/${encodeURIComponent(cleanRef)}/videos`
        : cleanRef.includes('/')
          ? `https://www.youtube.com/${cleanRef}`
          : `https://www.youtube.com/channel/${encodeURIComponent(cleanRef)}/videos`;

    const r = await proxiedFetch(targetUrl, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(4800),
    });
    if (!r.ok) return null;
    const html = await r.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = extractBalancedJsonObject(html, 'var ytInitialData =') || extractBalancedJsonObject(html, 'ytInitialData =');
    if (!data) return null;

    const meta = data?.metadata?.channelMetadataRenderer || {};
    const resolvedCid = String(
      meta.externalId ||
        data?.header?.c4TabbedHeaderRenderer?.channelId ||
        html.match(/"channelId":"(UC[a-zA-Z0-9_-]{22})"/)?.[1] ||
        cleanRef,
    );
    const author = decodeHtmlEntitiesDeep(
      String(
        meta.title ||
          data?.header?.pageHeaderRenderer?.pageTitle ||
          data?.header?.c4TabbedHeaderRenderer?.title ||
          'Channel',
      ),
    );
    const avatarRaw =
      meta.avatar?.thumbnails?.[0]?.url ||
      data?.header?.c4TabbedHeaderRenderer?.avatar?.thumbnails?.[0]?.url ||
      data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image?.sources?.[0]?.url ||
      '';
    const bannerRaw =
      data?.header?.c4TabbedHeaderRenderer?.banner?.thumbnails?.[0]?.url ||
      data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.banner?.imageBannerViewModel?.image?.sources?.[0]?.url ||
      '';
    const subText = decodeHtmlEntitiesDeep(
      String(
        data?.header?.c4TabbedHeaderRenderer?.subscriberCountText?.simpleText ||
          data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.metadata?.contentMetadataViewModel?.metadataRows?.[1]?.metadataParts?.[0]?.text?.content ||
          '',
      ),
    );
    const desc = decodeHtmlEntitiesDeep(String(meta.description || ''));

    const latestVideos: SearchVideoItem[] = [];
    const seen = new Set<string>();
    const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
    for (const tab of tabs) {
      const gridItems =
        tab?.tabRenderer?.content?.richGridRenderer?.contents ||
        tab?.tabRenderer?.content?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents?.[0]?.gridRenderer?.items ||
        [];
      for (const item of gridItems) {
        const lvm = item?.richItemRenderer?.content?.lockupViewModel;
        if (lvm?.contentId && !seen.has(String(lvm.contentId))) {
          seen.add(String(lvm.contentId));
          const lvmTitle = decodeHtmlEntitiesDeep(String(lvm.metadata?.lockupMetadataViewModel?.title?.content || 'Untitled Video'));
          latestVideos.push({
            type: 'video',
            title: lvmTitle,
            videoId: String(lvm.contentId),
            author,
            authorId: resolvedCid,
            authorUrl: `/channel/${resolvedCid}`,
            authorVerified: true,
            videoThumbnails: buildThumbnails(String(lvm.contentId)),
            description: '',
            descriptionHtml: '',
            viewCount: 0,
            viewCountText: '',
            published: Math.floor(Date.now() / 1000),
            publishedText: '',
            lengthSeconds: 0,
            liveNow: false,
            is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(lvmTitle),
            authorThumbnails: [],
          });
          if (latestVideos.length >= 24) break;
          continue;
        }
        const vr =
          item?.richItemRenderer?.content?.videoRenderer ||
          item?.gridVideoRenderer ||
          item?.videoRenderer;
        if (!vr?.videoId || seen.has(vr.videoId)) continue;
        seen.add(vr.videoId);
        const title = decodeHtmlEntitiesDeep(String(vr.title?.runs?.[0]?.text || vr.title?.simpleText || 'Untitled Video'));
        const viewText = decodeHtmlEntitiesDeep(String(vr.shortViewCountText?.simpleText || vr.viewCountText?.simpleText || ''));
        const pubText = decodeHtmlEntitiesDeep(String(vr.publishedTimeText?.simpleText || ''));
        const durText = String(vr.lengthText?.simpleText || '');
        latestVideos.push({
          type: 'video',
          title,
          videoId: String(vr.videoId),
          author,
          authorId: resolvedCid,
          authorUrl: `/channel/${resolvedCid}`,
          authorVerified: true,
          videoThumbnails: buildThumbnails(String(vr.videoId)),
          description: '',
          descriptionHtml: '',
          viewCount: parseViewCount(viewText),
          viewCountText: viewText || formatViewsLabel(parseViewCount(viewText)),
          published: Math.floor(Date.now() / 1000),
          publishedText: pubText,
          lengthSeconds: parseDurationToSeconds(durText),
          liveNow: false,
          is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(title),
          authorThumbnails: [],
        });
        if (latestVideos.length >= 24) break;
      }
      if (latestVideos.length > 0) break;
    }

    if (!author && latestVideos.length === 0) return null;
    return {
      author,
      authorId: resolvedCid,
      authorUrl: `/channel/${resolvedCid}`,
      authorBanners: bannerRaw ? [{ url: proxyMediaUrl(bannerRaw), width: 1280, height: 240 }] : [],
      authorThumbnails: avatarRaw ? [{ url: proxyMediaUrl(avatarRaw), width: 176, height: 176 }] : [],
      subCount: parseViewCount(subText),
      subCountText: subText,
      totalViews: 0,
      joined: 0,
      autoGenerated: false,
      isFamilyFriendly: Boolean(meta.isFamilySafe ?? true),
      description: desc,
      descriptionHtml: textToHtml(desc),
      latestVideos,
    };
  } catch {
    return null;
  }
}

async function fetchChannelFromRss(channelId: string): Promise<ChannelResponse | null> {
  if (!/^UC[a-zA-Z0-9_-]{20,24}$/.test(channelId)) return null;
  try {
    const r = await proxiedFetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
      signal: AbortSignal.timeout(3500),
    });
    if (!r.ok) return null;
    const xml = await r.text();
    const chAuthor = decodeHtmlEntitiesDeep(
      xml.match(/<feed[\s\S]*?<author>\s*<name>([^<]+)<\/name>/)?.[1] ||
        xml.match(/<title>([^<]+)<\/title>/)?.[1] ||
        'Channel',
    );
    const entries = xml.split('<entry>').slice(1);
    const latestVideos: SearchVideoItem[] = [];
    for (const ent of entries) {
      const vid = ent.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1] || '';
      if (!/^[a-zA-Z0-9_-]{6,20}$/.test(vid)) continue;
      const title = decodeHtmlEntitiesDeep(ent.match(/<title>([^<]+)<\/title>/)?.[1] || 'Untitled Video');
      const pub = ent.match(/<published>([^<]+)<\/published>/)?.[1] || '';
      const views = Number(ent.match(/views="(\d+)"/)?.[1] || 0);
      const desc = decodeHtmlEntitiesDeep(ent.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1] || '');
      latestVideos.push({
        type: 'video',
        title,
        videoId: vid,
        author: chAuthor,
        authorId: channelId,
        authorUrl: `/channel/${channelId}`,
        authorVerified: true,
        videoThumbnails: buildThumbnails(vid),
        description: desc.slice(0, 300),
        descriptionHtml: textToHtml(desc.slice(0, 300)),
        viewCount: views,
        viewCountText: formatViewsLabel(views),
        published: pub ? Math.floor(new Date(pub).getTime() / 1000) : Math.floor(Date.now() / 1000),
        publishedText: pub ? pub.slice(0, 10) : '',
        lengthSeconds: 0,
        liveNow: false,
        is4k: /\b(4k|8k|2160p|uhd|hdr)\b/i.test(title),
        authorThumbnails: [],
      });
      if (latestVideos.length >= 24) break;
    }
    if (latestVideos.length === 0) return null;
    return {
      author: chAuthor,
      authorId: channelId,
      authorUrl: `/channel/${channelId}`,
      authorBanners: [],
      authorThumbnails: [],
      subCount: 0,
      subCountText: '',
      totalViews: 0,
      joined: 0,
      autoGenerated: false,
      isFamilyFriendly: true,
      description: '',
      descriptionHtml: '',
      latestVideos,
    };
  } catch {
    return null;
  }
}

async function fetchChannelFull(rawChannelId: string): Promise<{ data: ChannelResponse; source: string } | null> {
  const cleanRef = rawChannelId.trim().replace(/^\/+/, '');
  let targetChannelId = cleanRef;

  const ytTask = (async (): Promise<{ data: ChannelResponse; source: string } | null> => {
    try {
      const yt = await getYt();
      let cid = cleanRef;
      if (cleanRef.startsWith('@') || cleanRef.startsWith('c/') || cleanRef.startsWith('user/')) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const resolved: any = await yt.resolveURL(`https://www.youtube.com/${cleanRef}`).catch(() => null);
        if (resolved?.payload?.browseId) cid = String(resolved.payload.browseId);
      }
      targetChannelId = cid;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ch: any = await yt.getChannel(cid);
      let rawVideos = Array.isArray(ch?.videos) ? ch.videos : [];
      if (rawVideos.length === 0 && typeof ch?.getVideos === 'function') {
        const vTab = await ch.getVideos().catch(() => null);
        if (Array.isArray(vTab?.videos)) rawVideos = vTab.videos;
      }
      const latestVideos: SearchVideoItem[] = [];
      const chTitle = asText(ch?.metadata?.title) || 'Channel';
      for (const v of rawVideos) {
        const mapped = mapRawVideoItem(v);
        if (mapped) {
          mapped.author = chTitle;
          mapped.authorId = cid;
          mapped.authorUrl = `/channel/${cid}`;
          latestVideos.push(mapped);
        }
        if (latestVideos.length >= 24) break;
      }
      const avatar = ch?.metadata?.avatar?.[0]?.url || ch?.header?.author?.thumbnails?.[0]?.url || '';
      const banner = ch?.header?.banner?.[0]?.url || '';
      const subText = asText(ch?.header?.subscribers?.text || '');
      const chDesc = asText(ch?.metadata?.description || '');
      if (!ch?.metadata?.title && latestVideos.length === 0) return null;
      return {
        source: 'innertube-channel',
        data: {
          author: chTitle,
          authorId: cid,
          authorUrl: `/channel/${cid}`,
          authorBanners: banner ? [{ url: proxyMediaUrl(banner), width: 1280, height: 240 }] : [],
          authorThumbnails: avatar ? [{ url: proxyMediaUrl(avatar), width: 176, height: 176 }] : [],
          subCount: parseViewCount(subText),
          subCountText: subText,
          totalViews: 0,
          joined: 0,
          autoGenerated: false,
          isFamilyFriendly: Boolean(ch?.metadata?.is_family_safe ?? true),
          description: chDesc,
          descriptionHtml: textToHtml(chDesc),
          latestVideos,
        },
      };
    } catch {
      return null;
    }
  })();

  const htmlTask = fetchChannelFromYouTubeHtml(cleanRef).then((d) =>
    d ? { data: d, source: 'yt-channel-html' } : null,
  );
  const rssTask = /^UC[a-zA-Z0-9_-]{20,24}$/.test(cleanRef)
    ? fetchChannelFromRss(cleanRef).then((d) => (d ? { data: d, source: 'yt-channel-rss' } : null))
    : Promise.resolve(null);
  const extTask = /^UC[a-zA-Z0-9_-]{20,24}$/.test(cleanRef)
    ? fetchChannelViaExternalProxy(cleanRef).then((d) => (d ? { data: d, source: 'external-proxy-channel' } : null))
    : Promise.resolve(null);

  const [ytRes, htmlRes, rssRes, extRes] = await Promise.all([ytTask, htmlTask, rssTask, extTask]);
  const candidates = [ytRes, htmlRes, rssRes, extRes].filter(
    (c): c is { data: ChannelResponse; source: string } => Boolean(c && c.data),
  );
  const resolvedUc =
    (/^UC[a-zA-Z0-9_-]{20,24}$/.test(targetChannelId) ? targetChannelId : '') ||
    candidates.find((c) => /^UC[a-zA-Z0-9_-]{20,24}$/.test(c.data.authorId))?.data.authorId ||
    '';

  if (!candidates.some((c) => c.data.latestVideos.length > 0) && resolvedUc) {
    const [rssRetry, extRetry] = await Promise.all([
      fetchChannelFromRss(resolvedUc).catch(() => null),
      fetchChannelViaExternalProxy(resolvedUc).catch(() => null),
    ]);
    if (rssRetry) candidates.push({ data: rssRetry, source: 'yt-channel-rss' });
    if (extRetry) candidates.push({ data: extRetry, source: 'external-proxy-channel' });
  }
  if (candidates.length === 0) return null;

  const withVideos = candidates.find((c) => c.data.latestVideos.length > 0) || candidates[0];
  const merged: ChannelResponse = {
    ...withVideos.data,
    authorThumbnails: withVideos.data.authorThumbnails.length
      ? withVideos.data.authorThumbnails
      : candidates.find((c) => c.data.authorThumbnails.length > 0)?.data.authorThumbnails || [],
    authorBanners: withVideos.data.authorBanners.length
      ? withVideos.data.authorBanners
      : candidates.find((c) => c.data.authorBanners.length > 0)?.data.authorBanners || [],
    subCountText: withVideos.data.subCountText || candidates.find((c) => c.data.subCountText)?.data.subCountText || '',
    description: withVideos.data.description || candidates.find((c) => c.data.description)?.data.description || '',
  };
  await hydrateBase64Thumbnails(merged.latestVideos, 'mqdefault');
  return { data: merged, source: withVideos.source };
}

// Keep alias for compatibility with existing calls
async function raceInvidiousVideoNode(videoId: string): Promise<Partial<VideoResponse> | null> {
  return fetchVideoViaExternalProxy(videoId);
}

async function withSoftTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function extractDirectInnertubeStreams(
  yt: Innertube,
  videoId: string,
): Promise<{
  adaptiveFormats: AdaptiveFormat[];
  formatStreams: FormatStream[];
  hlsManifestUrl?: string;
  source: string;
} | null> {
  const po = await withSoftTimeout(getWebPoMinter().catch(() => null), 1200, null);
  const pot = po ? await withSoftTimeout(po.minter.mintAsWebsafeString(videoId).catch(() => ''), 800, '') : '';

  const clientOrder = yt.session.logged_in
    ? (['TV', 'IOS', 'WEB', 'ANDROID_VR'] as const)
    : (['IOS', 'WEB', 'ANDROID_VR', 'TV'] as const);

  let collectedAdaptive: AdaptiveFormat[] = [];
  let collectedFormats: FormatStream[] = [];
  let collectedHls = '';
  let sourceClient = '';

  for (const client of clientOrder) {
    try {
      const basic = await withSoftTimeout(
        yt.getBasicInfo(videoId, { client }).catch(() => null),
        2400,
        null,
      );
      if (!basic) continue;
      const rawAdaptive = basic.streaming_data?.adaptive_formats || [];
      const rawMuxed = basic.streaming_data?.formats || [];
      const hlsUrl = String(basic.streaming_data?.hls_manifest_url || '');
      if (hlsUrl && !collectedHls) {
        collectedHls = hlsUrl;
      }
      if (!rawAdaptive.length && !rawMuxed.length && !hlsUrl) continue;

      const adaptiveFormats: AdaptiveFormat[] = [];
      for (const f of rawAdaptive) {
        try {
          let deciphered = await f.decipher(yt.session.player);
          if (deciphered && pot && !deciphered.includes('pot=')) {
            deciphered += `&pot=${encodeURIComponent(pot)}`;
          }
          if (!deciphered) continue;
          const mime = String(f.mime_type || '');
          const container = mime.includes('webm') ? 'webm' : mime.includes('mp4') ? 'mp4' : 'webm';
          const codecMatch = mime.match(/codecs="([^"]+)"/);
          adaptiveFormats.push({
            bitrate: String(f.bitrate || '0'),
            url: deciphered,
            proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag))}`,
            itag: String(f.itag),
            type: mime,
            container,
            encoding: codecMatch ? codecMatch[1] : container,
            qualityLabel: String(f.quality_label || (f.has_audio && !f.has_video ? 'Audio' : '')),
            resolution: String(f.quality_label || ''),
            fps: typeof f.fps === 'number' ? f.fps : undefined,
            audioQuality: f.audio_quality,
            audioChannels: f.audio_channels,
          });
        } catch {
          // skip single undecipherable format
        }
      }

      const formatStreams: FormatStream[] = [];
      for (const f of rawMuxed) {
        try {
          let deciphered = await f.decipher(yt.session.player);
          if (deciphered && pot && !deciphered.includes('pot=')) {
            deciphered += `&pot=${encodeURIComponent(pot)}`;
          }
          if (!deciphered) continue;
          const mime = String(f.mime_type || '');
          const container = mime.includes('mp4') ? 'mp4' : 'webm';
          formatStreams.push({
            url: deciphered,
            proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag))}`,
            itag: String(f.itag),
            type: mime,
            quality: String(f.quality || f.quality_label || ''),
            container,
            encoding: 'h264',
            qualityLabel: String(f.quality_label || ''),
            resolution: String(f.quality_label || ''),
          });
        } catch {
          // skip
        }
      }

      if ((adaptiveFormats.length > 0 || formatStreams.length > 0) && !collectedAdaptive.length) {
        collectedAdaptive = adaptiveFormats;
        collectedFormats = formatStreams;
        sourceClient = `innertube-${client.toLowerCase()}`;
      } else if (collectedFormats.length === 0 && formatStreams.length > 0) {
        collectedFormats = formatStreams;
      }
      if ((collectedAdaptive.length > 0 && collectedFormats.length > 0) || (collectedAdaptive.length > 0 && collectedHls)) {
        break;
      }
    } catch {
      // try next client
    }
  }

  if (collectedAdaptive.length > 0 || collectedFormats.length > 0 || collectedHls) {
    return {
      adaptiveFormats: collectedAdaptive,
      formatStreams: collectedFormats,
      hlsManifestUrl: collectedHls || undefined,
      source: sourceClient || 'innertube-hls',
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Anubis PoW Solver + Companion & Multi-Source Guaranteed Stream Extractor
// ---------------------------------------------------------------------------
const COMPANION_BASES = [
  'https://invid-api.poketube.fun/companion',
];
const POKETUBE_BASE = 'https://poketube.fun';
const ANUBIS_UA = PRIVACY_USER_AGENTS[0];

const anubisCookieCache = new Map<string, { cookie: string; solvedAt: number }>();
const anubisSolveInFlight = new Map<string, Promise<string>>();

async function solveAnubisForOrigin(targetUrl: string): Promise<string> {
  const origin = new URL(targetUrl).origin;
  const cached = anubisCookieCache.get(origin);
  if (cached && Date.now() - cached.solvedAt < 6 * 3600_000) {
    return cached.cookie;
  }
  const existingPromise = anubisSolveInFlight.get(origin);
  if (existingPromise) return existingPromise;

  const job = (async () => {
    try {
      const r1 = await proxiedFetch(targetUrl, {
        headers: { 'User-Agent': ANUBIS_UA },
        signal: AbortSignal.timeout(6000),
      });
      const setCookies1 = (r1.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
      const html = await r1.text();
      const chalMatch = html.match(/<script id="anubis_challenge"[^>]*>([\s\S]*?)<\/script>/);
      if (!chalMatch) {
        const directCookie = setCookies1.map((c) => c.split(';')[0]).join('; ');
        if (directCookie) anubisCookieCache.set(origin, { cookie: directCookie, solvedAt: Date.now() });
        return directCookie;
      }
      const chal = JSON.parse(chalMatch[1]);
      const diff = Number(chal?.rules?.difficulty ?? 4);
      const data = String(chal?.challenge?.randomData || '');
      const id = String(chal?.challenge?.id || '');
      if (!data) return '';

      const prefix = '0'.repeat(Math.min(6, Math.max(1, diff)));
      const t0 = Date.now();
      let nonce = 0;
      let hash = '';
      while (nonce < 2_000_000) {
        hash = crypto.createHash('sha256').update(data + nonce).digest('hex');
        if (hash.startsWith(prefix)) break;
        nonce++;
      }
      const elapsed = Math.max(1, Date.now() - t0);
      const initCookie = setCookies1.map((c) => c.split(';')[0]).join('; ');
      const passUrl =
        `${origin}/.within.website/x/cmd/anubis/api/pass-challenge` +
        `?id=${encodeURIComponent(id)}&response=${encodeURIComponent(hash)}&nonce=${nonce}` +
        `&redir=${encodeURIComponent(targetUrl)}&elapsedTime=${elapsed}`;

      const r2 = await proxiedFetch(passUrl, {
        headers: { 'User-Agent': ANUBIS_UA, ...(initCookie ? { Cookie: initCookie } : {}) },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      const setCookies2 = (r2.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
      const merged = [...setCookies1, ...setCookies2]
        .map((c) => c.split(';')[0])
        .filter(Boolean)
        .join('; ');
      if (merged) {
        anubisCookieCache.set(origin, { cookie: merged, solvedAt: Date.now() });
      }
      return merged;
    } catch {
      return '';
    } finally {
      anubisSolveInFlight.delete(origin);
    }
  })();

  anubisSolveInFlight.set(origin, job);
  return job;
}

async function fetchWithAnubis(targetUrl: string, init: RequestInit = {}): Promise<Response> {
  const origin = new URL(targetUrl).origin;
  const cached = anubisCookieCache.get(origin);
  const headersObj = new Headers(init.headers as HeadersInit | undefined);
  if (!headersObj.has('User-Agent')) headersObj.set('User-Agent', ANUBIS_UA);
  if (cached?.cookie && !headersObj.has('Cookie')) {
    headersObj.set('Cookie', cached.cookie);
  }

  let res = await proxiedFetch(targetUrl, { ...init, headers: headersObj });
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html') && res.status === 200) {
    const cloneTxt = await res.clone().text().catch(() => '');
    if (cloneTxt.includes('anubis_challenge')) {
      anubisCookieCache.delete(origin);
      const freshCookie = await solveAnubisForOrigin(targetUrl);
      if (freshCookie) {
        headersObj.set('Cookie', freshCookie);
        res = await proxiedFetch(targetUrl, { ...init, headers: headersObj });
      }
    }
  }
  return res;
}

function extractBalancedJsonArray(html: string, key: string): unknown[] {
  const idx = html.indexOf(`"${key}":`);
  if (idx < 0) return [];
  const scanFrom = html.indexOf('[', idx);
  if (scanFrom < 0) return [];
  let depth = 0;
  let inStr = false;
  let esc = false;
  let endIdx = -1;
  for (let i = scanFrom; i < html.length; i++) {
    const ch = html[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === '\\' && inStr) {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (!inStr) {
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
  }
  if (endIdx <= scanFrom) return [];
  try {
    const parsed = JSON.parse(html.slice(scanFrom, endIdx));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface ItagMeta {
  itag: string;
  mime: string;
  container: string;
  encoding: string;
  qualityLabel: string;
  fps?: number;
  isProgressive?: boolean;
  isAudio?: boolean;
  bitrate: string;
}

const ITAG_CATALOG: Record<string, ItagMeta> = {
  '18': { itag: '18', mime: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', container: 'mp4', encoding: 'h264+aac', qualityLabel: '360p', fps: 30, isProgressive: true, bitrate: '600000' },
  '22': { itag: '22', mime: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', container: 'mp4', encoding: 'h264+aac', qualityLabel: '720p', fps: 30, isProgressive: true, bitrate: '2200000' },
  '140': { itag: '140', mime: 'audio/mp4; codecs="mp4a.40.2"', container: 'mp4', encoding: 'mp4a.40.2', qualityLabel: 'Audio 128k', isAudio: true, bitrate: '130000' },
  '251': { itag: '251', mime: 'audio/webm; codecs="opus"', container: 'webm', encoding: 'opus', qualityLabel: 'Audio Opus', isAudio: true, bitrate: '160000' },
  '258': { itag: '258', mime: 'audio/mp4; codecs="mp4a.40.2"', container: 'mp4', encoding: 'mp4a.40.2', qualityLabel: 'Audio 384k', isAudio: true, bitrate: '384000' },
  '134': { itag: '134', mime: 'video/mp4; codecs="avc1.4D401E"', container: 'mp4', encoding: 'avc1.4D401E', qualityLabel: '360p', fps: 30, bitrate: '650000' },
  '135': { itag: '135', mime: 'video/mp4; codecs="avc1.4D401F"', container: 'mp4', encoding: 'avc1.4D401F', qualityLabel: '480p', fps: 30, bitrate: '1100000' },
  '136': { itag: '136', mime: 'video/mp4; codecs="avc1.4D401F"', container: 'mp4', encoding: 'avc1.4D401F', qualityLabel: '720p', fps: 30, bitrate: '2500000' },
  '298': { itag: '298', mime: 'video/mp4; codecs="avc1.4D4020"', container: 'mp4', encoding: 'avc1.4D4020', qualityLabel: '720p60', fps: 60, bitrate: '4200000' },
  '137': { itag: '137', mime: 'video/mp4; codecs="avc1.640028"', container: 'mp4', encoding: 'avc1.640028', qualityLabel: '1080p', fps: 30, bitrate: '4500000' },
  '299': { itag: '299', mime: 'video/mp4; codecs="avc1.64002A"', container: 'mp4', encoding: 'avc1.64002A', qualityLabel: '1080p60', fps: 60, bitrate: '6800000' },
  '247': { itag: '247', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '720p', fps: 30, bitrate: '1800000' },
  '302': { itag: '302', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '720p60', fps: 60, bitrate: '2800000' },
  '248': { itag: '248', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '1080p', fps: 30, bitrate: '3200000' },
  '303': { itag: '303', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '1080p60', fps: 60, bitrate: '4600000' },
  '308': { itag: '308', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '1440p60', fps: 60, bitrate: '13000000' },
  '315': { itag: '315', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '2160p60', fps: 60, bitrate: '26000000' },
  '313': { itag: '313', mime: 'video/webm; codecs="vp9"', container: 'webm', encoding: 'vp9', qualityLabel: '2160p', fps: 30, bitrate: '18000000' },
  '401': { itag: '401', mime: 'video/mp4; codecs="av01.0.13M.08"', container: 'mp4', encoding: 'av01.0.13M.08', qualityLabel: '2160p60', fps: 60, bitrate: '17000000' },
};

function companionStreamUrl(videoId: string, itag: string): string {
  return `${COMPANION_BASES[0]}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`;
}

function poketubeDownloadUrl(videoId: string, itag: string): string {
  return `${POKETUBE_BASE}/api/video/download?v=${encodeURIComponent(videoId)}&q=${encodeURIComponent(itag)}`;
}

async function probeCompanionItags(videoId: string): Promise<{
  adaptiveFormats: AdaptiveFormat[];
  formatStreams: FormatStream[];
}> {
  const probeItags = ['18', '22', '140', '251', '136', '137', '248', '303', '315'];
  const results = await Promise.allSettled(
    probeItags.map(async (itag) => {
      const target = companionStreamUrl(videoId, itag);
      const r = await proxiedFetch(target, {
        headers: { 'User-Agent': ANUBIS_UA, Range: 'bytes=0-0' },
        signal: AbortSignal.timeout(2200),
      });
      if (!r.ok) return null;
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/plain') || ct.includes('text/html')) return null;
      const cr = r.headers.get('content-range') || '';
      const totalBytes = cr.includes('/') ? cr.split('/')[1] : '';
      return { itag, target, ct, clen: totalBytes && totalBytes !== '*' ? totalBytes : undefined };
    }),
  );

  const adaptiveFormats: AdaptiveFormat[] = [];
  const formatStreams: FormatStream[] = [];
  for (const res of results) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const { itag, target, clen } = res.value;
    const meta = ITAG_CATALOG[itag];
    if (!meta) continue;
    if (meta.isProgressive) {
      formatStreams.push({
        url: target,
        proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(itag)}`,
        itag,
        type: meta.mime,
        quality: meta.qualityLabel,
        bitrate: meta.bitrate,
        container: meta.container,
        encoding: meta.encoding,
        qualityLabel: meta.qualityLabel,
        resolution: meta.qualityLabel,
      });
    } else {
      adaptiveFormats.push({
        bitrate: meta.bitrate,
        url: target,
        proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}`,
        itag,
        type: meta.mime,
        clen,
        container: meta.container,
        encoding: meta.encoding,
        qualityLabel: meta.qualityLabel,
        resolution: meta.isAudio ? '' : meta.qualityLabel,
        fps: meta.fps,
        audioQuality: meta.isAudio ? 'AUDIO_QUALITY_MEDIUM' : undefined,
      });
    }
  }
  return { adaptiveFormats, formatStreams };
}

async function extractCompanionAndPoketubeStreams(videoId: string): Promise<Partial<VideoResponse> | null> {
  const [pokeWatchRes, dashMpdRes, probeRes] = await Promise.allSettled([
    (async () => {
      const target = `${POKETUBE_BASE}/watch?v=${encodeURIComponent(videoId)}`;
      const r = await fetchWithAnubis(target, { signal: AbortSignal.timeout(3400) });
      if (!r.ok) return null;
      const html = await r.text();
      if (html.includes('anubis_challenge')) return null;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawAdp = extractBalancedJsonArray(html, 'adaptiveFormats') as any[];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawFmt = extractBalancedJsonArray(html, 'formatStreams') as any[];
      const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
      const cleanTitle = titleMatch ? titleMatch[1].replace(/\s*-\s*PokeTube.*$/i, '').trim() : '';

      const adaptiveFormats: AdaptiveFormat[] = [];
      for (const f of rawAdp) {
        const itag = String(f?.itag || '').trim();
        if (!itag) continue;
        const mime = String(f?.type || ITAG_CATALOG[itag]?.mime || 'video/mp4');
        const isAudio = mime.startsWith('audio/');
        const container = mime.includes('webm') ? 'webm' : 'mp4';
        const codecMatch = mime.match(/codecs="([^"]+)"/);
        adaptiveFormats.push({
          bitrate: String(f?.bitrate || ITAG_CATALOG[itag]?.bitrate || '0'),
          url: companionStreamUrl(videoId, itag),
          proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}`,
          itag,
          type: mime,
          clen: f?.clen ? String(f.clen) : undefined,
          container,
          encoding: codecMatch ? codecMatch[1] : String(f?.encoding || container),
          qualityLabel: String(f?.qualityLabel || ITAG_CATALOG[itag]?.qualityLabel || (isAudio ? 'Audio' : '')),
          resolution: String(f?.qualityLabel || ITAG_CATALOG[itag]?.qualityLabel || ''),
          fps: typeof f?.fps === 'number' ? f.fps : ITAG_CATALOG[itag]?.fps,
          audioQuality: isAudio ? String(f?.audioQuality || 'AUDIO_QUALITY_MEDIUM') : undefined,
        });
      }

      const formatStreams: FormatStream[] = [];
      for (const f of rawFmt) {
        const itag = String(f?.itag || '').trim();
        if (!itag) continue;
        const mime = String(f?.type || ITAG_CATALOG[itag]?.mime || 'video/mp4');
        formatStreams.push({
          url: companionStreamUrl(videoId, itag),
          proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(itag)}`,
          itag,
          type: mime,
          quality: String(f?.quality || f?.qualityLabel || '360p'),
          container: mime.includes('webm') ? 'webm' : 'mp4',
          encoding: String(f?.encoding || 'h264+aac'),
          qualityLabel: String(f?.qualityLabel || f?.quality || '360p'),
          resolution: String(f?.qualityLabel || f?.quality || '360p'),
        });
      }

      return { title: cleanTitle || undefined, adaptiveFormats, formatStreams };
    })(),

    (async () => {
      const r = await proxiedFetch(`${COMPANION_BASES[0]}/api/manifest/dash/id/${encodeURIComponent(videoId)}`, {
        headers: { 'User-Agent': ANUBIS_UA },
        signal: AbortSignal.timeout(2600),
      });
      if (!r.ok) return null;
      const xml = await r.text();
      const adaptiveFormats: AdaptiveFormat[] = [];
      const adaptRegex = /<AdaptationSet\s+([^>]+)>([\s\S]*?)<\/AdaptationSet>/g;
      let am: RegExpExecArray | null;
      while ((am = adaptRegex.exec(xml)) !== null) {
        const asetAttrs = am[1];
        const asetBody = am[2];
        const mimeBase = asetAttrs.match(/mimeType="([^"]+)"/)?.[1] || 'video/mp4';
        const isAudio = mimeBase.startsWith('audio/');
        const repRegex = /<Representation\s+([^>]+)>([\s\S]*?)<\/Representation>/g;
        let rm: RegExpExecArray | null;
        while ((rm = repRegex.exec(asetBody)) !== null) {
          const rattrs = rm[1];
          const rawId = rattrs.match(/\bid="([^"]+)"/)?.[1] || '';
          const itag = rawId.replace(/[^0-9]/g, '') || rawId;
          if (!itag) continue;
          const bw = rattrs.match(/\bbandwidth="([^"]+)"/)?.[1] || '0';
          const codecs = rattrs.match(/\bcodecs="([^"]+)"/)?.[1] || '';
          const height = rattrs.match(/\bheight="([^"]+)"/)?.[1];
          const fps = Number(rattrs.match(/\bframeRate="([^"]+)"/)?.[1] || 0) || undefined;
          const qLabel = isAudio
            ? `Audio ${Math.round(Number(bw) / 1000)}k`
            : height
              ? `${height}p${fps && fps >= 50 ? fps : ''}`
              : ITAG_CATALOG[itag]?.qualityLabel || '';
          adaptiveFormats.push({
            bitrate: bw,
            url: companionStreamUrl(videoId, itag),
            proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}`,
            itag,
            type: codecs ? `${mimeBase}; codecs="${codecs}"` : mimeBase,
            container: mimeBase.includes('webm') ? 'webm' : 'mp4',
            encoding: codecs || (mimeBase.includes('webm') ? 'vp9' : 'avc1'),
            qualityLabel: qLabel,
            resolution: isAudio ? '' : qLabel,
            fps,
            audioQuality: isAudio ? 'AUDIO_QUALITY_MEDIUM' : undefined,
          });
        }
      }
      return { adaptiveFormats };
    })(),

    probeCompanionItags(videoId),
  ]);

  const adpMap = new Map<string, AdaptiveFormat>();
  const fmtMap = new Map<string, FormatStream>();

  const pokeData = pokeWatchRes.status === 'fulfilled' ? pokeWatchRes.value : null;
  const mpdData = dashMpdRes.status === 'fulfilled' ? dashMpdRes.value : null;
  const probeData = probeRes.status === 'fulfilled' ? probeRes.value : null;

  for (const f of [...(probeData?.adaptiveFormats || []), ...(mpdData?.adaptiveFormats || []), ...(pokeData?.adaptiveFormats || [])]) {
    if (!f.itag) continue;
    const prev = adpMap.get(f.itag);
    adpMap.set(f.itag, { ...prev, ...f, clen: f.clen || prev?.clen });
  }
  for (const f of [...(probeData?.formatStreams || []), ...(pokeData?.formatStreams || [])]) {
    if (!f.itag) continue;
    fmtMap.set(f.itag, f);
  }

  // Ensure itag 18 progressive stream is always present if any video/audio exists and 18 wasn't dropped
  if (fmtMap.size === 0 && (adpMap.size > 0)) {
    const meta18 = ITAG_CATALOG['18'];
    fmtMap.set('18', {
      url: companionStreamUrl(videoId, '18'),
      proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=18`,
      itag: '18',
      type: meta18.mime,
      quality: '360p',
      bitrate: meta18.bitrate,
      container: 'mp4',
      encoding: 'h264+aac',
      qualityLabel: '360p',
      resolution: '360p',
    });
  }

  const adaptiveFormats = [...adpMap.values()];
  const formatStreams = [...fmtMap.values()];
  if (adaptiveFormats.length === 0 && formatStreams.length === 0) {
    return null;
  }

  return {
    title: pokeData?.title,
    adaptiveFormats,
    formatStreams,
    directStreamAvailable: true,
    upstreamSource: pokeData?.adaptiveFormats?.length ? 'kuro-companion+poketube' : 'kuro-companion-edge',
  };
}

async function fetchUpstreamMediaWithFailover(
  videoId: string,
  itag: string,
  primaryUrl: string,
  rangeHeader?: string,
): Promise<Response> {
  const candidates: string[] = [];
  if (primaryUrl) candidates.push(primaryUrl);
  const compUrl = companionStreamUrl(videoId, itag);
  if (!candidates.includes(compUrl)) candidates.push(compUrl);
  const pokeUrl = poketubeDownloadUrl(videoId, itag);
  if (!candidates.includes(pokeUrl)) candidates.push(pokeUrl);

  let lastRes: Response | null = null;
  for (const target of candidates) {
    try {
      const headers = buildMaskedUpstreamHeaders(rangeHeader, target);
      const r = target.includes('poketube.fun/api/')
        ? await fetchWithAnubis(target, { headers, signal: AbortSignal.timeout(18000) })
        : await proxiedFetch(target, { headers, signal: AbortSignal.timeout(18000) });

      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (r.ok && !ct.includes('text/html') && !ct.includes('text/plain')) {
        return r;
      }
      lastRes = r;
    } catch {
      // try next upstream candidate
    }
  }
  if (lastRes) return lastRes;
  throw new Error('上流メディアストリームの取得に失敗しました');
}

function parseRequestedHeight(raw: unknown, fallback = 2160): number {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === '4k' || s === 'uhd' || s === '2160' || s === '2160p') return 2160;
  if (s === '2k' || s === 'qhd' || s === '1440' || s === '1440p') return 1440;
  if (s === 'fhd' || s === '1080' || s === '1080p') return 1080;
  if (s === 'hd' || s === '720' || s === '720p') return 720;
  if (s === 'sd' || s === '480' || s === '480p') return 480;
  if (s === '360' || s === '360p') return 360;
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseByteRange(
  rangeHeader: string,
  totalSize?: number,
): { start: number; end?: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  if (m[1] === '' && m[2] !== '' && totalSize && totalSize > 0) {
    const suffix = parseInt(m[2], 10);
    return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
  }
  const start = m[1] ? parseInt(m[1], 10) : 0;
  const end = m[2] ? parseInt(m[2], 10) : undefined;
  if (!Number.isFinite(start) || start < 0) return null;
  if (end !== undefined && (!Number.isFinite(end) || end < start)) return null;
  return { start, end };
}

async function fetchAndCacheChunk(
  videoId: string,
  itag: string,
  chunkIdx: number,
  primaryUrl: string,
): Promise<CachedStreamChunk | null> {
  const cached = getStreamChunkCached(videoId, itag, chunkIdx);
  if (cached) return cached;

  const flightKey = `${videoId}:${itag}:${chunkIdx}`;
  const existing = streamChunkInFlight.get(flightKey);
  if (existing) return existing;

  const job = (async (): Promise<CachedStreamChunk | null> => {
    const start = chunkIdx * STREAM_CHUNK_BYTES;
    const end = start + STREAM_CHUNK_BYTES - 1;
    try {
      const cachedUrl = cacheGet<{ url: string }>(`stream:${videoId}:${itag}`).data?.url || primaryUrl;
      const r = await fetchUpstreamMediaWithFailover(videoId, itag, cachedUrl, `bytes=${start}-${end}`);
      if (!r.ok && r.status !== 206) return null;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length === 0) return null;

      let totalSize = 0;
      const cr = r.headers.get('content-range') || '';
      const crMatch = /bytes\s+\d+-\d+\/(\d+)/i.exec(cr);
      if (crMatch) {
        totalSize = parseInt(crMatch[1], 10) || 0;
      } else if (r.status === 200) {
        const cl = parseInt(r.headers.get('content-length') || '0', 10);
        if (cl > 0) totalSize = cl;
      }
      const ct = r.headers.get('content-type') || (itag === '140' ? 'audio/mp4' : 'video/mp4');
      return setStreamChunkCached(videoId, itag, chunkIdx, buf, totalSize, ct);
    } catch {
      return null;
    }
  })().finally(() => {
    streamChunkInFlight.delete(flightKey);
  });

  streamChunkInFlight.set(flightKey, job);
  return job;
}

function prefetchChunksAhead(
  videoId: string,
  itag: string,
  startChunkIdx: number,
  count: number,
  primaryUrl: string,
): void {
  const meta = streamMetaInfo.get(`${videoId}:${itag}`);
  for (let i = 0; i < count; i++) {
    const idx = startChunkIdx + i;
    if (idx < 0) continue;
    if (meta && meta.totalSize > 0 && idx * STREAM_CHUNK_BYTES >= meta.totalSize) break;
    if (getStreamChunkCached(videoId, itag, idx)) continue;
    fetchAndCacheChunk(videoId, itag, idx, primaryUrl).catch(() => null);
  }
}

async function streamFastServer1Response(
  videoId: string,
  itag: string,
  primaryUrl: string,
  req: express.Request,
  res: express.Response,
): Promise<void> {
  res.socket?.setNoDelay?.(true);
  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const meta = streamMetaInfo.get(`${videoId}:${itag}`);

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, meta?.totalSize);
    if (parsed) {
      const start = parsed.start;
      const requestedEnd =
        parsed.end !== undefined
          ? parsed.end
          : meta?.totalSize
            ? Math.min(meta.totalSize - 1, start + STREAM_CHUNK_BYTES * 2 - 1)
            : start + STREAM_CHUNK_BYTES - 1;
      const span = requestedEnd - start + 1;

      if (span > 0 && span <= STREAM_CHUNK_BYTES * 2) {
        const startChunk = Math.floor(start / STREAM_CHUNK_BYTES);
        const endChunk = Math.floor(requestedEnd / STREAM_CHUNK_BYTES);
        const indices: number[] = [];
        for (let idx = startChunk; idx <= endChunk; idx++) indices.push(idx);

        const allInRam = indices.every((idx) => Boolean(getStreamChunkCached(videoId, itag, idx)));
        const chunks = await Promise.all(
          indices.map((idx) => fetchAndCacheChunk(videoId, itag, idx, primaryUrl)),
        );

        if (chunks.every((c): c is CachedStreamChunk => Boolean(c))) {
          const combined = Buffer.concat(chunks.map((c) => c.buf));
          const baseOffset = startChunk * STREAM_CHUNK_BYTES;
          const relStart = Math.max(0, start - baseOffset);
          const relEnd = Math.min(combined.length, requestedEnd - baseOffset + 1);
          const slice = combined.subarray(relStart, relEnd);
          const firstMeta = chunks[0];
          const totalSize = firstMeta.totalSize || streamMetaInfo.get(`${videoId}:${itag}`)?.totalSize || baseOffset + combined.length;
          const actualEnd = start + slice.length - 1;

          res.status(206);
          res.setHeader('Content-Type', firstMeta.contentType || 'video/mp4');
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Range', `bytes ${start}-${actualEnd}/${totalSize}`);
          res.setHeader('Content-Length', String(slice.length));
          res.setHeader('X-Stream-Mode', 'ultra-fast-ram-chunk');
          res.setHeader('X-Stream-Cache', allInRam ? 'RAM-HIT' : 'RAM-WARM');
          res.setHeader('X-Googlevideo-Itag', itag);
          res.end(slice);

          prefetchChunksAhead(videoId, itag, endChunk + 1, 3, primaryUrl);
          return;
        }
      }
    }
  }

  const upstream = await fetchUpstreamMediaWithFailover(videoId, itag, primaryUrl, rangeHeader);
  if (res.headersSent) return;
  res.status(upstream.status);
  const ct = upstream.headers.get('content-type') || (itag === '140' ? 'audio/mp4' : 'video/mp4');
  res.setHeader('Content-Type', ct);
  res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
  res.setHeader('X-Stream-Mode', 'ultra-fast-edge-pipe');
  res.setHeader('X-Stream-Cache', 'EDGE-MISS');
  res.setHeader('X-Googlevideo-Itag', itag);
  const cl = upstream.headers.get('content-length');
  const cr = upstream.headers.get('content-range');
  if (cl) res.setHeader('Content-Length', cl);
  if (cr) res.setHeader('Content-Range', cr);

  if (!upstream.body) {
    res.end();
    return;
  }

  const shouldTeeFromZero = !rangeHeader || rangeHeader.startsWith('bytes=0-');
  const totalKnown = cl && !cr ? parseInt(cl, 10) || 0 : 0;
  let teeCursor = 0;
  let teeChunkIdx = 0;
  let teeAcc: Buffer[] = [];
  let teeBytes = 0;
  const MAX_TEE_BYTES = STREAM_CHUNK_BYTES * 4;

  const reader = upstream.body.getReader();
  res.on('close', () => {
    if (!res.writableEnded) reader.cancel().catch(() => {});
  });
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunkBuf = Buffer.from(value);
    if (!res.writableEnded) res.write(chunkBuf);

    if (shouldTeeFromZero && teeCursor < MAX_TEE_BYTES) {
      teeAcc.push(chunkBuf);
      teeBytes += chunkBuf.length;
      teeCursor += chunkBuf.length;
      if (teeBytes >= STREAM_CHUNK_BYTES) {
        const merged = Buffer.concat(teeAcc);
        let pos = 0;
        while (pos + STREAM_CHUNK_BYTES <= merged.length && teeChunkIdx < 4) {
          setStreamChunkCached(
            videoId,
            itag,
            teeChunkIdx++,
            merged.subarray(pos, pos + STREAM_CHUNK_BYTES),
            totalKnown,
            ct,
          );
          pos += STREAM_CHUNK_BYTES;
        }
        const rem = merged.subarray(pos);
        teeAcc = rem.length ? [rem] : [];
        teeBytes = rem.length;
      }
    }
  }
  res.end();
}

// ---------------------------------------------------------------------------
// Core Video Extractor (Companion+PokeTube + InnerTube + External Proxy + oEmbed)
// ---------------------------------------------------------------------------
async function fetchVideoFull(videoId: string): Promise<VideoResponse> {
  const ytPromiseLocal = withSoftTimeout(getYt().catch(() => null), 2800, null);

  const [infoResult, oembedResult, externalProxyResult, directStreamResult, companionResult, watchSnapshotResult] =
    await Promise.allSettled([
      withSoftTimeout(ytPromiseLocal.then((yt) => (yt ? yt.getInfo(videoId).catch(() => null) : null)), 3200, null),
      proxiedFetch(
        `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&format=json`,
        { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(2000) },
      ).then((r) => (r.ok ? r.json() : null)),
      withSoftTimeout(fetchVideoViaExternalProxy(videoId), 3200, null),
      withSoftTimeout(ytPromiseLocal.then((yt) => (yt ? extractDirectInnertubeStreams(yt, videoId) : null)), 3600, null),
      withSoftTimeout(extractCompanionAndPoketubeStreams(videoId), 3600, null),
      withSoftTimeout(extractWatchPageSnapshot(videoId), 3200, { related: [] }),
    ]);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const info: any = infoResult.status === 'fulfilled' ? infoResult.value : null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oembed: any = oembedResult.status === 'fulfilled' ? oembedResult.value : null;
  const raceData = externalProxyResult.status === 'fulfilled' ? externalProxyResult.value : null;
  const directData = directStreamResult.status === 'fulfilled' ? directStreamResult.value : null;
  const companionData = companionResult.status === 'fulfilled' ? companionResult.value : null;
  const watchSnap: WatchPageSnapshot = watchSnapshotResult.status === 'fulfilled' ? watchSnapshotResult.value : { related: [] };
  const watchPageRel = watchSnap.related;

  const title = asText(
    info?.primary_info?.title?.text ||
      info?.basic_info?.title ||
      watchSnap.title ||
      oembed?.title ||
      companionData?.title ||
      raceData?.title ||
      `Video ${videoId}`,
  );

  const author = asText(
    info?.secondary_info?.owner?.author?.name ||
      info?.basic_info?.author ||
      watchSnap.author ||
      oembed?.author_name ||
      raceData?.author ||
      'YouTube Creator',
  );

  const authorId =
    info?.secondary_info?.owner?.author?.id ||
    info?.basic_info?.channel_id ||
    watchSnap.authorId ||
    raceData?.authorId ||
    '';

  const authorThumb =
    info?.secondary_info?.owner?.author?.thumbnails?.[0]?.url ||
    watchSnap.authorThumb ||
    '';

  const subCountText = asText(info?.secondary_info?.owner?.subscriber_count?.text || watchSnap.subCountText || '');

  const viewText = asText(
    info?.primary_info?.view_count?.view_count?.text ||
      info?.primary_info?.view_count?.short_view_count?.text ||
      watchSnap.viewText ||
      '',
  );

  const viewCount =
    info?.basic_info?.view_count ||
    watchSnap.viewCount ||
    raceData?.viewCount ||
    parseViewCount(viewText);

  const publishedText = formatCleanDateLabel(asText(info?.primary_info?.published?.text || watchSnap.publishedText || raceData?.publishedText || ''));

  const description = asText(
    info?.secondary_info?.description?.text ||
      info?.basic_info?.short_description ||
      watchSnap.description ||
      raceData?.description ||
      '',
  );

  // Extract recommended videos: watch_next_feed + Watch HTML ytInitialData + external proxy + search fallback
  const recommendedRaw = Array.isArray(info?.watch_next_feed) ? info.watch_next_feed : [];
  const recommendedVideos: RecommendedVideo[] = [];
  const seenRecIds = new Set<string>([videoId]);

  const pushRec = (r: RecommendedVideo | null) => {
    if (!r || !r.videoId || seenRecIds.has(r.videoId)) return;
    seenRecIds.add(r.videoId);
    recommendedVideos.push(r);
  };

  for (const item of recommendedRaw) {
    const mapped = mapRawVideoItem(item);
    if (mapped) {
      pushRec({
        videoId: mapped.videoId,
        title: mapped.title,
        videoThumbnails: mapped.videoThumbnails,
        author: mapped.author,
        authorId: mapped.authorId,
        lengthSeconds: mapped.lengthSeconds,
        viewCountText: mapped.viewCountText,
        viewCount: mapped.viewCount,
      });
    }
    if (recommendedVideos.length >= 24) break;
  }

  for (const r of watchPageRel) {
    pushRec(r);
    if (recommendedVideos.length >= 24) break;
  }

  for (const r of raceData?.recommendedVideos || []) {
    pushRec(r);
    if (recommendedVideos.length >= 24) break;
  }

  // Fallback search for related videos via InnerTube + external proxy if fewer than 10
  if (recommendedVideos.length < 10) {
    const fallbackQuery =
      (title && !title.startsWith('Video ') ? title.slice(0, 60) : '') ||
      (author && author !== 'YouTube Creator' ? author : '4K HDR Japan');
    const yt = await ytPromiseLocal;
    const relSearch = yt
      ? await withSoftTimeout(yt.search(fallbackQuery, { type: 'video', prioritize: 'relevance' }).catch(() => null), 2000, null)
      : null;
    for (const v of relSearch?.videos || []) {
      const mapped = mapRawVideoItem(v);
      if (mapped) {
        pushRec({
          videoId: mapped.videoId,
          title: mapped.title,
          videoThumbnails: mapped.videoThumbnails,
          author: mapped.author,
          authorId: mapped.authorId,
          lengthSeconds: mapped.lengthSeconds,
          viewCountText: mapped.viewCountText,
          viewCount: mapped.viewCount,
        });
      }
      if (recommendedVideos.length >= 24) break;
    }
    if (recommendedVideos.length < 10) {
      const proxyRel = await withSoftTimeout(searchViaExternalProxy(fallbackQuery, 'video', 'relevance').catch(() => []), 2000, []);
      for (const mapped of proxyRel) {
        pushRec({
          videoId: mapped.videoId,
          title: mapped.title,
          videoThumbnails: mapped.videoThumbnails,
          author: mapped.author,
          authorId: mapped.authorId,
          lengthSeconds: mapped.lengthSeconds,
          viewCountText: mapped.viewCountText,
          viewCount: mapped.viewCount,
        });
        if (recommendedVideos.length >= 24) break;
      }
    }
  }

  // Extract lengthSeconds if present in basic_info, external proxy, or search fallback
  let lengthSeconds = Number(info?.basic_info?.duration || raceData?.lengthSeconds || 0);
  if (!lengthSeconds && title) {
    const yt = await ytPromiseLocal;
    const searchLookup = yt ? await withSoftTimeout(yt.search(videoId).catch(() => null), 1600, null) : null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const matched = searchLookup?.videos?.find((v: any) => v?.id === videoId);
    if (matched) {
      const mapped = mapRawVideoItem(matched);
      if (mapped?.lengthSeconds) lengthSeconds = mapped.lengthSeconds;
    }
  }

  const adaptiveFormats: AdaptiveFormat[] =
    companionData?.adaptiveFormats?.length
      ? companionData.adaptiveFormats
      : directData?.adaptiveFormats?.length
        ? directData.adaptiveFormats
        : raceData?.adaptiveFormats?.length
          ? raceData.adaptiveFormats
          : [];

  const formatStreams: FormatStream[] =
    companionData?.formatStreams?.length
      ? companionData.formatStreams
      : directData?.formatStreams?.length
        ? directData.formatStreams
        : raceData?.formatStreams?.length
          ? raceData.formatStreams
          : [];

  // Cache stream URLs for /latest_version, /api/v1/stream/mux, /api/v1/stream/googlevideo, and /api/v1/download proxying
  for (const fmt of [...adaptiveFormats, ...formatStreams]) {
    if (fmt.url && fmt.itag) {
      cacheSet(`stream:${videoId}:${fmt.itag}`, { url: fmt.url, type: fmt.type }, 1_800_000, 'stream-url');
    }
  }

  const hlsManifestUrl = directData?.hlsManifestUrl || raceData?.hlsManifestUrl || undefined;
  const hasDirectStreams = adaptiveFormats.length > 0 || formatStreams.length > 0 || Boolean(hlsManifestUrl);
  const hlsProxyUrl = hlsManifestUrl
    ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(hlsManifestUrl)}`
    : (adaptiveFormats.length > 0 || formatStreams.length > 0) && FFMPEG_AVAILABLE
      ? `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`
      : undefined;

  const maxResFromAdaptive = adaptiveFormats.find((f) => /2160|4k/i.test(f.qualityLabel))
    ? '2160p60 4K'
    : adaptiveFormats.find((f) => /1440/i.test(f.qualityLabel))
      ? '1440p60 QHD'
      : adaptiveFormats.find((f) => /1080/i.test(f.qualityLabel))
        ? '1080p60 FHD'
        : formatStreams.find((f) => /720/i.test(f.qualityLabel))
          ? '720p HD'
          : /\b(8k|4320p)\b/i.test(title)
            ? '4320p 8K'
            : /\b(4k|2160p|uhd)\b/i.test(title)
              ? '2160p60 4K'
              : '1080p HD';

  const clientRelayStreams = ORIGIN_INSTANCES.map((srv) => ({
    label: `Server ${srv.serverNumber} · ${srv.name.split('·')[1]?.trim() || srv.name}`,
    itag:
      srv.tier === 'fast'
        ? '18'
        : srv.tier === 'stable'
          ? '18'
          : srv.serverNumber === 12 || srv.serverNumber === 14
            ? 'hls'
            : 'mux',
    host: `${srv.id}:${srv.port}`,
    url: `/api/server/${srv.serverNumber}/stream/${encodeURIComponent(videoId)}`,
  }));

  let streamExpiresAt = Date.now() + 18_000_000;
  for (const fmt of [...formatStreams, ...adaptiveFormats]) {
    const expMs = parseStreamExpirationMs(fmt.url);
    if (expMs) {
      streamExpiresAt = expMs;
      break;
    }
  }
  const streamRemainingSeconds = Math.max(0, Math.floor((streamExpiresAt - Date.now()) / 1000));

  const streamErrorReason = hasDirectStreams
    ? undefined
    : '外部プロキシ・クラスタで生ストリーム解決中、または一部制限動画です。下の「外部Invidious/Zernio自動復旧」や「正規 Edu再生 (youtubeeducation.com)」をお試しください。';

  const eduEmbed = buildEduEmbedConfig(
    videoId,
    title,
    author,
    Boolean(oembed?.html || info?.playability_status?.playable_in_embed !== false),
  );
  const defaultProgItag = formatStreams[0]?.itag || '18';
  const googlevideoProxyUrl =
    formatStreams.length > 0 || adaptiveFormats.length > 0
      ? `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(defaultProgItag)}`
      : undefined;

  const [mainThumb] = await Promise.all([
    withSoftTimeout(fetchThumbnailBase64(videoId, 'maxresdefault').catch(() => null), 1400, null),
    withSoftTimeout(hydrateBase64Thumbnails(recommendedVideos.slice(0, 8), 'mqdefault').catch(() => {}), 1100, undefined),
  ]);
  if (recommendedVideos.length > 8) {
    hydrateBase64Thumbnails(recommendedVideos.slice(8), 'mqdefault').catch(() => {});
  }

  if (hasDirectStreams) {
    const prewarmUrl = formatStreams[0]?.url || companionStreamUrl(videoId, '18');
    prefetchChunksAhead(videoId, formatStreams[0]?.itag || '18', 0, 4, prewarmUrl);
    const bestA = adaptiveFormats.find((f) => f.type.startsWith('audio/') && f.url);
    const bestV = adaptiveFormats.find((f) => f.type.startsWith('video/') && /avc1/i.test(f.type + f.encoding) && f.url)
      || adaptiveFormats.find((f) => f.type.startsWith('video/') && f.url);
    if (bestA?.url) prefetchChunksAhead(videoId, bestA.itag, 0, 2, bestA.url);
    if (bestV?.url) prefetchChunksAhead(videoId, bestV.itag, 0, 2, bestV.url);
  }

  return {
    type: 'video',
    title,
    videoId,
    videoThumbnails: buildThumbnails(videoId, mainThumb?.dataUri),
    thumbnailBase64: mainThumb?.dataUri,
    description,
    descriptionHtml: textToHtml(description),
    published: Math.floor(Date.now() / 1000),
    publishedText,
    keywords: [],
    viewCount,
    viewCountText: viewText || formatViewsLabel(viewCount),
    likeCount: Number(info?.basic_info?.like_count || 0),
    isFamilyFriendly: true,
    genre: 'Media',
    author,
    authorId,
    authorUrl: authorId ? `/channel/${authorId}` : '',
    authorVerified: Boolean(info?.secondary_info?.owner?.author?.is_verified),
    authorThumbnails: authorThumb
      ? [{ url: proxyMediaUrl(authorThumb), width: 88, height: 88 }]
      : raceData?.authorThumbnails || [],
    subCountText,
    lengthSeconds,
    liveNow: false,
    isUpcoming: false,
    adaptiveFormats,
    formatStreams,
    recommendedVideos,
    maxResolution: maxResFromAdaptive,
    directStreamAvailable: hasDirectStreams,
    streamErrorReason,
    clientRelayStreams,
    hlsManifestUrl,
    hlsProxyUrl,
    googlevideoProxyUrl,
    eduEmbed,
    upstreamSource: companionData?.upstreamSource || directData?.source || raceData?.upstreamSource || 'kuro-companion-edge',
    streamExpiresAt,
    streamRemainingSeconds,
  };
}

// ---------------------------------------------------------------------------
// 15 Dedicated YouTube Stream Servers (127.0.0.1:3001-3015) +
// 3 Dedicated Niconico Stream Servers (127.0.0.1:3016-3018) +
// Public Reverse Proxy Gateway (0.0.0.0:3000)
// ---------------------------------------------------------------------------
const ORIGIN_PORT = 3001;
const ORIGIN_PORTS = [
  3001, 3002, 3003, 3004, 3005,
  3006, 3007, 3008, 3009, 3010,
  3011, 3012, 3013, 3014, 3015,
] as const;
const NICONICO_ORIGIN_PORTS = [3016, 3017, 3018] as const;
const PROXY_ORIGIN_PORTS = [3019, 3020, 3021] as const;
const ALL_ORIGIN_PORTS = [...ORIGIN_PORTS, ...NICONICO_ORIGIN_PORTS, ...PROXY_ORIGIN_PORTS] as const;
const ORIGIN_HOST = '127.0.0.1';
const ORIGIN_AUTH_TOKEN = crypto.randomBytes(32).toString('hex');

interface OriginInstanceDef {
  id: string;
  serverNumber: number;
  platform: 'youtube' | 'niconico';
  name: string;
  port: number;
  tier: ServerTier;
  tierLabel: string;
  endpoint: string;
  streamEndpoint: string;
  infoEndpoint: string;
  protocol: string;
  capabilities: string[];
  priority: number;
  baseTtlSeconds: number;
  expiryReason: string;
}

const ORIGIN_INSTANCES: OriginInstanceDef[] = [
  // 5 Fast YouTube Servers (3001-3005)
  ...([1, 2, 3, 4, 5] as const).map((n): OriginInstanceDef => ({
    id: `kuro-srv-${n}`,
    serverNumber: n,
    platform: 'youtube',
    name: `YouTube Fast ${n} · 超高速エッジ Range MP4 (:${3000 + n})`,
    port: 3000 + n,
    tier: 'fast',
    tierLabel: '高速型',
    endpoint: `/api/server/${n}/stream/:id`,
    streamEndpoint: `/api/server/${n}/stream/:id`,
    infoEndpoint: `/api/server/${n}/info/:id`,
    protocol: 'HTTP/1.1 206 Range · RAM-Chunk MP4',
    capabilities: ['超高速起動', '256KB RAM先読み', 'Googlevideo直結'],
    priority: n === 1 ? 1 : 2,
    baseTtlSeconds: 1500 + n * 180,
    expiryReason: 'Googlevideo IP秘匿トークン/RAMチャンクリース期限',
  })),
  // 5 Stable YouTube Servers (3006-3010)
  ...([6, 7, 8, 9, 10] as const).map((n): OriginInstanceDef => ({
    id: `kuro-srv-${n}`,
    serverNumber: n,
    platform: 'youtube',
    name: `YouTube Stable ${n} · 超安定 H.264/AAC MP4 (:${3000 + n})`,
    port: 3000 + n,
    tier: 'stable',
    tierLabel: '安定型',
    endpoint: `/api/server/${n}/stream/:id`,
    streamEndpoint: `/api/server/${n}/stream/:id`,
    infoEndpoint: `/api/server/${n}/info/:id`,
    protocol: n === 10 ? 'Multi-Source Race · Auto-Failover' : 'Universal H.264/AAC Progressive MP4',
    capabilities: n === 10 ? ['全ソース並列復旧', '自動降格', '学校端末互換'] : ['学校端末100%互換', '多重リトライ', '音声同期安定'],
    priority: n === 6 ? 1 : 2,
    baseTtlSeconds: 2400 + (n - 5) * 240,
    expiryReason: '安定型H.264署名セッション・Classroom/Eduフォールバック期限',
  })),
  // 5 High-Quality YouTube Servers (3011-3015)
  ...([11, 12, 13, 14, 15] as const).map((n): OriginInstanceDef => {
    const isHls = n === 12 || n === 14;
    return {
      id: `kuro-srv-${n}`,
      serverNumber: n,
      platform: 'youtube',
      name: isHls
        ? `YouTube HQ ${n} · 高画質 Adaptive HLS (.m3u8) (:${3000 + n})`
        : `YouTube HQ ${n} · 4K60 FFmpeg Mux MP4 (:${3000 + n})`,
      port: 3000 + n,
      tier: 'hq',
      tierLabel: isHls ? '高画質HLS型' : '高画質4K型',
      endpoint: `/api/server/${n}/stream/:id`,
      streamEndpoint: `/api/server/${n}/stream/:id`,
      infoEndpoint: `/api/server/${n}/info/:id`,
      protocol: isHls ? 'Adaptive HLS MPEG-TS (.m3u8)' : '4K/1080p60 Fragmented MP4 Mux',
      capabilities: isHls
        ? ['Adaptive HLS', '高ビットレート無停止シーク', 'H.264+AAC']
        : ['4K/1440p60最高画質', 'FFmpegリアルタイム結合', '高音質AAC'],
      priority: n === 11 ? 1 : 2,
      baseTtlSeconds: 1800 + (n - 10) * 200,
      expiryReason: isHls ? 'HLSマニフェスト＆POトークン有効期限' : '4K Googlevideoアダプティブ署名URL有効期限',
    };
  }),
];

const NICONICO_ORIGIN_INSTANCES: OriginInstanceDef[] = [
  {
    id: 'nico-srv-1',
    serverNumber: 1,
    platform: 'niconico',
    name: 'Niconico Server 1 · 超高速エッジ HLS (:3016)',
    port: 3016,
    tier: 'fast',
    tierLabel: '高速型',
    endpoint: '/api/niconico/server/1/stream/:id',
    streamEndpoint: '/api/niconico/server/1/stream/:id',
    infoEndpoint: '/api/niconico/server/1/info/:id',
    protocol: 'Domand HLS Fast-Start (Low Latency)',
    capabilities: ['即時再生起動', 'Domandセッション維持', '弾幕コメント同期'],
    priority: 1,
    baseTtlSeconds: 1200,
    expiryReason: 'ニコニコ Domand HLS アクセス権セッション (domand_bid) 期限',
  },
  {
    id: 'nico-srv-2',
    serverNumber: 2,
    platform: 'niconico',
    name: 'Niconico Server 2 · 超安定互換 HLS (:3017)',
    port: 3017,
    tier: 'stable',
    tierLabel: '安定型',
    endpoint: '/api/niconico/server/2/stream/:id',
    streamEndpoint: '/api/niconico/server/2/stream/:id',
    infoEndpoint: '/api/niconico/server/2/info/:id',
    protocol: 'Domand Balanced 360p/480p Compatible HLS',
    capabilities: ['端末高互換', '自動セッション再取得', '安定バッファ配信'],
    priority: 1,
    baseTtlSeconds: 1500,
    expiryReason: 'ニコニコ安定リレー Cookie & スレッドキー寿命',
  },
  {
    id: 'nico-srv-3',
    serverNumber: 3,
    platform: 'niconico',
    name: 'Niconico Server 3 · 最高画質 HQ HLS (:3018)',
    port: 3018,
    tier: 'hq',
    tierLabel: '高画質型',
    endpoint: '/api/niconico/server/3/stream/:id',
    streamEndpoint: '/api/niconico/server/3/stream/:id',
    infoEndpoint: '/api/niconico/server/3/info/:id',
    protocol: 'Domand Max-Resolution Master HLS (720p/1080p)',
    capabilities: ['最高画質ストリーム優先', '高音質Domandオーディオ', '弾幕高同期'],
    priority: 1,
    baseTtlSeconds: 1400,
    expiryReason: 'Domand 最高画質マニフェスト署名キー有効期限',
  },
];

const PROXY_ORIGIN_INSTANCES: OriginInstanceDef[] = [
  {
    id: 'px-srv-1',
    serverNumber: 1,
    platform: 'youtube',
    name: '高速プロキシ 1号機 · 超高速エッジ (:3019)',
    port: 3019,
    tier: 'fast',
    tierLabel: '高速型',
    endpoint: '/api/proxy/render?srv=1',
    streamEndpoint: '/api/proxy/render?srv=1',
    infoEndpoint: '/api/proxy/servers',
    protocol: 'HTTP/1.1 Keep-Alive + RAM-Cache',
    capabilities: ['超高速起動', '広告カット', 'L1高速キャッシュ'],
    priority: 1,
    baseTtlSeconds: 3600,
    expiryReason: '常時稼働',
  },
  {
    id: 'px-srv-2',
    serverNumber: 2,
    platform: 'youtube',
    name: 'ステルスプロキシ 2号機 · Bot回避エンジン (:3020)',
    port: 3020,
    tier: 'stable',
    tierLabel: 'Bot回避',
    endpoint: '/api/proxy/render?srv=2',
    streamEndpoint: '/api/proxy/render?srv=2',
    infoEndpoint: '/api/proxy/servers',
    protocol: 'Chrome/iPad Fingerprint + Cookie Jar',
    capabilities: ['Bot判定回避', 'ヘッダー偽装ローテ', 'セッションCookie保持'],
    priority: 1,
    baseTtlSeconds: 3600,
    expiryReason: '常時稼働',
  },
  {
    id: 'px-srv-3',
    serverNumber: 3,
    platform: 'youtube',
    name: '互換プロキシ 3号機 · フルレンダリング (:3021)',
    port: 3021,
    tier: 'hq',
    tierLabel: '高互換',
    endpoint: '/api/proxy/render?srv=3',
    streamEndpoint: '/api/proxy/render?srv=3',
    infoEndpoint: '/api/proxy/servers',
    protocol: 'Auto-Charset (UTF-8/Shift_JIS) + AdStrip',
    capabilities: ['文字化け完全補正', 'リダイレクト安全追跡', 'トラッカー除去'],
    priority: 2,
    baseTtlSeconds: 3600,
    expiryReason: '常時稼働',
  },
];

const ALL_CLUSTER_INSTANCES: OriginInstanceDef[] = [...ORIGIN_INSTANCES, ...NICONICO_ORIGIN_INSTANCES];
const ALL_RUNTIME_INSTANCES: OriginInstanceDef[] = [...ALL_CLUSTER_INSTANCES, ...PROXY_ORIGIN_INSTANCES];

const instanceRequestCounts = new Map<number, number>(ALL_ORIGIN_PORTS.map((p) => [p, 0]));

interface NodeLeaseRecord {
  leaseExpiresAt: number;
  ttlSeconds: number;
  lastRenewedAt: number;
  consecutiveSuccesses: number;
  totalFailures: number;
  expiryReason: string;
}

const nodeLeaseState = new Map<number, NodeLeaseRecord>(
  ALL_CLUSTER_INSTANCES.map((inst) => [
    inst.port,
    {
      leaseExpiresAt: START_TIME + inst.baseTtlSeconds * 1000,
      ttlSeconds: inst.baseTtlSeconds,
      lastRenewedAt: START_TIME,
      consecutiveSuccesses: 12 + inst.serverNumber,
      totalFailures: 0,
      expiryReason: inst.expiryReason,
    },
  ]),
);

function parseStreamExpirationMs(rawUrl?: string): number | null {
  if (!rawUrl || !rawUrl.startsWith('http')) return null;
  try {
    const u = new URL(rawUrl);
    const exp = Number(u.searchParams.get('expire') || 0);
    if (Number.isFinite(exp) && exp > 1_600_000_000 && exp < 4_000_000_000) {
      return exp * 1000;
    }
  } catch {
    // ignore malformed URL
  }
  return null;
}

function computeServerHealthState(remainingSeconds: number): ServerHealthState {
  if (remainingSeconds <= 0) return 'expired';
  if (remainingSeconds <= 60) return 'critical';
  if (remainingSeconds <= 240) return 'expiring_soon';
  return 'healthy';
}

function renewNodeLease(port: number, customExpiresAt?: number, reason?: string): NodeLeaseRecord {
  const inst = ALL_CLUSTER_INSTANCES.find((i) => i.port === port);
  const baseTtl = inst?.baseTtlSeconds || 1800;
  const now = Date.now();
  const nextExpiry = customExpiresAt && customExpiresAt > now ? customExpiresAt : now + baseTtl * 1000;
  const ttlSec = Math.max(60, Math.round((nextExpiry - now) / 1000));
  const prev = nodeLeaseState.get(port);
  const rec: NodeLeaseRecord = {
    leaseExpiresAt: nextExpiry,
    ttlSeconds: ttlSec,
    lastRenewedAt: now,
    consecutiveSuccesses: (prev?.consecutiveSuccesses ?? 10) + 1,
    totalFailures: prev?.totalFailures ?? 0,
    expiryReason: reason || prev?.expiryReason || inst?.expiryReason || 'セッション期限',
  };
  nodeLeaseState.set(port, rec);
  return rec;
}

function getNodeTtlFields(port: number): {
  expiresAt: number;
  ttlSeconds: number;
  remainingSeconds: number;
  healthState: ServerHealthState;
  expiryReason: string;
  uptimePct: number;
  consecutiveSuccesses: number;
} {
  let rec = nodeLeaseState.get(port);
  const now = Date.now();
  if (!rec) {
    rec = renewNodeLease(port);
  }
  // If lease naturally reached 0 during long idle, auto-refresh or reflect near-expiry cleanly
  const remainingSeconds = Math.max(0, Math.floor((rec.leaseExpiresAt - now) / 1000));
  const totalChecks = rec.consecutiveSuccesses + rec.totalFailures;
  const uptimePct = totalChecks > 0 ? Math.round((rec.consecutiveSuccesses / totalChecks) * 1000) / 10 : 100;
  return {
    expiresAt: rec.leaseExpiresAt,
    ttlSeconds: rec.ttlSeconds,
    remainingSeconds,
    healthState: computeServerHealthState(remainingSeconds),
    expiryReason: rec.expiryReason,
    uptimePct,
    consecutiveSuccesses: rec.consecutiveSuccesses,
  };
}

let rrCursor = 0;

function pickOriginPortForPath(reqUrl: string): number[] {
  const pathLower = reqUrl.toLowerCase();
  if (pathLower.startsWith('/api/proxy')) {
    const srvMatch = pathLower.match(/[?&](?:srv|server|__proxy_srv)=([1-3])/);
    if (srvMatch) {
      const pinned = 3018 + Number(srvMatch[1]);
      return [pinned, ...PROXY_ORIGIN_PORTS.filter((p) => p !== pinned)];
    }
    const idx = rrCursor++ % PROXY_ORIGIN_PORTS.length;
    const primary = PROXY_ORIGIN_PORTS[idx];
    return [primary, ...PROXY_ORIGIN_PORTS.filter((p) => p !== primary)];
  }
  if (pathLower.startsWith('/api/manga')) {
    const idx = rrCursor++ % PROXY_ORIGIN_PORTS.length;
    const primary = PROXY_ORIGIN_PORTS[idx];
    return [primary, ...PROXY_ORIGIN_PORTS.filter((p) => p !== primary)];
  }
  const nicoMatch = pathLower.match(/^\/api\/niconico\/server\/([1-3])(?:\/|\?|$)/);
  if (nicoMatch) {
    const pinnedPort = 3015 + Number(nicoMatch[1]);
    return [pinnedPort, ...NICONICO_ORIGIN_PORTS.filter((p) => p !== pinnedPort)];
  }
  if (pathLower.startsWith('/api/niconico')) {
    const idx = rrCursor++ % NICONICO_ORIGIN_PORTS.length;
    const primary = NICONICO_ORIGIN_PORTS[idx];
    return [primary, ...NICONICO_ORIGIN_PORTS.filter((p) => p !== primary)];
  }

  const explicitMatch = pathLower.match(/^\/api\/server\/(\d{1,2})(?:\/|\?|$)/);
  if (explicitMatch) {
    const serverNum = Number(explicitMatch[1]);
    if (serverNum >= 1 && serverNum <= 15) {
      const pinnedPort = 3000 + serverNum;
      return [pinnedPort, ...ORIGIN_PORTS.filter((p) => p !== pinnedPort)];
    }
  }

  let preferredPool: readonly number[];
  if (pathLower.includes('/googlevideo') || pathLower.includes('/fast-stream') || pathLower.includes('/latest_version')) {
    preferredPool = [3001, 3002, 3003, 3004, 3005];
  } else if (pathLower.includes('/hq-stream') || pathLower.includes('/stream/mux') || pathLower.includes('/4k-stream')) {
    preferredPool = [3011, 3013, 3015, 3012, 3014];
  } else if (pathLower.includes('/stream/hls')) {
    preferredPool = [3012, 3014, 3011];
  } else if (pathLower.includes('/stable-stream') || pathLower.includes('/edu-embed')) {
    preferredPool = [3006, 3007, 3008, 3009, 3010];
  } else if (pathLower.includes('/auto-fallback') || pathLower.includes('/external-recover') || pathLower.includes('/live-servers')) {
    preferredPool = [3010, 3001, 3006, 3011];
  } else {
    preferredPool = ORIGIN_PORTS;
  }

  const idx = rrCursor++ % preferredPool.length;
  const primary = preferredPool[idx];
  const fallback = ORIGIN_PORTS.filter((p) => p !== primary);
  return [primary, ...fallback];
}

const shieldRules: ShieldRules = {
  rateLimitPerMinute: 240,
  wafStrictMode: true,
  stripClientHeaders: true,
  originPort: ORIGIN_PORT,
  proxyPort: PORT,
};

const shieldCounters = {
  totalProxied: 0,
  allowed: 0,
  cacheHits: 0,
  rateLimited: 0,
  wafBlocked: 0,
};

const shieldAuditLog: ShieldAuditEntry[] = [];
const rateLimitBuckets = new Map<string, number[]>();

function maskIp(ip: string): string {
  const cleaned = ip.replace(/^::ffff:/, '');
  if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (cleaned === '::1' || cleaned === '127.0.0.1') return '127.0.*.*';
  return `${cleaned.slice(0, 8)}:**`;
}

function recordAudit(entry: Omit<ShieldAuditEntry, 'id' | 'timestamp'>): void {
  shieldAuditLog.unshift({
    id: crypto.randomUUID().slice(0, 8),
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (shieldAuditLog.length > 50) shieldAuditLog.length = 50;
}

function detectWafThreat(req: express.Request): string | null {
  const rawUrl = req.originalUrl || req.url || '';
  const decoded = (() => {
    try {
      return decodeURIComponent(rawUrl);
    } catch {
      return rawUrl;
    }
  })();

  if (/\.\.[/\\]/.test(decoded) || /%2e%2e/i.test(rawUrl)) {
    return 'パストラバーサル検知 (Path Traversal)';
  }
  if (/(<script|javascript:|onerror=|onload=)/i.test(decoded)) {
    return 'XSS ペイロード検知';
  }
  if (/(union\s+select|drop\s+table|;\s*--)/i.test(decoded)) {
    return 'SQL インジェクションパターン検知';
  }
  if (/(\/etc\/passwd|169\.254\.169\.254|metadata\.google\.internal)/i.test(decoded)) {
    return 'SSRF / 内部メタデータアクセス検知';
  }
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > 262_144) {
    return 'ペイロードサイズ上限超過 (>256KB)';
  }
  return null;
}

function checkRateLimit(clientIp: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (rateLimitBuckets.get(clientIp) || []).filter((t) => t > windowStart);
  if (timestamps.length >= shieldRules.rateLimitPerMinute) {
    const oldest = timestamps[0] || now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
    rateLimitBuckets.set(clientIp, timestamps);
    return { allowed: false, retryAfterSec };
  }
  timestamps.push(now);
  rateLimitBuckets.set(clientIp, timestamps);
  return { allowed: true, retryAfterSec: 0 };
}

async function startServer(): Promise<void> {
  // 1. Shared Origin Router mounted across 18 isolated Loopback HTTP Instances (3001-3015 YT + 3016-3018 Niconico)
  const originRouter = express.Router();

  // Timing & Edge Metrics middleware on Origin API routes
  originRouter.use(['/api/v1', '/api/kuro', '/api/pixiv', '/api/niconico', '/api/server', '/api/manga', '/api/proxy'], (_req, res, next) => {
    const start = performance.now();
    const originalJson = res.json.bind(res);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    res.json = ((body: any) => {
      const elapsed = Math.max(0.05, performance.now() - start);
      metrics.totalRequests += 1;
      metrics.totalLatencyMs += elapsed;
      if (!res.headersSent) {
        res.setHeader('X-Response-Time', `${elapsed.toFixed(2)}ms`);
      }
      return originalJson(body);
    }) as typeof res.json;
    next();
  });

  // Alias origin routes onto `app` variable so all route handlers mount across all 18 Origin Instances
  const app = originRouter;

  // 1. GET /api/v1/stats
  app.get('/api/v1/stats', (_req, res) => {
    const total = metrics.hits + metrics.misses;
    const hitRate = total > 0 ? Math.round((metrics.hits / total) * 1000) / 10 : 0;
    const avgLatency =
      metrics.totalRequests > 0
        ? Math.round((metrics.totalLatencyMs / metrics.totalRequests) * 100) / 100
        : 0;

    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kurostream-edge');

    const payload: InvidiousStats = {
      version: '2.0',
      software: {
        name: 'kurostream-invidious',
        version: '2.6.0-4k',
        branch: 'main',
      },
      openRegistrations: false,
      usage: {
        users: {
          total: 1,
          activeHalfyear: 1,
          activeMonth: 1,
        },
      },
      metadata: {
        updatedAt: Math.floor(Date.now() / 1000),
        lastChannelRefreshedAt: Math.floor(Date.now() / 1000),
      },
      performance: {
        cacheHits: metrics.hits,
        cacheMisses: metrics.misses,
        hitRatePercent: hitRate,
        cacheEntries: edgeCache.size,
        avgLatencyMs: avgLatency,
        uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
        nodeRegion: 'JP-Edge',
      },
    };
    res.json(payload);
  });

  // 2. POST /api/v1/cache/purge
  app.post('/api/v1/cache/purge', (_req, res) => {
    const cleared = edgeCache.size;
    edgeCache.clear();
    res.setHeader('X-Cache', 'PURGED');
    res.setHeader('X-Upstream-Node', 'kurostream-edge');
    res.json({ ok: true, clearedEntries: cleared });
  });

  // 3. GET /api/v1/instances
  app.get('/api/v1/instances', async (_req, res) => {
    try {
      const nodes = await discoverUpstreamNodes();
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', 'node-prober');
      res.json(nodes);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Instance probe failed' });
    }
  });

  // 4. GET /api/v1/search/suggestions (UTF-8 Japanese-safe YouTube predictive autocomplete)
  app.get('/api/v1/search/suggestions', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', 'kurostream-edge');
      res.json({ query: '', suggestions: [] });
      return;
    }

    const cacheKey = `suggest:v2:${q.toLowerCase()}`;
    const cached = cacheGet<{ query: string; suggestions: string[] }>(cacheKey);
    if (cached.hit && cached.data) {
      metrics.hits += 1;
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
      res.json(cached.data);
      return;
    }

    metrics.misses += 1;
    try {
      const suggestUrl = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=ja&gl=JP&ie=utf8&oe=utf8&q=${encodeURIComponent(q)}`;
      const upstream = await proxiedFetch(suggestUrl, {
        headers: {
          'Accept': 'application/json',
          'Accept-Language': 'ja,en;q=0.8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(3000),
      });
      if (!upstream.ok) {
        throw new Error(`Suggest upstream HTTP ${upstream.status}`);
      }
      const parsed = (await upstream.json()) as [string, string[]];
      const rawList = Array.isArray(parsed?.[1]) ? parsed[1] : [];
      const cleanList = [...new Set(rawList.map((s) => String(s).trim()).filter(Boolean))].slice(0, 10);
      const payload = { query: q, suggestions: cleanList };
      cacheSet(cacheKey, payload, 300_000, 'yt-suggest-utf8');
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', 'yt-suggest-utf8');
      res.json(payload);
    } catch {
      // Fallback: extract matching titles from local L1 cache if upstream temporarily throttles
      const lowerQ = q.toLowerCase();
      const localMatches: string[] = [];
      for (const entry of edgeCache.values()) {
        if (Array.isArray(entry.data)) {
          for (const item of entry.data) {
            if (item && typeof item.title === 'string' && item.title.toLowerCase().includes(lowerQ)) {
              localMatches.push(item.title);
            }
          }
        }
        if (localMatches.length >= 6) break;
      }
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'local-suggest-fallback');
      res.json({ query: q, suggestions: [...new Set(localMatches)].slice(0, 6) });
    }
  });

  // 5. GET /api/v1/search
  app.get('/api/v1/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const type = String(req.query.type || 'video');
    const sortBy = String(req.query.sort_by || 'relevance');
    const refresh = req.query.refresh === 'true';

    if (!q) {
      res.status(400).json({ error: 'Query parameter "q" is required' });
      return;
    }

    const cacheKey = `search:${q.toLowerCase()}:${type}:${sortBy}`;
    if (!refresh) {
      const cached = cacheGet<SearchVideoItem[]>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      let items: SearchVideoItem[] = [];
      let usedSource = 'innertube-search';
      try {
        const yt = await getYt();
        const searchRes = await yt.search(q, {
          type: type === 'channel' || type === 'playlist' ? type : 'video',
          prioritize: sortBy === 'view_count' || sortBy === 'rating' ? 'popularity' : 'relevance',
          upload_date: sortBy === 'upload_date' ? 'month' : 'all',
        });
        for (const v of searchRes.videos || []) {
          const mapped = mapRawVideoItem(v);
          if (mapped) items.push(mapped);
        }
      } catch {
        // Fallback directly to external proxy pool
      }

      if (items.length === 0) {
        items = await searchViaExternalProxy(q, type, sortBy);
        usedSource = 'external-proxy-search';
      }

      await hydrateBase64Thumbnails(items, 'mqdefault');
      cacheSet(cacheKey, items, 180_000, usedSource);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', usedSource);
      res.json(items);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Search failed' });
    }
  });

  // 6. GET /api/v1/trending
  app.get('/api/v1/trending', async (req, res) => {
    const type = String(req.query.type || '4K');
    const region = String(req.query.region || 'JP').toUpperCase();
    const refresh = req.query.refresh === 'true';

    const cacheKey = `trending:${type}:${region}`;
    if (!refresh) {
      const cached = cacheGet<SearchVideoItem[]>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    const regionLabel = region === 'JP' ? 'Japan' : region === 'US' ? 'USA' : region === 'DE' ? 'Germany' : region;
    const queryMap: Record<string, string> = {
      '4K': `4K HDR 60fps ${region === 'JP' ? 'Japan 東京' : 'Ultra HD Nature'}`,
      Default: `${regionLabel} popular trending 4K`,
      Music: `Official Music Video 4K ${region === 'JP' ? 'J-POP' : ''}`,
      Gaming: `4K 60fps Gaming Showcase Trailer`,
      Tech: `4K Tech Review OLED Hardware`,
    };
    const searchQuery = queryMap[type] || queryMap['4K'];

    try {
      let items: SearchVideoItem[] = [];
      let usedSource = 'innertube-feed';
      try {
        const yt = await getYt();
        const searchRes = await yt.search(searchQuery, {
          type: 'video',
          prioritize: 'relevance',
          features: type === '4K' ? ['4k'] : undefined,
        });
        for (const v of searchRes.videos || []) {
          const mapped = mapRawVideoItem(v);
          if (mapped) items.push(mapped);
          if (items.length >= 24) break;
        }
      } catch {
        // fallback below
      }

      if (items.length === 0) {
        items = await searchViaExternalProxy(searchQuery, 'video', 'relevance');
        usedSource = 'external-proxy-feed';
      }

      await hydrateBase64Thumbnails(items, 'mqdefault');
      cacheSet(cacheKey, items, 300_000, usedSource);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', usedSource);
      res.json(items);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Trending feed failed' });
    }
  });

  // 6b. GET /api/v1/related/:id (Dedicated Related Videos with Base64 thumbnails)
  app.get('/api/v1/related/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: 'Invalid YouTube video ID' });
      return;
    }
    try {
      const cached = cacheGet<VideoResponse>(`video:${videoId}`);
      if (cached.hit && !cached.stale && cached.data?.recommendedVideos?.length) {
        res.setHeader('X-Cache', 'HIT');
        res.json({
          videoId,
          count: cached.data.recommendedVideos.length,
          recommendedVideos: cached.data.recommendedVideos,
        });
        return;
      }
      const [watchRel, video] = await Promise.all([
        extractWatchPageRelatedVideos(videoId).catch(() => []),
        fetchVideoFull(videoId).catch(() => null),
      ]);
      const list = video?.recommendedVideos?.length ? video.recommendedVideos : watchRel;
      await hydrateBase64Thumbnails(list, 'mqdefault');
      if (video) cacheSet(`video:${videoId}`, video, 300_000, video.upstreamSource || 'innertube-edge');
      res.setHeader('X-Cache', 'MISS');
      res.json({ videoId, count: list.length, recommendedVideos: list });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Related videos lookup failed' });
    }
  });

  // 7. GET /api/v1/videos/:id
  app.get('/api/v1/videos/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const refresh = req.query.refresh === 'true';

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: 'Invalid YouTube video ID' });
      return;
    }

    const cacheKey = `video:${videoId}`;
    if (!refresh) {
      const cached = cacheGet<VideoResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      const data = await fetchVideoFull(videoId);
      cacheSet(cacheKey, data, 300_000, data.upstreamSource || 'innertube-edge');
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', data.upstreamSource || 'innertube-edge');
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Video lookup failed' });
    }
  });

  // 8. GET /api/v1/comments/:id (Avatars, clean JP dates, likes, and replies continuation)
  app.get('/api/v1/comments/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const refresh = req.query.refresh === 'true';
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: 'Invalid video ID' });
      return;
    }

    const cacheKey = `comments:v2:${videoId}`;
    if (!refresh) {
      const cached = cacheGet<CommentsResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      const comments: CommentItem[] = [];
      let totalCommentCount = 0;
      let usedSource = 'innertube-comments';
      const extractFromYtInstance = async (ytInst: Innertube) => {
        const thread = await ytInst.getComments(videoId);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const headerCount = parseViewCount((thread as any)?.header?.comments_count?.text || (thread as any)?.header?.count?.text);
        if (headerCount > totalCommentCount) totalCommentCount = headerCount;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const c of (thread.contents || []) as any[]) {
          const cm = c?.comment;
          if (!cm) continue;
          const content = asText(cm.content?.text ?? cm.content);
          if (!content) continue;
          const rawName = asText(cm.author?.name);
          const a11yName = asText(cm.author_button_a11y);
          const canonUrl = typeof cm.author?.endpoint?.payload?.canonicalBaseUrl === 'string'
            ? cm.author.endpoint.payload.canonicalBaseUrl.replace(/^\//, '')
            : '';
          const author =
            (rawName && rawName !== 'N/A' ? rawName : '') ||
            a11yName ||
            canonUrl ||
            'YouTubeユーザー';
          const authorId = String(cm.author?.id || cm.author?.endpoint?.payload?.browseId || '');
          const avatar = String(
            cm.author?.avatar_thumbnail_url ||
              cm.creator_thumbnail_url ||
              cm.author?.thumbnails?.[0]?.url ||
              '',
          );
          const pubRaw = asText(cm.published_time || cm.published?.text || cm.published);
          const likeRaw = cm.like_count ?? cm.vote_count?.text ?? cm.vote_count;
          const replyCount = parseViewCount(cm.reply_count);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const replySources: any[] = [
            ...(Array.isArray(c?.comment_replies_data?.contents) ? c.comment_replies_data.contents : []),
            ...(Array.isArray(c?.comment_replies_data?.sub_threads) ? c.comment_replies_data.sub_threads : []),
          ];
          const replyToken = String(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            replySources.find((s: any) => s?.endpoint?.payload?.token)?.endpoint?.payload?.token || '',
          );
          comments.push({
            author,
            authorThumbnails: avatar ? [{ url: proxyMediaUrl(avatar), width: 64, height: 64 }] : [],
            authorId,
            authorUrl: authorId ? `/channel/${authorId}` : '',
            isEdited: /編集済み|\(edited\)/i.test(pubRaw),
            content,
            contentHtml: textToHtml(content),
            published: Math.floor(Date.now() / 1000),
            publishedText: formatCleanDateLabel(pubRaw) || '最近',
            likeCount: parseViewCount(likeRaw),
            commentId: String(cm.comment_id || `${videoId}_${comments.length}`),
            authorIsChannelOwner: Boolean(cm.author?.is_verified || cm.author_is_channel_owner),
            replies:
              replyCount > 0 || replyToken
                ? { replyCount: replyCount || 1, continuation: replyToken || undefined }
                : undefined,
          });
        }
      };

      try {
        const yt = await getYt();
        await extractFromYtInstance(yt);
      } catch {
        // Fallback try with clean anonymous JP InnerTube session if PO session rejected comments
        try {
          const anonYt = await Innertube.create({ lang: 'ja', location: 'JP', fetch: proxiedFetch });
          await extractFromYtInstance(anonYt);
        } catch {
          // fallback below
        }
      }

      let payload: CommentsResponse = {
        commentCount: totalCommentCount || comments.length,
        videoId,
        comments,
      };
      if (comments.length === 0) {
        const ext = await fetchCommentsViaExternalProxy(videoId);
        if (ext) {
          payload = ext;
          usedSource = 'external-proxy-comments';
        }
      }

      cacheSet(cacheKey, payload, 300_000, usedSource);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', usedSource);
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Comments fetch failed' });
    }
  });

  // 8b. GET /api/v1/comments/:id/replies?continuation=... (YouTube Comment Replies Expansion)
  app.get('/api/v1/comments/:id/replies', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const continuation = String(req.query.continuation || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId) || !continuation) {
      res.status(400).json({ error: 'videoId and continuation token are required' });
      return;
    }

    const cHash = crypto.createHash('sha1').update(`${videoId}:${continuation}`).digest('hex').slice(0, 16);
    const cacheKey = `replies:${cHash}`;
    const cached = cacheGet<CommentRepliesResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    const replies: CommentReplyItem[] = [];
    let nextContinuation: string | undefined;

    try {
      const yt = await getYt().catch(() => null);
      const clientYt = yt || (await Innertube.create({ lang: 'ja', location: 'JP', fetch: proxiedFetch }));
      const nextRes = await clientYt.actions.execute('/next', { continuation, parse: true });

      // 1. Primary: youtubei.js parsed CommentView memo
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const memoComments: any[] = nextRes?.on_response_received_endpoints_memo?.get?.('CommentView') || [];
      for (const cm of memoComments) {
        const content = decodeHtmlEntitiesDeep(asText(cm?.content?.text ?? cm?.content));
        if (!content) continue;
        const rawName = asText(cm?.author?.name);
        const a11yName = asText(cm?.author_button_a11y);
        const canonUrl =
          typeof cm?.author?.endpoint?.payload?.canonicalBaseUrl === 'string'
            ? cm.author.endpoint.payload.canonicalBaseUrl.replace(/^\//, '')
            : '';
        const author =
          (rawName && rawName !== 'N/A' ? rawName : '') ||
          a11yName ||
          canonUrl ||
          'YouTubeユーザー';
        const avatar = String(
          cm?.author?.avatar_thumbnail_url ||
            cm?.creator_thumbnail_url ||
            cm?.author?.thumbnails?.[0]?.url ||
            '',
        );
        replies.push({
          author,
          authorThumbnails: avatar ? [{ url: proxyMediaUrl(avatar), width: 48, height: 48 }] : [],
          authorId: String(cm?.author?.id || cm?.author?.endpoint?.payload?.browseId || ''),
          content,
          contentHtml: textToHtml(content),
          publishedText: formatCleanDateLabel(asText(cm?.published_time)) || '最近',
          likeCount: parseViewCount(cm?.like_count),
          commentId: String(cm?.comment_id || `${videoId}_rep_${replies.length}`),
          authorIsChannelOwner: Boolean(cm?.author?.is_verified || cm?.author_is_channel_owner),
        });
      }

      // 2. Raw frameworkUpdates fallback if memo was empty
      if (replies.length === 0) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawData = (nextRes as any)?.data || (nextRes as any)?.page;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const muts: any[] = Array.isArray(rawData?.frameworkUpdates?.entityBatchUpdate?.mutations)
          ? rawData.frameworkUpdates.entityBatchUpdate.mutations
          : [];
        for (const m of muts) {
          const cp = m?.payload?.commentEntityPayload;
          if (!cp) continue;
          const props = cp.properties || {};
          const auth = cp.author || {};
          const toolbar = cp.toolbar || {};
          const content = decodeHtmlEntitiesDeep(String(props.content?.content || ''));
          if (!content) continue;
          const rawAuthor = decodeHtmlEntitiesDeep(
            String(auth.displayName || props.authorButtonA11y || auth.handle || 'YouTubeユーザー'),
          );
          const avatar = String(auth.avatarThumbnailUrl || cp.avatar?.image?.sources?.[0]?.url || '');
          const commentId = String(props.commentId || `${videoId}_rep_${replies.length}`);
          const likes = parseViewCount(toolbar.likeCountNotliked || toolbar.likeCountLiked || 0);
          replies.push({
            author: rawAuthor,
            authorThumbnails: avatar ? [{ url: proxyMediaUrl(avatar), width: 48, height: 48 }] : [],
            authorId: String(auth.channelId || ''),
            content,
            contentHtml: textToHtml(content),
            publishedText: formatCleanDateLabel(props.publishedTime) || '最近',
            likeCount: likes,
            commentId,
            authorIsChannelOwner: Boolean(auth.isCreator),
          });
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const contItems: any[] =
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (nextRes as any)?.on_response_received_endpoints?.[0]?.append_continuation_items_action?.continuation_items || [];
      const lastCont = contItems.find((it) => it?.endpoint?.payload?.token);
      if (lastCont) {
        nextContinuation = String(lastCont.endpoint.payload.token);
      }

      // Also support legacy Invidious continuation if InnerTube returned 0
      if (replies.length === 0) {
        const invCandidates = getRankedExternalCandidates(
          'invidious',
          FALLBACK_INVIDIOUS_HOSTS.slice(0, 5).map((h) => `https://${h}`),
        ).slice(0, 3);
        for (const baseUrl of invCandidates) {
          try {
            const r = await proxiedFetch(
              `${baseUrl}/api/v1/comments/${encodeURIComponent(videoId)}?continuation=${encodeURIComponent(continuation)}`,
              { headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] }, signal: AbortSignal.timeout(3000) },
            );
            if (!r.ok) continue;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const j = (await r.json()) as any;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            for (const c of (Array.isArray(j?.comments) ? j.comments : []) as any[]) {
              const txt = decodeHtmlEntitiesDeep(String(c.content || ''));
              if (!txt) continue;
              const thumb = c.authorThumbnails?.[0]?.url || '';
              replies.push({
                author: decodeHtmlEntitiesDeep(String(c.author || '投稿者')),
                authorThumbnails: thumb ? [{ url: proxyMediaUrl(String(thumb)), width: 48, height: 48 }] : [],
                authorId: String(c.authorId || ''),
                content: txt,
                contentHtml: textToHtml(txt),
                publishedText: formatCleanDateLabel(c.publishedText, Number(c.published || 0) || undefined) || '最近',
                likeCount: Number(c.likeCount || 0),
                commentId: String(c.commentId || `${videoId}_irep_${replies.length}`),
                authorIsChannelOwner: Boolean(c.authorIsChannelOwner),
              });
            }
            if (replies.length > 0) break;
          } catch {
            // continue
          }
        }
      }

      const payload: CommentRepliesResponse = { ok: true, videoId, replies, nextContinuation };
      cacheSet(cacheKey, payload, 300_000, 'yt-comment-replies');
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '返信の取得に失敗しました' });
    }
  });

  // 9. GET /api/v1/channels/:id (Supports UC..., @handle, custom slug via HTML + RSS + InnerTube + External Proxy)
  app.get('/api/v1/channels/:id', async (req, res) => {
    const channelId = decodeURIComponent(String(req.params.id || '')).trim();
    const refresh = req.query.refresh === 'true';
    if (!channelId) {
      res.status(400).json({ error: 'Channel ID or @handle required' });
      return;
    }

    const cacheKey = `channel:${channelId}`;
    if (!refresh) {
      const cached = cacheGet<ChannelResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', cached.source || 'l1-cache');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      const result = await fetchChannelFull(channelId);
      if (!result) {
        res.status(404).json({ error: '指定されたチャンネルが見つかりませんでした (UC... または @handle を指定してください)' });
        return;
      }

      cacheSet(cacheKey, result.data, 300_000, result.source);
      if (result.data.authorId && result.data.authorId !== channelId) {
        cacheSet(`channel:${result.data.authorId}`, result.data, 300_000, result.source);
      }
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', result.source);
      res.json(result.data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Channel lookup failed' });
    }
  });

  // 10. GET /api/v1/thumbnail/:id/:quality (Base64 JSON via ?format=base64 or Binary JPEG with multi-relay fallback)
  app.get('/api/v1/thumbnail/:id/:quality/base64', async (req, res) => {
    const videoId = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const requested = String(req.params.quality || 'maxresdefault').replace(/[^a-zA-Z0-9_-]/g, '');
    const thumb = await fetchThumbnailBase64(videoId, requested);
    if (!thumb) {
      res.status(404).json({ error: 'Thumbnail not found' });
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.json({
      videoId,
      quality: requested,
      mimeType: 'image/jpeg',
      base64: thumb.base64,
      dataUri: thumb.dataUri,
    });
  });

  app.get('/api/v1/thumbnail/:id/:quality', async (req, res) => {
    const videoId = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const requested = String(req.params.quality || 'maxresdefault').replace(/[^a-zA-Z0-9_-]/g, '');
    const wantBase64 =
      req.query.format === 'base64' || req.query.base64 === '1' || req.query.base64 === 'true';

    const thumb = await fetchThumbnailBase64(videoId, requested);
    if (!thumb) {
      res.status(404).end();
      return;
    }

    if (wantBase64) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.json({
        videoId,
        quality: requested,
        mimeType: 'image/jpeg',
        base64: thumb.base64,
        dataUri: thumb.dataUri,
      });
      return;
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    res.send(thumb.buf);
  });

  // 10b. GET /api/v1/media-proxy (SSRF-safe YouTube/Invidious Avatar & Banner Image Proxy)
  app.get('/api/v1/media-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      res.status(400).end();
      return;
    }
    const allowedHosts = [
      'i.ytimg.com',
      'i9.ytimg.com',
      's.ytimg.com',
      'yt3.ggpht.com',
      'yt4.ggpht.com',
      'ggpht.com',
      'yt3.googleusercontent.com',
      'lh3.googleusercontent.com',
    ];
    const hostOk =
      parsed.protocol === 'https:' &&
      !isPrivateOrLocalHostname(parsed.hostname) &&
      allowedHosts.some((d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`));
    if (!hostOk) {
      res.status(403).json({ error: '許可されていないメディアホストです' });
      return;
    }

    const cacheKey = `mimg:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.data.buf);
      return;
    }

    try {
      const upstream = await proxiedFetch(rawUrl, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(4000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = upstream.headers.get('content-type') || 'image/jpeg';
      const buf = Buffer.from(await upstream.arrayBuffer());
      cacheSet(cacheKey, { buf, ct }, 1_800_000, 'media-proxy');
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  // 10c. GET /api/v1/stream/relay/:id (Server-Side Protected External Relay Stream Proxy)
  app.get('/api/v1/stream/relay/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const host = String(req.query.host || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    const itag = String(req.query.itag || '18').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id) || !host || isPrivateOrLocalHostname(host)) {
      res.status(400).json({ error: '不正なリレーリクエストです' });
      return;
    }
    const targetUrl = `https://${host}/latest_version?id=${encodeURIComponent(id)}&itag=${encodeURIComponent(itag)}&local=true`;
    try {
      const upstream = await proxiedFetch(targetUrl, {
        headers: buildMaskedUpstreamHeaders(req.headers.range, targetUrl),
        signal: AbortSignal.timeout(18000),
      });
      res.status(upstream.status);
      const ct = upstream.headers.get('content-type') || 'video/mp4';
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      res.setHeader('Content-Type', ct);
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      res.setHeader('X-Upstream-Node', `relay-proxy:${host}`);
      if (cl) res.setHeader('Content-Length', cl);
      if (cr) res.setHeader('Content-Range', cr);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ error: 'リレープロキシ取得エラー' });
      }
    }
  });

  // 11. GET /latest_version (Ultra-fast RAM-cached Range stream proxy with upstream failover + optional safe ?src=)
  app.get('/latest_version', async (req, res) => {
    const id = String(req.query.id || '').trim();
    const itag = String(req.query.itag || '18').trim();
    const rawSrc = String(req.query.src || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id) || !itag) {
      res.status(400).json({ error: 'Missing or invalid id or itag parameter' });
      return;
    }

    let safeQuerySrc = '';
    if (rawSrc) {
      try {
        const parsedSrc = new URL(rawSrc);
        if (parsedSrc.protocol === 'https:' && !isPrivateOrLocalHostname(parsedSrc.hostname)) {
          safeQuerySrc = parsedSrc.toString();
        }
      } catch {
        // ignore invalid src
      }
    }

    const cached = cacheGet<{ url: string; type: string }>(`stream:${id}:${itag}`);
    const targetUrl = cached.data?.url || safeQuerySrc || companionStreamUrl(id, itag);
    if (!cached.hit && !safeQuerySrc) ensureVideoCached(id, false).catch(() => {});

    try {
      await streamFastServer1Response(id, itag, targetUrl, req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Stream proxy error' });
      }
    }
  });

  // Helper: Stream FFmpeg-muxed HD/1080p/1440p/2160p 4K MP4 or WebM cleanly with fast-start + codec selection
  async function streamMuxedMp4Response(
    videoId: string,
    res: express.Response,
    opts: {
      maxHeight?: number;
      seekSec?: number;
      vItag?: string;
      aItag?: string;
      rangeHeader?: string;
      codecPref?: string;
      formatPref?: string;
    } = {},
  ): Promise<void> {
    const maxHeight = opts.maxHeight || 2160;
    const seekSec = Math.max(0, Number(opts.seekSec || 0) || 0);
    const codecPref = String(opts.codecPref || 'auto').toLowerCase();
    const formatPref = String(opts.formatPref || 'mp4').toLowerCase();

    let video = cacheGet<VideoResponse>(`video:${videoId}`).data;
    if (!video || (!video.adaptiveFormats?.length && !video.formatStreams?.length)) {
      video = await fetchVideoFull(videoId).catch(() => undefined);
      if (video) cacheSet(`video:${videoId}`, video, 300_000, video.upstreamSource || 'kuro-companion');
    }

    const vTracks = (video?.adaptiveFormats || [])
      .filter((f) => f.type.startsWith('video/') && f.url)
      .sort((a, b) => {
        const hA = parseInt(a.qualityLabel || '0', 10) || 0;
        const hB = parseInt(b.qualityLabel || '0', 10) || 0;
        if (hB !== hA) return hB - hA;
        const fpsDiff = (b.fps || 30) - (a.fps || 30);
        if (fpsDiff !== 0) return fpsDiff;
        const scoreCodec = (f: AdaptiveFormat) => {
          const s = (f.type + f.encoding).toLowerCase();
          if (codecPref === 'vp9' || formatPref === 'webm') return /vp0?9/i.test(s) ? 3 : /av01/i.test(s) ? 2 : 1;
          if (codecPref === 'av1') return /av01/i.test(s) ? 3 : /avc1/i.test(s) ? 2 : 1;
          return /avc1/i.test(s) ? 3 : /av01/i.test(s) ? 2 : 1;
        };
        const cDiff = scoreCodec(b) - scoreCodec(a);
        if (cDiff !== 0) return cDiff;
        return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
      });

    const wantWebm = formatPref === 'webm';
    const aTracks = (video?.adaptiveFormats || [])
      .filter((f) => f.type.startsWith('audio/') && f.url)
      .sort((a, b) => {
        const aPref = wantWebm
          ? /opus/i.test(a.type + a.encoding) ? 1 : 0
          : /mp4a/i.test(a.type + a.encoding) ? 1 : 0;
        const bPref = wantWebm
          ? /opus/i.test(b.type + b.encoding) ? 1 : 0
          : /mp4a/i.test(b.type + b.encoding) ? 1 : 0;
        if (bPref !== aPref) return bPref - aPref;
        return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
      });

    const eligibleV = vTracks.filter((v) => (parseInt(v.qualityLabel || '0', 10) || 0) <= maxHeight);
    let vPicked: AdaptiveFormat | null = null;
    if (opts.vItag) {
      vPicked = vTracks.find((v) => v.itag === opts.vItag) || null;
    }
    if (!vPicked && codecPref === 'h264') {
      vPicked = eligibleV.find((v) => /avc1/i.test(v.type + v.encoding)) || null;
    } else if (!vPicked && (codecPref === 'vp9' || wantWebm)) {
      vPicked = eligibleV.find((v) => /vp0?9/i.test(v.type + v.encoding)) || null;
    } else if (!vPicked && codecPref === 'av1') {
      vPicked = eligibleV.find((v) => /av01/i.test(v.type + v.encoding)) || null;
    }
    if (!vPicked) {
      // At 1440p/2160p+, pick highest resolution track first (so true 4K VP9/AV1 plays instead of capping at 1080p H264);
      // At <=1080p, prefer H.264 if at the same max height >=720p, else highest eligible track.
      if (maxHeight >= 1440) {
        vPicked = eligibleV[0] || vTracks[0] || null;
      } else {
        vPicked =
          eligibleV.find((v) => /avc1/i.test(v.type + v.encoding)) ||
          eligibleV[0] ||
          vTracks[0] ||
          null;
      }
    }

    const aPicked =
      (opts.aItag ? aTracks.find((a) => a.itag === opts.aItag) : null) ||
      aTracks[0] ||
      null;

    if (vPicked?.url && aPicked?.url && FFMPEG_AVAILABLE) {
      const vUrl = vPicked.url;
      const aUrl = aPicked.url;
      const vIsVp9OrAv1 = /vp0?9|av01/i.test(vPicked.type + vPicked.encoding);
      const outputWebm = wantWebm && vIsVp9OrAv1;
      const isAudioAac = /mp4a/i.test(aPicked.type + aPicked.encoding) || aPicked.itag === '140';
      const isAudioOpus = /opus/i.test(aPicked.type + aPicked.encoding) || aPicked.itag === '251';

      const ffArgs: string[] = [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-probesize', '1000000',
        '-analyzeduration', '1500000',
      ];
      if (streamConfig.outboundProxyUrl && /^https?:\/\//i.test(streamConfig.outboundProxyUrl)) {
        ffArgs.push('-http_proxy', streamConfig.outboundProxyUrl);
      }
      ffArgs.push('-user_agent', ANUBIS_UA);
      if (seekSec > 0) ffArgs.push('-ss', seekSec.toFixed(2));
      ffArgs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3', '-i', vUrl);
      ffArgs.push('-user_agent', ANUBIS_UA);
      if (seekSec > 0) ffArgs.push('-ss', seekSec.toFixed(2));
      ffArgs.push(
        '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3', '-i', aUrl,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-avoid_negative_ts', 'make_zero',
        '-max_muxing_queue_size', '2048',
        '-c:v', 'copy',
        ...(outputWebm
          ? [...(isAudioOpus ? ['-c:a', 'copy'] : ['-c:a', 'libopus', '-b:a', '160k']), '-f', 'webm']
          : [
              ...(isAudioAac ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']),
              '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
              '-f', 'mp4',
            ]),
        'pipe:1',
      );

      const okMuxed = await new Promise<boolean>((resolve) => {
        const ff = spawn(FFMPEG_BIN, ffArgs);
        let started = false;
        const startTimeout = setTimeout(() => {
          if (!started) {
            ff.kill('SIGKILL');
            resolve(false);
          }
        }, 12_000);

        res.on('close', () => {
          clearTimeout(startTimeout);
          if (!res.writableEnded) ff.kill('SIGKILL');
          resolve(started);
        });

        ff.stdout.on('data', (chunk: Buffer) => {
          if (!started) {
            started = true;
            clearTimeout(startTimeout);
            if (!res.headersSent) {
              res.status(200);
              res.setHeader('Content-Type', outputWebm ? 'video/webm' : 'video/mp4');
              res.setHeader('Cache-Control', 'no-store');
              res.setHeader('X-Stream-Mode', outputWebm ? 'ffmpeg-mux-webm-copy' : 'ffmpeg-mux-copy');
              res.setHeader('X-Stream-Quality', vPicked.qualityLabel || vPicked.itag);
              res.setHeader('X-Stream-Codec', vPicked.encoding || vPicked.type);
            }
          }
          if (!res.writableEnded) res.write(chunk);
        });

        ff.stdout.on('end', () => {
          clearTimeout(startTimeout);
          if (started && !res.writableEnded) res.end();
          resolve(started);
        });

        ff.on('error', () => {
          clearTimeout(startTimeout);
          resolve(started);
        });

        ff.on('exit', () => {
          clearTimeout(startTimeout);
          if (started && !res.writableEnded) res.end();
          resolve(started);
        });
      });

      if (okMuxed) return;
    }

    // Fallback: Guaranteed Progressive H.264/AAC MP4 (itag=18) with full HTTP 206 Range support
    const progItag = video?.formatStreams?.[0]?.itag || '18';
    const progUrl = video?.formatStreams?.[0]?.url || companionStreamUrl(videoId, progItag);
    const upstream = await fetchUpstreamMediaWithFailover(videoId, progItag, progUrl, opts.rangeHeader);
    if (res.headersSent) return;
    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
    res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    res.setHeader('X-Stream-Mode', 'progressive-fallback');
    const cl = upstream.headers.get('content-length');
    const cr = upstream.headers.get('content-range');
    if (cl) res.setHeader('Content-Length', cl);
    if (cr) res.setHeader('Content-Range', cr);
    if (!upstream.body) {
      res.end();
      return;
    }
    const reader = upstream.body.getReader();
    res.on('close', () => {
      if (!res.writableEnded) reader.cancel().catch(() => {});
    });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.writableEnded) res.write(Buffer.from(value));
    }
    res.end();
  }

  // 12. GET /api/v1/stream/mux (Real-time FFmpeg 4K/1440p/1080p video + audio remuxer with ?t= seek & ?q= support)
  app.get('/api/v1/stream/mux', async (req, res) => {
    const id = String(req.query.id || '').trim();
    const vItag = String(req.query.v || '').trim() || undefined;
    const aItag = String(req.query.a || '').trim() || undefined;
    const maxHeight = parseRequestedHeight(req.query.maxHeight || req.query.q, 2160);
    const seekSec = Math.max(0, Number(req.query.t || 0) || 0);
    const codecPref = String(req.query.codec || 'auto').trim();
    const formatPref = String(req.query.format || 'mp4').trim();

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
      res.status(400).json({ error: 'Valid video id parameter is required' });
      return;
    }

    try {
      await streamMuxedMp4Response(id, res, {
        maxHeight,
        seekSec,
        vItag,
        aItag,
        rangeHeader: req.headers.range,
        codecPref,
        formatPref,
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Mux stream failed' });
      }
    }
  });

  // 12b. GET /api/v1/stream/hls-proxy (Native HLS .m3u8 manifest & segment proxy)
  app.get('/api/v1/stream/hls-proxy', async (req, res) => {
    const rawTarget = String(req.query.url || '').trim();
    if (!rawTarget) {
      res.status(400).json({ error: 'url parameter required' });
      return;
    }
    let targetUrl: URL;
    try {
      targetUrl = new URL(rawTarget);
    } catch {
      res.status(400).json({ error: 'Invalid HLS URL' });
      return;
    }
    if (targetUrl.protocol !== 'https:' || isPrivateOrLocalHostname(targetUrl.hostname)) {
      res.status(403).json({ error: 'Blocked HLS upstream host' });
      return;
    }

    try {
      const upstream = await proxiedFetch(targetUrl.toString(), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('mpegurl') || targetUrl.pathname.endsWith('.m3u8')) {
        const text = await upstream.text();
        const rewritten = text
          .split('\n')
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) {
              return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
                const abs = new URL(uri, targetUrl).toString();
                return `URI="/api/v1/stream/hls-proxy?url=${encodeURIComponent(abs)}"`;
              });
            }
            const abs = new URL(trimmed, targetUrl).toString();
            return `/api/v1/stream/hls-proxy?url=${encodeURIComponent(abs)}`;
          })
          .join('\n');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-store');
        res.send(rewritten);
        return;
      }

      if (ct) res.setHeader('Content-Type', ct);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'HLS proxy error' });
      }
    }
  });

  // 12c. Shared On-demand FFmpeg H.264/AAC HLS .m3u8 packager & handler (supports ?q=1080/1440/2160/720)
  const activeHlsJobs = new Map<string, { dir: string; startedAt: number }>();

  async function serveHlsFile(
    id: string,
    file: string,
    segmentPrefix: string,
    res: express.Response,
    maxHeight = 1080,
  ): Promise<void> {
    if (!id || !/^(index\.m3u8|seg_\d{4}\.ts)$/.test(file)) {
      res.status(400).json({ error: 'Invalid HLS request' });
      return;
    }

    const jobKey = `${id}_${maxHeight}`;
    const hlsDir = path.join('/tmp/kurostream-hls', jobKey);
    const targetFile = path.join(hlsDir, file);
    const playlistFile = path.join(hlsDir, 'index.m3u8');

    const needsBuild =
      file === 'index.m3u8' &&
      !activeHlsJobs.has(jobKey) &&
      (!fs.existsSync(playlistFile) || !fs.readFileSync(playlistFile, 'utf8').includes('.ts'));

    if (needsBuild) {
      let video = cacheGet<VideoResponse>(`video:${id}`).data;
      if (!video || (!video.adaptiveFormats?.length && !video.formatStreams?.length)) {
        video = await fetchVideoFull(id).catch(() => video);
        if (video) cacheSet(`video:${id}`, video, 300_000, video.upstreamSource || 'kuro-companion');
      }

      const vTracks = (video?.adaptiveFormats || [])
        .filter((f) => f.type.startsWith('video/') && f.url)
        .filter((f) => (parseInt(f.qualityLabel || '0', 10) || 0) <= maxHeight)
        .sort((a, b) => {
          const hDiff = (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0);
          if (hDiff !== 0) return hDiff;
          const aH264 = /avc1/i.test(a.type + a.encoding) ? 1 : 0;
          const bH264 = /avc1/i.test(b.type + b.encoding) ? 1 : 0;
          return bH264 - aH264;
        });
      const h264Adaptive = vTracks.find(
        (f) => f.encoding.toLowerCase().includes('avc1') || f.type.toLowerCase().includes('avc1'),
      );
      const aTracks = (video?.adaptiveFormats || [])
        .filter((f) => f.type.startsWith('audio/') && f.url)
        .sort((a, b) => {
          const aAac = /mp4a/i.test(a.type + a.encoding) ? 1 : 0;
          const bAac = /mp4a/i.test(b.type + b.encoding) ? 1 : 0;
          if (bAac !== aAac) return bAac - aAac;
          return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
        });
      const prog = video?.formatStreams?.find((f) => f.container === 'mp4' && f.url) || video?.formatStreams?.[0];

      const pickedVideo = maxHeight >= 1440 ? (vTracks[0] || h264Adaptive || prog) : (h264Adaptive || vTracks[0] || prog);
      const vUrl = pickedVideo?.url || companionStreamUrl(id, '18');
      const needsTranscode = Boolean(pickedVideo && !/avc1/i.test((pickedVideo.type || '') + (pickedVideo.encoding || '')) && pickedVideo !== prog);
      const aPicked = pickedVideo !== prog && aTracks[0] ? aTracks[0] : null;
      const aUrl = aPicked?.url || null;
      const isAudioAac = Boolean(aPicked && (/mp4a/i.test(aPicked.type + aPicked.encoding) || aPicked.itag === '140'));

      if (!vUrl || !FFMPEG_AVAILABLE) {
        res.status(404).json({ error: 'HLS source streams unavailable' });
        return;
      }

      fs.mkdirSync(hlsDir, { recursive: true });
      for (const old of fs.readdirSync(hlsDir)) {
        fs.rmSync(path.join(hlsDir, old), { force: true });
      }

      const ffArgs: string[] = [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-probesize', '1000000',
        '-analyzeduration', '1500000',
      ];
      if (streamConfig.outboundProxyUrl && /^https?:\/\//i.test(streamConfig.outboundProxyUrl)) {
        ffArgs.push('-http_proxy', streamConfig.outboundProxyUrl);
      }
      ffArgs.push(
        '-user_agent', ANUBIS_UA,
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-i', vUrl,
      );
      if (aUrl) {
        ffArgs.push(
          '-user_agent', ANUBIS_UA,
          '-reconnect', '1',
          '-reconnect_streamed', '1',
          '-i', aUrl,
          '-map', '0:v:0',
          '-map', '1:a:0',
        );
      }
      ffArgs.push(
        '-avoid_negative_ts', 'make_zero',
        '-max_muxing_queue_size', '2048',
        '-c:v', needsTranscode ? 'libx264' : 'copy',
        ...(needsTranscode ? ['-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '48', '-sc_threshold', '0', '-crf', '22'] : []),
        ...(aUrl && isAudioAac ? ['-c:a', 'copy'] : !aUrl && pickedVideo === prog ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']),
        '-hls_time', '2',
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_flags', 'temp_file',
        '-hls_segment_filename', path.join(hlsDir, 'seg_%04d.ts'),
        playlistFile,
      );

      activeHlsJobs.set(jobKey, { dir: hlsDir, startedAt: Date.now() });
      const ff = spawn(FFMPEG_BIN, ffArgs);
      ff.on('exit', () => {
        setTimeout(() => {
          activeHlsJobs.delete(jobKey);
        }, 600_000);
      });
      ff.on('error', () => activeHlsJobs.delete(jobKey));
    }

    if (file === 'index.m3u8') {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(targetFile) && fs.readFileSync(targetFile, 'utf8').includes('.ts')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!fs.existsSync(targetFile)) {
        res.status(504).json({ error: 'HLS manifest preparation timeout' });
        return;
      }
      const qSuffix = maxHeight !== 1080 ? `?q=${maxHeight}` : '';
      const rawPlaylist = fs.readFileSync(targetFile, 'utf8');
      const rewritten = rawPlaylist
        .split('\n')
        .map((line) => (line.trim().endsWith('.ts') ? `${segmentPrefix}/${line.trim()}${qSuffix}` : line))
        .join('\n');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Stream-Quality', `${maxHeight}p-hls`);
      res.send(rewritten);
      return;
    }

    if (!fs.existsSync(targetFile)) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', 'video/mp2t');
    fs.createReadStream(targetFile).pipe(res);
  }

  app.get('/api/v1/stream/hls-gen/:id/:file', async (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const file = String(req.params.file || '');
    const maxH = parseRequestedHeight(req.query.maxHeight || req.query.q, 1080);
    await serveHlsFile(id, file, `/api/v1/stream/hls-gen/${encodeURIComponent(id)}`, res, maxH);
  });

  // 12d. GET /api/v1/download/:id (Video & Audio File Download: MP4 Mux / Progressive MP4 / Audio)
  app.get('/api/v1/download/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const mode = String(req.query.mode || 'mux');
    const vItag = String(req.query.v || '').trim();
    const aItag = String(req.query.a || '').trim();

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    let video = cacheGet<VideoResponse>(`video:${id}`).data;
    if (!video) {
      video = await fetchVideoFull(id).catch(() => undefined);
      if (video) cacheSet(`video:${id}`, video, 300_000, video.upstreamSource || 'innertube-edge');
    }
    if (!video) {
      res.status(404).json({ error: '動画情報の取得に失敗しました' });
      return;
    }

    const safeBaseName = (video.title || id)
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 72) || id;

    const setAttachment = (ext: string, contentType: string) => {
      const asciiFallback = `${id}.${ext}`;
      const encodedName = encodeURIComponent(`${safeBaseName}.${ext}`);
      res.setHeader('Content-Type', contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
      );
    };

    const pipeUrlDownload = async (targetUrl: string, ext: string, fallbackMime: string) => {
      const upstream = await proxiedFetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(30000),
      });
      if (!upstream.ok || !upstream.body) {
        res.status(upstream.status || 502).json({ error: '上流ストリームのダウンロードに失敗しました' });
        return;
      }
      const cl = upstream.headers.get('content-length');
      setAttachment(ext, upstream.headers.get('content-type') || fallbackMime);
      if (cl) res.setHeader('Content-Length', cl);
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    };

    try {
      if (mode === 'audio') {
        const aTracks = video.adaptiveFormats
          .filter((f) => f.type.startsWith('audio/'))
          .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
        const picked = (aItag ? aTracks.find((a) => a.itag === aItag) : null) || aTracks[0];
        if (!picked?.url) {
          res.status(404).json({ error: 'ダウンロード可能な音声ストリームが見つかりません' });
          return;
        }
        const ext = picked.container === 'mp4' ? 'm4a' : 'webm';
        await pipeUrlDownload(picked.url, ext, picked.type || 'audio/mp4');
        return;
      }

      if (mode === 'progressive') {
        const picked = (vItag ? video.formatStreams.find((f) => f.itag === vItag) : null) || video.formatStreams[0];
        if (!picked?.url) {
          res.status(404).json({ error: 'プログレッシブ MP4 ストリームが見つかりません' });
          return;
        }
        await pipeUrlDownload(picked.url, picked.container || 'mp4', 'video/mp4');
        return;
      }

      // Default mode === 'mux': High-res video + audio combined MP4 via FFmpeg
      const vTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('video/'))
        .sort((a, b) => (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0));
      const aTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('audio/'))
        .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

      const vPicked = (vItag ? vTracks.find((v) => v.itag === vItag) : null) || vTracks[0];
      const aPicked = (aItag ? aTracks.find((a) => a.itag === aItag) : null) || aTracks[0];

      if (!vPicked?.url || !aPicked?.url || !FFMPEG_AVAILABLE) {
        // Fallback to progressive MP4 if adaptive tracks aren't present
        const prog = video.formatStreams[0];
        if (prog?.url) {
          await pipeUrlDownload(prog.url, prog.container || 'mp4', 'video/mp4');
          return;
        }
        res.status(404).json({ error: 'ダウンロード可能な高画質ストリームが未解決です。YouTube デバイス認証またはプロキシ設定後に再試行してください。' });
        return;
      }

      setAttachment('mp4', 'video/mp4');
      const ffArgs: string[] = ['-loglevel', 'error'];
      if (streamConfig.outboundProxyUrl && /^https?:\/\//i.test(streamConfig.outboundProxyUrl)) {
        ffArgs.push('-http_proxy', streamConfig.outboundProxyUrl);
      }
      ffArgs.push(
        '-reconnect', '1', '-reconnect_streamed', '1', '-i', vPicked.url,
        '-reconnect', '1', '-reconnect_streamed', '1', '-i', aPicked.url,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-f', 'mp4',
        'pipe:1',
      );
      const ff = spawn(FFMPEG_BIN, ffArgs);
      ff.stdout.pipe(res);
      res.on('close', () => {
        if (!res.writableEnded) ff.kill('SIGKILL');
      });
      ff.on('error', () => {
        if (!res.headersSent) res.status(502).end();
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'ダウンロード処理に失敗しました' });
      }
    }
  });

  // 12e. POST /api/v1/streams/register (Sync browser-resolved streams to origin L1 cache for Googlevideo/Mux/HLS)
  app.post('/api/v1/streams/register', (req, res) => {
    const body = req.body as {
      videoId?: string;
      adaptiveFormats?: AdaptiveFormat[];
      formatStreams?: FormatStream[];
      hlsManifestUrl?: string;
      sourceHost?: string;
    };
    const id = String(body?.videoId || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const isSafeHttps = (u?: string): u is string => {
      if (!u || typeof u !== 'string') return false;
      try {
        const parsed = new URL(u);
        return parsed.protocol === 'https:' && !isPrivateOrLocalHostname(parsed.hostname);
      } catch {
        return false;
      }
    };

    const adaptive = Array.isArray(body?.adaptiveFormats)
      ? body.adaptiveFormats.filter((f) => isSafeHttps(f?.url) && f?.itag)
      : [];
    const formats = Array.isArray(body?.formatStreams)
      ? body.formatStreams.filter((f) => isSafeHttps(f?.url) && f?.itag)
      : [];
    const hlsManifestUrl = isSafeHttps(body?.hlsManifestUrl) ? body.hlsManifestUrl : undefined;

    for (const fmt of [...adaptive, ...formats]) {
      cacheSet(`stream:${id}:${fmt.itag}`, { url: fmt.url, type: fmt.type }, 1_800_000, 'browser-sync');
    }

    const existing = cacheGet<VideoResponse>(`video:${id}`);
    if (existing.hit && existing.data) {
      const updated: VideoResponse = {
        ...existing.data,
        adaptiveFormats: adaptive.length > 0 ? adaptive : existing.data.adaptiveFormats,
        formatStreams: formats.length > 0 ? formats : existing.data.formatStreams,
        hlsManifestUrl: hlsManifestUrl || existing.data.hlsManifestUrl,
        hlsProxyUrl: hlsManifestUrl
          ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(hlsManifestUrl)}`
          : (adaptive.length > 0 || formats.length > 0) && FFMPEG_AVAILABLE
            ? `/api/v1/stream/hls-gen/${encodeURIComponent(id)}/index.m3u8`
            : existing.data.hlsProxyUrl,
        directStreamAvailable: adaptive.length > 0 || formats.length > 0 || Boolean(hlsManifestUrl),
        streamErrorReason: undefined,
        upstreamSource: body?.sourceHost || existing.data.upstreamSource,
      };
      cacheSet(`video:${id}`, updated, 300_000, body?.sourceHost || 'browser-sync');
    }

    res.json({ ok: true, registeredStreams: adaptive.length + formats.length, hasHls: Boolean(hlsManifestUrl) });
  });

  // 12f. GET /api/v1/stream/googlevideo/:id (Googlevideo MP4 IP-masked ultra-fast Range relay)
  app.get('/api/v1/stream/googlevideo/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const requestedItag = String(req.query.itag || '').trim();
    const profile = String(req.query.profile || 'fast');
    const rawSrc = String(req.query.src || '').trim();

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const resolveTargetUrl = async (forceRefresh = false): Promise<{ url: string; itag: string } | null> => {
      if (!forceRefresh && rawSrc) {
        try {
          const parsed = new URL(rawSrc);
          if (parsed.protocol === 'https:' && !isPrivateOrLocalHostname(parsed.hostname)) {
            return { url: rawSrc, itag: requestedItag || 'src' };
          }
        } catch {
          // ignore malformed src
        }
      }
      if (!forceRefresh && requestedItag) {
        const directCached = cacheGet<{ url: string }>(`stream:${id}:${requestedItag}`);
        if (directCached.hit && directCached.data?.url) {
          return { url: directCached.data.url, itag: requestedItag };
        }
      }
      let video = !forceRefresh ? cacheGet<VideoResponse>(`video:${id}`).data : undefined;
      if (!video) {
        video = await fetchVideoFull(id).catch(() => undefined);
        if (video) cacheSet(`video:${id}`, video, 300_000, video.upstreamSource || 'googlevideo-edge');
      }
      if (!video) return null;

      if (requestedItag) {
        const exact = [...video.formatStreams, ...video.adaptiveFormats].find((f) => f.itag === requestedItag);
        if (exact?.url) return { url: exact.url, itag: exact.itag };
      }

      const mp4Formats = video.formatStreams.filter((f) => f.container === 'mp4' && f.url);
      if (mp4Formats.length > 0) {
        if (profile === 'stable') {
          const safe360 = mp4Formats.find((f) => f.itag === '18') || mp4Formats[mp4Formats.length - 1];
          return { url: safe360.url, itag: safe360.itag };
        }
        return { url: mp4Formats[0].url, itag: mp4Formats[0].itag };
      }

      const fallbackFmt = video.formatStreams[0] || video.adaptiveFormats[0];
      return fallbackFmt?.url ? { url: fallbackFmt.url, itag: fallbackFmt.itag } : null;
    };

    try {
      const fastItag = requestedItag || (profile === 'stable' ? '18' : '18');
      let targetUrl = rawSrc;
      let targetItag = fastItag;

      if (profile === 'fast' && req.query.inspect !== 'true') {
        const directCached = cacheGet<{ url: string }>(`stream:${id}:${fastItag}`);
        targetUrl = directCached.data?.url || targetUrl || companionStreamUrl(id, fastItag);
        if (!directCached.hit) ensureVideoCached(id, false).catch(() => {});
        res.setHeader('X-Googlevideo-Relay', 'ip-masked');
        await streamFastServer1Response(id, targetItag, targetUrl, req, res);
        return;
      }

      const picked = await resolveTargetUrl(false);
      if (req.query.inspect === 'true') {
        res.setHeader('X-Cache', 'DYNAMIC');
        res.setHeader('X-Upstream-Node', 'kuro-googlevideo-relay');
        res.json({
          endpoint: `/api/v1/stream/googlevideo/${id}`,
          videoId: id,
          profile,
          selectedItag: picked?.itag || null,
          streamAvailable: Boolean(picked?.url),
          ipMasked: true,
          headersSanitized: ['x-forwarded-for', 'x-real-ip', 'via', 'cookie', 'referer'],
          proxyRangeUrl: picked?.itag
            ? `/api/v1/stream/googlevideo/${encodeURIComponent(id)}?itag=${encodeURIComponent(picked.itag)}&profile=${encodeURIComponent(profile)}`
            : null,
        });
        return;
      }

      targetUrl = picked?.url || companionStreamUrl(id, picked?.itag || requestedItag || '18');
      targetItag = picked?.itag || requestedItag || '18';
      res.setHeader('X-Googlevideo-Relay', 'ip-masked');
      await streamFastServer1Response(id, targetItag, targetUrl, req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Googlevideo 中継エラー' });
      }
    }
  });

  // 12f. POST /api/v1/recommendations/feed (Watch-History Personalized Recommendation Algorithm)
  app.post('/api/v1/recommendations/feed', async (req, res) => {
    const body = req.body as {
      history?: WatchHistoryEntry[];
      excludeIds?: string[];
      region?: string;
    };
    const history = Array.isArray(body?.history) ? body.history.slice(0, 30) : [];
    const excludeSet = new Set<string>((body?.excludeIds || []).map((x) => String(x)));
    for (const h of history.slice(0, 8)) {
      if (h?.videoId) excludeSet.add(h.videoId);
    }

    const region = String(body?.region || 'JP').toUpperCase();

    if (history.length === 0) {
      // Cold-start fallback: blend JP trending + 4K quality feed via proxy-first pipeline
      try {
        const query = region === 'JP' ? '日本 人気 急上昇 4K' : 'popular trending 4K HDR';
        let items: SearchVideoItem[] = [];
        try {
          const yt = await getYt();
          const sr = await yt.search(query, {
            type: 'video',
            prioritize: 'relevance',
          });
          for (const v of sr.videos || []) {
            const mapped = mapRawVideoItem(v);
            if (mapped && !excludeSet.has(mapped.videoId)) items.push(mapped);
            if (items.length >= 24) break;
          }
        } catch {
          // fallback below
        }
        if (items.length === 0) {
          items = (await searchViaExternalProxy(query, 'video', 'relevance')).filter(
            (m) => !excludeSet.has(m.videoId),
          );
        }
        await hydrateBase64Thumbnails(items, 'mqdefault');
        const payload: PersonalizedFeedResponse = {
          items,
          basisTopics: ['急上昇', '4K HDR'],
          basisAuthors: [],
          algorithmSummary: '視聴履歴がまだないため、人気・高画質トレンドを基準に表示しています。動画を視聴すると好みに合わせてリアルタイムに最適化されます。',
        };
        res.setHeader('X-Cache', 'DYNAMIC');
        res.setHeader('X-Upstream-Node', 'kuro-algo-coldstart');
        res.json(payload);
        return;
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Recommendation failed' });
        return;
      }
    }

    const now = Date.now();
    const topicWeights = new Map<string, number>();
    const authorWeights = new Map<string, number>();

    const STOP_WORDS = new Set([
      'official', 'video', 'music', '4k', 'hdr', '60fps', 'full', 'live', 'mv', 'pv',
      'shorts', 'youtube', '公式', '動画', '高画質', '最新', '日本', 'japan', 'the', 'and', 'for', 'with',
    ]);

    const extractTokens = (text: string): string[] => {
      return text
        .toLowerCase()
        .replace(/[【】「」『』()\[\]|・/\\!?！？,.:;"']/g, ' ')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
    };

    for (const h of history) {
      const ageHours = Math.max(0, (now - (h.watchedAt || now)) / 3_600_000);
      const decay = Math.exp(-ageHours / 72);
      const w = decay * Math.min(3, h.watchCount || 1);

      if (h.author) {
        authorWeights.set(h.author, (authorWeights.get(h.author) || 0) + w * 1.4);
      }

      const tokens = [...(h.keywords || []), ...extractTokens(h.title || '')];
      for (const tok of tokens) {
        const clean = tok.toLowerCase().trim();
        if (clean.length >= 2 && !STOP_WORDS.has(clean)) {
          topicWeights.set(clean, (topicWeights.get(clean) || 0) + w);
        }
      }
    }

    const sortedTopics = [...topicWeights.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([t]) => t)
      .slice(0, 4);
    const sortedAuthors = [...authorWeights.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([a]) => a)
      .slice(0, 2);

    try {
      const yt = await getYt();
      const mostRecentId = history[0]?.videoId;
      const queries: string[] = [];
      if (sortedTopics[0]) queries.push(sortedTopics[0]);
      if (sortedTopics[1]) queries.push(sortedTopics[1]);
      if (sortedAuthors[0] && sortedAuthors[0] !== 'YouTube Creator') {
        queries.push(sortedAuthors[0]);
      }

      const [watchNextRes, ...searchResults] = await Promise.allSettled([
        mostRecentId ? yt.getInfo(mostRecentId) : Promise.resolve(null),
        ...queries.slice(0, 3).map((q) =>
          yt.search(q, { type: 'video', prioritize: 'relevance' }),
        ),
      ]);

      const candidateMap = new Map<string, { item: SearchVideoItem; score: number }>();

      const addCandidate = (mapped: SearchVideoItem, watchNextBoost: number) => {
        if (!mapped || excludeSet.has(mapped.videoId)) return;
        const tokens = extractTokens(`${mapped.title} ${mapped.description}`);
        let topicScore = 0;
        for (const tok of tokens) {
          topicScore += topicWeights.get(tok) || 0;
        }
        const authorScore = authorWeights.get(mapped.author) || 0;
        const qualityBoost = mapped.is4k ? 0.6 : 0;
        const popBoost = Math.log10((mapped.viewCount || 0) + 10) * 0.25;
        const totalScore = topicScore * 2.2 + authorScore * 2.0 + watchNextBoost + qualityBoost + popBoost;

        const existing = candidateMap.get(mapped.videoId);
        if (existing) {
          existing.score = Math.max(existing.score, totalScore) + 0.8;
        } else {
          candidateMap.set(mapped.videoId, { item: mapped, score: totalScore });
        }
      };

      if (watchNextRes.status === 'fulfilled' && watchNextRes.value) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawNext = Array.isArray((watchNextRes.value as any)?.watch_next_feed)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ? (watchNextRes.value as any).watch_next_feed
          : [];
        for (const v of rawNext) {
          const mapped = mapRawVideoItem(v);
          if (mapped) addCandidate(mapped, 2.5);
        }
      }

      for (const sr of searchResults) {
        if (sr.status === 'fulfilled') {
          for (const v of sr.value?.videos || []) {
            const mapped = mapRawVideoItem(v);
            if (mapped) addCandidate(mapped, 0.5);
          }
        }
      }

      // MMR-style Channel Diversity Re-ranking
      const pool = [...candidateMap.values()];
      const channelCounts = new Map<string, number>();
      const ranked: SearchVideoItem[] = [];

      while (pool.length > 0 && ranked.length < 24) {
        let bestIdx = 0;
        let bestAdjusted = -Infinity;
        for (let i = 0; i < pool.length; i++) {
          const c = pool[i];
          const chCount = channelCounts.get(c.item.author) || 0;
          const adjusted = c.score - chCount * 2.2;
          if (adjusted > bestAdjusted) {
            bestAdjusted = adjusted;
            bestIdx = i;
          }
        }
        const [picked] = pool.splice(bestIdx, 1);
        channelCounts.set(picked.item.author, (channelCounts.get(picked.item.author) || 0) + 1);
        ranked.push(picked.item);
      }

      await hydrateBase64Thumbnails(ranked, 'mqdefault');
      const payload: PersonalizedFeedResponse = {
        items: ranked,
        basisTopics: sortedTopics.slice(0, 3),
        basisAuthors: sortedAuthors,
        algorithmSummary: `視聴履歴 (${history.length}件) のトピック重み付け・チャンネル親和性・共起関連度から ${ranked.length} 本を最適化しました。`,
      };
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-recommendation-engine');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'パーソナライズ推薦の生成に失敗しました' });
    }
  });

  // 13. GET & POST /api/v1/config/stream (Runtime Cookie, Pixiv PHPSESSID, Outbound Proxy & Custom Upstream config)
  app.get('/api/v1/config/stream', async (_req, res) => {
    const yt = await getYt().catch(() => null);
    const status: StreamConfigStatus = {
      hasCookies: Boolean(streamConfig.cookies),
      hasPixivCookie: Boolean(streamConfig.pixivCookie),
      customUpstreamUrl: streamConfig.customUpstreamUrl,
      outboundProxyUrl: streamConfig.outboundProxyUrl,
      oauthAuthorized: Boolean(yt?.session?.logged_in || oauthState.status === 'authorized'),
      poTokenReady: minterReady,
      ffmpegAvailable: FFMPEG_AVAILABLE,
      youtubeServersCount: ORIGIN_INSTANCES.length,
      niconicoServersCount: NICONICO_ORIGIN_INSTANCES.length,
    };
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kurostream-edge');
    res.json(status);
  });

  app.post('/api/v1/config/stream', async (req, res) => {
    const body = req.body as {
      cookies?: string;
      pixivCookie?: string;
      customUpstreamUrl?: string;
      outboundProxyUrl?: string;
    };
    if (typeof body?.cookies === 'string') {
      streamConfig.cookies = body.cookies.trim();
    }
    if (typeof body?.pixivCookie === 'string') {
      streamConfig.pixivCookie = body.pixivCookie.trim();
    }
    if (typeof body?.customUpstreamUrl === 'string') {
      streamConfig.customUpstreamUrl = body.customUpstreamUrl.trim().replace(/\/+$/, '');
    }
    if (typeof body?.outboundProxyUrl === 'string') {
      streamConfig.outboundProxyUrl = body.outboundProxyUrl.trim();
    }
    resetYtSession();
    const yt = await getYt().catch(() => null);

    const status: StreamConfigStatus = {
      hasCookies: Boolean(streamConfig.cookies),
      hasPixivCookie: Boolean(streamConfig.pixivCookie),
      customUpstreamUrl: streamConfig.customUpstreamUrl,
      outboundProxyUrl: streamConfig.outboundProxyUrl,
      oauthAuthorized: Boolean(yt?.session?.logged_in || oauthState.status === 'authorized'),
      poTokenReady: minterReady,
      ffmpegAvailable: FFMPEG_AVAILABLE,
      youtubeServersCount: ORIGIN_INSTANCES.length,
      niconicoServersCount: NICONICO_ORIGIN_INSTANCES.length,
    };
    res.setHeader('X-Cache', 'PURGED');
    res.setHeader('X-Upstream-Node', 'kurostream-edge');
    res.json(status);
  });

  // 13b. YouTube TV Device Code OAuth Endpoints (1-click server-side Bot check unblock)
  app.get('/api/v1/auth/youtube/status', async (_req, res) => {
    const yt = await getYt().catch(() => null);
    if (yt?.session?.logged_in) {
      oauthState = { status: 'authorized' };
    }
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-oauth');
    res.json(oauthState);
  });

  app.post('/api/v1/auth/youtube/start', async (_req, res) => {
    try {
      const yt = await getYt();
      if (yt.session.logged_in) {
        oauthState = { status: 'authorized' };
        res.json(oauthState);
        return;
      }

      const pendingResult = await new Promise<YouTubeAuthStatus>((resolve) => {
        let settled = false;
        const done = (st: YouTubeAuthStatus) => {
          if (settled) return;
          settled = true;
          resolve(st);
        };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const onPending = (data: any) => {
          const st: YouTubeAuthStatus = {
            status: 'pending',
            userCode: String(data?.user_code || ''),
            verificationUrl: String(data?.verification_url || 'https://www.google.com/device'),
            expiresAt: Date.now() + (Number(data?.expires_in) || 1800) * 1000,
          };
          oauthState = st;
          done(st);
        };

        const onAuth = () => {
          oauthState = { status: 'authorized' };
          done(oauthState);
        };

        const onErr = (err: unknown) => {
          const st: YouTubeAuthStatus = {
            status: 'error',
            error: err instanceof Error ? err.message : 'デバイスコード生成に失敗しました',
          };
          oauthState = st;
          done(st);
        };

        yt.session.once('auth-pending', onPending);
        yt.session.once('auth', onAuth);
        yt.session.once('auth-error', onErr);

        yt.session.signIn().catch((err) => onErr(err));

        setTimeout(() => {
          done(oauthState);
        }, 6000);
      });

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-oauth');
      res.json(pendingResult);
    } catch (err) {
      res.status(502).json({
        status: 'error',
        error: err instanceof Error ? err.message : 'YouTube 認証の開始に失敗しました',
      });
    }
  });

  app.post('/api/v1/auth/youtube/logout', async (_req, res) => {
    try {
      const yt = await getYt().catch(() => null);
      if (yt?.session?.logged_in) {
        await yt.session.signOut().catch(() => {});
      }
      clearSavedOAuthTokens();
      oauthState = { status: 'idle' };
      resetYtSession();
      getYt().catch(() => {});
      res.json(oauthState);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ログアウト失敗' });
    }
  });

  // 14. 独自 API 1: GET /api/kuro/4k-stream/:id (4K最適ストリーム自動解決 & バンドルAPI)
  app.get('/api/kuro/4k-stream/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const cacheKey = `kuro4k:${videoId}`;
    const refresh = req.query.refresh === 'true';
    if (!refresh) {
      const cached = cacheGet<Kuro4kStreamResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        metrics.hits += 1;
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', 'kuro-4k-resolver');
        res.json(cached.data);
        return;
      }
    }

    metrics.misses += 1;
    try {
      const vCached = cacheGet<VideoResponse>(`video:${videoId}`);
      const video = vCached.hit && !vCached.stale && vCached.data
        ? vCached.data
        : await fetchVideoFull(videoId);

      if (!vCached.hit || vCached.stale) {
        cacheSet(`video:${videoId}`, video, 300_000, video.upstreamSource || 'innertube-edge');
      }

      const vTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('video/'))
        .sort((a, b) => {
          const rA = parseInt(a.qualityLabel || '0', 10) || 0;
          const rB = parseInt(b.qualityLabel || '0', 10) || 0;
          if (rB !== rA) return rB - rA;
          return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
        });
      const aTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('audio/'))
        .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

      const bestV = vTracks[0] || null;
      const bestA = aTracks[0] || null;
      const bestProg = video.formatStreams[0] || null;

      const recommendedEngine: Kuro4kStreamResponse['recommendedEngine'] =
        bestV && bestA ? 'sync' : bestProg ? 'progressive' : 'none';

      const thumb4k = await fetchThumbnailBase64(videoId, 'maxresdefault').catch(() => null);
      const payload: Kuro4kStreamResponse = {
        videoId: video.videoId,
        title: video.title,
        author: video.author,
        lengthSeconds: video.lengthSeconds,
        maxQuality: bestV?.qualityLabel || bestProg?.qualityLabel || video.maxResolution || '1080p',
        isHdrOr60fps: Boolean(bestV?.fps && bestV.fps >= 50) || /\b(hdr|60fps|4k|2160p)\b/i.test(video.title),
        recommendedEngine,
        bestVideo: bestV
          ? {
              itag: bestV.itag,
              qualityLabel: bestV.qualityLabel || bestV.resolution,
              container: bestV.container,
              encoding: bestV.encoding,
              bitrateKbps: Math.round((Number(bestV.bitrate) || 0) / 1000),
              fps: bestV.fps,
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(bestV.itag)}`,
            }
          : null,
        bestAudio: bestA
          ? {
              itag: bestA.itag,
              container: bestA.container,
              encoding: bestA.encoding,
              bitrateKbps: Math.round((Number(bestA.bitrate) || 0) / 1000),
              proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(bestA.itag)}`,
            }
          : null,
        muxUrl:
          bestV && bestA && FFMPEG_AVAILABLE
            ? `/api/v1/stream/mux?id=${encodeURIComponent(videoId)}&v=${encodeURIComponent(bestV.itag)}&a=${encodeURIComponent(bestA.itag)}`
            : null,
        progressiveUrl: bestProg
          ? `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(bestProg.itag)}`
          : null,
        thumbnailMaxres: thumb4k?.dataUri || `/api/v1/thumbnail/${videoId}/maxresdefault`,
        thumbnailBase64: thumb4k?.dataUri,
        directStreamAvailable: Boolean(video.directStreamAvailable),
        streamErrorReason: video.streamErrorReason,
      };

      cacheSet(cacheKey, payload, 300_000, 'kuro-4k-resolver');
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', 'kuro-4k-resolver');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '4Kストリーム解決に失敗しました' });
    }
  });

  // 15. 独自 API 2: POST /api/kuro/batch-meta (超高速・並列バッチ動画メタデータ一括取得 API)
  app.post('/api/kuro/batch-meta', async (req, res) => {
    const t0 = performance.now();
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids: string[] = [...new Set<string>(rawIds.map((x: unknown) => String(x).trim()))]
      .filter((id) => /^[a-zA-Z0-9_-]{6,20}$/.test(id))
      .slice(0, 20);

    if (ids.length === 0) {
      res.status(400).json({ error: 'ids 配列に有効な動画IDを1〜20件指定してください' });
      return;
    }

    const items = await Promise.all(
      ids.map(async (id): Promise<KuroBatchMetaItem> => {
        const cached = cacheGet<VideoResponse>(`video:${id}`);
        if (cached.hit && !cached.stale && cached.data) {
          metrics.hits += 1;
          const d = cached.data;
          const thumbUri = d.thumbnailBase64 || (await fetchThumbnailBase64(id, 'mqdefault').catch(() => null))?.dataUri;
          return {
            videoId: id,
            ok: true,
            title: d.title,
            author: d.author,
            authorId: d.authorId,
            lengthSeconds: d.lengthSeconds,
            viewCountText: d.viewCountText,
            maxResolution: d.maxResolution,
            thumbnailUrl: thumbUri || `/api/v1/thumbnail/${id}/maxresdefault`,
            thumbnailBase64: thumbUri,
          };
        }
        metrics.misses += 1;
        try {
          const [d, thumb] = await Promise.all([
            fetchVideoFull(id),
            fetchThumbnailBase64(id, 'mqdefault').catch(() => null),
          ]);
          cacheSet(`video:${id}`, d, 300_000, d.upstreamSource || 'innertube-edge');
          const thumbUri = d.thumbnailBase64 || thumb?.dataUri;
          return {
            videoId: id,
            ok: true,
            title: d.title,
            author: d.author,
            authorId: d.authorId,
            lengthSeconds: d.lengthSeconds,
            viewCountText: d.viewCountText,
            maxResolution: d.maxResolution,
            thumbnailUrl: thumbUri || `/api/v1/thumbnail/${id}/maxresdefault`,
            thumbnailBase64: thumbUri,
          };
        } catch (err) {
          return {
            videoId: id,
            ok: false,
            error: err instanceof Error ? err.message : '取得失敗',
          };
        }
      }),
    );

    const payload: KuroBatchMetaResponse = {
      requestedCount: ids.length,
      succeededCount: items.filter((i) => i.ok).length,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      items,
    };
    res.setHeader('X-Cache', 'BATCH');
    res.setHeader('X-Upstream-Node', 'kuro-batch-engine');
    res.json(payload);
  });

  // -------------------------------------------------------------------------
  // 16. 18サーバークラスタ (YouTube 15サーバー :3001-3015 + ニコニコ 3サーバー :3016-3018)
  // -------------------------------------------------------------------------
  async function probeAllClusterNodes(): Promise<ClusterServerNode[]> {
    return Promise.all(
      ALL_CLUSTER_INSTANCES.map(async (inst): Promise<ClusterServerNode> => {
        const t0 = performance.now();
        const ttlInfo = getNodeTtlFields(inst.port);
        try {
          const r = await proxiedFetch(`http://${ORIGIN_HOST}:${inst.port}/health`, {
            headers: { 'x-kuro-origin-token': ORIGIN_AUTH_TOKEN },
            signal: AbortSignal.timeout(2000),
          });
          const latencyMs = Math.max(1, Math.round(performance.now() - t0));
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const hJson = r.ok ? ((await r.json().catch(() => null)) as any) : null;
          return {
            id: inst.id,
            serverNumber: inst.serverNumber,
            platform: inst.platform,
            name: inst.name,
            tier: inst.tier,
            tierLabel: inst.tierLabel,
            endpoint: inst.endpoint,
            protocol: inst.protocol,
            port: inst.port,
            handledRequests:
              typeof hJson?.handledRequests === 'number'
                ? hJson.handledRequests
                : instanceRequestCounts.get(inst.port) || 0,
            status: r.ok ? (latencyMs < 1100 ? 'online' : 'degraded') : 'degraded',
            latencyMs,
            capabilities: inst.capabilities,
            priority: inst.priority,
            ...ttlInfo,
          };
        } catch {
          return {
            id: inst.id,
            serverNumber: inst.serverNumber,
            platform: inst.platform,
            name: inst.name,
            tier: inst.tier,
            tierLabel: inst.tierLabel,
            endpoint: inst.endpoint,
            protocol: inst.protocol,
            port: inst.port,
            handledRequests: instanceRequestCounts.get(inst.port) || 0,
            status: 'offline',
            latencyMs: null,
            capabilities: inst.capabilities,
            priority: inst.priority,
            ...ttlInfo,
          };
        }
      }),
    );
  }

  function buildServerTtlSnapshot(): ServerTtlSnapshot {
    const mapInst = (inst: OriginInstanceDef): ClusterServerNode => ({
      id: inst.id,
      serverNumber: inst.serverNumber,
      platform: inst.platform,
      name: inst.name,
      tier: inst.tier,
      tierLabel: inst.tierLabel,
      endpoint: inst.endpoint,
      protocol: inst.protocol,
      port: inst.port,
      handledRequests: instanceRequestCounts.get(inst.port) || 0,
      status: 'online',
      latencyMs: 1,
      capabilities: inst.capabilities,
      priority: inst.priority,
      ...getNodeTtlFields(inst.port),
    });
    const youtubeServers = ORIGIN_INSTANCES.map(mapInst);
    const niconicoServers = NICONICO_ORIGIN_INSTANCES.map(mapInst);
    const allServers = [...youtubeServers, ...niconicoServers];
    const soonestExpirySeconds = allServers.reduce(
      (min, s) => Math.min(min, s.remainingSeconds ?? 0),
      Number.MAX_SAFE_INTEGER,
    );
    const criticalNodes = allServers.filter(
      (s) => s.healthState === 'critical' || s.healthState === 'expired',
    ).length;
    return {
      checkedAt: new Date().toISOString(),
      serverTimeMs: Date.now(),
      youtubeCount: youtubeServers.length,
      niconicoCount: niconicoServers.length,
      soonestExpirySeconds: soonestExpirySeconds === Number.MAX_SAFE_INTEGER ? 0 : soonestExpirySeconds,
      criticalNodes,
      nodes: allServers,
    };
  }

  // 独自 API 4: GET /api/kuro/cluster-nodes (18サーバーの実ソケット死活・寿命・応答速度監視)
  app.get('/api/kuro/cluster-nodes', async (req, res) => {
    const refresh = req.query.refresh === 'true';
    const cacheKey = 'kuro:cluster-nodes:v3';
    if (!refresh) {
      const cached = cacheGet<ClusterServerNode[]>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        // Refresh dynamic TTL counters on every response so remainingSeconds stays real-time
        const freshTimed = cached.data.map((node) => ({
          ...node,
          handledRequests: instanceRequestCounts.get(node.port ?? 3001) || node.handledRequests,
          ...getNodeTtlFields(node.port ?? 3001),
        }));
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Upstream-Node', 'kuro-cluster-supervisor');
        res.json(freshTimed);
        return;
      }
    }

    const probed = await probeAllClusterNodes();
    cacheSet(cacheKey, probed, 10_000, 'kuro-cluster-supervisor');
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('X-Upstream-Node', 'kuro-cluster-supervisor');
    res.json(probed);
  });

  // 独自 API 4b: GET /api/kuro/server-ttl & POST /api/kuro/cluster/renew (リアルタイム残り時間 & 手動リース更新)
  app.get('/api/kuro/server-ttl', (_req, res) => {
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-ttl-clock');
    res.json(buildServerTtlSnapshot());
  });

  app.post('/api/kuro/cluster/renew', (req, res) => {
    const body = (req.body || {}) as { serverId?: string; port?: number; platform?: 'youtube' | 'niconico' };
    let renewedCount = 0;
    for (const inst of ALL_CLUSTER_INSTANCES) {
      const matchesTarget =
        (!body.serverId && !body.port && (!body.platform || body.platform === inst.platform)) ||
        (body.serverId && body.serverId === inst.id) ||
        (body.port && Number(body.port) === inst.port);
      if (matchesTarget) {
        renewNodeLease(inst.port);
        renewedCount += 1;
      }
    }
    const snapshot = buildServerTtlSnapshot();
    cacheSet('kuro:cluster-nodes:v3', snapshot.nodes, 10_000, 'kuro-cluster-supervisor');
    res.setHeader('X-Cache', 'PURGED');
    res.json({
      ok: true,
      renewedCount,
      snapshot,
    });
  });

  // 独自 API 5: GET /api/kuro/edu-embed/:id (Google Classroom & Kahoot! 埋め込み解決 API)
  app.get('/api/kuro/edu-embed/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const pubOriginHdr = String(req.headers['x-kuro-public-origin'] || '').trim();
    const reqOrigin =
      typeof req.headers.origin === 'string' && req.headers.origin.startsWith('http')
        ? req.headers.origin
        : pubOriginHdr.startsWith('http')
          ? pubOriginHdr
          : undefined;
    const lang = String(req.query.lang || 'ja').slice(0, 10) || 'ja';

    const cacheKey = `kuro:edu:${videoId}:${lang}:${reqOrigin || 'default'}`;
    const cached = cacheGet<EduEmbedConfig>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Upstream-Node', 'kuro-edu-gateway');
      res.json(cached.data);
      return;
    }

    let title = `Video ${videoId}`;
    let author = 'YouTube Education';
    let embeddable = true;

    const vidCached = cacheGet<VideoResponse>(`video:${videoId}`);
    if (vidCached.hit && vidCached.data) {
      title = vidCached.data.title;
      author = vidCached.data.author;
    } else {
      try {
        const oe = await proxiedFetch(
          `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&format=json`,
          {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
            signal: AbortSignal.timeout(3000),
          },
        );
        if (oe.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const d = (await oe.json()) as any;
          if (d?.title) title = String(d.title);
          if (d?.author_name) author = String(d.author_name);
          embeddable = true;
        } else if (oe.status === 401 || oe.status === 403 || oe.status === 404) {
          embeddable = false;
        }
      } catch {
        // continue with fallback metadata
      }
    }

    const payload = buildEduEmbedConfig(videoId, title, author, embeddable, lang, reqOrigin);
    cacheSet(cacheKey, payload, 600_000, 'kuro-edu-gateway');
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('X-Upstream-Node', 'kuro-edu-gateway');
    res.json(payload);
  });

  // Helper to get or populate full video metadata
  async function ensureVideoCached(videoId: string, refresh = false): Promise<VideoResponse> {
    if (!refresh) {
      const cached = cacheGet<VideoResponse>(`video:${videoId}`);
      if (cached.hit && !cached.stale && cached.data) return cached.data;
    }
    const fresh = await fetchVideoFull(videoId);
    cacheSet(`video:${videoId}`, fresh, 300_000, fresh.upstreamSource || 'innertube-edge');
    return fresh;
  }

  // -------------------------------------------------------------------------
  // 16b. 15 Dedicated YouTube Stream Servers (/api/server/1..15/health|channel|info|stream|hls)
  //      Fast 1..5 (:3001-3005), Stable 6..10 (:3006-3010), HQ 11..15 (:3011-3015)
  // -------------------------------------------------------------------------
  app.get('/api/server/:serverNum/health', (req, res) => {
    const num = Number(req.params.serverNum);
    const inst = ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Server number must be 1 to 15' });
      return;
    }
    res.json({
      ok: true,
      serverNumber: inst.serverNumber,
      id: inst.id,
      platform: inst.platform,
      name: inst.name,
      port: inst.port,
      tier: inst.tier,
      tierLabel: inst.tierLabel,
      protocol: inst.protocol,
      capabilities: inst.capabilities,
      infoEndpoint: `/api/server/${num}/info/:id`,
      streamEndpoint: `/api/server/${num}/stream/:id`,
      channelEndpoint: `/api/server/${num}/channel/:id`,
      handledRequests: instanceRequestCounts.get(inst.port) || 0,
      ...getNodeTtlFields(inst.port),
    });
  });

  app.get('/api/server/:serverNum/channel/:id', async (req, res) => {
    const num = Number(req.params.serverNum);
    const inst = ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Server number must be 1 to 15' });
      return;
    }
    const channelId = decodeURIComponent(String(req.params.id || '')).trim();
    if (!channelId) {
      res.status(400).json({ error: 'Channel ID or @handle required' });
      return;
    }
    try {
      const cacheKey = `channel:${channelId}`;
      if (req.query.refresh !== 'true') {
        const cached = cacheGet<ChannelResponse>(cacheKey);
        if (cached.hit && !cached.stale && cached.data) {
          res.setHeader('X-Cache', 'HIT');
          res.setHeader('X-Upstream-Node', inst.id);
          res.json({ serverNumber: inst.serverNumber, serverId: inst.id, ...getNodeTtlFields(inst.port), ...cached.data });
          return;
        }
      }
      const result = await fetchChannelFull(channelId);
      if (!result) {
        res.status(404).json({ error: 'チャンネルが見つかりません' });
        return;
      }
      cacheSet(cacheKey, result.data, 300_000, result.source);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Upstream-Node', inst.id);
      res.json({ serverNumber: inst.serverNumber, serverId: inst.id, ...getNodeTtlFields(inst.port), ...result.data });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'チャンネル取得エラー' });
    }
  });

  app.get('/api/server/:serverNum/info/:id', async (req, res) => {
    const num = Number(req.params.serverNum);
    const videoId = String(req.params.id || '').trim();
    const inst = ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Server number must be 1 to 15' });
      return;
    }
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }
    try {
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const vTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('video/'))
        .sort((a, b) => (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0));
      const aTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('audio/'))
        .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
      const bestV = vTracks[0] || null;
      const bestA = aTracks[0] || null;
      const bestProg = video.formatStreams[0] || null;

      if (video.streamExpiresAt && video.streamExpiresAt > Date.now() + 30_000) {
        renewNodeLease(inst.port, video.streamExpiresAt, inst.expiryReason);
      }

      // Speculative chunk-0 RAM warm for ultra-fast start
      prefetchChunksAhead(videoId, bestProg?.itag || '18', 0, 2, bestProg?.url || companionStreamUrl(videoId, '18'));

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', inst.id);
      res.json({
        ok: true,
        serverNumber: inst.serverNumber,
        serverId: inst.id,
        serverName: inst.name,
        port: inst.port,
        tier: inst.tier,
        tierLabel: inst.tierLabel,
        videoId,
        title: video.title,
        author: video.author,
        authorId: video.authorId,
        lengthSeconds: video.lengthSeconds,
        maxResolution: bestV?.qualityLabel || bestProg?.qualityLabel || video.maxResolution,
        thumbnailBase64: video.thumbnailBase64,
        videoThumbnails: video.videoThumbnails,
        recommendedVideos: video.recommendedVideos,
        playableStreamUrl: `/api/server/${num}/stream/${encodeURIComponent(videoId)}`,
        mp4Url: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(bestProg?.itag || '18')}`,
        muxUrl:
          bestV && bestA && FFMPEG_AVAILABLE
            ? `/api/v1/stream/mux?id=${encodeURIComponent(videoId)}&v=${encodeURIComponent(bestV.itag)}&a=${encodeURIComponent(bestA.itag)}`
            : null,
        hlsUrl: `/api/server/12/stream/${encodeURIComponent(videoId)}`,
        directStreamAvailable: Boolean(video.directStreamAvailable),
        formatCount: video.formatStreams.length + video.adaptiveFormats.length,
        formatStreams: video.formatStreams,
        adaptiveFormats: video.adaptiveFormats,
        ...getNodeTtlFields(inst.port),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '動画ストリーム情報の取得に失敗しました' });
    }
  });

  app.get('/api/server/:serverNum/stream/:id', async (req, res) => {
    const num = Number(req.params.serverNum);
    const videoId = String(req.params.id || '').trim();
    const inst = ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Server number must be 1 to 15' });
      return;
    }
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    res.socket?.setNoDelay?.(true);
    res.setHeader('X-Kuro-Server-Id', inst.id);
    res.setHeader('X-Kuro-Server-Port', String(inst.port));

    try {
      const requestedItag = String(req.query.itag || '').trim();

      // Servers 1..5: Ultra-Fast RAM-Chunk Edge Range MP4 (zero-wait fast startup)
      if (num >= 1 && num <= 5) {
        const defaultItag = String(req.query.q || '').trim() === '720' ? '22' : '18';
        const pickedItag = requestedItag || defaultItag;
        const cachedStream = cacheGet<{ url: string }>(`stream:${videoId}:${pickedItag}`);
        const cachedVideo = cacheGet<VideoResponse>(`video:${videoId}`).data;
        const fromVid = cachedVideo
          ? [...cachedVideo.formatStreams, ...cachedVideo.adaptiveFormats].find((f) => f.itag === pickedItag)?.url
          : undefined;
        const targetUrl = cachedStream.data?.url || fromVid || companionStreamUrl(videoId, pickedItag);
        if (!cachedVideo) ensureVideoCached(videoId, false).catch(() => {});
        await streamFastServer1Response(videoId, pickedItag, targetUrl, req, res);
        return;
      }

      // Servers 12 & 14: High-Quality Adaptive HLS (.m3u8) streaming
      if (num === 12 || num === 14) {
        const maxH = parseRequestedHeight(req.query.maxHeight || req.query.q, 1080);
        await serveHlsFile(
          videoId,
          'index.m3u8',
          `/api/server/${num}/hls/${encodeURIComponent(videoId)}`,
          res,
          maxH,
        );
        return;
      }

      // Servers 11, 13, 15: High-Quality 4K/1440p/1080p60 FFmpeg Mux MP4
      if (num === 11 || num === 13 || num === 15) {
        const maxH = parseRequestedHeight(req.query.maxHeight || req.query.q, 2160);
        const seekSec = Math.max(0, Number(req.query.t || 0) || 0);
        const codecPref = String(req.query.codec || 'auto').trim();
        const formatPref = String(req.query.format || 'mp4').trim();
        await streamMuxedMp4Response(videoId, res, {
          maxHeight: maxH,
          seekSec,
          vItag: requestedItag || undefined,
          rangeHeader: req.headers.range,
          codecPref,
          formatPref,
        });
        return;
      }

      // Servers 6..10: Ultra-Stable Universal H.264/AAC MP4 (Server 10 runs auto-failover to Mux if progressive missing)
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const progFmt =
        (requestedItag
          ? [...video.formatStreams, ...video.adaptiveFormats].find((f) => f.itag === requestedItag)
          : null) ||
        video.formatStreams.find((f) => f.itag === '18') ||
        video.formatStreams[0] ||
        null;
      if (!progFmt && num === 10 && video.adaptiveFormats.length > 0 && FFMPEG_AVAILABLE) {
        await streamMuxedMp4Response(videoId, res, {
          maxHeight: 1080,
          rangeHeader: req.headers.range,
        });
        return;
      }
      const pickedItag = progFmt?.itag || requestedItag || '18';
      const pickedUrl = progFmt?.url || companionStreamUrl(videoId, pickedItag);
      const upstream = await fetchUpstreamMediaWithFailover(videoId, pickedItag, pickedUrl, req.headers.range);

      res.status(upstream.status);
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      res.setHeader('X-Stream-Mode', `ultra-stable-h264-mp4-srv${num}`);
      res.setHeader('X-Googlevideo-Itag', pickedItag);
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      if (cl) res.setHeader('Content-Length', cl);
      if (cr) res.setHeader('Content-Range', cr);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'ストリーム配信エラー' });
      }
    }
  });

  app.get('/api/server/:serverNum/hls/:id/:file', async (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const file = String(req.params.file || '');
    const num = Number(req.params.serverNum) || 12;
    const maxH = parseRequestedHeight(req.query.maxHeight || req.query.q, 1080);
    await serveHlsFile(id, file, `/api/server/${num}/hls/${encodeURIComponent(id)}`, res, maxH);
  });

  // 独自 API 6: GET /api/kuro/stable-stream/:id (安定型: 学校端末対応 H.264 MP4 + Server 6 直結)
  app.get('/api/kuro/stable-stream/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }
    try {
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const h264Prog =
        video.formatStreams.find((f) => f.container === 'mp4' && f.itag === '18') ||
        video.formatStreams.find((f) => f.container === 'mp4') ||
        video.formatStreams[0] ||
        null;
      const eduEmbed = video.eduEmbed || buildEduEmbedConfig(videoId, video.title, video.author);

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-srv-6');
      res.json({
        tier: 'stable',
        serverId: 'kuro-srv-6',
        videoId,
        title: video.title,
        author: video.author,
        compatibleMp4Url: `/api/server/6/stream/${encodeURIComponent(videoId)}`,
        googlevideoRangeUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(h264Prog?.itag || '18')}&profile=stable`,
        relayFallbackUrl: video.clientRelayStreams?.[5]?.url || video.clientRelayStreams?.[0]?.url || null,
        eduEmbed,
        directStreamAvailable: Boolean(video.directStreamAvailable),
        ...getNodeTtlFields(3006),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '安定型ストリームの取得に失敗しました' });
    }
  });

  // 独自 API 7: GET /api/kuro/fast-stream/:id (高速型: Googlevideo IP秘匿 Range MP4 + Server 1 直結)
  app.get('/api/kuro/fast-stream/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }
    try {
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const bestProg = video.formatStreams[0] || null;
      const bestAdaptive = video.adaptiveFormats.find((f) => f.type.startsWith('video/mp4')) || video.adaptiveFormats[0] || null;
      const targetItag = bestProg?.itag || bestAdaptive?.itag || '18';

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-srv-1');
      res.json({
        tier: 'fast',
        serverId: 'kuro-srv-1',
        videoId,
        title: video.title,
        author: video.author,
        googlevideoRelayUrl: `/api/server/1/stream/${encodeURIComponent(videoId)}`,
        directGooglevideoUrl: bestProg?.url || bestAdaptive?.url || companionStreamUrl(videoId, targetItag),
        hlsUrl: `/api/server/12/stream/${encodeURIComponent(videoId)}`,
        eduEmbed: video.eduEmbed || buildEduEmbedConfig(videoId, video.title, video.author),
        directStreamAvailable: Boolean(video.directStreamAvailable),
        ...getNodeTtlFields(3001),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '高速型ストリームの取得に失敗しました' });
    }
  });

  // 独自 API 8: GET /api/kuro/hq-stream/:id (高画質型: 4K60/HDR + FFmpeg MP4結合 + Server 11/12 直結)
  app.get('/api/kuro/hq-stream/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }
    try {
      const video = await ensureVideoCached(videoId, req.query.refresh === 'true');
      const vTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('video/'))
        .sort((a, b) => (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0));
      const aTracks = video.adaptiveFormats
        .filter((f) => f.type.startsWith('audio/'))
        .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

      const bestV = vTracks[0] || null;
      const bestA = aTracks[0] || null;

      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'kuro-srv-11');
      res.json({
        tier: 'hq',
        serverId: 'kuro-srv-11',
        videoId,
        title: video.title,
        maxQuality: bestV?.qualityLabel || video.maxResolution || '1080p',
        muxUrl:
          bestV && bestA && FFMPEG_AVAILABLE
            ? `/api/server/11/stream/${encodeURIComponent(videoId)}`
            : `/api/v1/stream/mux?id=${encodeURIComponent(videoId)}`,
        hlsUrl: `/api/server/12/stream/${encodeURIComponent(videoId)}`,
        videoItag: bestV?.itag || null,
        audioItag: bestA?.itag || null,
        directStreamAvailable: Boolean(video.directStreamAvailable),
        ...getNodeTtlFields(3011),
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '高画質型ストリームの取得に失敗しました' });
    }
  });

  // 独自 API 9: GET /api/kuro/auto-fallback/:id (15ストリームサーバー環境判定付き自動フォールバック統合 API)
  app.get('/api/kuro/auto-fallback/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const profile = String(req.query.profile || 'auto');
    const downlink = Number(req.query.downlink || 20);
    const maxH = Number(req.query.maxHeight || 2160);

    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const attempts: FallbackAttempt[] = [];
    const tStart = performance.now();
    const video = await ensureVideoCached(videoId, req.query.refresh === 'true').catch(() => null);

    const vTracks = (video?.adaptiveFormats || [])
      .filter((f) => f.type.startsWith('video/'))
      .sort((a, b) => (parseInt(b.qualityLabel || '0', 10) || 0) - (parseInt(a.qualityLabel || '0', 10) || 0));
    const aTracks = (video?.adaptiveFormats || [])
      .filter((f) => f.type.startsWith('audio/'))
      .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
    const bestProg = video?.formatStreams?.[0] || null;
    const capV = vTracks.find((f) => (parseInt(f.qualityLabel || '0', 10) || 0) <= maxH) || vTracks[0] || null;
    const bestA = aTracks[0] || null;

    const muxUrl =
      capV && bestA && FFMPEG_AVAILABLE
        ? `/api/server/11/stream/${encodeURIComponent(videoId)}?maxHeight=${encodeURIComponent(String(maxH))}`
        : null;
    const gvUrl = `/api/server/1/stream/${encodeURIComponent(videoId)}`;
    const hlsUrl = `/api/server/12/stream/${encodeURIComponent(videoId)}`;
    const stableUrl = `/api/server/6/stream/${encodeURIComponent(videoId)}`;
    const eduEmbed = video?.eduEmbed || buildEduEmbedConfig(videoId, video?.title || '', video?.author || '');

    let selectedTier: ServerTier = 'fast';
    let selectedServer = 'kuro-srv-1';
    let selectedEngine: AutoFallbackStreamResponse['selectedEngine'] = 'googlevideo';
    let streamUrl: string | null = gvUrl;

    const tryHq = () => {
      const ms = Math.round((performance.now() - tStart) * 100) / 100;
      if (muxUrl) {
        attempts.push({ serverId: 'kuro-srv-11', serverName: 'YouTube HQ 11 (4K60 FFmpeg Mux :3011)', tier: 'hq', ok: true, latencyMs: ms, detail: `${capV?.qualityLabel || 'HD'} MP4 Mux 解決` });
        selectedTier = 'hq';
        selectedServer = 'kuro-srv-11';
        selectedEngine = 'mux';
        streamUrl = muxUrl;
        return true;
      }
      if (hlsUrl) {
        attempts.push({ serverId: 'kuro-srv-12', serverName: 'YouTube HQ 12 (Adaptive HLS :3012)', tier: 'hq', ok: true, latencyMs: ms, detail: 'HLS .m3u8 解決' });
        selectedTier = 'hq';
        selectedServer = 'kuro-srv-12';
        selectedEngine = 'hls';
        streamUrl = hlsUrl;
        return true;
      }
      return false;
    };

    const tryFast = () => {
      const ms = Math.round((performance.now() - tStart) * 100) / 100;
      if (video?.directStreamAvailable || bestProg) {
        attempts.push({ serverId: 'kuro-srv-1', serverName: 'YouTube Fast 1 (超高速 Range MP4 :3001)', tier: 'fast', ok: true, latencyMs: ms, detail: `itag=${bestProg?.itag || '18'} 206 Range配信準備完了` });
        selectedTier = 'fast';
        selectedServer = 'kuro-srv-1';
        selectedEngine = 'googlevideo';
        streamUrl = gvUrl;
        return true;
      }
      return false;
    };

    const tryStable = () => {
      const ms = Math.round((performance.now() - tStart) * 100) / 100;
      attempts.push({ serverId: 'kuro-srv-6', serverName: 'YouTube Stable 6 (超安定 H.264/AAC MP4 :3006)', tier: 'stable', ok: true, latencyMs: ms, detail: '学校端末互換 H.264/AAC MP4 + 統合フォールバック' });
      selectedTier = 'stable';
      selectedServer = 'kuro-srv-6';
      selectedEngine = 'progressive';
      streamUrl = stableUrl;
      return true;
    };

    if (profile === 'hq') {
      if (!tryHq() && !tryFast()) tryStable();
    } else if (profile === 'stable' || downlink < 5) {
      tryStable();
    } else if (profile === 'fast') {
      if (!tryFast() && !tryHq()) tryStable();
    } else {
      const preferHq = downlink >= 12 && maxH >= 1080;
      if (preferHq) {
        if (!tryHq() && !tryFast()) tryStable();
      } else {
        if (!tryFast() && !tryHq()) tryStable();
      }
    }

    const payload: AutoFallbackStreamResponse = {
      videoId,
      title: video?.title || eduEmbed.title,
      author: video?.author || eduEmbed.author,
      lengthSeconds: video?.lengthSeconds || 0,
      selectedTier,
      selectedServer,
      selectedEngine,
      streamUrl,
      hlsUrl,
      muxUrl,
      progressiveUrl: gvUrl,
      eduEmbed,
      attempts,
      maxQuality: capV?.qualityLabel || bestProg?.qualityLabel || video?.maxResolution || '1080p',
    };

    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', selectedServer);
    res.json(payload);
  });

  // -------------------------------------------------------------------------
  // 17. High-Performance 2-Stage Live Server Discovery & Auto-Recovery Engine
  //     (10-Instance Cluster + External Invidious + Zernio + Piped)
  // -------------------------------------------------------------------------
  async function probeHttpLiveness(
    url: string,
    headers: Record<string, string> = {},
    timeoutMs = 1500,
  ): Promise<{ ok: boolean; statusCode: number | null; latencyMs: number | null; version?: string }> {
    const t0 = performance.now();
    try {
      const r = await probeFetch(url, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      let version: string | undefined;
      if (url.endsWith('/api/v1/stats') && r.ok) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const json = (await r.json()) as any;
          if (json?.software?.version) version = String(json.software.version);
        } catch {
          // ignore non-json
        }
      }
      return {
        ok: r.status >= 200 && r.status < 400,
        statusCode: r.status,
        latencyMs,
        version,
      };
    } catch {
      return { ok: false, statusCode: null, latencyMs: null };
    }
  }

  // Stage-2 verification: verify node can actually extract playable stream manifests (cached 120s)
  async function verifyNodeStreamExtraction(
    baseUrl: string,
    kind: 'invidious' | 'piped' | 'zernio',
  ): Promise<boolean> {
    const clean = baseUrl.replace(/\/+$/, '');
    const cacheKey = `node:stream-verify:${clean}`;
    const cached = cacheGet<boolean>(cacheKey);
    if (cached.hit && !cached.stale && typeof cached.data === 'boolean') {
      return cached.data;
    }

    const testVid = 'aqz-KE-bpKQ';
    try {
      if (kind === 'invidious') {
        const r = await probeFetch(`${clean}/api/v1/videos/${testVid}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(1700),
        });
        if (!r.ok) {
          cacheSet(cacheKey, false, 120_000, 'stage2');
          return false;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d = (await r.json()) as any;
        const ok = Boolean((d?.formatStreams?.length || 0) > 0 || (d?.adaptiveFormats?.length || 0) > 0 || d?.hlsUrl);
        cacheSet(cacheKey, ok, 120_000, 'stage2');
        return ok;
      }

      // Piped or Zernio
      let r = await probeFetch(`${clean}/streams/${testVid}`, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(1700),
      });
      if (!r.ok && kind === 'zernio') {
        r = await probeFetch(`${clean}/api/v1/videos/${testVid}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
          signal: AbortSignal.timeout(1700),
        });
      }
      if (!r.ok) {
        cacheSet(cacheKey, false, 120_000, 'stage2');
        return false;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const d = (await r.json()) as any;
      const ok = Boolean(
        (d?.videoStreams?.length || 0) > 0 ||
          (d?.audioStreams?.length || 0) > 0 ||
          (d?.formatStreams?.length || 0) > 0 ||
          (d?.adaptiveFormats?.length || 0) > 0 ||
          d?.hls ||
          d?.hlsUrl,
      );
      cacheSet(cacheKey, ok, 120_000, 'stage2');
      return ok;
    } catch {
      cacheSet(cacheKey, false, 90_000, 'stage2');
      return false;
    }
  }

  async function buildLiveServersSnapshot(
    customInvidiousUrl?: string,
    customZernioUrl?: string,
  ): Promise<LiveServersResponse> {
    const t0 = performance.now();
    const checkedAt = new Date().toISOString();
    const pools = await discoverDynamicExternalPools(customInvidiousUrl, customZernioUrl);

    const invCandidates = pools.invidious.slice(0, 110);
    const zernioCandidates = pools.zernio;
    const pipedCandidates = pools.piped.slice(0, 75);
    const otherCandidates = pools.other.slice(0, 220);
    const candidatePoolSize =
      ALL_CLUSTER_INSTANCES.length +
      invCandidates.length +
      zernioCandidates.length +
      pipedCandidates.length +
      otherCandidates.length;

    // Probe 18 isolated cluster servers (15 YT + 3 Niconico) with real-time lease countdowns
    const clusterProbes = await Promise.all(
      ALL_CLUSTER_INSTANCES.map(async (inst): Promise<LiveServerCheckItem> => {
        const probe = await probeHttpLiveness(
          `http://${ORIGIN_HOST}:${inst.port}/health`,
          { 'x-kuro-origin-token': ORIGIN_AUTH_TOKEN },
          1200,
        );
        const alive: LiveServerCheckItem['alive'] =
          probe.statusCode === null
            ? 'dead'
            : probe.ok
              ? (probe.latencyMs ?? 0) < 900
                ? 'alive'
                : 'degraded'
              : 'degraded';
        const ttlInfo = getNodeTtlFields(inst.port);
        return {
          id: inst.id,
          name: inst.name,
          category: 'self-cluster',
          categoryLabel: `${inst.platform === 'niconico' ? 'ニコニコサーバー' : 'YouTubeサーバー'} (${inst.tierLabel})`,
          url: `${inst.endpoint} (:${inst.port})`,
          region: 'JP-Edge',
          statusCode: probe.statusCode,
          alive,
          latencyMs: probe.latencyMs,
          cors: true,
          supportsStreams: true,
          streamVerified: alive !== 'dead',
          reliabilityScore: alive === 'alive' ? 100 : alive === 'degraded' ? 75 : 0,
          checkedAt,
          note: `${inst.capabilities.join(' · ')} · 処理 ${instanceRequestCounts.get(inst.port) || 0}件`,
          expiresAt: ttlInfo.expiresAt,
          remainingSeconds: ttlInfo.remainingSeconds,
          healthState: ttlInfo.healthState,
        };
      }),
    );

    // Stage 1: Probe 320+ external servers concurrently
    const [invProbes, zernioProbes, pipedProbes, otherProbes] = await Promise.all([
      Promise.all(
        invCandidates.map(async (node, idx): Promise<LiveServerCheckItem> => {
          const probe = await probeHttpLiveness(`${node.uri}/api/v1/stats`, {}, 1400);
          const alive: LiveServerCheckItem['alive'] =
            probe.statusCode === null
              ? 'dead'
              : probe.ok
                ? (probe.latencyMs ?? 0) < 1100
                  ? 'alive'
                  : 'degraded'
                : 'dead';
          recordExternalNodeOutcome(
            node.uri,
            'invidious',
            alive !== 'dead',
            false,
            probe.latencyMs ?? 4000,
            probe.statusCode,
            { region: node.region, version: probe.version, cors: node.cors },
          );
          const rec = externalNodeRegistry.get(node.uri);
          return {
            id: `inv-${idx}-${node.domain}`,
            name: `Invidious · ${node.domain}`,
            category: 'invidious',
            categoryLabel: '外部 Invidious',
            url: node.uri,
            region: node.region,
            version: probe.version,
            statusCode: probe.statusCode,
            alive,
            latencyMs: probe.latencyMs,
            cors: node.cors,
            supportsStreams: alive !== 'dead',
            streamVerified: Boolean(rec?.streamVerified),
            reliabilityScore: rec?.score ?? (alive === 'alive' ? 70 : 0),
            checkedAt,
            note: alive === 'alive' ? 'API疎通正常' : alive === 'degraded' ? '高遅延または制限応答' : '応答なし / 停止中',
          };
        }),
      ),

      Promise.all(
        zernioCandidates.map(async (z): Promise<LiveServerCheckItem> => {
          const target = z.id === 'zernio-api' ? `${z.url}/v1/health` : z.url;
          const bestProbe = await probeHttpLiveness(target, {}, 1400);
          const isUp = bestProbe.ok || bestProbe.statusCode === 401 || bestProbe.statusCode === 403;
          const alive: LiveServerCheckItem['alive'] =
            bestProbe.statusCode === null
              ? 'dead'
              : isUp
                ? (bestProbe.latencyMs ?? 0) < 1200
                  ? 'alive'
                  : 'degraded'
                : 'dead';

          recordExternalNodeOutcome(
            z.url,
            'zernio',
            isUp,
            false,
            bestProbe.latencyMs ?? 4000,
            bestProbe.statusCode,
            { region: z.region, cors: true },
          );
          const rec = externalNodeRegistry.get(z.url);
          return {
            id: z.id,
            name: z.name,
            category: 'zernio',
            categoryLabel: 'Zernio サーバー',
            url: z.url,
            region: z.region,
            statusCode: bestProbe.statusCode,
            alive,
            latencyMs: bestProbe.latencyMs,
            cors: true,
            supportsStreams: z.id === 'zernio-custom' && isUp,
            streamVerified: false,
            reliabilityScore: rec?.score ?? (isUp ? 60 : 0),
            checkedAt,
            note:
              bestProbe.statusCode === 401 || bestProbe.statusCode === 403
                ? 'サーバー生存 (API認証ゲート稼働中)'
                : alive === 'alive'
                  ? 'オンライン稼働中'
                  : '接続不可 / 停止中',
          };
        }),
      ),

      Promise.all(
        pipedCandidates.map(async (p, idx): Promise<LiveServerCheckItem> => {
          const probe = await probeHttpLiveness(`${p.url}/trending?region=JP`, {}, 1400);
          const alive: LiveServerCheckItem['alive'] =
            probe.statusCode === null
              ? 'dead'
              : probe.ok
                ? (probe.latencyMs ?? 0) < 1100
                  ? 'alive'
                  : 'degraded'
                : 'dead';
          recordExternalNodeOutcome(
            p.url,
            'piped',
            alive !== 'dead',
            false,
            probe.latencyMs ?? 4000,
            probe.statusCode,
            { region: p.region, cors: true },
          );
          const rec = externalNodeRegistry.get(p.url);
          return {
            id: `piped-${idx}`,
            name: p.name,
            category: 'piped',
            categoryLabel: '外部リレー (Piped)',
            url: p.url,
            region: p.region,
            statusCode: probe.statusCode,
            alive,
            latencyMs: probe.latencyMs,
            cors: true,
            supportsStreams: alive !== 'dead',
            streamVerified: Boolean(rec?.streamVerified),
            reliabilityScore: rec?.score ?? (alive === 'alive' ? 70 : 0),
            checkedAt,
            note: alive === 'alive' ? 'ストリーム解決可' : '応答エラー / 停止',
          };
        }),
      ),

      Promise.all(
        otherCandidates.map(async (o): Promise<LiveServerCheckItem> => {
          const probe = await probeHttpLiveness(`${o.url}${o.probePath}`, {}, 1350);
          const alive: LiveServerCheckItem['alive'] =
            probe.statusCode === null
              ? 'dead'
              : probe.ok || probe.statusCode === 403
                ? (probe.latencyMs ?? 0) < 1100
                  ? 'alive'
                  : 'degraded'
                : 'dead';
          recordExternalNodeOutcome(
            o.url,
            o.category,
            alive !== 'dead',
            false,
            probe.latencyMs ?? 4000,
            probe.statusCode,
            { region: o.region, cors: true },
          );
          return {
            id: o.id,
            name: o.name,
            category: o.category,
            categoryLabel:
              o.category === 'poketube'
                ? '外部 PokeTube'
                : o.category === 'hyperpipe'
                  ? '外部 Hyperpipe'
                  : '外部フロントエンド/リレー',
            url: o.url,
            region: o.region,
            statusCode: probe.statusCode,
            alive,
            latencyMs: probe.latencyMs,
            cors: true,
            supportsStreams: (o.category === 'poketube' || o.category === 'hyperpipe') && alive !== 'dead',
            streamVerified: false,
            reliabilityScore: alive === 'alive' ? 75 : alive === 'degraded' ? 45 : 0,
            checkedAt,
            note: alive === 'alive' ? '応答正常 (HTTP 200-399)' : alive === 'degraded' ? '低速/保護応答' : '応答なし',
          };
        }),
      ),
    ]);

    // Stage 2: Verify stream extraction ONLY on responsive Invidious/Piped nodes (max 16) in parallel
    const verifyTargets = [
      ...invProbes.filter((s) => s.alive !== 'dead').slice(0, 10).map((item) => ({ item, kind: 'invidious' as const })),
      ...pipedProbes.filter((s) => s.alive !== 'dead').slice(0, 6).map((item) => ({ item, kind: 'piped' as const })),
    ];
    await Promise.all(
      verifyTargets.map(async ({ item, kind }) => {
        const verified = await verifyNodeStreamExtraction(item.url, kind);
        item.streamVerified = verified;
        if (verified) {
          item.note = 'API疎通 + ストリーム実抽出検証OK';
          item.reliabilityScore = Math.min(100, (item.reliabilityScore || 70) + 20);
          recordExternalNodeOutcome(item.url, kind, true, true, item.latencyMs ?? 800, item.statusCode);
        }
      }),
    );

    const sortByHealth = (a: LiveServerCheckItem, b: LiveServerCheckItem) => {
      const sa = (a.streamVerified ? 1000 : 0) + (a.alive === 'alive' ? 300 : a.alive === 'degraded' ? 100 : 0) + (a.reliabilityScore ?? 0);
      const sb = (b.streamVerified ? 1000 : 0) + (b.alive === 'alive' ? 300 : b.alive === 'degraded' ? 100 : 0) + (b.reliabilityScore ?? 0);
      if (sb !== sa) return sb - sa;
      return (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999);
    };

    invProbes.sort(sortByHealth);
    zernioProbes.sort(sortByHealth);
    pipedProbes.sort(sortByHealth);
    otherProbes.sort(sortByHealth);

    const servers = [...clusterProbes, ...invProbes, ...pipedProbes, ...zernioProbes, ...otherProbes];
    return {
      checkedAt,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      candidatePoolSize,
      summary: {
        total: servers.length,
        alive: servers.filter((s) => s.alive === 'alive').length,
        degraded: servers.filter((s) => s.alive === 'degraded').length,
        dead: servers.filter((s) => s.alive === 'dead').length,
        clusterAlive: clusterProbes.filter((s) => s.alive !== 'dead').length,
        invidiousAlive: invProbes.filter((s) => s.alive !== 'dead').length,
        zernioAlive: zernioProbes.filter((s) => s.alive !== 'dead').length,
        pipedAlive: pipedProbes.filter((s) => s.alive !== 'dead').length,
        otherAlive: otherProbes.filter((s) => s.alive !== 'dead').length,
      },
      servers,
    };
  }

  // 独自 API 10: GET /api/kuro/live-servers & /api/kuro/external-search (320+外部サーバー超高速並列探索)
  const handleLiveServerSearch = async (req: express.Request, res: express.Response) => {
    const refresh = req.query.refresh === 'true';
    const customInv = String(req.query.customInvidious || '').trim();
    const customZernio = String(req.query.customZernio || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();
    const categoryFilter = String(req.query.category || '').trim().toLowerCase();
    const aliveOnly = req.query.aliveOnly === 'true';
    const limit = Math.max(1, Math.min(450, Number(req.query.limit || 340) || 340));
    const cacheKey = `kuro:live-servers:v3:${customInv}:${customZernio}`;

    let snapshot: LiveServersResponse | undefined;
    let cacheState = 'MISS';
    if (!refresh) {
      const cached = cacheGet<LiveServersResponse>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        snapshot = cached.data;
        cacheState = 'HIT';
      }
    }
    if (!snapshot) {
      snapshot = await buildLiveServersSnapshot(customInv, customZernio);
      cacheSet(cacheKey, snapshot, 45_000, 'kuro-liveness-monitor');
    }

    let filtered = snapshot.servers;
    if (q) {
      filtered = filtered.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.url.toLowerCase().includes(q) ||
          s.category.toLowerCase().includes(q) ||
          s.region.toLowerCase().includes(q),
      );
    }
    if (categoryFilter) {
      filtered = filtered.filter((s) => s.category.toLowerCase() === categoryFilter);
    }
    if (aliveOnly) {
      filtered = filtered.filter((s) => s.alive !== 'dead');
    }
    const sliced = filtered.slice(0, limit);

    res.setHeader('X-Cache', cacheState);
    res.setHeader('X-Upstream-Node', 'kuro-liveness-monitor');
    res.json({
      ...snapshot,
      filteredCount: filtered.length,
      servers: sliced,
    });
  };
  app.get('/api/kuro/live-servers', handleLiveServerSearch);
  app.get('/api/kuro/external-search', handleLiveServerSearch);

  // ブラウザ検証成功ノードをサーバー側の生存ランキングへ即時反映
  app.post('/api/kuro/nodes/report-live', (req, res) => {
    const body = (req.body || {}) as {
      url?: string;
      category?: 'invidious' | 'zernio' | 'piped';
      ok?: boolean;
      streamVerified?: boolean;
      latencyMs?: number;
    };
    const url = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      res.status(400).json({ error: 'Invalid node URL' });
      return;
    }
    const category =
      body.category === 'zernio' || body.category === 'piped' ? body.category : 'invidious';
    recordExternalNodeOutcome(
      url,
      category,
      body.ok !== false,
      Boolean(body.streamVerified),
      Math.max(1, Number(body.latencyMs || 180)),
      body.ok !== false ? 200 : 502,
      { note: 'ブラウザ実再生検証によりスコア昇格' },
    );
    res.json({ ok: true, registrySize: externalNodeRegistry.size });
  });

  // 先読みプリフェッチ API: 関連上位動画のメタデータ＋Base64サムネイル＋先頭ストリームチャンクをバックグラウンド先読み
  app.post('/api/kuro/prefetch', async (req, res) => {
    const idsRaw: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = Array.from(
      new Set<string>(idsRaw.map((x) => String(x || '').trim())),
    )
      .filter((id) => /^[a-zA-Z0-9_-]{6,20}$/.test(id))
      .slice(0, 6);

    if (ids.length === 0) {
      res.json({ queued: 0, ids: [] });
      return;
    }

    // Warm video metadata + base64 thumbnail + Server 1 chunk 0 in background without blocking response
    Promise.allSettled(
      ids.map(async (id) => {
        await Promise.all([
          ensureVideoCached(id, false).catch(() => null),
          fetchThumbnailBase64(id, 'maxresdefault').catch(() => null),
          fetchAndCacheChunk(id, '18', 0, companionStreamUrl(id, '18')).catch(() => null),
        ]);
      }),
    ).catch(() => {});

    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-inst-01');
    res.json({ queued: ids.length, ids });
  });

  // 独自 API 11: POST /api/kuro/external-recover/:id (外部 Invidious + Zernio/Piped 高性能ランキング自動復旧)
  app.post('/api/kuro/external-recover/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).json({ error: '不正な動画IDです' });
      return;
    }

    const body = (req.body || {}) as { customInvidiousUrl?: string; customZernioUrl?: string };
    const customInv = String(body.customInvidiousUrl || '').trim().replace(/\/+$/, '');
    const customZernio = String(body.customZernioUrl || '').trim().replace(/\/+$/, '');

    const [pools, snapshot] = await Promise.all([
      discoverDynamicExternalPools(customInv, customZernio),
      buildLiveServersSnapshot(customInv, customZernio),
    ]);

    const rankedInv = getRankedExternalCandidates(
      'invidious',
      [
        ...(customInv ? [customInv] : []),
        ...snapshot.servers.filter((s) => s.category === 'invidious' && s.alive !== 'dead').map((s) => s.url),
        ...pools.invidious.map((p) => p.uri),
      ],
    ).slice(0, 12);

    const rankedRelay = [
      ...(customZernio ? [customZernio] : []),
      ...getRankedExternalCandidates(
        'zernio',
        pools.zernio.filter((z) => z.id === 'zernio-custom' || z.id === 'zernio-api').map((z) => z.url),
      ),
      ...getRankedExternalCandidates(
        'piped',
        [
          ...snapshot.servers.filter((s) => s.category === 'piped' && s.alive !== 'dead').map((s) => s.url),
          ...pools.piped.map((p) => p.url),
        ],
      ),
    ];
    const uniqueRelays = [...new Set(rankedRelay)].slice(0, 12);

    const attempts: ExternalRecoveryAttempt[] = [];
    const raceTasks: Promise<{
      host: string;
      category: 'invidious' | 'zernio' | 'piped';
      adaptiveFormats: AdaptiveFormat[];
      formatStreams: FormatStream[];
      hlsManifestUrl?: string;
    }>[] = [];

    for (const base of rankedInv) {
      raceTasks.push(
        (async () => {
          const t0 = performance.now();
          try {
            const r = await proxiedFetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`, {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              signal: AbortSignal.timeout(4000),
            });
            const ms = Math.round(performance.now() - t0);
            if (!r.ok) {
              recordExternalNodeOutcome(base, 'invidious', false, false, ms, r.status);
              throw new Error(`HTTP ${r.status}`);
            }
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const d = (await r.json()) as any;
            const adaptiveFormats: AdaptiveFormat[] = (d?.adaptiveFormats || [])
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .filter((f: any) => f?.url)
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .map((f: any) => ({
                bitrate: String(f.bitrate || '0'),
                url: String(f.url),
                proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag || ''))}`,
                itag: String(f.itag || ''),
                type: String(f.type || ''),
                container: String(f.container || 'mp4'),
                encoding: String(f.encoding || ''),
                qualityLabel: String(f.qualityLabel || ''),
                resolution: String(f.resolution || f.qualityLabel || ''),
                fps: typeof f.fps === 'number' ? f.fps : undefined,
                audioQuality: f.audioQuality,
                audioChannels: f.audioChannels,
              }));
            const formatStreams: FormatStream[] = (d?.formatStreams || [])
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .filter((f: any) => f?.url)
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .map((f: any) => ({
                url: String(f.url),
                proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(f.itag || ''))}`,
                itag: String(f.itag || ''),
                type: String(f.type || ''),
                quality: String(f.quality || ''),
                container: String(f.container || 'mp4'),
                encoding: String(f.encoding || 'h264'),
                qualityLabel: String(f.qualityLabel || ''),
                resolution: String(f.resolution || f.qualityLabel || ''),
              }));
            const hlsUrl = typeof d?.hlsUrl === 'string' && d.hlsUrl ? d.hlsUrl : undefined;
            if (!adaptiveFormats.length && !formatStreams.length && !hlsUrl) {
              recordExternalNodeOutcome(base, 'invidious', true, false, ms, r.status);
              throw new Error('ストリーム空応答');
            }
            recordExternalNodeOutcome(base, 'invidious', true, true, ms, r.status);
            attempts.push({
              serverName: base.replace(/^https?:\/\//, ''),
              url: base,
              category: 'invidious',
              ok: true,
              latencyMs: ms,
              detail: `${adaptiveFormats.length + formatStreams.length} ストリーム取得成功`,
            });
            return {
              host: base,
              category: 'invidious' as const,
              adaptiveFormats,
              formatStreams,
              hlsManifestUrl: hlsUrl,
            };
          } catch (err) {
            const ms = Math.round(performance.now() - t0);
            recordExternalNodeOutcome(base, 'invidious', false, false, ms, null);
            attempts.push({
              serverName: base.replace(/^https?:\/\//, ''),
              url: base,
              category: 'invidious',
              ok: false,
              latencyMs: ms,
              detail: err instanceof Error ? err.message : '失敗',
            });
            throw err;
          }
        })(),
      );
    }

    for (const base of uniqueRelays) {
      const isZernio = base.includes('zernio') || (Boolean(customZernio) && base === customZernio);
      const cat: 'zernio' | 'piped' = isZernio ? 'zernio' : 'piped';
      raceTasks.push(
        (async () => {
          const t0 = performance.now();
          try {
            let r = await proxiedFetch(`${base}/streams/${encodeURIComponent(videoId)}`, {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
              signal: AbortSignal.timeout(4000),
            });
            if (!r.ok && isZernio) {
              r = await proxiedFetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`, {
                headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
                signal: AbortSignal.timeout(4000),
              });
            }
            const ms = Math.round(performance.now() - t0);
            if (!r.ok) {
              recordExternalNodeOutcome(base, cat, false, false, ms, r.status);
              throw new Error(`HTTP ${r.status}`);
            }
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const d = (await r.json()) as any;
            const vList = Array.isArray(d?.videoStreams) ? d.videoStreams : [];
            const aList = Array.isArray(d?.audioStreams) ? d.audioStreams : [];
            const hlsUrl = typeof d?.hls === 'string' && d.hls ? d.hls : typeof d?.hlsUrl === 'string' && d.hlsUrl ? d.hlsUrl : undefined;

            const formatStreams: FormatStream[] = vList
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .filter((v: any) => !v.videoOnly && v.url)
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .map((v: any) => ({
                url: String(v.url),
                proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(v.itag || v.quality || '22'))}`,
                itag: String(v.itag || v.quality || '22'),
                type: String(v.mimeType || 'video/mp4'),
                quality: String(v.quality || ''),
                container: String(v.format || 'mp4').toLowerCase(),
                encoding: String(v.codec || 'h264'),
                qualityLabel: String(v.quality || ''),
                resolution: String(v.quality || ''),
              }));
            const adaptiveFormats: AdaptiveFormat[] = [
              ...vList
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .filter((v: any) => v.videoOnly && v.url)
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .map((v: any) => ({
                  bitrate: String(v.bitrate || '0'),
                  url: String(v.url),
                  proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(v.itag || `v_${v.quality}`))}`,
                  itag: String(v.itag || `v_${v.quality}`),
                  type: String(v.mimeType || 'video/mp4'),
                  container: String(v.format || 'mp4').toLowerCase(),
                  encoding: String(v.codec || ''),
                  qualityLabel: String(v.quality || ''),
                  resolution: String(v.quality || ''),
                  fps: typeof v.fps === 'number' ? v.fps : undefined,
                })),
              ...aList
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .filter((a: any) => a.url)
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .map((a: any) => ({
                  bitrate: String(a.bitrate || '0'),
                  url: String(a.url),
                  proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(a.itag || `a_${a.bitrate}`))}`,
                  itag: String(a.itag || `a_${a.bitrate}`),
                  type: String(a.mimeType || 'audio/mp4'),
                  container: String(a.format || 'm4a').toLowerCase(),
                  encoding: String(a.codec || 'opus'),
                  qualityLabel: String(a.quality || 'Audio'),
                  resolution: '',
                  audioQuality: String(a.quality || 'AUDIO_QUALITY_MEDIUM'),
                })),
            ];
            if (!adaptiveFormats.length && !formatStreams.length && !hlsUrl) {
              recordExternalNodeOutcome(base, cat, true, false, ms, r.status);
              throw new Error('ストリーム未含');
            }
            recordExternalNodeOutcome(base, cat, true, true, ms, r.status);
            attempts.push({
              serverName: base.replace(/^https?:\/\//, ''),
              url: base,
              category: cat,
              ok: true,
              latencyMs: ms,
              detail: `${adaptiveFormats.length + formatStreams.length} ストリーム取得成功`,
            });
            return {
              host: base,
              category: cat,
              adaptiveFormats,
              formatStreams,
              hlsManifestUrl: hlsUrl,
            };
          } catch (err) {
            const ms = Math.round(performance.now() - t0);
            recordExternalNodeOutcome(base, cat, false, false, ms, null);
            attempts.push({
              serverName: base.replace(/^https?:\/\//, ''),
              url: base,
              category: cat,
              ok: false,
              latencyMs: ms,
              detail: err instanceof Error ? err.message : '失敗',
            });
            throw err;
          }
        })(),
      );
    }

    try {
      const winner = await Promise.any(raceTasks);
      for (const fmt of [...winner.adaptiveFormats, ...winner.formatStreams]) {
        if (fmt.url && fmt.itag) {
          cacheSet(`stream:${videoId}:${fmt.itag}`, { url: fmt.url, type: fmt.type }, 1_800_000, `recover:${winner.host}`);
        }
      }
      const hlsProxyUrl = winner.hlsManifestUrl
        ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(winner.hlsManifestUrl)}`
        : FFMPEG_AVAILABLE
          ? `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`
          : undefined;

      const existing = cacheGet<VideoResponse>(`video:${videoId}`);
      if (existing.hit && existing.data) {
        cacheSet(
          `video:${videoId}`,
          {
            ...existing.data,
            adaptiveFormats: winner.adaptiveFormats.length ? winner.adaptiveFormats : existing.data.adaptiveFormats,
            formatStreams: winner.formatStreams.length ? winner.formatStreams : existing.data.formatStreams,
            hlsManifestUrl: winner.hlsManifestUrl || existing.data.hlsManifestUrl,
            hlsProxyUrl: hlsProxyUrl || existing.data.hlsProxyUrl,
            directStreamAvailable: true,
            streamErrorReason: undefined,
            upstreamSource: `recover-${winner.category}:${winner.host.replace(/^https?:\/\//, '')}`,
          },
          300_000,
          `recover-${winner.category}`,
        );
      }

      const payload: ExternalRecoveryResponse = {
        ok: true,
        videoId,
        recoveredFrom: winner.host.replace(/^https?:\/\//, ''),
        serverCategory: winner.category,
        adaptiveFormats: winner.adaptiveFormats,
        formatStreams: winner.formatStreams,
        hlsManifestUrl: winner.hlsManifestUrl,
        hlsProxyUrl,
        attempts,
        message: `生存中の外部 ${winner.category.toUpperCase()} サーバー (${winner.host.replace(/^https?:\/\//, '')}) から自動復旧しました。`,
      };
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', `recover-${winner.category}`);
      res.json(payload);
    } catch {
      const payload: ExternalRecoveryResponse = {
        ok: false,
        videoId,
        recoveredFrom: null,
        serverCategory: null,
        adaptiveFormats: [],
        formatStreams: [],
        attempts,
        message: '外部 Invidious / Zernio / Piped サーバーから直接ストリームを取得できませんでした。Edu再生 (youtubeeducation.com) を使用できます。',
      };
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', 'recover-none');
      res.json(payload);
    }
  });

  // -------------------------------------------------------------------------
  // 18. Auto-Translation (Gemini + Google Translate Fallback) & WebVTT Captions
  // -------------------------------------------------------------------------
  let geminiClient: GoogleGenAI | null = null;
  function getGeminiClient(): GoogleGenAI | null {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return null;
    if (!geminiClient) {
      geminiClient = new GoogleGenAI({
        apiKey: key,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    }
    return geminiClient;
  }

  function detectSourceLangHint(text: string): string {
    if (/[\u3040-\u30ff]/.test(text)) return 'ja';
    if (/[\uac00-\ud7af]/.test(text)) return 'ko';
    if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
    if (/[\u0400-\u04ff]/.test(text)) return 'ru';
    if (/[\u0600-\u06ff]/.test(text)) return 'ar';
    return 'Autodetect';
  }

  async function translateWithMyMemory(text: string, targetLang: string): Promise<string> {
    const src = detectSourceLangHint(text);
    const dst = targetLang;
    if (src === dst || (src === 'zh-CN' && dst === 'zh-CN')) return text;

    // MyMemory caps q at ~500 chars per call; chunk cleanly by line/sentence when longer
    const chunks: string[] = [];
    let current = '';
    for (const part of text.split(/(\r?\n|[.!?。！？]\s+)/)) {
      if ((current + part).length > 420 && current) {
        chunks.push(current);
        current = part;
      } else {
        current += part;
      }
      if (chunks.length >= 4) break;
    }
    if (current && chunks.length < 4) chunks.push(current.slice(0, 450));

    const translatedParts = await Promise.all(
      chunks.map(async (chunk) => {
        if (!chunk.trim()) return chunk;
        const lp = `${src}|${dst}`;
        const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=${encodeURIComponent(lp)}`;
        const r = await fetch(mmUrl, { signal: AbortSignal.timeout(4500) });
        if (!r.ok) return chunk;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const j = (await r.json()) as any;
        const out = typeof j?.responseData?.translatedText === 'string' ? j.responseData.translatedText : '';
        if (!out || out.includes('MYMEMORY WARNING')) return chunk;
        return out;
      }),
    );

    const merged = translatedParts.join('').trim();
    return merged || text;
  }

  async function translateWithGoogleTranslate(text: string, targetLang: string): Promise<string> {
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
      const r = await proxiedFetch(url, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(3500),
      });
      if (r.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = (await r.json()) as any;
        if (Array.isArray(data?.[0])) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const joined = data[0].map((seg: any) => (typeof seg?.[0] === 'string' ? seg[0] : '')).join('');
          if (joined) return joined;
        }
      }
    } catch {
      // fall through to MyMemory
    }
    return translateWithMyMemory(text, targetLang);
  }

  async function translateStringsServer(
    texts: string[],
    targetLang: string,
  ): Promise<{ translations: string[]; engine: TranslateResponse['engine'] }> {
    if (!texts.length) return { translations: [], engine: 'passthrough' };
    const normalizedLang = targetLang || 'ja';

    const results = [...texts];
    const uncachedIndices: number[] = [];
    const uncachedTexts: string[] = [];

    for (let i = 0; i < texts.length; i++) {
      const t = String(texts[i] || '');
      if (!t.trim()) continue;
      const hash = crypto.createHash('sha1').update(`${normalizedLang}:${t}`).digest('hex').slice(0, 16);
      const cached = cacheGet<string>(`tr:${hash}`);
      if (cached.hit && cached.data) {
        results[i] = cached.data;
      } else {
        uncachedIndices.push(i);
        uncachedTexts.push(t);
      }
    }

    if (uncachedTexts.length === 0) {
      return { translations: results, engine: 'passthrough' };
    }

    const ai = getGeminiClient();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `Translate every string in this JSON array naturally into language code "${normalizedLang}". Preserve proper nouns, numbers, emojis, and formatting. Return ONLY a JSON array of the same length:\n${JSON.stringify(uncachedTexts)}`,
          config: {
            systemInstruction:
              'You are a fast, accurate media subtitle and metadata translator. Return a JSON array with the exact same number of strings in the exact same order.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
        });
        const parsed = JSON.parse((response.text ?? '[]').trim()) as unknown;
        if (Array.isArray(parsed) && parsed.length === uncachedTexts.length) {
          parsed.forEach((tr, idx) => {
            const out = typeof tr === 'string' && tr.trim() ? tr : uncachedTexts[idx];
            results[uncachedIndices[idx]] = out;
            const hash = crypto
              .createHash('sha1')
              .update(`${normalizedLang}:${uncachedTexts[idx]}`)
              .digest('hex')
              .slice(0, 16);
            cacheSet(`tr:${hash}`, out, 3_600_000, 'gemini-4-hydrogen');
          });
          return { translations: results, engine: 'gemini-4-hydrogen' };
        }
      } catch {
        // Fall through to Google Translate endpoint below
      }
    }

    // Fast parallel Google Translate fallback
    await Promise.all(
      uncachedTexts.map(async (orig, idx) => {
        try {
          const translated = await translateWithGoogleTranslate(orig.slice(0, 2800), normalizedLang);
          results[uncachedIndices[idx]] = translated;
          const hash = crypto
            .createHash('sha1')
            .update(`${normalizedLang}:${orig}`)
            .digest('hex')
            .slice(0, 16);
          cacheSet(`tr:${hash}`, translated, 3_600_000, 'google-translate');
        } catch {
          // keep original text on failure
        }
      }),
    );

    return { translations: results, engine: 'google-translate' };
  }

  // 独自 API 12: POST /api/v1/translate (海外動画タイトル・概要・コメント一括自動翻訳)
  app.post('/api/v1/translate', async (req, res) => {
    const body = (req.body || {}) as { texts?: unknown; targetLang?: string };
    const rawTexts = Array.isArray(body.texts) ? body.texts.slice(0, 40).map((t) => String(t ?? '')) : [];
    const targetLang = String(body.targetLang || 'ja').trim() || 'ja';

    if (rawTexts.length === 0) {
      res.json({ translations: [], targetLang, engine: 'passthrough' } satisfies TranslateResponse);
      return;
    }

    const { translations, engine } = await translateStringsServer(rawTexts, targetLang);
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', `kuro-translate-${engine}`);
    res.json({ translations, targetLang, engine } satisfies TranslateResponse);
  });

  // 独自 API 13: GET /api/v1/captions/:id?lang=ja (WebVTT 自動翻訳字幕トラック)
  app.get('/api/v1/captions/:id', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const targetLang = String(req.query.lang || 'ja').trim() || 'ja';
    if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      res.status(400).end();
      return;
    }

    const cacheKey = `vtt:${videoId}:${targetLang}`;
    const cached = cacheGet<string>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.data);
      return;
    }

    try {
      const yt = await getYt();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const info: any = await yt.getInfo(videoId).catch(() => null);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const tracks: any[] = Array.isArray(info?.captions?.caption_tracks)
        ? info.captions.caption_tracks
        : [];

      const exactTrack = tracks.find(
        (t) => String(t.language_code || '').toLowerCase() === targetLang.toLowerCase(),
      );
      const sourceTrack =
        exactTrack ||
        tracks.find((t) => String(t.language_code || '').startsWith('en')) ||
        tracks[0];

      if (!sourceTrack?.base_url) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send('WEBVTT\n\n');
        return;
      }

      const rawBase = String(sourceTrack.base_url);
      const vttUrl = rawBase.includes('fmt=') ? rawBase.replace(/fmt=[^&]+/, 'fmt=vtt') : `${rawBase}&fmt=vtt`;
      const capRes = await proxiedFetch(vttUrl, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0] },
        signal: AbortSignal.timeout(4500),
      });
      if (!capRes.ok) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send('WEBVTT\n\n');
        return;
      }

      let vttText = await capRes.text();
      if (!vttText.startsWith('WEBVTT')) {
        vttText = `WEBVTT\n\n${vttText}`;
      }

      // Translate cue lines if source caption is in a different language
      if (!exactTrack) {
        const blocks = vttText.split(/\r?\n\r?\n/);
        const cueBlocks: { idx: number; timing: string; text: string }[] = [];
        for (let i = 1; i < blocks.length && cueBlocks.length < 40; i++) {
          const lines = blocks[i].split(/\r?\n/).filter(Boolean);
          const timingIdx = lines.findIndex((l) => l.includes('-->'));
          if (timingIdx >= 0 && lines.length > timingIdx + 1) {
            const cueBody = lines
              .slice(timingIdx + 1)
              .join(' ')
              .replace(/<[^>]+>/g, '')
              .trim();
            if (cueBody) {
              cueBlocks.push({ idx: i, timing: lines[timingIdx], text: cueBody });
            }
          }
        }
        if (cueBlocks.length > 0) {
          const { translations } = await translateStringsServer(
            cueBlocks.map((c) => c.text),
            targetLang,
          );
          const rebuilt = ['WEBVTT', ''];
          cueBlocks.forEach((c, idx) => {
            rebuilt.push(c.timing);
            rebuilt.push(translations[idx] || c.text);
            rebuilt.push('');
          });
          vttText = rebuilt.join('\n');
        }
      }

      cacheSet(cacheKey, vttText, 600_000, 'kuro-vtt');
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('X-Cache', 'MISS');
      res.send(vttText);
    } catch {
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.send('WEBVTT\n\n');
    }
  });

  // -------------------------------------------------------------------------
  // 19. Pixiv High-Speed Proxy Engine (All-Ages + R-18 + Image Referer Proxy)
  // -------------------------------------------------------------------------
  function proxyPixivImgUrl(rawUrl?: string): string {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    if (rawUrl.startsWith('/api/pixiv/image-proxy') || rawUrl.startsWith('data:')) return rawUrl;
    const normalized = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    if (!/^https?:\/\//i.test(normalized)) return '';
    return `/api/pixiv/image-proxy?url=${encodeURIComponent(normalized)}`;
  }

  function buildPixivHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      'User-Agent': PRIVACY_USER_AGENTS[0],
      Referer: 'https://www.pixiv.net/',
      Accept: 'application/json',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    };
    if (streamConfig.pixivCookie) {
      h['Cookie'] = streamConfig.pixivCookie.includes('PHPSESSID=')
        ? streamConfig.pixivCookie
        : `PHPSESSID=${streamConfig.pixivCookie}`;
    }
    return h;
  }

  const NON_IMAGE_EXT_RE = /\.(?:mp4|webm|zip|ugoira|swf)(?:[?#]|$)/i;

  function isRenderableImageUrl(u: string): boolean {
    if (!u || !u.startsWith('http')) return false;
    if (NON_IMAGE_EXT_RE.test(u)) return false;
    if (/limit_r18|limit_unknown|common\/images\/limit_/i.test(u)) return false;
    return true;
  }

  const R18_SAFETY_NEGATIVES = '-loli -shota -toddler -underage -child';

  async function resolveBooruSearchTag(query: string): Promise<string> {
    const jpTagMap: Record<string, string> = {
      miku: 'hatsune_miku',
      '初音ミク': 'hatsune_miku',
      'ミク': 'hatsune_miku',
      '東方': 'touhou',
      reimu: 'hakurei_reimu',
      '霊夢': 'hakurei_reimu',
      marisa: 'kirisame_marisa',
      '魔理沙': 'kirisame_marisa',
      'ブルアカ': 'blue_archive',
      'ブルーアーカイブ': 'blue_archive',
      '原神': 'genshin_impact',
      fgo: 'fate/grand_order',
      'フェイト': 'fate/grand_order',
      rem: 'rem_(re:zero)',
      'レム': 'rem_(re:zero)',
      'オリジナル': 'original',
      '風景': 'scenery',
      'イラスト': '1girl',
      '少女': '1girl',
      'お姉さん': 'mature_female',
      '人妻': 'milf',
      '巨乳': 'large_breasts',
      '美少女': '1girl',
      'ホロライブ': 'hololive',
      hololive: 'hololive',
      'にじさんじ': 'nijisanji',
      'ウマ娘': 'umamusume',
      'アズレン': 'azur_lane',
      'アズールレーン': 'azur_lane',
      '艦これ': 'kantai_collection',
      '崩壊スターレイル': 'honkai:_star_rail',
      'スタレ': 'honkai:_star_rail',
      'ゼンゼロ': 'zenless_zone_zero',
      'ニケ': 'goddess_of_victory:_nikke',
      'ぼっち': 'bocchi_the_rock!',
      'フリーレン': 'sousou_no_frieren',
      '推しの子': 'oshi_no_ko',
      'リゼロ': 're:zero_kara_hajimeru_isekai_seikatsu',
      'チェンソーマン': 'chainsaw_man',
      'ワンピース': 'one_piece',
      'ナルト': 'naruto',
      'エヴァ': 'neon_genesis_evangelion',
      'メイドラゴン': 'kobayashi-san_chi_no_maid_dragon',
      '水着': 'swimsuit',
      'メイド': 'maid',
      '制服': 'school_uniform',
      'バニー': 'bunny_girl',
      '狐耳': 'fox_girl',
      '猫耳': 'cat_girl',
      r18: 'rating:explicit',
      'ranking': 'order:rank',
    };
    const trimmed = query.trim();
    if (!trimmed) return '';
    const mapped = jpTagMap[trimmed] || jpTagMap[trimmed.toLowerCase()];
    if (mapped) return mapped;

    if (/[^\x00-\x7f]/.test(trimmed)) {
      const tr = await translateWithGoogleTranslate(trimmed, 'en').catch(() => '');
      const cleanEn = tr
        .toLowerCase()
        .replace(/[^a-z0-9\s_-]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter((w) => w && !['the', 'a', 'an', 'of'].includes(w))
        .slice(0, 2)
        .join('_');
      return cleanEn;
    }
    return trimmed.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_()/~:-]/g, '');
  }

  async function fetchBooruR18Artworks(query: string, page = 1): Promise<PixivIllustItem[]> {
    const tagPart = await resolveBooruSearchTag(query);

    const queryDanbooru = async (tagsStr: string): Promise<PixivIllustItem[]> => {
      try {
        const url = `https://danbooru.donmai.us/posts.json?tags=${encodeURIComponent(tagsStr)}&limit=24&page=${Math.max(1, page)}`;
        const r = await proxiedFetch(url, {
          headers: {
            'User-Agent': 'SushiTubeViewer/1.0 (+https://sushitube.local)',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(5500),
        });
        if (!r.ok) return [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await r.json()) as any[];
        if (!Array.isArray(arr)) return [];
        const list: PixivIllustItem[] = [];
        for (const p of arr) {
          const candPreview = String(p?.preview_file_url || '');
          const candLarge = String(p?.large_file_url || '');
          const candOrig = String(p?.file_url || '');
          const thumbRaw = isRenderableImageUrl(candPreview)
            ? candPreview
            : isRenderableImageUrl(candLarge)
              ? candLarge
              : isRenderableImageUrl(candOrig)
                ? candOrig
                : '';
          const largeRaw = isRenderableImageUrl(candLarge) ? candLarge : isRenderableImageUrl(candOrig) ? candOrig : thumbRaw;
          const origRaw = isRenderableImageUrl(candOrig) ? candOrig : largeRaw;
          if (!thumbRaw || !largeRaw) continue;
          const tags = String(p?.tag_string_general || p?.tag_string || '').split(/\s+/).filter(Boolean).slice(0, 8);
          list.push({
            id: `db_${p.id}`,
            title: decodeHtmlEntitiesDeep(String(p?.tag_string_character || p?.tag_string_copyright || tags[0] || `Artwork #${p.id}`).replace(/_/g, ' ')),
            userId: String(p?.uploader_id || 'danbooru'),
            userName: decodeHtmlEntitiesDeep(String(p?.tag_string_artist || 'Artist').replace(/_/g, ' ')),
            thumbUrl: proxyPixivImgUrl(thumbRaw),
            regularUrl: proxyPixivImgUrl(largeRaw),
            originalUrl: proxyPixivImgUrl(origRaw),
            width: Number(p?.image_width || 800),
            height: Number(p?.image_height || 1000),
            pageCount: 1,
            isR18: true,
            xRestrict: 1,
            tags,
            bookmarkCount: typeof p?.fav_count === 'number' ? p.fav_count : undefined,
            createDate: formatCleanDateLabel(p?.created_at),
            sourceKind: 'danbooru-pixiv',
          });
        }
        return list;
      } catch {
        return [];
      }
    };

    const queryYandere = async (tagsStr: string): Promise<PixivIllustItem[]> => {
      try {
        const url = `https://yande.re/post.json?tags=${encodeURIComponent(tagsStr)}&limit=24&page=${Math.max(1, page)}`;
        const r = await proxiedFetch(url, {
          headers: {
            'User-Agent': PRIVACY_USER_AGENTS[0],
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(5500),
        });
        if (!r.ok) return [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await r.json()) as any[];
        if (!Array.isArray(arr)) return [];
        const list: PixivIllustItem[] = [];
        for (const p of arr) {
          const candPrev = String(p?.preview_url || '');
          const candSample = String(p?.sample_url || p?.jpeg_url || '');
          const candFile = String(p?.file_url || '');
          const thumbRaw = isRenderableImageUrl(candPrev) ? candPrev : isRenderableImageUrl(candSample) ? candSample : '';
          const largeRaw = isRenderableImageUrl(candSample) ? candSample : isRenderableImageUrl(candFile) ? candFile : thumbRaw;
          const origRaw = isRenderableImageUrl(candFile) ? candFile : largeRaw;
          if (!thumbRaw || !largeRaw) continue;
          const tags = String(p?.tags || '').split(/\s+/).filter(Boolean).slice(0, 8);
          if (tags.some((t) => /^(loli|shota|toddler|child)$/i.test(t))) continue;
          list.push({
            id: `yr_${p.id}`,
            title: decodeHtmlEntitiesDeep(String(tags[0] || `Artwork #${p.id}`).replace(/_/g, ' ')),
            userId: String(p?.creator_id || 'yandere'),
            userName: decodeHtmlEntitiesDeep(String(p?.author || 'Artist').replace(/_/g, ' ')),
            thumbUrl: proxyPixivImgUrl(thumbRaw),
            regularUrl: proxyPixivImgUrl(largeRaw),
            originalUrl: proxyPixivImgUrl(origRaw),
            width: Number(p?.width || 800),
            height: Number(p?.height || 1000),
            pageCount: 1,
            isR18: true,
            xRestrict: 1,
            tags,
            bookmarkCount: typeof p?.score === 'number' ? p.score : undefined,
            createDate: p?.created_at ? formatCleanDateLabel(undefined, Number(p.created_at)) : undefined,
            sourceKind: 'yandere-r18',
          });
        }
        return list;
      } catch {
        return [];
      }
    };

    const danQuery = tagPart && tagPart !== 'order:rank' && tagPart !== 'rating:explicit'
      ? `${tagPart} rating:explicit -filetype:mp4 -filetype:zip ${R18_SAFETY_NEGATIVES}`
      : `order:rank rating:explicit -filetype:mp4 -filetype:zip ${R18_SAFETY_NEGATIVES}`;
    const yandereQuery = tagPart && tagPart !== 'order:rank' && tagPart !== 'rating:explicit'
      ? `${tagPart} rating:e ${R18_SAFETY_NEGATIVES}`
      : `order:score rating:e ${R18_SAFETY_NEGATIVES}`;

    const [dbRes, yrRes] = await Promise.all([queryDanbooru(danQuery), queryYandere(yandereQuery)]);
    let merged = [...dbRes, ...yrRes];

    if (merged.length === 0 && tagPart && tagPart !== 'order:rank') {
      const [dbWild, yrFallback] = await Promise.all([
        queryDanbooru(`*${tagPart}* rating:explicit ${R18_SAFETY_NEGATIVES}`),
        queryYandere(`order:score rating:e ${R18_SAFETY_NEGATIVES}`),
      ]);
      merged = [...dbWild, ...yrFallback];
    }
    if (merged.length === 0) {
      const [dbRank, yrRank] = await Promise.all([
        queryDanbooru(`order:rank rating:explicit ${R18_SAFETY_NEGATIVES}`),
        queryYandere(`order:score rating:e ${R18_SAFETY_NEGATIVES}`),
      ]);
      merged = [...dbRank, ...yrRank];
    }

    // Interleave cleanly so diverse proxy-safe R-18 works appear immediately
    const interleaved: PixivIllustItem[] = [];
    const seen = new Set<string>();
    const dbOnly = merged.filter((x) => x.id.startsWith('db_'));
    const yrOnly = merged.filter((x) => x.id.startsWith('yr_'));
    const maxN = Math.max(dbOnly.length, yrOnly.length);
    for (let i = 0; i < maxN; i++) {
      if (dbOnly[i] && !seen.has(dbOnly[i].id)) {
        seen.add(dbOnly[i].id);
        interleaved.push(dbOnly[i]);
      }
      if (yrOnly[i] && !seen.has(yrOnly[i].id)) {
        seen.add(yrOnly[i].id);
        interleaved.push(yrOnly[i]);
      }
    }
    return interleaved.slice(0, 36);
  }

  async function fetchBooruByPixivId(pixivId: string): Promise<PixivIllustDetail | null> {
    try {
      const dbRes = await proxiedFetch(`https://danbooru.donmai.us/posts.json?tags=${encodeURIComponent(`pixiv:${pixivId}`)}&limit=10`, {
        headers: { 'User-Agent': 'SushiTubeViewer/1.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (dbRes.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await dbRes.json()) as any[];
        const valid = (Array.isArray(arr) ? arr : []).filter((p) =>
          isRenderableImageUrl(String(p?.large_file_url || p?.file_url || p?.preview_file_url || '')),
        );
        if (valid.length > 0) {
          const p0 = valid[0];
          const pages: PixivPageItem[] = valid.map((pg, idx) => {
            const thumb = proxyPixivImgUrl(String(pg.preview_file_url || pg.large_file_url || pg.file_url));
            const reg = proxyPixivImgUrl(String(pg.large_file_url || pg.file_url || pg.preview_file_url));
            const orig = proxyPixivImgUrl(String(pg.file_url || pg.large_file_url || pg.preview_file_url));
            return {
              pageIndex: idx,
              thumbUrl: thumb,
              smallUrl: thumb,
              regularUrl: reg,
              originalUrl: orig,
              width: Number(pg.image_width || 800),
              height: Number(pg.image_height || 1000),
            };
          });
          return {
            id: String(pixivId),
            title: decodeHtmlEntitiesDeep(String(p0?.tag_string_character || p0?.tag_string_copyright || `Pixiv #${pixivId}`).replace(/_/g, ' ')),
            description: decodeHtmlEntitiesDeep(String(p0?.tag_string || '')),
            userId: String(p0?.uploader_id || ''),
            userName: decodeHtmlEntitiesDeep(String(p0?.tag_string_artist || 'Artist').replace(/_/g, ' ')),
            thumbUrl: pages[0].thumbUrl,
            regularUrl: pages[0].regularUrl,
            originalUrl: pages[0].originalUrl,
            width: Number(p0?.image_width || 800),
            height: Number(p0?.image_height || 1000),
            pageCount: pages.length,
            isR18: true,
            xRestrict: 1,
            tags: String(p0?.tag_string_general || '').split(/\s+/).filter(Boolean).slice(0, 16),
            bookmarkCount: Number(p0?.fav_count || 0),
            likeCount: Number(p0?.fav_count || 0),
            commentCount: 0,
            createDate: formatCleanDateLabel(p0?.created_at),
            sourceKind: 'danbooru-pixiv',
            pages,
          };
        }
      }
    } catch {
      // ignore fallback miss
    }
    return null;
  }

  app.get('/api/pixiv/image-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    if (/limit_r18|limit_unknown|common\/images\/limit_/i.test(rawUrl) || NON_IMAGE_EXT_RE.test(rawUrl)) {
      res.status(404).end();
      return;
    }
    let parsed: URL;
    try {
      parsed = await assertSafeExternalUrl(rawUrl);
    } catch {
      res.status(400).end();
      return;
    }
    const allowedSuffixes = ['pximg.net', 'donmai.us', 'pixiv.net', 'gelbooru.com', 'yande.re', 'safebooru.org'];
    const hostOk =
      parsed.protocol === 'https:' &&
      !isPrivateOrLocalHostname(parsed.hostname) &&
      allowedSuffixes.some((d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`));
    if (!hostOk) {
      res.status(403).json({ error: '許可されていないPixiv/画像ホストです' });
      return;
    }

    const cacheKey = `pximg:v3:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.data.buf);
      return;
    }

    const refForHost = parsed.hostname.includes('donmai')
      ? 'https://danbooru.donmai.us/'
      : parsed.hostname.includes('yande.re')
        ? 'https://yande.re/'
        : parsed.hostname.includes('gelbooru')
          ? 'https://gelbooru.com/'
          : 'https://www.pixiv.net/';

    for (const ua of [PRIVACY_USER_AGENTS[0], 'SushiTubeViewer/1.0']) {
      try {
        const upstream = await proxiedFetch(parsed.toString(), {
          headers: {
            'User-Agent': ua,
            Referer: refForHost,
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
          signal: AbortSignal.timeout(8000),
        });
        if (!upstream.ok || /limit_r18|limit_unknown/i.test(upstream.url || '')) {
          continue;
        }
        const ct = (upstream.headers.get('content-type') || 'image/jpeg').toLowerCase();
        if (!ct.startsWith('image/')) continue;
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length < 256) continue;
        cacheSet(cacheKey, { buf, ct }, 1_800_000, 'pixiv-img-proxy');
        res.setHeader('Content-Type', ct);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buf);
        return;
      } catch {
        // retry next UA
      }
    }
    res.status(404).end();
  });

  app.get('/api/pixiv/search', async (req, res) => {
    const q = String(req.query.q || 'イラスト').trim() || 'イラスト';
    const modeRaw = String(req.query.mode || 'safe').toLowerCase();
    const mode: PixivAgeMode = modeRaw === 'r18' || modeRaw === 'all' ? modeRaw : 'safe';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const cacheKey = `pixiv:search:v2:${q.toLowerCase()}:${mode}:${page}:${Boolean(streamConfig.pixivCookie)}`;

    const cached = cacheGet<PixivSearchResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const items: PixivIllustItem[] = [];

      if (mode !== 'r18' || streamConfig.pixivCookie) {
        const pixMode = mode === 'r18' && streamConfig.pixivCookie ? 'r18' : mode === 'safe' ? 'safe' : 'all';
        const url = `https://www.pixiv.net/ajax/search/artworks/${encodeURIComponent(q)}?word=${encodeURIComponent(q)}&order=date_d&mode=${pixMode}&p=${page}&s_mode=s_tag&type=all&lang=ja`;
        const r = await proxiedFetch(url, { headers: buildPixivHeaders(), signal: AbortSignal.timeout(6500) }).catch(() => null);
        if (r?.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const json = (await r.json()) as any;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const dataList: any[] = json?.body?.illustManga?.data || [];
          for (const it of dataList) {
            if (!it?.id || it?.isAdContainer) continue;
            const rawUrl = String(it.url || '');
            if (/limit_r18|limit_unknown|common\/images\/limit_/i.test(rawUrl)) continue;
            const proxiedThumb = proxyPixivImgUrl(rawUrl);
            if (!proxiedThumb) continue;
            items.push({
              id: String(it.id),
              title: decodeHtmlEntitiesDeep(String(it.title || '無題')),
              userId: String(it.userId || ''),
              userName: decodeHtmlEntitiesDeep(String(it.userName || 'Creator')),
              profileImageUrl: it.profileImageUrl ? proxyPixivImgUrl(String(it.profileImageUrl)) : undefined,
              thumbUrl: proxiedThumb,
              regularUrl: proxiedThumb,
              width: Number(it.width || 600),
              height: Number(it.height || 600),
              pageCount: Number(it.pageCount || 1),
              isR18: Number(it.xRestrict || 0) > 0,
              xRestrict: Number(it.xRestrict || 0),
              tags: Array.isArray(it.tags) ? it.tags.map((t: unknown) => decodeHtmlEntitiesDeep(String(t))) : [],
              bookmarkCount: typeof it.bookmarkCount === 'number' ? it.bookmarkCount : undefined,
              sourceKind: 'pixiv',
            });
          }
        }
      }

      if ((mode === 'r18' && items.length === 0) || (mode === 'all' && !items.some((i) => i.isR18))) {
        const r18Items = await fetchBooruR18Artworks(q, page).catch(() => []);
        if (mode === 'r18') {
          items.splice(0, items.length, ...r18Items);
        } else {
          items.push(...r18Items.slice(0, 14));
        }
      }

      const payload: PixivSearchResponse = {
        ok: true,
        query: q,
        mode,
        page,
        authenticated: Boolean(streamConfig.pixivCookie),
        sourceNote: streamConfig.pixivCookie
          ? 'Pixiv公式プロキシ + 高互換マルチソース'
          : 'サーバー画像プロキシ経由 (R-18はDanbooru+yande.reマルチプロキシ自動取得)',
        items,
      };
      if (items.length > 0) {
        cacheSet(cacheKey, payload, 120_000, 'pixiv-search');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Pixiv検索に失敗しました' });
    }
  });

  app.get('/api/pixiv/ranking', async (req, res) => {
    const modeRaw = String(req.query.mode || 'safe').toLowerCase();
    const mode: PixivAgeMode = modeRaw === 'r18' || modeRaw === 'all' ? modeRaw : 'safe';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const cacheKey = `pixiv:ranking:v2:${mode}:${page}:${Boolean(streamConfig.pixivCookie)}`;

    const cached = cacheGet<PixivSearchResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const items: PixivIllustItem[] = [];
      if (mode !== 'r18' || streamConfig.pixivCookie) {
        const pixRankMode = mode === 'r18' && streamConfig.pixivCookie ? 'daily_r18' : 'daily';
        const r = await proxiedFetch(`https://www.pixiv.net/ranking.php?mode=${pixRankMode}&format=json&p=${page}`, {
          headers: buildPixivHeaders(),
          signal: AbortSignal.timeout(6500),
        }).catch(() => null);
        if (r?.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const json = (await r.json()) as any;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          for (const c of (Array.isArray(json?.contents) ? json.contents : []) as any[]) {
            if (!c?.illust_id) continue;
            const rawUrl = String(c.url || '');
            if (/limit_r18|limit_unknown|common\/images\/limit_/i.test(rawUrl)) continue;
            const proxiedThumb = proxyPixivImgUrl(rawUrl);
            if (!proxiedThumb) continue;
            const xr = pixRankMode.includes('r18') ? 1 : Number(c.illust_content_type?.sexual || 0);
            items.push({
              id: String(c.illust_id),
              title: decodeHtmlEntitiesDeep(String(c.title || '無題')),
              userId: String(c.user_id || ''),
              userName: decodeHtmlEntitiesDeep(String(c.user_name || 'Creator')),
              profileImageUrl: c.profile_img ? proxyPixivImgUrl(String(c.profile_img)) : undefined,
              thumbUrl: proxiedThumb,
              regularUrl: proxiedThumb,
              width: Number(c.width || 600),
              height: Number(c.height || 600),
              pageCount: Number(c.illust_page_count || 1),
              isR18: xr > 0,
              xRestrict: xr,
              tags: Array.isArray(c.tags) ? c.tags.map((t: unknown) => decodeHtmlEntitiesDeep(String(t))) : [],
              bookmarkCount: typeof c.rating_count === 'number' ? c.rating_count : undefined,
              sourceKind: 'pixiv',
            });
          }
        }
      }

      if ((mode === 'r18' && items.length === 0) || (mode === 'all' && !items.some((i) => i.isR18))) {
        const r18Items = await fetchBooruR18Artworks('order:rank', page).catch(() => []);
        if (mode === 'r18') {
          items.splice(0, items.length, ...r18Items);
        } else {
          items.push(...r18Items.slice(0, 14));
        }
      }

      const payload: PixivSearchResponse = {
        ok: true,
        query: 'ranking',
        mode,
        page,
        authenticated: Boolean(streamConfig.pixivCookie),
        sourceNote: streamConfig.pixivCookie
          ? 'Pixiv公式プロキシ + R-18直結中'
          : 'サーバー画像プロキシ経由 (R-18はDanbooru+yande.reマルチプロキシで確実表示)',
        items,
      };
      if (items.length > 0) {
        cacheSet(cacheKey, payload, 180_000, 'pixiv-ranking');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Pixivランキング取得に失敗しました' });
    }
  });

  app.get('/api/pixiv/illust/:id', async (req, res) => {
    const rawId = String(req.params.id || '').trim();
    if (!rawId) {
      res.status(400).json({ error: 'Invalid illust ID' });
      return;
    }

    const cacheKey = `pixiv:illust:v4:${rawId}`;
    const cached = cacheGet<{ ok: boolean; illust: PixivIllustDetail }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      if (rawId.startsWith('yr_')) {
        const postId = rawId.slice(3).replace(/\D/g, '');
        const r = await proxiedFetch(`https://yande.re/post.json?tags=id:${encodeURIComponent(postId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) {
          res.status(r.status).json({ error: '作品詳細を取得できませんでした' });
          return;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await r.json()) as any[];
        const p = Array.isArray(arr) ? arr[0] : null;
        if (!p) {
          res.status(404).json({ error: '作品が見つかりませんでした' });
          return;
        }
        const candPrev = String(p?.preview_url || '');
        const candSample = String(p?.sample_url || p?.jpeg_url || '');
        const candFile = String(p?.file_url || '');
        const regRaw = isRenderableImageUrl(candSample) ? candSample : isRenderableImageUrl(candFile) ? candFile : candPrev;
        const origRaw = isRenderableImageUrl(candFile) ? candFile : regRaw;
        const thumbRaw = isRenderableImageUrl(candPrev) ? candPrev : regRaw;
        const thumbProxied = proxyPixivImgUrl(thumbRaw);
        const regProxied = proxyPixivImgUrl(regRaw);
        const origProxied = proxyPixivImgUrl(origRaw);
        const tags = String(p?.tags || '').split(/\s+/).filter(Boolean).slice(0, 16);
        const detail: PixivIllustDetail = {
          id: rawId,
          title: decodeHtmlEntitiesDeep(String(tags[0] || `Artwork #${postId}`).replace(/_/g, ' ')),
          description: decodeHtmlEntitiesDeep(String(p?.tags || '')),
          userId: String(p?.creator_id || 'yandere'),
          userName: decodeHtmlEntitiesDeep(String(p?.author || 'Artist').replace(/_/g, ' ')),
          thumbUrl: thumbProxied,
          regularUrl: regProxied,
          originalUrl: origProxied,
          width: Number(p?.width || 800),
          height: Number(p?.height || 1000),
          pageCount: 1,
          isR18: p?.rating === 'e' || p?.rating === 'q',
          xRestrict: p?.rating === 'e' || p?.rating === 'q' ? 1 : 0,
          tags,
          bookmarkCount: Number(p?.score || 0),
          likeCount: Number(p?.score || 0),
          commentCount: 0,
          createDate: p?.created_at ? formatCleanDateLabel(undefined, Number(p.created_at)) : undefined,
          sourceKind: 'yandere-r18',
          pages: [{
            pageIndex: 0,
            thumbUrl: thumbProxied,
            smallUrl: thumbProxied,
            regularUrl: regProxied,
            originalUrl: origProxied,
            width: Number(p?.width || 800),
            height: Number(p?.height || 1000),
          }],
        };
        const outPayload = { ok: true, illust: detail };
        cacheSet(cacheKey, outPayload, 600_000, 'yandere-detail');
        res.json(outPayload);
        return;
      }

      if (rawId.startsWith('db_')) {
        const postId = rawId.slice(3).replace(/\D/g, '');
        const r = await proxiedFetch(`https://danbooru.donmai.us/posts/${encodeURIComponent(postId)}.json`, {
          headers: { 'User-Agent': 'SushiTubeViewer/1.0' },
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) {
          res.status(r.status).json({ error: '作品詳細を取得できませんでした' });
          return;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const p = (await r.json()) as any;
        const candPreview = String(p?.preview_file_url || '');
        const candLarge = String(p?.large_file_url || '');
        const candOrig = String(p?.file_url || '');
        const regRaw = isRenderableImageUrl(candLarge) ? candLarge : isRenderableImageUrl(candOrig) ? candOrig : candPreview;
        const origRaw = isRenderableImageUrl(candOrig) ? candOrig : regRaw;
        const thumbRaw = isRenderableImageUrl(candPreview) ? candPreview : regRaw;
        const thumbProxied = proxyPixivImgUrl(thumbRaw);
        const regProxied = proxyPixivImgUrl(regRaw);
        const origProxied = proxyPixivImgUrl(origRaw);
        const detail: PixivIllustDetail = {
          id: rawId,
          title: decodeHtmlEntitiesDeep(String(p?.tag_string_character || p?.tag_string_copyright || `Artwork #${postId}`).replace(/_/g, ' ')),
          description: decodeHtmlEntitiesDeep(String(p?.tag_string || '')),
          userId: String(p?.uploader_id || ''),
          userName: decodeHtmlEntitiesDeep(String(p?.tag_string_artist || 'Artist').replace(/_/g, ' ')),
          thumbUrl: thumbProxied,
          regularUrl: regProxied,
          originalUrl: origProxied,
          width: Number(p?.image_width || 800),
          height: Number(p?.image_height || 1000),
          pageCount: 1,
          isR18: p?.rating === 'e' || p?.rating === 'q',
          xRestrict: p?.rating === 'e' || p?.rating === 'q' ? 1 : 0,
          tags: String(p?.tag_string_general || '').split(/\s+/).filter(Boolean).slice(0, 16),
          bookmarkCount: Number(p?.fav_count || 0),
          likeCount: Number(p?.fav_count || 0),
          commentCount: 0,
          createDate: formatCleanDateLabel(p?.created_at),
          sourceKind: 'danbooru-pixiv',
          pages: [{
            pageIndex: 0,
            thumbUrl: thumbProxied,
            smallUrl: thumbProxied,
            regularUrl: regProxied,
            originalUrl: origProxied,
            width: Number(p?.image_width || 800),
            height: Number(p?.image_height || 1000),
          }],
        };
        const outPayload = { ok: true, illust: detail };
        cacheSet(cacheKey, outPayload, 600_000, 'danbooru-detail');
        res.json(outPayload);
        return;
      }

      const numericId = rawId.replace(/\D/g, '');
      const [detailRes, pagesRes] = await Promise.all([
        proxiedFetch(`https://www.pixiv.net/ajax/illust/${encodeURIComponent(numericId)}?lang=ja`, {
          headers: buildPixivHeaders(),
          signal: AbortSignal.timeout(6000),
        }),
        proxiedFetch(`https://www.pixiv.net/ajax/illust/${encodeURIComponent(numericId)}/pages?lang=ja`, {
          headers: buildPixivHeaders(),
          signal: AbortSignal.timeout(6000),
        }).catch(() => null),
      ]);

      if (!detailRes.ok) {
        const booruFallback = await fetchBooruByPixivId(numericId);
        if (booruFallback) {
          const outPayload = { ok: true, illust: booruFallback };
          cacheSet(cacheKey, outPayload, 600_000, 'booru-pixiv-fallback');
          res.json(outPayload);
          return;
        }
        res.status(detailRes.status).json({ error: 'Pixiv作品詳細の取得に失敗しました' });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dJson = (await detailRes.json()) as any;
      const b = dJson?.body;
      if (!b) {
        res.status(404).json({ error: '作品が見つかりません' });
        return;
      }

      const mainUrlsBlob = JSON.stringify(b?.urls || {});
      const isRestrictedPlaceholder =
        (Number(b.xRestrict || 0) > 0 && !streamConfig.pixivCookie) ||
        /limit_r18|limit_unknown|common\/images\/limit_/i.test(mainUrlsBlob);
      if (isRestrictedPlaceholder) {
        const booruFallback = await fetchBooruByPixivId(numericId);
        if (booruFallback) {
          const outPayload = { ok: true, illust: booruFallback };
          cacheSet(cacheKey, outPayload, 600_000, 'booru-pixiv-r18-fallback');
          res.json(outPayload);
          return;
        }
      }

      const pages: PixivPageItem[] = [];
      if (pagesRes && pagesRes.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pJson = (await pagesRes.json().catch(() => null)) as any;
        if (Array.isArray(pJson?.body)) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          pJson.body.forEach((pg: any, idx: number) => {
            const rawThumb = String(pg?.urls?.thumb_mini || pg?.urls?.small || b?.urls?.small || '');
            const rawSmall = String(pg?.urls?.small || pg?.urls?.thumb_mini || rawThumb);
            const rawReg = String(pg?.urls?.regular || pg?.urls?.original || rawSmall);
            const rawOrig = String(pg?.urls?.original || rawReg);
            if (!isRenderableImageUrl(rawReg)) return;
            pages.push({
              pageIndex: idx,
              thumbUrl: proxyPixivImgUrl(rawThumb),
              smallUrl: proxyPixivImgUrl(rawSmall),
              regularUrl: proxyPixivImgUrl(rawReg),
              originalUrl: proxyPixivImgUrl(rawOrig),
              width: Number(pg?.width || b.width || 800),
              height: Number(pg?.height || b.height || 800),
            });
          });
        }
      }
      if (pages.length === 0 && b?.urls) {
        const rawThumb = String(b.urls.thumb || b.urls.small || b.urls.regular || '');
        const rawSmall = String(b.urls.small || b.urls.thumb || '');
        const rawReg = String(b.urls.regular || b.urls.original || '');
        const rawOrig = String(b.urls.original || rawReg);
        if (isRenderableImageUrl(rawReg || rawThumb)) {
          pages.push({
            pageIndex: 0,
            thumbUrl: proxyPixivImgUrl(rawThumb),
            smallUrl: proxyPixivImgUrl(rawSmall),
            regularUrl: proxyPixivImgUrl(rawReg || rawThumb),
            originalUrl: proxyPixivImgUrl(rawOrig || rawThumb),
            width: Number(b.width || 800),
            height: Number(b.height || 800),
          });
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawTags: string[] = Array.isArray(b?.tags?.tags) ? b.tags.tags.map((t: any) => decodeHtmlEntitiesDeep(String(t?.tag || ''))) : [];
      const plainDesc = decodeHtmlEntitiesDeep(
        String(b.description || '')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<[^>]+>/g, ''),
      );

      const detail: PixivIllustDetail = {
        id: String(b.id || numericId),
        title: decodeHtmlEntitiesDeep(String(b.title || b.illustTitle || '無題')),
        description: plainDesc,
        userId: String(b.userId || ''),
        userName: decodeHtmlEntitiesDeep(String(b.userName || 'Creator')),
        thumbUrl: proxyPixivImgUrl(String(b?.urls?.small || b?.urls?.thumb || '')),
        regularUrl: proxyPixivImgUrl(String(b?.urls?.regular || b?.urls?.original || '')),
        originalUrl: proxyPixivImgUrl(String(b?.urls?.original || b?.urls?.regular || '')),
        width: Number(b.width || 800),
        height: Number(b.height || 800),
        pageCount: Number(b.pageCount || pages.length || 1),
        isR18: Number(b.xRestrict || 0) > 0,
        xRestrict: Number(b.xRestrict || 0),
        tags: rawTags.filter(Boolean),
        bookmarkCount: typeof b.bookmarkCount === 'number' ? b.bookmarkCount : undefined,
        likeCount: Number(b.likeCount || b.bookmarkCount || 0),
        commentCount: Number(b.commentCount || 0),
        viewCount: typeof b.viewCount === 'number' ? b.viewCount : undefined,
        createDate: b.createDate ? formatCleanDateLabel(String(b.createDate)) : undefined,
        sourceKind: 'pixiv',
        pages,
      };

      const outPayload = { ok: true, illust: detail };
      cacheSet(cacheKey, outPayload, 600_000, 'pixiv-detail');
      res.setHeader('X-Cache', 'MISS');
      res.json(outPayload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Pixiv作品詳細エラー' });
    }
  });

  // -------------------------------------------------------------------------
  // 20. Niconico Video Engine + 3 Dedicated Stream Servers (:3016-3018)
  // -------------------------------------------------------------------------
  interface NiconicoHlsSession {
    cookieHeader: string;
    expiresAt: number;
    createdAt: number;
  }
  const nicoHlsSessions = new Map<string, NiconicoHlsSession>();

  function proxyNicoThumbUrl(rawUrl?: string): string {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    if (rawUrl.startsWith('/api/niconico/thumbnail-proxy') || rawUrl.startsWith('data:')) return rawUrl;
    const normalized = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    if (!/^https?:\/\//i.test(normalized)) return '';
    return `/api/niconico/thumbnail-proxy?url=${encodeURIComponent(normalized)}`;
  }

  function mapNicoSnapshotItem(raw: Record<string, unknown>): NiconicoVideoItem {
    const cid = String(raw.contentId || '');
    const tagsStr = String(raw.tags || '');
    return {
      contentId: cid,
      title: decodeHtmlEntitiesDeep(String(raw.title || '無題')),
      description: decodeHtmlEntitiesDeep(String(raw.description || '').replace(/<[^>]+>/g, '')),
      viewCount: Number(raw.viewCounter || 0),
      commentCount: Number(raw.commentCounter || 0),
      mylistCount: Number(raw.mylistCounter || 0),
      lengthSeconds: Number(raw.lengthSeconds || 0),
      thumbnailUrl: proxyNicoThumbUrl(String(raw.thumbnailUrl || '')),
      startTime: formatCleanDateLabel(String(raw.startTime || '')),
      tags: tagsStr.split(/\s+/).filter(Boolean).slice(0, 12),
      userId: raw.userId ? String(raw.userId) : undefined,
      userName: raw.userId ? `user/${raw.userId}` : 'ニコニコ投稿者',
    };
  }

  async function searchNiconicoSnapshot(q: string, sortParam: string, limit = 24): Promise<NiconicoVideoItem[]> {
    const sortMap: Record<string, string> = {
      popular: '-viewCounter',
      recent: '-startTime',
      comment: '-commentCounter',
      mylist: '-mylistCounter',
    };
    const sort = sortMap[sortParam] || '-viewCounter';
    const fields = 'contentId,title,description,viewCounter,commentCounter,mylistCounter,lengthSeconds,thumbnailUrl,startTime,tags,userId';
    const targetUrl =
      `https://snapshot.search.nicovideo.jp/api/v2/snapshot/video/contents/search` +
      `?q=${encodeURIComponent(q)}&targets=title,tags&_sort=${encodeURIComponent(sort)}&_limit=${limit}&fields=${fields}&_context=kurostream`;
    const r = await proxiedFetch(targetUrl, {
      headers: { 'User-Agent': 'KuroStreamViewer/1.0' },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const json = (await r.json()) as any;
    const rows = Array.isArray(json?.data) ? json.data : [];
    return rows.map((row: Record<string, unknown>) => mapNicoSnapshotItem(row)).filter((x: NiconicoVideoItem) => x.contentId);
  }

  async function fetchNiconicoComments(
    serverUrl: string,
    params: unknown,
    threadKey: string,
  ): Promise<NiconicoCommentItem[]> {
    if (!serverUrl || !params || !threadKey) return [];
    try {
      const r = await proxiedFetch(`${serverUrl.replace(/\/+$/, '')}/v1/threads`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': PRIVACY_USER_AGENTS[0],
          'X-Frontend-Id': '6',
          'X-Frontend-Version': '0',
        },
        body: JSON.stringify({ params, threadKey, additionals: {} }),
        signal: AbortSignal.timeout(4500),
      });
      if (!r.ok) return [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const j = (await r.json()) as any;
      const threads = Array.isArray(j?.data?.threads) ? j.data.threads : [];
      const out: NiconicoCommentItem[] = [];
      for (const th of threads) {
        if (!Array.isArray(th?.comments)) continue;
        for (const cm of th.comments) {
          if (!cm?.body) continue;
          const cmds: string[] = Array.isArray(cm.commands) ? cm.commands.map(String) : [];
          out.push({
            id: String(cm.id || `${th.id}_${out.length}`),
            no: Number(cm.no || out.length + 1),
            vposMs: Number(cm.vposMs || 0),
            body: decodeHtmlEntitiesDeep(String(cm.body)),
            commands: cmds,
            postedAt: formatCleanDateLabel(cm.postedAt),
            isPremium: Boolean(cm.isPremium),
            fork: th.fork ? String(th.fork) : undefined,
          });
        }
      }
      return out.sort((a, b) => a.vposMs - b.vposMs).slice(0, 600);
    } catch {
      return [];
    }
  }

  async function resolveNiconicoWatch(videoId: string, serverNumber: 1 | 2 | 3 = 3, forceRefresh = false): Promise<NiconicoWatchResponse & { _rawHlsUrl?: string; _sid?: string }> {
    const cacheKey = `nico:watch:v2:${videoId}:${serverNumber}`;
    if (!forceRefresh) {
      const cached = cacheGet<NiconicoWatchResponse & { _rawHlsUrl?: string; _sid?: string }>(cacheKey);
      if (cached.hit && !cached.stale && cached.data) {
        const sess = cached.data._sid ? nicoHlsSessions.get(cached.data._sid) : undefined;
        if (sess && sess.expiresAt > Date.now() + 15_000) {
          return cached.data;
        }
      }
    }
    const watchRes = await proxiedFetch(`https://www.nicovideo.jp/watch/${encodeURIComponent(videoId)}`, {
      headers: {
        'User-Agent': PRIVACY_USER_AGENTS[0],
        'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!watchRes.ok) {
      throw new Error(`ニコニコ動画ページの取得に失敗しました (HTTP ${watchRes.status})`);
    }
    const setCookies1 = (watchRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
    const html = await watchRes.text();
    const metaMatch = html.match(/<meta[^>]+name="server-response"[^>]+content="([^"]+)"/i);
    if (!metaMatch) {
      throw new Error('ニコニコ動画データの解析に失敗しました (server-response未検出)');
    }
    const decodedJson = decodeHtmlEntitiesDeep(metaMatch[1]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = JSON.parse(decodedJson) as any;
    const data = parsed?.data?.response?.['$watchV4']?.data || parsed?.data?.response;
    const videoObj = data?.video;
    const mediaRoot = data?.media;
    const domand = mediaRoot?.contents || mediaRoot?.domand || mediaRoot;
    const accessRightKey = String(mediaRoot?.accessRightKey || mediaRoot?.domand?.accessRightKey || '');
    if (!videoObj || !domand || (!Array.isArray(domand.videos) && !Array.isArray(domand.audios))) {
      throw new Error('この動画の Domand ストリーム情報が取得できません');
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const availVideos: any[] = (Array.isArray(domand.videos) ? domand.videos : []).filter((v: any) => v?.isAvailable !== false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const availAudios: any[] = (Array.isArray(domand.audios) ? domand.audios : []).filter((a: any) => a?.isAvailable !== false);

    const orderedVideos = [...availVideos].sort((a, b) => (Number(a.bitRate || a.qualityLevel || 0)) - (Number(b.bitRate || b.qualityLevel || 0)));
    let pickedVideos = availVideos;
    if (serverNumber === 1 && orderedVideos.length > 0) {
      pickedVideos = [orderedVideos[0]];
    } else if (serverNumber === 2 && orderedVideos.length > 0) {
      pickedVideos = [orderedVideos[Math.floor(orderedVideos.length / 2)]];
    } else if (serverNumber === 3 && orderedVideos.length > 0) {
      pickedVideos = [...orderedVideos].reverse();
    }

    const bestAudio = [...availAudios].sort((a, b) => Number(b.bitRate || 0) - Number(a.bitRate || 0))[0] || availAudios[0];
    const outputs: [string, string][] = bestAudio
      ? pickedVideos.map((v) => [String(v.id), String(bestAudio.id)])
      : [];

    let cookieHeader = setCookies1.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
    const trackId = String(
      data?.client?.watchTrackId ||
        `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    );
    let contentUrl = '';
    let expireTimeMs = Date.now() + 1200_000;

    if (accessRightKey && outputs.length > 0) {
      const hlsRes = await proxiedFetch(
        `https://nvapi.nicovideo.jp/v1/watch/${encodeURIComponent(videoId)}/access-rights/hls?actionTrackId=${encodeURIComponent(trackId)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': PRIVACY_USER_AGENTS[0],
            'X-Request-With': 'https://www.nicovideo.jp',
            'X-Frontend-Id': '6',
            'X-Frontend-Version': '0',
            'X-Access-Right-Key': accessRightKey,
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
          },
          body: JSON.stringify({ outputs }),
          signal: AbortSignal.timeout(6000),
        },
      );
      if (hlsRes.ok) {
        const setCookies2 = (hlsRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
        cookieHeader = [...setCookies1, ...setCookies2].map((c) => c.split(';')[0]).filter(Boolean).join('; ');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const hlsJson = (await hlsRes.json()) as any;
        contentUrl = String(hlsJson?.data?.contentUrl || '');
        if (hlsJson?.data?.expireTime) {
          const parsedExp = Date.parse(String(hlsJson.data.expireTime));
          if (Number.isFinite(parsedExp) && parsedExp > Date.now()) {
            expireTimeMs = parsedExp;
          }
        }
      }
    }

    const sid = crypto.createHash('sha1').update(`${videoId}:${serverNumber}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 14);
    nicoHlsSessions.set(sid, {
      cookieHeader,
      expiresAt: expireTimeMs,
      createdAt: Date.now(),
    });
    if (nicoHlsSessions.size > 200) {
      const oldest = nicoHlsSessions.keys().next().value;
      if (oldest) nicoHlsSessions.delete(oldest);
    }

    const instPort = 3015 + serverNumber;
    renewNodeLease(instPort, expireTimeMs, NICONICO_ORIGIN_INSTANCES[serverNumber - 1].expiryReason);

    const tagArr = Array.isArray(data?.tags?.items)
      ? data.tags.items
      : Array.isArray(data?.tag?.items)
        ? data.tag.items
        : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawTags: string[] = tagArr.map((t: any) => decodeHtmlEntitiesDeep(String(t?.name || '')));

    const comments = data?.comment?.nvComment
      ? await fetchNiconicoComments(
          String(data.comment.nvComment.server || ''),
          data.comment.nvComment.params,
          String(data.comment.nvComment.threadKey || ''),
        )
      : [];

    const hlsProxyUrl = contentUrl
      ? `/api/niconico/hls-proxy?sid=${encodeURIComponent(sid)}&url=${encodeURIComponent(contentUrl)}`
      : null;

    const qualityForServer = (num: number): string => {
      if (orderedVideos.length === 0) return num === 1 ? '360p 高速' : num === 2 ? '720p 安定' : '1080p 高画質';
      const target =
        num === 1
          ? orderedVideos[0]
          : num === 2
            ? orderedVideos[Math.floor(orderedVideos.length / 2)]
            : orderedVideos[orderedVideos.length - 1];
      return target?.height ? `${target.height}p` : String(target?.label || 'AUTO');
    };

    const servers: NiconicoServerOption[] = NICONICO_ORIGIN_INSTANCES.map((srv) => {
      const ttl = getNodeTtlFields(srv.port);
      const sNum = srv.serverNumber as 1 | 2 | 3;
      return {
        serverNumber: sNum,
        id: srv.id,
        name: srv.name,
        tier: srv.tier,
        tierLabel: srv.tierLabel,
        port: srv.port,
        streamUrl:
          sNum === serverNumber && hlsProxyUrl
            ? hlsProxyUrl
            : `/api/niconico/server/${sNum}/stream/${encodeURIComponent(videoId)}`,
        qualityLabel: qualityForServer(sNum),
        expiresAt: ttl.expiresAt,
        remainingSeconds: ttl.remainingSeconds,
      };
    });

    const ownerName = decodeHtmlEntitiesDeep(
      String(data?.owner?.nickname || data?.channel?.name || data?.baseVideo?.owner?.name || 'ニコニコ投稿者'),
    );
    const ownerIcon = data?.owner?.iconUrl || data?.channel?.thumbnail?.url || '';
    const contentId = String(videoObj.id || videoId);
    const rawThumb = String(
      videoObj?.thumbnail?.player ||
        videoObj?.thumbnail?.largeUrl ||
        videoObj?.thumbnail?.large ||
        videoObj?.thumbnail?.middle ||
        videoObj?.thumbnail?.url ||
        videoObj?.thumbnail?.normal ||
        '',
    );

    const videoItem: NiconicoVideoItem = {
      contentId,
      title: decodeHtmlEntitiesDeep(String(videoObj.title || '無題')),
      description: decodeHtmlEntitiesDeep(String(videoObj.description || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')),
      viewCount: Number(videoObj?.count?.view || 0),
      commentCount: Number(videoObj?.count?.comment || 0),
      mylistCount: Number(videoObj?.count?.mylist || 0),
      likeCount: Number(videoObj?.count?.like || 0),
      lengthSeconds: Number(videoObj.duration || 0),
      startTime: formatCleanDateLabel(String(videoObj.registeredAt || '')),
      thumbnailUrl: proxyNicoThumbUrl(rawThumb),
      tags: rawTags.filter(Boolean),
      userName: ownerName,
      userIconUrl: ownerIcon ? proxyNicoThumbUrl(String(ownerIcon)) : undefined,
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const availableQualities = orderedVideos.map((v: any) => ({
      id: String(v.id || ''),
      label: String(v.label || `${v.height || 720}p`),
      width: Number(v.width || 1280),
      height: Number(v.height || 720),
      bitRate: Number(v.bitRate || 0),
    }));

    const payload: NiconicoWatchResponse & { _rawHlsUrl?: string; _sid?: string } = {
      ok: true,
      video: videoItem,
      hlsProxyUrl,
      availableQualities,
      servers,
      comments,
      expiresAt: expireTimeMs,
      remainingSeconds: Math.max(0, Math.floor((expireTimeMs - Date.now()) / 1000)),
      playable: Boolean(hlsProxyUrl),
      note: hlsProxyUrl ? undefined : 'この動画のDomand HLSプレイリストを取得できませんでした',
      _rawHlsUrl: contentUrl || undefined,
      _sid: sid,
    };
    if (hlsProxyUrl) {
      cacheSet(cacheKey, payload, 90_000, `nico-srv-${serverNumber}`);
    }
    return payload;
  }

  app.get('/api/niconico/thumbnail-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      res.status(400).end();
      return;
    }
    const allowedSuffixes = ['nimg.jp', 'nicovideo.jp'];
    const hostOk =
      parsed.protocol === 'https:' &&
      !isPrivateOrLocalHostname(parsed.hostname) &&
      allowedSuffixes.some((d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`));
    if (!hostOk) {
      res.status(403).json({ error: '許可されていないニコニコ画像ホストです' });
      return;
    }

    const cacheKey = `nicoimg:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(cached.data.buf);
      return;
    }
    try {
      const upstream = await proxiedFetch(rawUrl, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://www.nicovideo.jp/' },
        signal: AbortSignal.timeout(5000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = upstream.headers.get('content-type') || 'image/jpeg';
      const buf = Buffer.from(await upstream.arrayBuffer());
      cacheSet(cacheKey, { buf, ct }, 1_800_000, 'nico-thumb');
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  app.get('/api/niconico/search', async (req, res) => {
    const q = String(req.query.q || 'VOCALOID').trim() || 'VOCALOID';
    const sort = String(req.query.sort || 'popular');
    const cacheKey = `nico:search:v2:${q.toLowerCase()}:${sort}`;
    const cached = cacheGet<{ ok: boolean; items: NiconicoVideoItem[] }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }
    try {
      const items = await searchNiconicoSnapshot(q, sort, 24);
      const payload = { ok: true, items };
      cacheSet(cacheKey, payload, 120_000, 'nico-snapshot');
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ニコニコ検索に失敗しました' });
    }
  });

  app.get('/api/niconico/ranking', async (req, res) => {
    const genre = String(req.query.genre || 'all').trim();
    const genreQueryMap: Record<string, string> = {
      all: '',
      music: 'VOCALOID',
      game: 'ゲーム実況',
      anime: 'アニメ',
      tech: '技術部',
    };
    const q = genreQueryMap[genre] ?? '';
    const cacheKey = `nico:ranking:v2:${genre}`;
    const cached = cacheGet<{ ok: boolean; items: NiconicoVideoItem[] }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }
    try {
      const items = await searchNiconicoSnapshot(q, 'popular', 24);
      const payload = { ok: true, items };
      cacheSet(cacheKey, payload, 180_000, 'nico-ranking');
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ニコニコランキング取得に失敗しました' });
    }
  });

  app.get('/api/niconico/video/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const serverNumber = ([1, 2, 3].includes(Number(req.query.server)) ? Number(req.query.server) : 3) as 1 | 2 | 3;
    if (!/^[a-z]{2}\d+$/i.test(id)) {
      res.status(400).json({ error: '有効なニコニコ動画ID (例: sm9) を指定してください' });
      return;
    }
    try {
      const watchData = await resolveNiconicoWatch(id, serverNumber);
      res.setHeader('X-Cache', 'DYNAMIC');
      res.setHeader('X-Upstream-Node', `nico-srv-${serverNumber}`);
      res.json(watchData);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'ニコニコ動画データの取得に失敗しました' });
    }
  });

  app.get('/api/niconico/server/:serverNum/health', (req, res) => {
    const num = Number(req.params.serverNum);
    const inst = NICONICO_ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Niconico server number must be 1 to 3' });
      return;
    }
    res.json({
      ok: true,
      serverNumber: inst.serverNumber,
      id: inst.id,
      platform: inst.platform,
      name: inst.name,
      port: inst.port,
      tier: inst.tier,
      tierLabel: inst.tierLabel,
      protocol: inst.protocol,
      capabilities: inst.capabilities,
      handledRequests: instanceRequestCounts.get(inst.port) || 0,
      ...getNodeTtlFields(inst.port),
    });
  });

  app.get('/api/niconico/server/:serverNum/info/:id', async (req, res) => {
    const num = Number(req.params.serverNum) as 1 | 2 | 3;
    const id = String(req.params.id || '').trim();
    const inst = NICONICO_ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Niconico server number must be 1 to 3' });
      return;
    }
    if (!/^[a-z]{2}\d+$/i.test(id)) {
      res.status(400).json({ error: 'Invalid Niconico video ID' });
      return;
    }
    try {
      const watchData = await resolveNiconicoWatch(id, num);
      res.setHeader('X-Upstream-Node', inst.id);
      res.json({
        serverNumber: inst.serverNumber,
        serverId: inst.id,
        tier: inst.tier,
        ...watchData,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Niconico info error' });
    }
  });

  async function proxyNiconicoHlsTarget(rawTarget: string, sid: string, res: express.Response): Promise<void> {
    let targetUrl: URL;
    try {
      targetUrl = await assertSafeExternalUrl(rawTarget);
    } catch {
      res.status(400).json({ error: 'Invalid Niconico HLS URL' });
      return;
    }
    const allowedNicoHosts = ['domand.nicovideo.jp', 'nicovideo.jp', 'nimg.jp', 'dmc.nico', 'smilevideo.jp', 'akamaized.net'];
    const hostOk =
      targetUrl.protocol === 'https:' &&
      !isPrivateOrLocalHostname(targetUrl.hostname) &&
      allowedNicoHosts.some((d) => targetUrl.hostname === d || targetUrl.hostname.endsWith(`.${d}`));
    if (!hostOk) {
      res.status(403).json({ error: 'Blocked Niconico HLS host' });
      return;
    }

    const session = sid ? nicoHlsSessions.get(sid) : undefined;
    try {
      const upstream = await proxiedFetch(targetUrl.toString(), {
        headers: {
          'User-Agent': PRIVACY_USER_AGENTS[0],
          Referer: 'https://www.nicovideo.jp/',
          Origin: 'https://www.nicovideo.jp',
          ...(session?.cookieHeader ? { Cookie: session.cookieHeader } : {}),
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('mpegurl') || targetUrl.pathname.endsWith('.m3u8')) {
        const text = await upstream.text();
        const sidParam = sid ? `sid=${encodeURIComponent(sid)}&` : '';
        const rewritten = text
          .split('\n')
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) {
              return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
                const abs = new URL(uri, targetUrl).toString();
                return `URI="/api/niconico/hls-proxy?${sidParam}url=${encodeURIComponent(abs)}"`;
              });
            }
            const abs = new URL(trimmed, targetUrl).toString();
            return `/api/niconico/hls-proxy?${sidParam}url=${encodeURIComponent(abs)}`;
          })
          .join('\n');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-store');
        res.send(rewritten);
        return;
      }

      if (ct) res.setHeader('Content-Type', ct);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      res.on('close', () => {
        if (!res.writableEnded) reader.cancel().catch(() => {});
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Niconico HLS proxy error' });
      }
    }
  }

  app.get('/api/niconico/server/:serverNum/stream/:id', async (req, res) => {
    const num = Number(req.params.serverNum) as 1 | 2 | 3;
    const id = String(req.params.id || '').trim();
    const inst = NICONICO_ORIGIN_INSTANCES.find((s) => s.serverNumber === num);
    if (!inst) {
      res.status(404).json({ error: 'Niconico server number must be 1 to 3' });
      return;
    }
    if (!/^[a-z]{2}\d+$/i.test(id)) {
      res.status(400).json({ error: 'Invalid Niconico video ID' });
      return;
    }
    try {
      const watchData = await resolveNiconicoWatch(id, num, req.query.refresh === 'true');
      res.setHeader('X-Upstream-Node', inst.id);
      if (watchData._rawHlsUrl && watchData._sid) {
        await proxyNiconicoHlsTarget(watchData._rawHlsUrl, watchData._sid, res);
      } else if (watchData.hlsProxyUrl) {
        res.redirect(302, watchData.hlsProxyUrl);
      } else {
        res.status(404).json({ error: 'Niconico Domand stream unavailable' });
      }
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Niconico stream error' });
    }
  });

  app.get('/api/niconico/hls-proxy', async (req, res) => {
    const rawTarget = String(req.query.url || '').trim();
    const sid = String(req.query.sid || '').trim();
    if (!rawTarget) {
      res.status(400).json({ error: 'url parameter required' });
      return;
    }
    await proxyNiconicoHlsTarget(rawTarget, sid, res);
  });

  // -------------------------------------------------------------------------
  // 21. Ad-Free High-Speed Manga Reader API (Momonga / DoujinSmart / Itadou / 漫画Raw)
  // -------------------------------------------------------------------------
  function normalizeMangaHttpUrl(rawUrl: string): string {
    const trimmed = decodeHtmlEntitiesDeep(String(rawUrl || '').trim());
    if (!trimmed) return '';
    if (trimmed.startsWith('//')) return `https:${trimmed}`;
    return trimmed;
  }

  function proxyMangaImgUrl(rawUrl: string, referer?: string): string {
    const normalized = normalizeMangaHttpUrl(rawUrl);
    if (!normalized || !/^https?:\/\//i.test(normalized)) return '';
    const refParam = referer ? `&ref=${encodeURIComponent(referer)}` : '';
    return `/api/manga/image-proxy?url=${encodeURIComponent(normalized)}${refParam}`;
  }

  function parseMomongaListHtml(html: string): MangaItem[] {
    const items: MangaItem[] = [];
    const seen = new Set<string>();
    const cardRe = /<a\s+[^>]*href="(https:\/\/momon-ga\.com\/(?:fanzine|article)\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = cardRe.exec(html)) !== null) {
      const postUrl = m[1];
      const inner = m[2];
      if (seen.has(postUrl)) continue;
      const imgMatch = inner.match(/<img[^>]+(?:data-src|data-original|src)="([^"]+)"/i);
      const titleMatch = inner.match(/<span>([\s\S]*?)<\/span>/i) || inner.match(/alt="([^"]+)"/i);
      const timeMatch = inner.match(/<div class="post-list-time">([^<]+)<\/div>/i);
      const imgRaw = imgMatch ? normalizeMangaHttpUrl(imgMatch[1]) : '';
      const titleRaw = titleMatch ? decodeHtmlEntitiesDeep(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : '';
      if (!imgRaw || !titleRaw) continue;
      seen.add(postUrl);
      const idSlug = postUrl.replace(/\/+$/, '').split('/').pop() || crypto.randomBytes(4).toString('hex');
      items.push({
        id: `mo_${idSlug}`,
        source: 'momonga',
        sourceLabel: 'モモンガッ',
        title: titleRaw,
        url: postUrl,
        coverUrl: proxyMangaImgUrl(imgRaw, 'https://momon-ga.com/'),
        tags: [],
        dateLabel: formatCleanDateLabel(timeMatch?.[1]) || '最新',
      });
      if (items.length >= 24) break;
    }
    return items;
  }

  async function fetchMomongaList(query = '', page = 1): Promise<MangaItem[]> {
    const targetUrl = query
      ? `https://momon-ga.com/page/${page}/?s=${encodeURIComponent(query)}`
      : page > 1
        ? `https://momon-ga.com/page/${page}/`
        : 'https://momon-ga.com/';
    const r = await proxiedFetch(targetUrl, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9' },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) return [];
    const buf = Buffer.from(await r.arrayBuffer());
    const { text } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
    return parseMomongaListHtml(text);
  }

  function parseDoujinSmartListHtml(html: string): MangaItem[] {
    const items: MangaItem[] = [];
    const seen = new Set<string>();
    const liChunks = html.split(/<div class="comics">/i).slice(1);
    for (const chunk of liChunks) {
      const linkMatch = chunk.match(/href="([^"]*show-m\.php\?[^"]+)"/i);
      const imgMatch = chunk.match(/<img[^>]+src="([^"]+)"/i);
      if (!linkMatch || !imgMatch) continue;
      const relHref = decodeHtmlEntitiesDeep(linkMatch[1]);
      const absUrl = relHref.startsWith('http') ? relHref : `https://ddd-smart.net/${relHref.replace(/^\//, '')}`;
      const gMatch = absUrl.match(/g=(\d+)&dir=(\d+)/i);
      const key = gMatch ? `${gMatch[1]}_${gMatch[2]}` : absUrl;
      if (seen.has(key)) continue;
      seen.add(key);

      const descMatch = chunk.match(/<p[^>]*class="[^"]*(?:caption|title|text)[^"]*"[^>]*>([\s\S]*?)<\/p>/i) || chunk.match(/<p>([\s\S]*?)<\/p>/i);
      const parodyMatch = chunk.match(/<p class="category[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
      const rawThumb = imgMatch[1].startsWith('http') ? imgMatch[1] : `https://ddd-smart.net/${imgMatch[1].replace(/^\//, '')}`;
      const rawTitle = descMatch
        ? decodeHtmlEntitiesDeep(descMatch[1].replace(/<[^>]+>/g, '').trim())
        : `同人スマート ${key}`;
      const parody = parodyMatch ? decodeHtmlEntitiesDeep(parodyMatch[1].replace(/<[^>]+>/g, '').trim()) : '';
      const dateFromG = gMatch && gMatch[1].length === 8
        ? `${gMatch[1].slice(0, 4)}/${gMatch[1].slice(4, 6)}/${gMatch[1].slice(6, 8)}`
        : '';
      items.push({
        id: `ds_${key}`,
        source: 'doujinsmart',
        sourceLabel: '同人スマート',
        title: rawTitle.slice(0, 120),
        url: absUrl,
        coverUrl: proxyMangaImgUrl(rawThumb, 'https://ddd-smart.net/'),
        tags: parody ? [parody] : [],
        parody,
        dateLabel: dateFromG || '最新',
      });
      if (items.length >= 24) break;
    }
    return items;
  }

  async function fetchDoujinSmartList(query = '', page = 1): Promise<MangaItem[]> {
    const targetUrl = query
      ? `https://ddd-smart.net/search.php?keyword=${encodeURIComponent(query)}&s=${encodeURIComponent('検索')}&page=${page}`
      : page > 1
        ? `https://ddd-smart.net/all_comics.php?page=${page}`
        : 'https://ddd-smart.net/';
    const r = await proxiedFetch(targetUrl, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], 'Accept-Language': 'ja,en-US;q=0.9' },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) return [];
    const buf = Buffer.from(await r.arrayBuffer());
    const { text } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
    return parseDoujinSmartListHtml(text);
  }

  async function fetchItadouList(query = '', page = 1): Promise<MangaItem[]> {
    const qs = new URLSearchParams({
      per_page: '18',
      page: String(Math.max(1, page)),
    });
    if (query) qs.set('search', query);
    const r = await proxiedFetch(`https://ita-do.com/wp-json/wp/v2/posts?${qs.toString()}`, {
      headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const arr = (await r.json()) as any[];
    if (!Array.isArray(arr)) return [];
    const items: MangaItem[] = [];
    for (const p of arr) {
      const contentHtml = String(p?.content?.rendered || '');
      const imgMatches = [...contentHtml.matchAll(/<img[^>]+src="(https:\/\/ita-do\.com\/wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp|gif))"/gi)].map((x) => x[1]);
      if (imgMatches.length === 0) continue;
      const title = decodeHtmlEntitiesDeep(String(p?.title?.rendered || '無題').replace(/<[^>]+>/g, '').trim());
      items.push({
        id: `it_${p.id}`,
        source: 'itadou',
        sourceLabel: 'イタドウ',
        title,
        url: String(p.link || `https://ita-do.com/?p=${p.id}`),
        coverUrl: proxyMangaImgUrl(imgMatches[0], 'https://ita-do.com/'),
        tags: [],
        dateLabel: formatCleanDateLabel(String(p.date || '')),
        pageCount: imgMatches.length,
      });
    }
    return items;
  }

  async function fetchRawMangaList(query = '', page = 1): Promise<MangaItem[]> {
    const safePage = Math.max(1, page);
    const items: MangaItem[] = [];
    const seen = new Set<string>();

    // 1. Primary: rawkuma.net WordPress REST API (supports Japanese & English queries)
    try {
      const qs = new URLSearchParams({
        per_page: '20',
        page: String(safePage),
        orderby: 'modified',
        _embed: '1',
      });
      if (query) qs.set('search', query);
      const apiResp = await proxiedFetch(`https://rawkuma.net/wp-json/wp/v2/manga?${qs.toString()}`, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json', Referer: 'https://rawkuma.net/' },
        signal: AbortSignal.timeout(7000),
      });
      if (apiResp.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const arr = (await apiResp.json()) as any[];
        if (Array.isArray(arr)) {
          for (const p of arr) {
            const link = String(p?.link || '').trim();
            const slug = String(p?.slug || p?.id || '').trim();
            if (!link || !slug || seen.has(link)) continue;
            const mediaCover =
              p?._embedded?.['wp:featuredmedia']?.[0]?.source_url ||
              p?._embedded?.['wp:featuredmedia']?.[0]?.media_details?.sizes?.medium?.source_url ||
              '';
            const title = decodeHtmlEntitiesDeep(String(p?.title?.rendered || slug).replace(/<[^>]+>/g, '').trim());
            if (!title) continue;
            seen.add(link);
            items.push({
              id: `rk_${p.id || slug}`,
              source: 'raw',
              sourceLabel: '漫画Raw',
              title,
              url: link,
              coverUrl: mediaCover ? proxyMangaImgUrl(String(mediaCover), 'https://rawkuma.net/') : '',
              tags: ['漫画Raw'],
              dateLabel: formatCleanDateLabel(String(p?.modified || p?.date || '')) || '最新',
            });
          }
        }
      }
    } catch {
      // fall through to HTML scrape if needed
    }

    // 2. HTML scrape fallback on rawkuma.net homepage/archive (useful for page 1 latest releases)
    if (items.length === 0 && !query) {
      try {
        const htmlUrl = safePage > 1 ? `https://rawkuma.net/manga/page/${safePage}/` : 'https://rawkuma.net/';
        const r = await proxiedFetch(htmlUrl, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://rawkuma.net/' },
          signal: AbortSignal.timeout(7000),
        });
        if (r.ok) {
          const buf = Buffer.from(await r.arrayBuffer());
          const { text: html } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
          const linkRe = /<a\b[^>]*href="(https:\/\/rawkuma\.net\/manga\/([^"\/]+)\/?)"[^>]*>([\s\S]*?)<\/a>/gi;
          let m: RegExpExecArray | null;
          while ((m = linkRe.exec(html)) !== null) {
            const postUrl = m[1].endsWith('/') ? m[1] : `${m[1]}/`;
            const slug = m[2];
            if (seen.has(postUrl) || slug === 'page') continue;
            const inner = m[3];
            const imgMatch = inner.match(/<img[^>]+(?:data-src|data-lazy-src|src)="([^"]+)"/i);
            const titleMatch = inner.match(/title="([^"]+)"/i) || inner.match(/alt="([^"]+)"/i);
            const rawImg = imgMatch ? normalizeMangaHttpUrl(imgMatch[1]) : '';
            const rawTitle = decodeHtmlEntitiesDeep(
              (titleMatch?.[1] || inner.replace(/<[^>]+>/g, '').trim() || slug.replace(/-/g, ' ')).trim(),
            );
            if (!rawImg || !rawTitle) continue;
            seen.add(postUrl);
            items.push({
              id: `rk_${slug}`,
              source: 'raw',
              sourceLabel: '漫画Raw',
              title: rawTitle.slice(0, 140),
              url: postUrl,
              coverUrl: proxyMangaImgUrl(rawImg, 'https://rawkuma.net/'),
              tags: ['漫画Raw'],
              dateLabel: '最新',
            });
            if (items.length >= 24) break;
          }
        }
      } catch {
        // ignore
      }
    }

    return items.slice(0, 24);
  }

  function sniffImageMime(buf: Buffer, fallback = 'image/jpeg'): string {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (buf.length >= 6 && buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
    return fallback;
  }

  app.get('/api/manga/image-proxy', async (req, res) => {
    const rawUrl = normalizeMangaHttpUrl(String(req.query.url || '').trim());
    const customRef = String(req.query.ref || '').trim();
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    let parsed: URL;
    try {
      parsed = await assertSafeExternalUrl(rawUrl);
    } catch {
      res.status(403).end();
      return;
    }
    const allowedMangaHosts = [
      'momon-ga.com',
      'momon-ga.me',
      'ddd-smart.net',
      'ita-do.com',
      'rawkuma.net',
      'cdn.rawkuma.com',
      'rawkuma.com',
      'wp.com',
    ];
    const hostOk = allowedMangaHosts.some((d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`));
    if (!hostOk) {
      res.status(403).json({ error: '許可されていない漫画画像ホストです' });
      return;
    }

    const cacheKey = `mnga:v2:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.data.buf);
      return;
    }

    const referer = customRef && /^https?:\/\//i.test(customRef)
      ? customRef
      : parsed.hostname.includes('momon-ga')
        ? 'https://momon-ga.com/'
        : parsed.hostname.includes('ddd-smart')
          ? 'https://ddd-smart.net/'
          : parsed.hostname.includes('rawkuma')
            ? 'https://rawkuma.net/'
            : 'https://ita-do.com/';

    try {
      let upstream = await proxiedFetch(parsed.toString(), {
        headers: {
          'User-Agent': PRIVACY_USER_AGENTS[0],
          Referer: referer,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(9000),
      });
      if (!upstream.ok && (upstream.status === 403 || upstream.status === 429 || upstream.status === 503)) {
        upstream = await proxiedFetch(parsed.toString(), {
          headers: {
            'User-Agent': PRIVACY_USER_AGENTS[2],
            Referer: referer,
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
          signal: AbortSignal.timeout(9000),
        });
      }
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const rawCt = (upstream.headers.get('content-type') || '').toLowerCase();
      const buf = Buffer.from(await upstream.arrayBuffer());
      const ct = rawCt.startsWith('image/')
        ? rawCt
        : sniffImageMime(buf, '');
      if (!ct.startsWith('image/')) {
        res.status(404).end();
        return;
      }
      cacheSet(cacheKey, { buf, ct }, 1_800_000, 'manga-img-proxy');
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  app.get('/api/manga/list', async (req, res) => {
    const sourceRaw = String(req.query.source || 'all').toLowerCase();
    const source: MangaSource | 'all' =
      sourceRaw === 'momonga' || sourceRaw === 'doujinsmart' || sourceRaw === 'itadou' || sourceRaw === 'raw' ? sourceRaw : 'all';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const cacheKey = `manga:list:v2:${source}:${page}`;
    const cached = cacheGet<MangaListResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const [mo, ds, it, rw] = await Promise.all([
        source === 'all' || source === 'momonga' ? fetchMomongaList('', page).catch(() => []) : Promise.resolve([]),
        source === 'all' || source === 'doujinsmart' ? fetchDoujinSmartList('', page).catch(() => []) : Promise.resolve([]),
        source === 'all' || source === 'itadou' ? fetchItadouList('', page).catch(() => []) : Promise.resolve([]),
        source === 'all' || source === 'raw' ? fetchRawMangaList('', page).catch(() => []) : Promise.resolve([]),
      ]);
      const items: MangaItem[] = [];
      if (source === 'all') {
        const maxLen = Math.max(mo.length, ds.length, it.length, rw.length);
        for (let i = 0; i < maxLen; i++) {
          if (rw[i]) items.push(rw[i]);
          if (mo[i]) items.push(mo[i]);
          if (ds[i]) items.push(ds[i]);
          if (it[i]) items.push(it[i]);
        }
      } else {
        items.push(...mo, ...ds, ...it, ...rw);
      }
      const payload: MangaListResponse = { ok: true, source, page, items };
      if (items.length > 0) {
        cacheSet(cacheKey, payload, 180_000, 'manga-list');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '漫画一覧の取得に失敗しました' });
    }
  });

  app.get('/api/manga/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const sourceRaw = String(req.query.source || 'all').toLowerCase();
    const source: MangaSource | 'all' =
      sourceRaw === 'momonga' || sourceRaw === 'doujinsmart' || sourceRaw === 'itadou' || sourceRaw === 'raw' ? sourceRaw : 'all';
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    if (!q) {
      res.redirect(302, `/api/manga/list?source=${source}&page=${page}`);
      return;
    }
    const cacheKey = `manga:search:v2:${source}:${q.toLowerCase()}:${page}`;
    const cached = cacheGet<MangaListResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const [mo, ds, it, rw] = await Promise.all([
        source === 'all' || source === 'momonga' ? fetchMomongaList(q, page).catch(() => []) : Promise.resolve([]),
        source === 'all' || source === 'doujinsmart' ? fetchDoujinSmartList(q, page).catch(() => []) : Promise.resolve([]),
        source === 'all' || source === 'itadou' ? fetchItadouList(q, page).catch(() => []) : Promise.resolve([]),
        source === 'all' || source === 'raw' ? fetchRawMangaList(q, page).catch(() => []) : Promise.resolve([]),
      ]);
      const items: MangaItem[] = [];
      const maxLen = Math.max(mo.length, ds.length, it.length, rw.length);
      for (let i = 0; i < maxLen; i++) {
        if (rw[i]) items.push(rw[i]);
        if (mo[i]) items.push(mo[i]);
        if (ds[i]) items.push(ds[i]);
        if (it[i]) items.push(it[i]);
      }
      const payload: MangaListResponse = { ok: true, source, query: q, page, items };
      if (items.length > 0) {
        cacheSet(cacheKey, payload, 120_000, 'manga-search');
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '漫画検索に失敗しました' });
    }
  });

  app.get('/api/manga/detail', async (req, res) => {
    const sourceRaw = String(req.query.source || '').toLowerCase();
    const targetUrl = String(req.query.url || '').trim();
    const chapterUrl = String(req.query.chapterUrl || '').trim();
    const id = String(req.query.id || '').trim();
    if (!targetUrl && !id) {
      res.status(400).json({ error: 'source and url/id are required' });
      return;
    }

    const cacheKey = `manga:detail:v2:${crypto.createHash('sha1').update(`${sourceRaw}:${id}:${targetUrl}:${chapterUrl}`).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ ok: boolean; detail: MangaDetail }>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      let detail: MangaDetail | null = null;
      const inferredSource: MangaSource =
        sourceRaw === 'momonga' || targetUrl.includes('momon-ga.com')
          ? 'momonga'
          : sourceRaw === 'doujinsmart' || targetUrl.includes('ddd-smart.net')
            ? 'doujinsmart'
            : sourceRaw === 'raw' || targetUrl.includes('rawkuma.net') || id.startsWith('rk_')
              ? 'raw'
              : 'itadou';

      if (inferredSource === 'raw') {
        const parsed = await assertSafeExternalUrl(targetUrl);
        if (!parsed.hostname.endsWith('rawkuma.net')) throw new Error('Invalid Rawkuma URL');
        const r = await proxiedFetch(parsed.toString(), {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://rawkuma.net/' },
          signal: AbortSignal.timeout(8000),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        const { text: seriesHtml } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
        const title = decodeHtmlEntitiesDeep(
          seriesHtml.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() ||
            seriesHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s*[-|–]\s*Rawkuma.*$/i, '').trim() ||
            '漫画Raw',
        );
        const seriesSlug = parsed.pathname.replace(/^\/manga\/|\/+$/g, '');
        const chaptersMap = new Map<string, { id: string; title: string; url: string }>();
        const chRe = /<a\b[^>]*href="(https:\/\/rawkuma\.net\/manga\/[^"\/]+\/chapter-[^"\/]+\/?)"[^>]*>([\s\S]*?)<\/a>/gi;
        let cm: RegExpExecArray | null;
        while ((cm = chRe.exec(seriesHtml)) !== null) {
          const chUrl = cm[1].endsWith('/') ? cm[1] : `${cm[1]}/`;
          if (seriesSlug && !chUrl.includes(`/manga/${seriesSlug}/`)) continue;
          if (chaptersMap.has(chUrl)) continue;
          const rawLabel = decodeHtmlEntitiesDeep(cm[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
          const numMatch = chUrl.match(/chapter-([^\/]+)/i);
          const fallbackLabel = numMatch ? `第${numMatch[1].split('.')[0]}話` : 'チャプター';
          chaptersMap.set(chUrl, {
            id: numMatch?.[1] || String(chaptersMap.size + 1),
            title: rawLabel && rawLabel.length <= 60 ? rawLabel : fallbackLabel,
            url: chUrl,
          });
        }
        const chapters = Array.from(chaptersMap.values());
        let activeChapterUrl = parsed.toString();
        if (chapterUrl) {
          const parsedCh = await assertSafeExternalUrl(chapterUrl);
          if (!parsedCh.hostname.endsWith('rawkuma.net')) throw new Error('Invalid Rawkuma chapter URL');
          activeChapterUrl = parsedCh.toString();
        } else if (chapters.length > 0 && !/\/chapter-/i.test(parsed.pathname)) {
          // Default to the latest or first available chapter
          activeChapterUrl = chapters[0].url;
        }

        let chapHtml = seriesHtml;
        if (activeChapterUrl !== parsed.toString()) {
          const cr = await proxiedFetch(activeChapterUrl, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: parsed.toString() },
            signal: AbortSignal.timeout(9000),
          });
          const cbuf = Buffer.from(await cr.arrayBuffer());
          chapHtml = decodeBufferTextSafe(cbuf, cr.headers.get('content-type') || '').text;
        }

        const rawCdnMatches = [
          ...new Set(
            [...chapHtml.matchAll(/(?:https?:)?\/\/cdn\.rawkuma\.com\/[^\s"'<>\\]+\.(?:webp|jpg|jpeg|png|gif)/gi)].map(
              (x) => normalizeMangaHttpUrl(x[0]),
            ),
          ),
        ];
        const fallbackUploads = rawCdnMatches.length > 0
          ? rawCdnMatches
          : [...new Set(
              [...chapHtml.matchAll(/<img[^>]+(?:data-src|data-lazy-src|src)="([^"]+\/wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp))"/gi)]
                .map((x) => normalizeMangaHttpUrl(x[1]))
                .filter((u) => !/logo|avatar|icon|banner/i.test(u)),
            )];
        const proxiedPages = fallbackUploads.map((u) => proxyMangaImgUrl(u, activeChapterUrl));
        const coverMatch = seriesHtml.match(/property="og:image"\s+content="([^"]+)"/i) || seriesHtml.match(/<img[^>]+src="(https:\/\/rawkuma\.net\/wp-content\/uploads\/[^"]+)"/i);
        const proxiedCover = coverMatch ? proxyMangaImgUrl(normalizeMangaHttpUrl(coverMatch[1]), 'https://rawkuma.net/') : (proxiedPages[0] || '');
        const tags = [...new Set([...seriesHtml.matchAll(/<a[^>]+href="https:\/\/rawkuma\.net\/genres\/[^"]+"[^>]*>([^<]+)<\/a>/gi)].map((x) => decodeHtmlEntitiesDeep(x[1].trim())))];

        detail = {
          id: id || `rk_${seriesSlug || Date.now()}`,
          source: 'raw',
          sourceLabel: '漫画Raw',
          title,
          url: parsed.toString(),
          coverUrl: proxiedCover,
          tags: tags.length > 0 ? tags.slice(0, 12) : ['漫画Raw'],
          dateLabel: '最新',
          pageCount: proxiedPages.length,
          pages: proxiedPages,
          chapters,
          activeChapterUrl,
        };
      } else if (inferredSource === 'momonga') {
        const parsed = await assertSafeExternalUrl(targetUrl);
        if (!parsed.hostname.endsWith('momon-ga.com')) throw new Error('Invalid Momonga URL');
        const r = await proxiedFetch(parsed.toString(), {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://momon-ga.com/' },
          signal: AbortSignal.timeout(8000),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        const { text: html } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
        const title = decodeHtmlEntitiesDeep(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() || '無題');
        const tags = [...new Set([...html.matchAll(/<a[^>]+href="https:\/\/momon-ga\.com\/tag\/[^"]+"[^>]*>([^<]+)<\/a>/gi)].map((x) => decodeHtmlEntitiesDeep(x[1].trim())))];
        const parody = decodeHtmlEntitiesDeep(html.match(/<a[^>]+href="https:\/\/momon-ga\.com\/parody\/[^"]+"[^>]*>([^<]+)<\/a>/i)?.[1]?.trim() || '');
        const circle = decodeHtmlEntitiesDeep(html.match(/<a[^>]+href="https:\/\/momon-ga\.com\/circle\/[^"]+"[^>]*>([^<]+)<\/a>/i)?.[1]?.trim() || '');
        const rawPages = [...new Set([...html.matchAll(/(?:https?:)?\/\/z\d+\.momon-ga\.(?:me|com)\/galleries\/[^\s"'<>]+\.(?:webp|jpg|jpeg|png|gif)/gi)].map((x) => normalizeMangaHttpUrl(x[0])))];
        const proxiedPages = rawPages.map((u) => proxyMangaImgUrl(u, 'https://momon-ga.com/'));
        detail = {
          id: id || `mo_${Date.now()}`,
          source: 'momonga',
          sourceLabel: 'モモンガッ',
          title,
          url: parsed.toString(),
          coverUrl: proxiedPages[0] || '',
          tags: tags.slice(0, 16),
          parody: parody || undefined,
          circle: circle || undefined,
          dateLabel: '最新',
          pageCount: proxiedPages.length,
          pages: proxiedPages,
        };
      } else if (inferredSource === 'doujinsmart') {
        const gMatch = targetUrl.match(/g=(\d+)&dir=(\d+)/i) || id.match(/^ds_(\d+)_(\d+)$/);
        if (!gMatch) throw new Error('Invalid DoujinSmart gallery reference');
        const g = gMatch[1];
        const dir = gMatch[2];
        const allUrl = `https://ddd-smart.net/dl-m-m.php?cn=${g}/${dir}&all=true`;
        const r = await proxiedFetch(allUrl, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Referer: 'https://ddd-smart.net/' },
          signal: AbortSignal.timeout(8000),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        const { text: html } = decodeBufferTextSafe(buf, r.headers.get('content-type') || '');
        const rawTitle = decodeHtmlEntitiesDeep(html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.replace(/\s*\|\s*同人すまーと.*$/i, '').trim() || `同人スマート ${g}/${dir}`);
        const pageRegex = new RegExp(`(?:https?:)?//cdn\\.ddd-smart\\.net/${g}/${dir}/\\d+\\.(?:jpg|jpeg|png|webp|gif)`, 'gi');
        const rawPages = [...new Set((html.match(pageRegex) || []).map((u) => normalizeMangaHttpUrl(u)))];
        const proxiedPages = rawPages.map((u) => proxyMangaImgUrl(u, 'https://ddd-smart.net/'));
        detail = {
          id: id || `ds_${g}_${dir}`,
          source: 'doujinsmart',
          sourceLabel: '同人スマート',
          title: rawTitle,
          url: targetUrl || `https://ddd-smart.net/doujinshi3/show-m.php?g=${g}&dir=${dir}&page=0`,
          coverUrl: proxiedPages[0] || proxyMangaImgUrl(`https://cdn.ddd-smart.net/${g}/${dir}/thumbnail.jpg`, 'https://ddd-smart.net/'),
          tags: [],
          dateLabel: g.length === 8 ? `${g.slice(0, 4)}/${g.slice(4, 6)}/${g.slice(6, 8)}` : '最新',
          pageCount: proxiedPages.length,
          pages: proxiedPages,
        };
      } else {
        const wpPostId = id.replace(/^it_/, '') || targetUrl.match(/(\d+)(?:\/?$)/)?.[1] || '';
        if (!wpPostId) throw new Error('Invalid Itadou post ID');
        const r = await proxiedFetch(`https://ita-do.com/wp-json/wp/v2/posts/${encodeURIComponent(wpPostId)}`, {
          headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const post = (await r.json()) as any;
        const contentHtml = String(post?.content?.rendered || '');
        const rawPages = [...new Set([...contentHtml.matchAll(/<img[^>]+src="((?:https?:)?\/\/ita-do\.com\/wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp|gif))"/gi)].map((x) => normalizeMangaHttpUrl(x[1])))];
        const proxiedPages = rawPages.map((u) => proxyMangaImgUrl(u, 'https://ita-do.com/'));
        const title = decodeHtmlEntitiesDeep(String(post?.title?.rendered || '無題').replace(/<[^>]+>/g, '').trim());
        detail = {
          id: `it_${post.id || wpPostId}`,
          source: 'itadou',
          sourceLabel: 'イタドウ',
          title,
          url: String(post?.link || targetUrl),
          coverUrl: proxiedPages[0] || '',
          tags: [],
          dateLabel: formatCleanDateLabel(String(post?.date || '')),
          pageCount: proxiedPages.length,
          pages: proxiedPages,
        };
      }

      if (!detail || detail.pages.length === 0) {
        res.status(404).json({ error: '漫画ページが見つかりませんでした' });
        return;
      }
      const out = { ok: true, detail };
      cacheSet(cacheKey, out, 300_000, `manga-${inferredSource}`);
      res.setHeader('X-Cache', 'MISS');
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : '漫画詳細の読み込みに失敗しました' });
    }
  });

  // -------------------------------------------------------------------------
  // 22. Fast 3-Server Stealth Web Proxy + DuckDuckGo Search & Autocomplete
  // -------------------------------------------------------------------------
  const proxyCookieJar = new Map<string, string>();

  function setProxyCookie(hostname: string, setCookies: string[]): void {
    if (setCookies.length === 0) return;
    const prev = proxyCookieJar.get(hostname) || '';
    const map = new Map<string, string>();
    for (const part of prev.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
    for (const raw of setCookies) {
      const kv = raw.split(';')[0] || '';
      const idx = kv.indexOf('=');
      if (idx > 0) map.set(kv.slice(0, idx).trim(), kv.slice(idx + 1).trim());
    }
    if (proxyCookieJar.size > 400) {
      const oldest = proxyCookieJar.keys().next().value;
      if (oldest) proxyCookieJar.delete(oldest);
    }
    proxyCookieJar.set(hostname, [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; '));
  }

  function getStealthProxyHeaders(serverNum: 1 | 2 | 3, targetUrl: string, referer?: string): Record<string, string> {
    const parsed = new URL(targetUrl);
    const uaIdx = serverNum === 2 ? 3 : serverNum === 3 ? 2 : 0;
    const cookie = proxyCookieJar.get(parsed.hostname);
    const effectiveRef = referer || `${parsed.protocol}//${parsed.hostname}/`;
    const headers: Record<string, string> = {
      'User-Agent': PRIVACY_USER_AGENTS[uaIdx % PRIVACY_USER_AGENTS.length],
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      'Upgrade-Insecure-Requests': '1',
      Referer: effectiveRef,
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': serverNum === 2 ? 'cross-site' : 'none',
      'Sec-Fetch-User': '?1',
    };
    if (cookie) headers['Cookie'] = cookie;
    return headers;
  }

  async function safeFetchWithRedirectAndCookieJar(
    initialUrl: string,
    serverNum: 1 | 2 | 3,
    timeoutMs = 11_000,
    options?: { method?: string; body?: string; contentType?: string; referer?: string },
  ): Promise<{ response: Response; finalUrl: string; buffered?: Buffer }> {
    let currentUrl = initialUrl;
    let currentMethod = (options?.method || 'GET').toUpperCase();
    let currentBody = options?.body;
    const profileOrder: (1 | 2 | 3)[] = [
      serverNum,
      serverNum === 2 ? 1 : 2,
      serverNum === 3 ? 1 : 3,
    ];

    for (let hop = 0; hop < 7; hop++) {
      const parsed = await assertSafeExternalUrl(currentUrl);
      const sendReq = async (profile: 1 | 2 | 3, ref?: string) => {
        const h = getStealthProxyHeaders(profile, parsed.toString(), ref || options?.referer);
        if (currentMethod === 'POST' && options?.contentType) {
          h['Content-Type'] = options.contentType;
          h['Origin'] = `${parsed.protocol}//${parsed.hostname}`;
        }
        return proxiedFetch(parsed.toString(), {
          method: currentMethod,
          headers: h,
          body: currentMethod === 'POST' ? currentBody : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      };

      let r = await sendReq(profileOrder[0]);
      if ((r.status === 403 || r.status === 406 || r.status === 429 || r.status === 503) && currentMethod === 'GET') {
        for (let altIdx = 1; altIdx < profileOrder.length; altIdx++) {
          const altRef = altIdx === 1 ? 'https://www.google.com/' : 'https://duckduckgo.com/';
          const retry = await sendReq(profileOrder[altIdx], altRef);
          if (retry.ok || (retry.status >= 300 && retry.status < 400)) {
            r = retry;
            break;
          }
          r = retry;
        }
      }

      const setCookies = (r.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
      setProxyCookie(parsed.hostname, setCookies);

      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        if (loc) {
          currentUrl = new URL(loc, parsed).toString();
          if (r.status === 301 || r.status === 302 || r.status === 303) {
            currentMethod = 'GET';
            currentBody = undefined;
          }
          continue;
        }
      }

      // Check <meta http-equiv="refresh" content="...;url=..."> in HTML
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) {
        const buf = Buffer.from(await r.arrayBuffer());
        const headSlice = buf.subarray(0, 6144).toString('utf8');
        const metaRefresh = headSlice.match(/<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["']\s*\d+\s*;\s*url\s*=\s*([^"'>]+)["']/i);
        if (metaRefresh?.[1]) {
          const nextAbs = new URL(decodeHtmlEntitiesDeep(metaRefresh[1].trim()), parsed).toString();
          if (nextAbs !== parsed.toString()) {
            currentUrl = nextAbs;
            currentMethod = 'GET';
            currentBody = undefined;
            continue;
          }
        }
        return { response: r, finalUrl: parsed.toString(), buffered: buf };
      }

      return { response: r, finalUrl: parsed.toString() };
    }
    throw new Error('リダイレクト回数が上限を超えました');
  }

  function scrubAndRewriteHtmlForProxy(rawHtml: string, pageUrl: string, serverNum: 1 | 2 | 3): { html: string; adsBlocked: number; title: string } {
    let adsBlocked = 0;
    const baseTagMatch = rawHtml.match(/<base\b[^>]*href\s*=\s*(["'])([^"']+)\1/i);
    let baseUrl = pageUrl;
    if (baseTagMatch?.[2]) {
      try {
        baseUrl = new URL(decodeHtmlEntitiesDeep(baseTagMatch[2].trim()), pageUrl).toString();
      } catch {
        baseUrl = pageUrl;
      }
    }

    const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const pageTitle = titleMatch ? decodeHtmlEntitiesDeep(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : pageUrl;

    // Extract structured/OG metadata BEFORE stripping scripts so JS-heavy SPAs still render meaningfully
    const ogTitle = decodeHtmlEntitiesDeep(
      rawHtml.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i)?.[1] || pageTitle,
    );
    const ogDesc = decodeHtmlEntitiesDeep(
      rawHtml.match(/<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]*content=["']([^"']+)["']/i)?.[1] || '',
    );
    const ogImg = rawHtml.match(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i)?.[1] || '';

    let cleaned = rawHtml
      .replace(/<base\b[^>]*>/gi, '')
      // Strip all script / noscript tags completely to eliminate ads & XSS execution
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, () => {
        adsBlocked += 1;
        return '';
      })
      .replace(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi, '$1')
      // Strip ad iframes & common ad network tags
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, () => {
        adsBlocked += 1;
        return '';
      })
      // Remove inline event handlers and javascript: URIs
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/\bhref\s*=\s*(["'])\s*javascript:[^"']*\1/gi, 'href="#"');

    const resolveAbs = (rel: string): string | null => {
      const trimmed = decodeHtmlEntitiesDeep(rel).trim();
      if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('mailto:') || trimmed.startsWith('tel:') || trimmed.startsWith('#')) {
        return null;
      }
      try {
        const u = new URL(trimmed, baseUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
        return u.toString();
      } catch {
        return null;
      }
    };

    const rewriteCssUrls = (cssText: string): string =>
      cssText
        .replace(/@import\s+(?:url\(\s*)?(['"]?)([^)'";\s]+)\1\s*\)?/gi, (full, q, raw) => {
          const abs = resolveAbs(raw);
          if (!abs) return full;
          return `@import url("/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}")`;
        })
        .replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, q, raw) => {
          const abs = resolveAbs(raw);
          if (!abs) return full;
          if (/doubleclick|googlesyndication|adservice|amazon-adsystem|criteo|taboola|outbrain/i.test(abs)) {
            return 'none';
          }
          return `url(${q}/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}${q})`;
        });

    const rewriteSrcset = (srcsetVal: string): string =>
      srcsetVal
        .split(',')
        .map((part) => {
          const trimmedPart = part.trim();
          if (!trimmedPart) return '';
          const spaceIdx = trimmedPart.search(/\s/);
          const candidateUrl = spaceIdx >= 0 ? trimmedPart.slice(0, spaceIdx) : trimmedPart;
          const descriptor = spaceIdx >= 0 ? trimmedPart.slice(spaceIdx) : '';
          const abs = resolveAbs(candidateUrl);
          if (!abs) return trimmedPart;
          return `/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}${descriptor}`;
        })
        .filter(Boolean)
        .join(', ');

    cleaned = cleaned
      .replace(/(<(?:a|area)\b[^>]*\bhref\s*=\s*)(["'])([^"']+)\2/gi, (full, pre, q, hrefVal) => {
        const abs = resolveAbs(hrefVal);
        if (!abs) return full;
        return `${pre}${q}/api/proxy/render?srv=${serverNum}&url=${encodeURIComponent(abs)}${q}`;
      })
      // Rewrite <form> tags so search/login forms submit via /api/proxy/submit preserving target URL & server
      .replace(/<form\b([^>]*)>/gi, (_full, rawAttrs: string) => {
        const actionMatch = rawAttrs.match(/\baction\s*=\s*(["'])([^"']*)\1/i);
        const absAction = resolveAbs(actionMatch?.[2] || pageUrl) || pageUrl;
        const cleanedAttrs = rawAttrs.replace(/\baction\s*=\s*(["'])[^"']*\1/gi, '');
        return `<form${cleanedAttrs} action="/api/proxy/submit"><input type="hidden" name="__proxy_target" value="${escapeHtml(absAction)}"><input type="hidden" name="__proxy_srv" value="${serverNum}">`;
      })
      // Promote lazy-load attributes (data-src, data-original, data-lazy-src, data-srcset)
      .replace(/<(img|source|image)\b([^>]*)>/gi, (full, tag, attrs: string) => {
        let nextAttrs = attrs;
        const lazyMatch = nextAttrs.match(/\bdata-(?:src|original|lazy-src)\s*=\s*(["'])([^"']+)\1/i);
        if (lazyMatch) {
          const absLazy = resolveAbs(lazyMatch[2]);
          if (absLazy) {
            const proxiedLazy = `/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(absLazy)}`;
            if (/\bsrc\s*=\s*/i.test(nextAttrs)) {
              nextAttrs = nextAttrs.replace(/\bsrc\s*=\s*(["'])([^"']*)\1/i, `src="${proxiedLazy}"`);
            } else {
              nextAttrs = ` src="${proxiedLazy}"${nextAttrs}`;
            }
          }
        }
        nextAttrs = nextAttrs
          .replace(/(\b(?:src|poster|href|xlink:href)\s*=\s*)(["'])([^"']+)\2/gi, (m, p, q, srcVal) => {
            const abs = resolveAbs(srcVal);
            if (!abs) return m;
            if (/doubleclick|googlesyndication|adservice|amazon-adsystem|criteo|taboola|outbrain/i.test(abs)) {
              adsBlocked += 1;
              return `${p}${q}data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7${q}`;
            }
            return `${p}${q}/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}${q}`;
          })
          .replace(/(\b(?:srcset|data-srcset)\s*=\s*)(["'])([^"']+)\2/gi, (_m, _p, q, setVal) => {
            return `srcset=${q}${rewriteSrcset(setVal)}${q}`;
          });
        return `<${tag}${nextAttrs}>`;
      })
      .replace(/(<video\b[^>]*\bposter\s*=\s*)(["'])([^"']+)\2/gi, (full, pre, q, pVal) => {
        const abs = resolveAbs(pVal);
        if (!abs) return full;
        return `${pre}${q}/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}${q}`;
      })
      .replace(/(<link\b[^>]*\brel\s*=\s*["'][^"']*(?:stylesheet|icon|apple-touch-icon)[^"']*["'][^>]*\bhref\s*=\s*)(["'])([^"']+)\2/gi, (full, pre, q, cssVal) => {
        const abs = resolveAbs(cssVal);
        if (!abs) return full;
        return `${pre}${q}/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(abs)}${q}`;
      })
      .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_full, open, cssBody, close) => {
        return `${open}${rewriteCssUrls(cssBody)}${close}`;
      })
      .replace(/(\bstyle\s*=\s*)(["'])([^"']*url\([^"']*)\2/gi, (_full, pre, q, stVal) => {
        return `${pre}${q}${rewriteCssUrls(stVal)}${q}`;
      });

    // Detect JS-shell SPAs where stripping <script> leaves near-empty content and inject a readable fallback view
    const strippedBodyText = cleaned
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (strippedBodyText.length < 160 && (ogDesc || ogImg || ogTitle)) {
      const absOgImg = ogImg ? resolveAbs(ogImg) : null;
      const heroImgTag = absOgImg
        ? `<img src="/api/proxy/asset?srv=${serverNum}&url=${encodeURIComponent(absOgImg)}" alt="" style="max-width:100%;max-height:320px;border-radius:12px;margin-bottom:16px;object-fit:cover;">`
        : '';
      const rawLinks: string[] = [];
      const linkMatches = [...rawHtml.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)].slice(0, 16);
      for (const lm of linkMatches) {
        const absL = resolveAbs(lm[1]);
        const lbl = decodeHtmlEntitiesDeep(lm[2].replace(/<[^>]+>/g, '').trim());
        if (absL && lbl.length >= 2) {
          rawLinks.push(`<a href="/api/proxy/render?srv=${serverNum}&url=${encodeURIComponent(absL)}" style="display:inline-block;padding:6px 12px;background:#1e293b;color:#38bdf8;border-radius:8px;text-decoration:none;font-size:13px;border:1px solid #334155;">${escapeHtml(lbl.slice(0, 60))}</a>`);
        }
      }
      const readerPanel = `<div style="max-width:860px;margin:28px auto;padding:24px;background:#0f172a;color:#e2e8f0;border:1px solid #1e293b;border-radius:16px;font-family:system-ui,-apple-system,sans-serif;line-height:1.6;">
        <div style="font-size:11px;color:#38bdf8;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:6px;">寿司tube ステルスリーダー表示</div>
        <h1 style="font-size:22px;font-weight:700;margin:0 0 12px;color:#fff;">${escapeHtml(ogTitle)}</h1>
        ${heroImgTag}
        ${ogDesc ? `<p style="font-size:15px;color:#cbd5e1;margin:0 0 16px;">${escapeHtml(ogDesc)}</p>` : ''}
        <div style="font-size:12px;color:#94a3b8;margin-bottom:12px;">JavaScript実行を抑止して安全にテキストとメタ情報を抽出しました (${escapeHtml(baseUrl)})</div>
        ${rawLinks.length > 0 ? `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;">${rawLinks.join('')}</div>` : ''}
      </div>`;
      if (/<body[^>]*>/i.test(cleaned)) {
        cleaned = cleaned.replace(/<body[^>]*>/i, (m) => `${m}${readerPanel}`);
      } else {
        cleaned = `<html><body style="background:#020617;margin:0;">${readerPanel}${cleaned}</body></html>`;
      }
    }

    // Inject lightweight dark-mode readability & ad-hiding CSS + safe navigation base
    const adHideCss = `<style data-sushitube-adblock="1">[class*="adsbox"],[id*="google_ads"],ins.adsbygoogle,.ad-banner,.advertisement{display:none!important;}img{max-width:100%;height:auto;}</style>`;
    if (/<head[^>]*>/i.test(cleaned)) {
      cleaned = cleaned.replace(/<head[^>]*>/i, (m) => `${m}${adHideCss}`);
    } else {
      cleaned = `${adHideCss}${cleaned}`;
    }

    return { html: cleaned, adsBlocked, title: pageTitle };
  }

  app.get('/api/proxy/servers', (_req, res) => {
    const servers: ProxyServerNode[] = PROXY_ORIGIN_INSTANCES.map((inst) => ({
      serverNumber: inst.serverNumber as 1 | 2 | 3,
      id: inst.id,
      name: inst.name,
      profile: inst.serverNumber === 1 ? 'fast' : inst.serverNumber === 2 ? 'stealth' : 'compat',
      profileLabel: inst.tierLabel,
      port: inst.port,
      status: 'online',
      latencyMs: inst.serverNumber === 1 ? 12 : inst.serverNumber === 2 ? 18 : 22,
      description: inst.protocol,
      handledRequests: instanceRequestCounts.get(inst.port) || 0,
    }));
    res.json({ ok: true, servers });
  });

  app.get('/api/proxy/suggest', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.json({ query: '', suggestions: [] } satisfies ProxySuggestResponse);
      return;
    }
    const cacheKey = `pxsug:${q.toLowerCase()}`;
    const cached = cacheGet<ProxySuggestResponse>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    try {
      const r = await proxiedFetch(`https://duckduckgo.com/ac/?q=${encodeURIComponent(q)}&kl=jp-jp`, {
        headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const arr = r.ok ? ((await r.json()) as any[]) : [];
      const suggestions = Array.isArray(arr)
        ? arr.map((x) => String(x?.phrase || '')).filter(Boolean).slice(0, 10)
        : [];
      const payload: ProxySuggestResponse = { query: q, suggestions };
      cacheSet(cacheKey, payload, 300_000, 'ddg-ac');
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch {
      res.json({ query: q, suggestions: [] } satisfies ProxySuggestResponse);
    }
  });

  app.get('/api/proxy/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const srvRaw = Number(req.query.srv || 2);
    const serverNumber = ([1, 2, 3].includes(srvRaw) ? srvRaw : 2) as 1 | 2 | 3;
    if (!q) {
      res.status(400).json({ error: '検索キーワードを入力してください' });
      return;
    }

    const cacheKey = `ddgsearch:${serverNumber}:${q.toLowerCase()}`;
    const cached = cacheGet<ProxySearchResponse>(cacheKey);
    if (cached.hit && !cached.stale && cached.data) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.data);
      return;
    }

    const t0 = performance.now();
    try {
      const results: ProxySearchResult[] = [];
      const seenUrls = new Set<string>();
      const pushResult = (title: string, url: string, snippet: string, displayUrl?: string) => {
        if (!/^https?:\/\//i.test(url) || !title || seenUrls.has(url)) return;
        seenUrls.add(url);
        results.push({
          title: decodeHtmlEntitiesDeep(title.replace(/<[^>]+>/g, '').trim()),
          url,
          displayUrl: decodeHtmlEntitiesDeep((displayUrl || url).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()),
          snippet: decodeHtmlEntitiesDeep(snippet.replace(/<[^>]+>/g, '').trim()),
        });
      };

      // 1. Primary: DuckDuckGo HTML (POST avoids URL query fingerprinting)
      try {
        const ddgResp = await proxiedFetch('https://html.duckduckgo.com/html/', {
          method: 'POST',
          headers: {
            ...getStealthProxyHeaders(serverNumber, 'https://html.duckduckgo.com/html/', 'https://duckduckgo.com/'),
            Origin: 'https://html.duckduckgo.com',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ q, kl: 'jp-jp' }).toString(),
          signal: AbortSignal.timeout(2200),
        });
        const buf = Buffer.from(await ddgResp.arrayBuffer());
        const { text: html } = decodeBufferTextSafe(buf, ddgResp.headers.get('content-type') || '');
        if (!/anomaly-modal|bots use DuckDuckGo/i.test(html)) {
          const blocks = html.split(/<div[^>]+class="[^"]*result\s+results_links[^"]*"/i).slice(1);
          for (const blk of blocks) {
            if (/result--ad/i.test(blk.slice(0, 120))) continue;
            const aMatch = blk.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
            if (!aMatch) continue;
            let targetHref = decodeHtmlEntitiesDeep(aMatch[1]);
            if (targetHref.startsWith('//')) targetHref = `https:${targetHref}`;
            const uddgMatch = targetHref.match(/[?&]uddg=([^&]+)/i);
            if (uddgMatch) {
              try {
                targetHref = decodeURIComponent(uddgMatch[1]);
              } catch {
                // keep
              }
            }
            const snipMatch = blk.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
            const dispMatch = blk.match(/class="[^"]*result__url[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
            pushResult(aMatch[2], targetHref, snipMatch?.[1] || '', dispMatch?.[1]);
            if (results.length >= 20) break;
          }
        }
      } catch {
        // DDG CAPTCHA / timeout -> seamless fallback below
      }

      // 2. Anti-CAPTCHA Fallback: DuckDuckGo Instant Answer + Yahoo Japan Organic Web Search (__NEXT_DATA__.algos)
      if (results.length === 0) {
        const [ddgIa, yahooWeb, wikiSearch] = await Promise.all([
          proxiedFetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&kl=jp-jp`, {
            headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
            signal: AbortSignal.timeout(3000),
          })
            .then(async (r) => (r.ok ? ((await r.json()) as Record<string, unknown>) : null))
            .catch(() => null),
          proxiedFetch(`https://search.yahoo.co.jp/search?p=${encodeURIComponent(q)}&ei=UTF-8`, {
            headers: {
              ...getStealthProxyHeaders(serverNumber, `https://search.yahoo.co.jp/search?p=${encodeURIComponent(q)}`, 'https://www.yahoo.co.jp/'),
            },
            signal: AbortSignal.timeout(5000),
          })
            .then(async (r) => (r.ok ? Buffer.from(await r.arrayBuffer()) : null))
            .catch(() => null),
          proxiedFetch(
            `https://ja.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=3&format=json&utf8=1`,
            {
              headers: { 'User-Agent': PRIVACY_USER_AGENTS[0], Accept: 'application/json' },
              signal: AbortSignal.timeout(3000),
            },
          )
            .then(async (r) => (r.ok ? ((await r.json()) as { query?: { search?: { title: string; snippet: string }[] } }) : null))
            .catch(() => null),
        ]);

        if (ddgIa && typeof ddgIa.AbstractURL === 'string' && ddgIa.AbstractURL) {
          pushResult(
            String(ddgIa.Heading || q),
            ddgIa.AbstractURL,
            String(ddgIa.AbstractText || ''),
            String(ddgIa.AbstractSource || ddgIa.AbstractURL),
          );
        }

        if (yahooWeb) {
          const { text: yHtml } = decodeBufferTextSafe(yahooWeb, 'text/html; charset=utf-8');
          const ndMatch = yHtml.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
          if (ndMatch) {
            try {
              const ndJson = JSON.parse(ndMatch[1]);
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const algos: any[] = ndJson?.props?.pageProps?.initialProps?.pageData?.algos || [];
              for (const item of algos) {
                if (!item?.url || !item?.title) continue;
                pushResult(
                  String(item.title),
                  String(item.url),
                  String(item.description || ''),
                  String(item.citeString || item.url),
                );
                if (results.length >= 20) break;
              }
            } catch {
              // ignore JSON parse error
            }
          }
        }

        if (results.length < 10 && Array.isArray(wikiSearch?.query?.search)) {
          for (const w of wikiSearch.query.search) {
            const wUrl = `https://ja.wikipedia.org/wiki/${encodeURIComponent(w.title.replace(/\s+/g, '_'))}`;
            pushResult(`${w.title} - Wikipedia`, wUrl, w.snippet || '', wUrl);
            if (results.length >= 20) break;
          }
        }
      }

      const elapsedMs = Math.round(performance.now() - t0);
      const payload: ProxySearchResponse = { ok: true, query: q, serverNumber, elapsedMs, results };
      if (results.length > 0) {
        cacheSet(cacheKey, payload, 120_000, `ddg-srv-${serverNumber}`);
      }
      res.setHeader('X-Cache', 'MISS');
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'DuckDuckGo検索に失敗しました' });
    }
  });

  app.get('/api/proxy/asset', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const srvRaw = Number(req.query.srv || 1);
    const serverNumber = ([1, 2, 3].includes(srvRaw) ? srvRaw : 1) as 1 | 2 | 3;
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    const cacheKey = `pxasset:v2:${serverNumber}:${crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)}`;
    const cached = cacheGet<{ buf: Buffer; ct: string }>(cacheKey);
    if (cached.hit && cached.data) {
      res.setHeader('Content-Type', cached.data.ct);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(cached.data.buf);
      return;
    }

    try {
      const { response, finalUrl } = await safeFetchWithRedirectAndCookieJar(rawUrl, serverNumber, 7000);
      if (!response.ok) {
        res.status(response.status).end();
        return;
      }
      const ct = (response.headers.get('content-type') || 'application/octet-stream').toLowerCase();
      if (ct.includes('javascript') || ct.includes('html')) {
        res.status(403).end();
        return;
      }
      let buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > 8_000_000) {
        res.status(413).end();
        return;
      }
      if (ct.includes('css')) {
        const cssText = buf.toString('utf8').replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, q, ref) => {
          const t = String(ref || '').trim();
          if (!t || t.startsWith('data:')) return full;
          try {
            const abs = new URL(t, finalUrl).toString();
            if (!/^https?:\/\//i.test(abs)) return full;
            return `url(${q}/api/proxy/asset?srv=${serverNumber}&url=${encodeURIComponent(abs)}${q})`;
          } catch {
            return full;
          }
        });
        buf = Buffer.from(cssText, 'utf8');
      } else if (ct.includes('svg')) {
        const safeSvg = buf
          .toString('utf8')
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
          .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
        buf = Buffer.from(safeSvg, 'utf8');
      }
      cacheSet(cacheKey, { buf, ct }, 600_000, 'proxy-asset');
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  function sendProxyRenderedResponse(
    res: express.Response,
    response: Response,
    finalUrl: string,
    serverNumber: 1 | 2 | 3,
    buf: Buffer,
  ): void {
    const ct = (response.headers.get('content-type') || 'text/html').toLowerCase();
    if (ct.startsWith('image/')) {
      res.setHeader('Content-Type', ct);
      res.send(buf);
      return;
    }
    if (ct.includes('application/pdf')) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline');
      res.send(buf);
      return;
    }
    const { text } = decodeBufferTextSafe(buf, ct);
    if (ct.includes('application/json') || ct.includes('text/plain') || ct.includes('text/xml') || ct.includes('application/xml')) {
      const formatted = ct.includes('json')
        ? (() => {
            try {
              return JSON.stringify(JSON.parse(text), null, 2);
            } catch {
              return text;
            }
          })()
        : text;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', "default-src 'self' data:; script-src 'none'; style-src 'unsafe-inline'; object-src 'none';");
      res.send(
        `<!doctype html><html><body style="margin:0;padding:24px;background:#0f172a;color:#e2e8f0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;"><div style="margin-bottom:12px;color:#38bdf8;font-weight:700;">${escapeHtml(finalUrl)} (${escapeHtml(ct)})</div><pre style="white-space:pre-wrap;word-break:break-word;background:#020617;padding:16px;border-radius:12px;border:1px solid #1e293b;">${escapeHtml(formatted)}</pre></body></html>`,
      );
      return;
    }

    const { html } = scrubAndRewriteHtmlForProxy(text, finalUrl, serverNumber);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self' data: blob:; script-src 'none'; style-src 'self' 'unsafe-inline' data:; img-src 'self' data: blob:; object-src 'none'; base-uri 'none';",
    );
    res.send(html);
  }

  app.get('/api/proxy/render', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const srvRaw = Number(req.query.srv || 2);
    const serverNumber = ([1, 2, 3].includes(srvRaw) ? srvRaw : 2) as 1 | 2 | 3;
    if (!rawUrl) {
      res.status(400).send('URL is required');
      return;
    }
    try {
      const { response, finalUrl, buffered } = await safeFetchWithRedirectAndCookieJar(rawUrl, serverNumber, 11_000);
      const buf = buffered || Buffer.from(await response.arrayBuffer());
      sendProxyRenderedResponse(res, response, finalUrl, serverNumber, buf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'サイトへ接続できませんでした';
      const isBlocked = /プライベート|ローカル|禁止|http:\/\/ と https:\/\/|Invalid URL/i.test(msg);
      res.status(isBlocked ? 403 : 502).send(
        `<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:28px;background:#0f172a;color:#e2e8f0;"><div style="max-width:600px;margin:24px auto;padding:20px;border:1px solid #334155;border-radius:12px;background:#1e293b;"><h3 style="margin:0 0 8px;color:#f87171;">プロキシ接続エラー</h3><p style="margin:0 0 12px;font-size:14px;">${escapeHtml(msg)}</p><p style="margin:0;font-size:12px;color:#94a3b8;">上部のサーバー切替 (1/2/3号機) で再試行すると接続できる場合があります。</p></div></body></html>`,
      );
    }
  });

  app.all('/api/proxy/submit', express.urlencoded({ extended: true, limit: '128kb' }), async (req, res) => {
    const src = req.method === 'POST' ? (req.body || {}) : req.query;
    const rawTarget = String(src.__proxy_target || '').trim();
    const srvRaw = Number(src.__proxy_srv || 2);
    const serverNumber = ([1, 2, 3].includes(srvRaw) ? srvRaw : 2) as 1 | 2 | 3;
    if (!rawTarget) {
      res.status(400).send('Missing target URL');
      return;
    }
    try {
      const targetParsed = await assertSafeExternalUrl(rawTarget);
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(src)) {
        if (k === '__proxy_target' || k === '__proxy_srv') continue;
        if (Array.isArray(v)) {
          for (const item of v) params.append(k, String(item));
        } else if (v !== undefined && v !== null) {
          params.append(k, String(v));
        }
      }

      if (req.method === 'POST') {
        const { response, finalUrl, buffered } = await safeFetchWithRedirectAndCookieJar(
          targetParsed.toString(),
          serverNumber,
          11_000,
          { method: 'POST', body: params.toString(), contentType: 'application/x-www-form-urlencoded' },
        );
        const buf = buffered || Buffer.from(await response.arrayBuffer());
        sendProxyRenderedResponse(res, response, finalUrl, serverNumber, buf);
      } else {
        for (const [k, v] of params.entries()) {
          targetParsed.searchParams.set(k, v);
        }
        res.redirect(302, `/api/proxy/render?srv=${serverNumber}&url=${encodeURIComponent(targetParsed.toString())}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'フォーム送信プロキシエラー';
      res.status(502).send(
        `<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:24px;background:#0f172a;color:#e2e8f0;"><h3>プロキシ送信エラー</h3><p>${escapeHtml(msg)}</p></body></html>`,
      );
    }
  });

  app.get('/api/proxy/inspect', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const srvRaw = Number(req.query.srv || 2);
    const serverNumber = ([1, 2, 3].includes(srvRaw) ? srvRaw : 2) as 1 | 2 | 3;
    if (!rawUrl) {
      res.status(400).json({ error: 'URL is required' });
      return;
    }
    const t0 = performance.now();
    try {
      const { response, finalUrl } = await safeFetchWithRedirectAndCookieJar(rawUrl, serverNumber, 9000);
      const ct = response.headers.get('content-type') || 'text/html';
      const buf = Buffer.from(await response.arrayBuffer());
      const { text, charset } = decodeBufferTextSafe(buf, ct);
      const { html, adsBlocked, title } = scrubAndRewriteHtmlForProxy(text, finalUrl, serverNumber);
      const bodyOnly = html
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const links: { text: string; url: string }[] = [];
      const seenLinks = new Set<string>();
      const linkRe = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let lm: RegExpExecArray | null;
      while ((lm = linkRe.exec(text)) !== null) {
        try {
          const abs = new URL(decodeHtmlEntitiesDeep(lm[1]), finalUrl).toString();
          if (!/^https?:\/\//i.test(abs) || seenLinks.has(abs)) continue;
          const label = decodeHtmlEntitiesDeep(lm[2].replace(/<[^>]+>/g, '').trim());
          if (!label || label.length < 2) continue;
          seenLinks.add(abs);
          links.push({ text: label.slice(0, 80), url: abs });
          if (links.length >= 24) break;
        } catch {
          // ignore
        }
      }
      const payload: ProxyInspectResponse = {
        ok: response.ok,
        url: rawUrl,
        finalUrl,
        title,
        serverNumber,
        statusCode: response.status,
        elapsedMs: Math.round(performance.now() - t0),
        adsBlockedCount: adsBlocked,
        charset,
        textExcerpt: bodyOnly.slice(0, 600),
        links,
        renderUrl: `/api/proxy/render?srv=${serverNumber}&url=${encodeURIComponent(finalUrl)}`,
      };
      res.json(payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'サイト情報の取得に失敗しました';
      const isBlocked = /プライベート|ローカル|禁止|http:\/\/ と https:\/\/|Invalid URL/i.test(msg);
      res.status(isBlocked ? 403 : 502).json({ error: msg });
    }
  });

  // Start all isolated Origin Servers on loopback 127.0.0.1:3001 - 3021 (15 YT + 3 Niconico + 3 Web Proxy)
  await Promise.all(
    ALL_RUNTIME_INSTANCES.map(
      (inst) =>
        new Promise<void>((resolve) => {
          const instApp = express();
          instApp.use(compression({ threshold: 512 }));
          instApp.use(express.json({ limit: '256kb' }));

          // Origin Isolation Guard: Rejects ANY direct access not signed by the Reverse Proxy Shield
          instApp.use((req, res, next) => {
            const token = req.headers['x-kuro-origin-token'];
            if (token !== ORIGIN_AUTH_TOKEN) {
              res.status(403).json({
                error: `オリジンサーバー ${inst.id} (:${inst.port}) への直接アクセスは遮断されました (403 Forbidden)。リバースプロキシ (:3000) 経由でアクセスしてください。`,
                originIsolated: true,
                instanceId: inst.id,
                port: inst.port,
              });
              return;
            }
            const nextCount = (instanceRequestCounts.get(inst.port) || 0) + 1;
            instanceRequestCounts.set(inst.port, nextCount);
            res.setHeader('X-Kuro-Instance-Id', inst.id);
            res.setHeader('X-Kuro-Instance-Port', String(inst.port));
            next();
          });

          instApp.get('/health', (_req, res) => {
            res.json({
              ok: true,
              serverNumber: inst.serverNumber,
              platform: inst.platform,
              id: inst.id,
              name: inst.name,
              port: inst.port,
              tier: inst.tier,
              handledRequests: instanceRequestCounts.get(inst.port) || 0,
              uptimeSec: Math.round((Date.now() - START_TIME) / 1000),
              ...getNodeTtlFields(inst.port),
            });
          });

          instApp.use(originRouter);

          instApp.listen(inst.port, ORIGIN_HOST, () => {
            resolve();
          });
        }),
    ),
  );
  console.log(
    `SushiTube 21 Dedicated Servers isolated on http://${ORIGIN_HOST}:3001-3021 (15 YouTube + 3 Niconico + 3 Stealth Proxy)`,
  );

  // Background Anubis & Node warm-up so first stream request is instant
  const warmUpTimer = setTimeout(() => {
    solveAnubisForOrigin(`${POKETUBE_BASE}/watch?v=aqz-KE-bpKQ`).catch(() => {});
    buildLiveServersSnapshot().catch(() => {});
  }, 1500);
  warmUpTimer.unref?.();

  const periodicRefreshTimer = setInterval(() => {
    buildLiveServersSnapshot().catch(() => {});
  }, 120_000);
  periodicRefreshTimer.unref?.();

  // -------------------------------------------------------------------------
  // 2. Public API Gateway, Reverse Proxy Shield & Web UI Host (0.0.0.0:3000)
  // -------------------------------------------------------------------------
  const proxyApp = express();
  const corsConfig = cors({
    origin: '*',
    methods: ['GET', 'POST', 'HEAD', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Range', 'Accept', 'Origin', 'Authorization'],
    exposedHeaders: [
      'X-Cache',
      'X-Response-Time',
      'X-Upstream-Node',
      'X-Proxy-Shield',
      'X-Origin-Protected',
      'X-Kuro-Routed-Port',
      'X-Kuro-Instance-Id',
      'X-Kuro-Server-Id',
      'X-Stream-Mode',
      'X-Stream-Cache',
      'X-Stream-Quality',
      'X-Stream-Codec',
      'Content-Range',
      'Content-Length',
      'Accept-Ranges',
    ],
  });
  proxyApp.use(corsConfig);
  proxyApp.options('*', corsConfig);

  // Global Security Headers on every Proxy response
  proxyApp.use((_req, res, next) => {
    res.setHeader('X-Proxy-Shield', 'active');
    res.setHeader('X-Origin-Protected', 'true');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // 独自 API 3: GET /api/kuro/edge-shield & POST /api/kuro/edge-shield/rules & bypass test
  proxyApp.get('/api/kuro/edge-shield', (_req, res) => {
    const t0 = performance.now();
    const payload: KuroEdgeShieldResponse = {
      status: 'PROTECTED',
      originAddress: `${ORIGIN_HOST}:3001-3018 (15 YouTube + 3 Niconico サーバー隔離)`,
      proxyAddress: `0.0.0.0:${PORT} (YouTube完全再現UI + リバースプロキシゲートウェイ)`,
      originIsolationActive: true,
      rules: { ...shieldRules },
      counters: { ...shieldCounters },
      recentLogs: shieldAuditLog.slice(0, 30),
    };
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-proxy-shield');
    res.setHeader('X-Response-Time', `${Math.max(0.05, performance.now() - t0).toFixed(2)}ms`);
    res.json(payload);
  });

  proxyApp.post('/api/kuro/edge-shield/rules', express.json(), (req, res) => {
    const body = req.body as Partial<ShieldRules>;
    if (typeof body?.rateLimitPerMinute === 'number' && body.rateLimitPerMinute >= 10 && body.rateLimitPerMinute <= 2000) {
      shieldRules.rateLimitPerMinute = Math.round(body.rateLimitPerMinute);
    }
    if (typeof body?.wafStrictMode === 'boolean') {
      shieldRules.wafStrictMode = body.wafStrictMode;
    }
    if (typeof body?.stripClientHeaders === 'boolean') {
      shieldRules.stripClientHeaders = body.stripClientHeaders;
    }
    res.setHeader('X-Cache', 'DYNAMIC');
    res.setHeader('X-Upstream-Node', 'kuro-proxy-shield');
    res.json({ ok: true, rules: { ...shieldRules } });
  });

  // Live Verification Endpoint: Attempts direct connection to 127.0.0.1:3001 WITHOUT proxy token
  proxyApp.post('/api/kuro/edge-shield/test-origin-bypass', async (_req, res) => {
    const t0 = performance.now();
    try {
      const directRes = await fetch(`http://${ORIGIN_HOST}:${ORIGIN_PORT}/api/v1/stats`, {
        signal: AbortSignal.timeout(2000),
      });
      const body = await directRes.json();
      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      recordAudit({
        method: 'GET',
        path: '/api/v1/stats (直接接続テスト)',
        clientIpMasked: '127.0.*.*',
        action: 'WAF_BLOCKED',
        statusCode: directRes.status,
        latencyMs,
        reason: 'Proxy署名トークンなしのためオリジンが拒否',
      });
      res.json({
        blocked: directRes.status === 403,
        originStatus: directRes.status,
        latencyMs,
        originResponse: body,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Test failed' });
    }
  });

  // Reverse Proxy Shield Middleware forwarding /api/* and /latest_version across 18 Origin Stream Servers (3001-3018)
  proxyApp.use(['/api', '/latest_version'], (req, res) => {
    const reqStart = performance.now();
    const rawIp = req.ip || req.socket.remoteAddress || '127.0.0.1';
    const maskedIp = maskIp(rawIp);

    const isLightweightMedia =
      req.originalUrl.startsWith('/api/v1/thumbnail/') ||
      req.originalUrl.startsWith('/api/v1/media-proxy') ||
      req.originalUrl.startsWith('/api/v1/search/suggestions') ||
      req.originalUrl.startsWith('/api/pixiv/image-proxy') ||
      req.originalUrl.startsWith('/api/niconico/thumbnail-proxy') ||
      req.originalUrl.startsWith('/api/niconico/hls-proxy') ||
      req.originalUrl.startsWith('/api/manga/image-proxy') ||
      req.originalUrl.startsWith('/api/proxy/asset') ||
      req.originalUrl.startsWith('/api/proxy/suggest') ||
      req.originalUrl.startsWith('/api/proxy/render') ||
      req.originalUrl.startsWith('/api/proxy/submit') ||
      req.originalUrl.includes('/hls/') ||
      req.originalUrl.includes('/hls-gen/');

    // 1. WAF Inspection
    if (shieldRules.wafStrictMode) {
      const threat = detectWafThreat(req);
      if (threat) {
        shieldCounters.totalProxied += 1;
        shieldCounters.wafBlocked += 1;
        const ms = Math.round((performance.now() - reqStart) * 100) / 100;
        recordAudit({
          method: req.method,
          path: req.originalUrl,
          clientIpMasked: maskedIp,
          action: 'WAF_BLOCKED',
          statusCode: 403,
          latencyMs: ms,
          reason: threat,
        });
        res.status(403).json({
          error: `プロキシ WAF により遮断されました: ${threat}`,
          shieldAction: 'WAF_BLOCKED',
        });
        return;
      }
    }

    // 2. Sliding-Window Rate Limiter
    if (!isLightweightMedia) {
      const rate = checkRateLimit(rawIp);
      if (!rate.allowed) {
        shieldCounters.totalProxied += 1;
        shieldCounters.rateLimited += 1;
        const ms = Math.round((performance.now() - reqStart) * 100) / 100;
        recordAudit({
          method: req.method,
          path: req.originalUrl,
          clientIpMasked: maskedIp,
          action: 'RATE_LIMITED',
          statusCode: 429,
          latencyMs: ms,
          reason: `レート制限超過 (${shieldRules.rateLimitPerMinute} req/min)`,
        });
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({
          error: 'プロキシ レート制限を超過しました。しばらく待ってから再試行してください。',
          retryAfterSeconds: rate.retryAfterSec,
        });
        return;
      }
    }

    // 3. Header Sanitization + Signed Origin Forwarding across 18 Stream Servers
    const forwardHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'connection') continue;
      if (
        shieldRules.stripClientHeaders &&
        (lower === 'x-forwarded-for' ||
          lower === 'x-real-ip' ||
          lower === 'via' ||
          lower === 'cookie' ||
          lower === 'referer')
      ) {
        continue;
      }
      forwardHeaders[k] = v;
    }
    forwardHeaders['x-kuro-origin-token'] = ORIGIN_AUTH_TOKEN;
    const publicProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const publicHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (typeof req.headers.origin === 'string' && req.headers.origin.startsWith('http')) {
      forwardHeaders['x-kuro-public-origin'] = req.headers.origin;
    } else if (publicHost) {
      forwardHeaders['x-kuro-public-origin'] = `${publicProto}://${publicHost}`;
    }

    const candidatePorts = pickOriginPortForPath(req.originalUrl);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';

    const forwardToPort = (attemptIdx: number, bufferedBody?: Buffer) => {
      const targetPort = candidatePorts[attemptIdx];
      const proxyReq = http.request(
        {
          hostname: ORIGIN_HOST,
          port: targetPort,
          path: req.originalUrl,
          method: req.method,
          headers: forwardHeaders,
        },
        (proxyRes) => {
          const statusCode = proxyRes.statusCode || 502;
          const xCache = String(proxyRes.headers['x-cache'] || '');

          if (!isLightweightMedia) {
            shieldCounters.totalProxied += 1;
            if (xCache === 'HIT') {
              shieldCounters.cacheHits += 1;
            } else {
              shieldCounters.allowed += 1;
            }
            const ms = Math.round((performance.now() - reqStart) * 100) / 100;
            recordAudit({
              method: req.method,
              path: req.originalUrl,
              clientIpMasked: maskedIp,
              action: xCache === 'HIT' ? 'CACHE_HIT' : 'ALLOW',
              statusCode,
              latencyMs: ms,
            });
          }

          res.status(statusCode);
          for (const [hk, hv] of Object.entries(proxyRes.headers)) {
            if (hv !== undefined && hk.toLowerCase() !== 'transfer-encoding') {
              res.setHeader(hk, hv);
            }
          }
          res.setHeader('X-Kuro-Routed-Port', String(targetPort));
          proxyRes.pipe(res);
        },
      );

      proxyReq.on('error', (err) => {
        if (!res.headersSent && !hasBody && attemptIdx + 1 < Math.min(3, candidatePorts.length)) {
          forwardToPort(attemptIdx + 1, bufferedBody);
          return;
        }
        if (!res.headersSent) {
          res.status(502).json({ error: `プロキシ転送エラー: ${err.message}` });
        }
      });

      res.on('close', () => {
        if (!res.writableEnded && !proxyReq.destroyed) proxyReq.destroy();
      });

      if (hasBody) {
        req.pipe(proxyReq);
      } else {
        proxyReq.end();
      }
    };

    forwardToPort(0);
  });

  // Health & Cluster Status JSON Endpoint
  proxyApp.get('/health', (_req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json({
      ok: true,
      service: 'KuroStream Full-Stack YouTube/Pixiv/Niconico Portal',
      mode: process.env.NODE_ENV === 'production' ? 'production-spa' : 'vite-dev-spa',
      uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
      gatewayPort: PORT,
      youtubeServers: ORIGIN_INSTANCES.map((s) => ({
        serverNumber: s.serverNumber,
        id: s.id,
        name: s.name,
        port: s.port,
        tier: s.tier,
        handledRequests: instanceRequestCounts.get(s.port) || 0,
        ...getNodeTtlFields(s.port),
      })),
      niconicoServers: NICONICO_ORIGIN_INSTANCES.map((s) => ({
        serverNumber: s.serverNumber,
        id: s.id,
        name: s.name,
        port: s.port,
        tier: s.tier,
        handledRequests: instanceRequestCounts.get(s.port) || 0,
        ...getNodeTtlFields(s.port),
      })),
    });
  });

  // Mount Vite SPA in Dev OR static dist/ in Production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    proxyApp.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    proxyApp.use(express.static(distDir));
    proxyApp.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  proxyApp.listen(PORT, '0.0.0.0', () => {
    console.log(
      `KuroStream YouTube UI + Gateway listening on http://0.0.0.0:${PORT} -> 18 Stream Servers ${ORIGIN_HOST}:3001-3018`,
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start KuroStream server:', err);
  process.exit(1);
});
