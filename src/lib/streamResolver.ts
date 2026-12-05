import type {
  AdaptiveFormat,
  ExternalRecoveryAttempt,
  ExternalRecoveryResponse,
  FormatStream,
} from '../types/invidious';

const BROWSER_CORS_INVIDIOUS = [
  'https://yt.chocolatemoo53.com',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://invidious.perennialte.ch',
  'https://invidious.fdn.fr',
  'https://yewtu.be',
  'https://iv.melmac.space',
  'https://invidious.jing.rocks',
  'https://invidious.snopyta.org',
  'https://invidious.tiekoetter.com',
];

const BROWSER_CORS_PIPED = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.adminforge.de',
  'https://api.piped.private.coffee',
  'https://pipedapi.moomoo.me',
  'https://pipedapi.darkness.services',
  'https://pipedapi.syncpundit.io',
  'https://pipedapi-libre.kavin.rocks',
];

let cachedDynamicPools: { invidious: string[]; piped: string[]; fetchedAt: number } | null = null;
const hostScoreMap = new Map<string, number>();

function bumpHostScore(url: string, delta: number): void {
  const clean = url.replace(/\/+$/, '');
  const cur = hostScoreMap.get(clean) ?? 50;
  hostScoreMap.set(clean, Math.max(0, Math.min(100, cur + delta)));
}

function rankHosts(hosts: string[]): string[] {
  return [...new Set(hosts.map((h) => h.replace(/\/+$/, '')))].sort(
    (a, b) => (hostScoreMap.get(b) ?? 50) - (hostScoreMap.get(a) ?? 50),
  );
}

function reportLiveNodeToServer(
  url: string,
  category: 'invidious' | 'zernio' | 'piped',
  ok: boolean,
  streamVerified: boolean,
  latencyMs: number,
): void {
  fetch('/api/kuro/nodes/report-live', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, category, ok, streamVerified, latencyMs }),
  }).catch(() => {});
}

async function fetchDynamicLivePools(): Promise<{ invidious: string[]; piped: string[] }> {
  if (cachedDynamicPools && Date.now() - cachedDynamicPools.fetchedAt < 120_000) {
    return {
      invidious: rankHosts(cachedDynamicPools.invidious),
      piped: rankHosts(cachedDynamicPools.piped),
    };
  }
  const mergedInv = new Set<string>(BROWSER_CORS_INVIDIOUS);
  const mergedPiped = new Set<string>(BROWSER_CORS_PIPED);

  await Promise.allSettled([
    fetch('https://api.invidious.io/instances.json?sort_by=health', {
      signal: AbortSignal.timeout(3000),
    }).then(async (res) => {
      if (!res.ok) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const list = (await res.json()) as [string, any][];
      for (const [, meta] of list) {
        if (meta?.type === 'https' && meta?.api && typeof meta?.uri === 'string') {
          mergedInv.add(meta.uri.replace(/\/+$/, ''));
        }
        if (mergedInv.size >= 20) break;
      }
    }),
    fetch('https://piped-instances.kavin.rocks', {
      signal: AbortSignal.timeout(3000),
    }).then(async (res) => {
      if (!res.ok) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const list = (await res.json()) as any[];
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (typeof item?.api_url === 'string' && item.api_url.startsWith('https://')) {
          mergedPiped.add(item.api_url.replace(/\/+$/, ''));
        }
        if (mergedPiped.size >= 14) break;
      }
    }),
  ]);

  const invidious = rankHosts([...mergedInv]);
  const piped = rankHosts([...mergedPiped]);
  cachedDynamicPools = { invidious, piped, fetchedAt: Date.now() };
  return { invidious, piped };
}

export interface BrowserResolvedStreams {
  adaptiveFormats: AdaptiveFormat[];
  formatStreams: FormatStream[];
  hlsManifestUrl?: string;
  hlsProxyUrl?: string;
  sourceHost: string;
  category?: 'invidious' | 'zernio' | 'piped';
  attempts?: ExternalRecoveryAttempt[];
}

export async function syncResolvedStreamsToServer(
  videoId: string,
  resolved: BrowserResolvedStreams,
): Promise<void> {
  try {
    await fetch(`/api/v1/streams/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId,
        adaptiveFormats: resolved.adaptiveFormats,
        formatStreams: resolved.formatStreams,
        hlsManifestUrl: resolved.hlsManifestUrl,
        sourceHost: resolved.sourceHost,
      }),
    });
  } catch {
    // non-fatal background cache sync
  }
}

function mapInvidiousPayload(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  d: any,
  videoId: string,
  sourceHost: string,
  category: 'invidious' | 'zernio' | 'piped' = 'invidious',
): BrowserResolvedStreams {
  const adaptiveRaw = Array.isArray(d?.adaptiveFormats) ? d.adaptiveFormats : [];
  const formatsRaw = Array.isArray(d?.formatStreams) ? d.formatStreams : [];
  const hlsUrl = typeof d?.hlsUrl === 'string' && d.hlsUrl ? d.hlsUrl : undefined;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adaptiveFormats: AdaptiveFormat[] = adaptiveRaw.map((f: any) => {
    const rawUrl = String(f.url || '');
    const srcQ = rawUrl.startsWith('http') ? `&src=${encodeURIComponent(rawUrl)}` : '';
    return {
      bitrate: String(f.bitrate || '0'),
      url: rawUrl,
      proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(f.itag || ''))}${srcQ}`,
      itag: String(f.itag || ''),
      type: String(f.type || ''),
      container: String(f.container || 'mp4'),
      encoding: String(f.encoding || ''),
      qualityLabel: String(f.qualityLabel || ''),
      resolution: String(f.resolution || f.qualityLabel || ''),
      fps: typeof f.fps === 'number' ? f.fps : undefined,
      audioQuality: f.audioQuality,
      audioChannels: f.audioChannels,
    };
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const formatStreams: FormatStream[] = formatsRaw.map((f: any) => {
    const rawUrl = String(f.url || '');
    const srcQ = rawUrl.startsWith('http') ? `&src=${encodeURIComponent(rawUrl)}` : '';
    return {
      url: rawUrl,
      proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(f.itag || ''))}${srcQ}`,
      itag: String(f.itag || ''),
      type: String(f.type || ''),
      quality: String(f.quality || ''),
      container: String(f.container || 'mp4'),
      encoding: String(f.encoding || 'h264'),
      qualityLabel: String(f.qualityLabel || ''),
      resolution: String(f.resolution || f.qualityLabel || ''),
    };
  });

  const hlsProxyUrl = hlsUrl
    ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(hlsUrl)}`
    : adaptiveFormats.length > 0 || formatStreams.length > 0
      ? `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`
      : undefined;

  return {
    adaptiveFormats,
    formatStreams,
    hlsManifestUrl: hlsUrl,
    hlsProxyUrl,
    sourceHost,
    category,
  };
}

function mapPipedPayload(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  d: any,
  videoId: string,
  sourceHost: string,
  category: 'piped' | 'zernio' = 'piped',
): BrowserResolvedStreams {
  const vList = Array.isArray(d?.videoStreams) ? d.videoStreams : [];
  const aList = Array.isArray(d?.audioStreams) ? d.audioStreams : [];
  const hlsUrl = typeof d?.hls === 'string' && d.hls ? d.hls : undefined;

  const formatStreams: FormatStream[] = vList
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((v: any) => !v.videoOnly && v.url)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((v: any) => {
      const rawUrl = String(v.url);
      return {
        url: rawUrl,
        proxyUrl: `/api/v1/stream/googlevideo/${encodeURIComponent(videoId)}?itag=${encodeURIComponent(String(v.itag || v.quality || '22'))}&src=${encodeURIComponent(rawUrl)}`,
        itag: String(v.itag || v.quality || '22'),
        type: String(v.mimeType || 'video/mp4'),
        quality: String(v.quality || ''),
        container: String(v.format || 'mp4').toLowerCase(),
        encoding: String(v.codec || 'h264'),
        qualityLabel: String(v.quality || ''),
        resolution: String(v.quality || ''),
      };
    });

  const adaptiveFormats: AdaptiveFormat[] = [
    ...vList
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((v: any) => v.videoOnly && v.url)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((v: any) => {
        const rawUrl = String(v.url);
        return {
          bitrate: String(v.bitrate || '0'),
          url: rawUrl,
          proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(v.itag || `v_${v.quality}`))}&src=${encodeURIComponent(rawUrl)}`,
          itag: String(v.itag || `v_${v.quality}`),
          type: String(v.mimeType || 'video/mp4'),
          container: String(v.format || 'mp4').toLowerCase(),
          encoding: String(v.codec || ''),
          qualityLabel: String(v.quality || ''),
          resolution: String(v.quality || ''),
          fps: typeof v.fps === 'number' ? v.fps : undefined,
        };
      }),
    ...aList
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((a: any) => a.url)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((a: any) => {
        const rawUrl = String(a.url);
        return {
          bitrate: String(a.bitrate || '0'),
          url: rawUrl,
          proxyUrl: `/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(String(a.itag || `a_${a.bitrate}`))}&src=${encodeURIComponent(rawUrl)}`,
          itag: String(a.itag || `a_${a.bitrate}`),
          type: String(a.mimeType || 'audio/mp4'),
          container: String(a.format || 'm4a').toLowerCase(),
          encoding: String(a.codec || 'opus'),
          qualityLabel: String(a.quality || 'Audio'),
          resolution: '',
          audioQuality: String(a.quality || 'AUDIO_QUALITY_MEDIUM'),
        };
      }),
  ];

  const hlsProxyUrl = hlsUrl
    ? `/api/v1/stream/hls-proxy?url=${encodeURIComponent(hlsUrl)}`
    : adaptiveFormats.length > 0 || formatStreams.length > 0
      ? `/api/v1/stream/hls-gen/${encodeURIComponent(videoId)}/index.m3u8`
      : undefined;

  return {
    adaptiveFormats,
    formatStreams,
    hlsManifestUrl: hlsUrl,
    hlsProxyUrl,
    sourceHost,
    category,
  };
}

export async function resolveStreamsFromBrowserIp(
  videoId: string,
  customInvidiousUrl?: string,
  customZernioUrl?: string,
): Promise<BrowserResolvedStreams | null> {
  const { invidious: dynamicInv, piped: dynamicPiped } = await fetchDynamicLivePools();
  const invHosts = customInvidiousUrl
    ? [customInvidiousUrl.replace(/\/+$/, ''), ...dynamicInv]
    : dynamicInv;

  const tasks: Promise<BrowserResolvedStreams>[] = [];

  for (const base of [...new Set(invHosts)].slice(0, 14)) {
    tasks.push(
      (async () => {
        const t0 = performance.now();
        try {
          const r = await fetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`, {
            signal: AbortSignal.timeout(4500),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const d = (await r.json()) as any;
          const adaptiveRaw = Array.isArray(d?.adaptiveFormats) ? d.adaptiveFormats : [];
          const formatsRaw = Array.isArray(d?.formatStreams) ? d.formatStreams : [];
          const hlsUrl = typeof d?.hlsUrl === 'string' && d.hlsUrl ? d.hlsUrl : undefined;
          if (adaptiveRaw.length === 0 && formatsRaw.length === 0 && !hlsUrl) {
            throw new Error('empty');
          }
          const ms = Math.max(1, Math.round(performance.now() - t0));
          bumpHostScore(base, 20);
          reportLiveNodeToServer(base, 'invidious', true, true, ms);
          return mapInvidiousPayload(
            d,
            videoId,
            `invidious:${base.replace(/^https?:\/\//, '')}`,
            'invidious',
          );
        } catch (err) {
          bumpHostScore(base, -15);
          throw err;
        }
      })(),
    );
  }

  // Zernio custom / Piped external servers
  const zernioAndPiped = customZernioUrl
    ? [customZernioUrl.replace(/\/+$/, ''), ...dynamicPiped]
    : dynamicPiped;

  for (const base of [...new Set(zernioAndPiped)].slice(0, 12)) {
    const isCustomZernio = Boolean(customZernioUrl && base === customZernioUrl.replace(/\/+$/, ''));
    const cat: 'zernio' | 'piped' = isCustomZernio || base.includes('zernio') ? 'zernio' : 'piped';
    tasks.push(
      (async () => {
        const t0 = performance.now();
        try {
          let r = await fetch(`${base}/streams/${encodeURIComponent(videoId)}`, {
            signal: AbortSignal.timeout(4500),
          });
          if (!r.ok && cat === 'zernio') {
            r = await fetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`, {
              signal: AbortSignal.timeout(4500),
            });
          }
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const d = (await r.json()) as any;
          if (Array.isArray(d?.adaptiveFormats) || Array.isArray(d?.formatStreams)) {
            if (!d.adaptiveFormats?.length && !d.formatStreams?.length && !d.hlsUrl) throw new Error('empty');
            const ms = Math.max(1, Math.round(performance.now() - t0));
            bumpHostScore(base, 20);
            reportLiveNodeToServer(base, cat, true, true, ms);
            return mapInvidiousPayload(
              d,
              videoId,
              `${cat}:${base.replace(/^https?:\/\//, '')}`,
              cat,
            );
          }
          const vList = Array.isArray(d?.videoStreams) ? d.videoStreams : [];
          const aList = Array.isArray(d?.audioStreams) ? d.audioStreams : [];
          const hlsUrl = typeof d?.hls === 'string' && d.hls ? d.hls : undefined;
          if (vList.length === 0 && aList.length === 0 && !hlsUrl) throw new Error('empty');
          const ms = Math.max(1, Math.round(performance.now() - t0));
          bumpHostScore(base, 20);
          reportLiveNodeToServer(base, cat, true, true, ms);
          return mapPipedPayload(
            d,
            videoId,
            `${cat}:${base.replace(/^https?:\/\//, '')}`,
            cat,
          );
        } catch (err) {
          bumpHostScore(base, -15);
          throw err;
        }
      })(),
    );
  }

  try {
    const winner = await Promise.any(tasks);
    syncResolvedStreamsToServer(videoId, winner).catch(() => {});
    return winner;
  } catch {
    return null;
  }
}

// Comprehensive auto-recovery searching BOTH living server-side & browser-side Invidious + Zernio/Piped nodes
export async function recoverPlaybackFromExternalNodes(
  videoId: string,
  customInvidiousUrl?: string,
  customZernioUrl?: string,
): Promise<{
  resolved: BrowserResolvedStreams | null;
  serverReport: ExternalRecoveryResponse | null;
}> {
  const [browserResult, serverRes] = await Promise.allSettled([
    resolveStreamsFromBrowserIp(videoId, customInvidiousUrl, customZernioUrl),
    fetch(`/api/kuro/external-recover/${encodeURIComponent(videoId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customInvidiousUrl: customInvidiousUrl || '',
        customZernioUrl: customZernioUrl || '',
      }),
      signal: AbortSignal.timeout(9500),
    }).then(async (r) => (r.ok ? ((await r.json()) as ExternalRecoveryResponse) : null)),
  ]);

  const browserWin = browserResult.status === 'fulfilled' ? browserResult.value : null;
  const serverWin = serverRes.status === 'fulfilled' ? serverRes.value : null;

  if (
    browserWin &&
    (browserWin.adaptiveFormats.length > 0 ||
      browserWin.formatStreams.length > 0 ||
      browserWin.hlsManifestUrl)
  ) {
    return {
      resolved: {
        ...browserWin,
        attempts: serverWin?.attempts,
      },
      serverReport: serverWin,
    };
  }

  if (
    serverWin?.ok &&
    (serverWin.adaptiveFormats.length > 0 ||
      serverWin.formatStreams.length > 0 ||
      serverWin.hlsManifestUrl)
  ) {
    return {
      resolved: {
        adaptiveFormats: serverWin.adaptiveFormats,
        formatStreams: serverWin.formatStreams,
        hlsManifestUrl: serverWin.hlsManifestUrl,
        hlsProxyUrl: serverWin.hlsProxyUrl,
        sourceHost: serverWin.recoveredFrom || 'external-server',
        category: serverWin.serverCategory || 'invidious',
        attempts: serverWin.attempts,
      },
      serverReport: serverWin,
    };
  }

  return {
    resolved: null,
    serverReport: serverWin,
  };
}

export async function probeExternalNodeFromBrowser(
  url: string,
): Promise<{ reachable: boolean; latencyMs: number | null }> {
  if (!url || !url.startsWith('http')) {
    return { reachable: true, latencyMs: 1 };
  }
  const clean = url.replace(/\/+$/, '');
  const testTargets = [
    `${clean}/api/v1/stats`,
    `${clean}/trending?region=JP`,
    clean,
  ];
  const t0 = performance.now();
  for (const target of testTargets) {
    try {
      const r = await fetch(target, { signal: AbortSignal.timeout(3000) });
      if (r.ok) {
        const ms = Math.max(1, Math.round(performance.now() - t0));
        bumpHostScore(clean, 10);
        return { reachable: true, latencyMs: ms };
      }
    } catch {
      // try next probe path
    }
  }
  return { reachable: false, latencyMs: null };
}

export function triggerDirectDownload(url: string, filename: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}
