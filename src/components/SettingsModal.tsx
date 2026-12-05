import { useEffect, useState } from 'react';
import { Flame, Languages, RefreshCw, ShieldCheck, Tv, X } from 'lucide-react';
import {
  DEFAULT_APP_SETTINGS,
  TRANSLATION_LANG_OPTIONS,
  useAppSettings,
} from '../lib/appSettings';
import type { StreamConfigStatus, TargetTranslationLang } from '../types/invidious';
import { probeApi } from '../lib/api';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
}

export function SettingsModal({ open, onClose }: SettingsModalProps) {
  const [settings, updateSettings] = useAppSettings();
  const [customInv, setCustomInv] = useState(settings.customInvidiousUrl);
  const [customZernio, setCustomZernio] = useState(settings.customZernioUrl);
  const [pixivCookieInput, setPixivCookieInput] = useState('');
  const [hasPixivCookie, setHasPixivCookie] = useState(false);
  const [savingPixivCookie, setSavingPixivCookie] = useState(false);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  useEffect(() => {
    setCustomInv(settings.customInvidiousUrl);
    setCustomZernio(settings.customZernioUrl);
    if (open) {
      probeApi<StreamConfigStatus>('/api/v1/config/stream')
        .then((res) => setHasPixivCookie(Boolean(res.data.hasPixivCookie)))
        .catch(() => {});
    }
  }, [settings.customInvidiousUrl, settings.customZernioUrl, open]);

  if (!open) return null;

  const handleSaveUrls = (e: React.FormEvent) => {
    e.preventDefault();
    updateSettings({
      customInvidiousUrl: customInv,
      customZernioUrl: customZernio,
    });
    setSavedNote('外部サーバーURLを保存しました');
    window.setTimeout(() => setSavedNote(null), 1800);
  };

  const handleSavePixivCookie = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPixivCookie(true);
    try {
      const res = await probeApi<StreamConfigStatus>('/api/v1/config/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pixivCookie: pixivCookieInput.trim() }),
      });
      setHasPixivCookie(Boolean(res.data.hasPixivCookie));
      setPixivCookieInput('');
      setSavedNote('Pixiv Cookie設定をメモリに反映しました');
      window.setTimeout(() => setSavedNote(null), 2000);
    } finally {
      setSavingPixivCookie(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="寿司tube アプリ設定"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-200 dark:border-[#2a2a2a] bg-white dark:bg-[#181818] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 dark:border-[#2a2a2a] px-5 py-4">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-base font-bold text-[#0f0f0f] dark:text-white">
              寿司tube 設定 (自動翻訳 · 外部復旧 · Pixiv · ニコニコ)
            </h2>
            <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
              YouTube / Pixiv / ニコニコ / エロ漫画 / 検索すべてに設定が即時反映されます。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="設定を閉じる"
            className="flex h-11 w-11 items-center justify-center rounded-full text-[#606060] hover:bg-[#f2f2f2] dark:text-[#aaaaaa] dark:hover:bg-[#272727]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="kuro-scroll flex flex-col gap-5 overflow-y-auto p-5">
          {/* Section 1: Universal Auto Translation */}
          <section className="flex flex-col gap-3 rounded-xl border border-zinc-200 dark:border-[#2a2a2a] bg-[#f8f8f8] dark:bg-[#121212] p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Languages className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0" />
                <div>
                  <h3 className="text-sm font-semibold text-[#0f0f0f] dark:text-white">
                    全プラットフォーム 自動翻訳
                  </h3>
                  <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                    英語等のタイトル・概要欄・タグ・コメント・返信・検索結果を自動翻訳します。
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => updateSettings({ autoTranslateEnabled: !settings.autoTranslateEnabled })}
                className={`min-h-[40px] rounded-full px-4 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  settings.autoTranslateEnabled
                    ? 'bg-blue-600 text-white'
                    : 'border border-zinc-300 dark:border-[#3a3a3a] bg-white dark:bg-[#222222] text-[#0f0f0f] dark:text-[#f1f1f1]'
                }`}
              >
                {settings.autoTranslateEnabled ? 'ON' : 'OFF'}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-zinc-200/70 dark:border-[#2a2a2a]">
              <label className="flex flex-col gap-1.5 text-xs">
                <span className="font-medium text-[#606060] dark:text-[#aaaaaa]">翻訳先言語</span>
                <select
                  value={settings.targetLang}
                  onChange={(e) =>
                    updateSettings({ targetLang: e.target.value as TargetTranslationLang })
                  }
                  className="h-11 rounded-lg border border-zinc-200 dark:border-[#303030] bg-white dark:bg-[#1c1c1c] px-3 text-xs font-medium"
                >
                  {TRANSLATION_LANG_OPTIONS.map((opt) => (
                    <option key={opt.code} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="flex flex-col justify-center gap-2 text-xs">
                <label className="flex min-h-[28px] items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.translateTitles}
                    onChange={(e) => updateSettings({ translateTitles: e.target.checked })}
                    className="h-4 w-4 accent-blue-600"
                  />
                  <span>タイトル・漫画名・タグを翻訳</span>
                </label>
                <label className="flex min-h-[28px] items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.translateDescriptions}
                    onChange={(e) => updateSettings({ translateDescriptions: e.target.checked })}
                    className="h-4 w-4 accent-blue-600"
                  />
                  <span>概要欄・Pixiv説明を翻訳</span>
                </label>
                <label className="flex min-h-[28px] items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.translateComments}
                    onChange={(e) => updateSettings({ translateComments: e.target.checked })}
                    className="h-4 w-4 accent-blue-600"
                  />
                  <span>コメント・返信を翻訳</span>
                </label>
                <label className="flex min-h-[28px] items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.translateCaptions}
                    onChange={(e) => updateSettings({ translateCaptions: e.target.checked })}
                    className="h-4 w-4 accent-blue-600"
                  />
                  <span>字幕トラックを翻訳</span>
                </label>
              </div>
            </div>
          </section>

          {/* Section 2: Pixiv R-18 & Cookie + Niconico Danmaku */}
          <section className="flex flex-col gap-3 rounded-xl border border-zinc-200 dark:border-[#2a2a2a] bg-[#f8f8f8] dark:bg-[#121212] p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Flame className="h-4 w-4 text-[#0096fa] shrink-0" />
                <div>
                  <h3 className="text-sm font-semibold text-[#0f0f0f] dark:text-white">
                    Pixiv R-18 表示設定 ＆ 認証Cookie (任意)
                  </h3>
                  <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                    {hasPixivCookie
                      ? 'Pixiv PHPSESSID 認証済み（公式R-18ランキング直結）'
                      : 'Cookie無しでもR-18高画質画像を表示可能。PHPSESSID入力でPixiv公式にも直結。'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => updateSettings({ pixivR18Enabled: !settings.pixivR18Enabled })}
                className={`min-h-[40px] rounded-full px-4 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  settings.pixivR18Enabled
                    ? 'bg-[#ff0033] text-white'
                    : 'border border-zinc-300 dark:border-[#3a3a3a] bg-white dark:bg-[#222222]'
                }`}
              >
                {settings.pixivR18Enabled ? 'R-18: 有効' : 'R-18: 無効'}
              </button>
            </div>

            <form onSubmit={handleSavePixivCookie} className="flex gap-2">
              <input
                type="password"
                value={pixivCookieInput}
                onChange={(e) => setPixivCookieInput(e.target.value)}
                placeholder="PHPSESSID=... (任意・メモリのみ保持)"
                className="h-11 flex-1 rounded-lg border border-zinc-200 dark:border-[#303030] bg-white dark:bg-[#1c1c1c] px-3 font-mono text-xs"
              />
              <button
                type="submit"
                disabled={savingPixivCookie}
                className="h-11 rounded-lg bg-[#0096fa] px-4 text-xs font-semibold text-white hover:bg-[#0084dc] whitespace-nowrap"
              >
                {savingPixivCookie ? '反映中...' : 'Cookie適用'}
              </button>
            </form>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-zinc-200/70 dark:border-[#2a2a2a]">
              <div className="flex items-center gap-2">
                <Tv className="h-4 w-4 text-[#0f0f0f] dark:text-white" />
                <span className="text-xs font-semibold">ニコニコ弾幕コメント表示</span>
              </div>
              <div className="flex items-center gap-3 text-xs">
                <button
                  type="button"
                  onClick={() => updateSettings({ danmakuEnabled: !settings.danmakuEnabled })}
                  className={`min-h-[38px] rounded-full px-3.5 font-semibold ${
                    settings.danmakuEnabled ? 'bg-emerald-600 text-white' : 'bg-zinc-300 dark:bg-zinc-700'
                  }`}
                >
                  弾幕: {settings.danmakuEnabled ? 'ON' : 'OFF'}
                </button>
                <label className="flex items-center gap-1.5">
                  <span>透明度</span>
                  <input
                    type="range"
                    min={0.2}
                    max={1}
                    step={0.1}
                    value={settings.danmakuOpacity}
                    onChange={(e) => updateSettings({ danmakuOpacity: Number(e.target.value) })}
                    className="w-24 accent-[#0f0f0f] dark:accent-white"
                  />
                </label>
              </div>
            </div>
          </section>

          {/* Section 3: External 320+ Auto Recovery */}
          <section className="flex flex-col gap-3 rounded-xl border border-zinc-200 dark:border-[#2a2a2a] bg-[#f8f8f8] dark:bg-[#121212] p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <RefreshCw className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <div>
                  <h3 className="text-sm font-semibold text-[#0f0f0f] dark:text-white">
                    再生エラー自動復旧 (外部 Invidious / Zernio 探索)
                  </h3>
                  <p className="text-xs text-[#606060] dark:text-[#aaaaaa]">
                    再生エラー時に生存中の外部サーバーを自動検索してストリームを復旧します。
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => updateSettings({ autoExternalRecovery: !settings.autoExternalRecovery })}
                className={`min-h-[40px] rounded-full px-4 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  settings.autoExternalRecovery
                    ? 'bg-emerald-600 text-white'
                    : 'border border-zinc-300 dark:border-[#3a3a3a] bg-white dark:bg-[#222222]'
                }`}
              >
                {settings.autoExternalRecovery ? 'ON' : 'OFF'}
              </button>
            </div>

            <form
              onSubmit={handleSaveUrls}
              className="flex flex-col gap-3 pt-2 border-t border-zinc-200/70 dark:border-[#2a2a2a]"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="text"
                  value={customInv}
                  onChange={(e) => setCustomInv(e.target.value)}
                  placeholder="優先外部 Invidious URL (任意)"
                  className="h-11 rounded-lg border border-zinc-200 dark:border-[#303030] bg-white dark:bg-[#1c1c1c] px-3 font-mono text-xs"
                />
                <input
                  type="text"
                  value={customZernio}
                  onChange={(e) => setCustomZernio(e.target.value)}
                  placeholder="優先外部 Zernio URL (任意)"
                  className="h-11 rounded-lg border border-zinc-200 dark:border-[#303030] bg-white dark:bg-[#1c1c1c] px-3 font-mono text-xs"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    updateSettings(DEFAULT_APP_SETTINGS);
                    setCustomInv('');
                    setCustomZernio('');
                  }}
                  className="min-h-[40px] px-2 text-xs text-[#606060] hover:underline"
                >
                  初期設定に戻す
                </button>

                <div className="flex items-center gap-3">
                  {savedNote && (
                    <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                      {savedNote}
                    </span>
                  )}
                  <button
                    type="submit"
                    className="min-h-[40px] rounded-full bg-[#0f0f0f] dark:bg-white px-5 text-xs font-semibold text-white dark:text-black"
                  >
                    URLを保存
                  </button>
                </div>
              </div>
            </form>
          </section>

          <div className="flex items-center gap-2 text-xs text-[#606060] dark:text-[#aaaaaa]">
            <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              Edu再生は正規 <code className="font-mono">youtubeeducation.com</code> を使用し、iPad・パソコンの両方で快適に動作します。
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
