import React, { useState, useRef, useMemo } from 'react';
import {
  X,
  ArrowUp01,
  ArrowDown10,
  Download,
  Copy,
  Check,
  Upload,
  RotateCcw,
  ClipboardPaste,
  Sparkles,
  FileCode2,
  ListOrdered,
  ShieldCheck,
  AlertCircle,
  Search,
  Tv,
  SlidersHorizontal,
  Layers,
} from 'lucide-react';
import { Language, StreamChannel } from '../types';
import {
  sortM3uPlaylistByUrlNumber,
  convertSequencedEntriesToChannels,
  SAMPLE_UNSORTED_M3U,
  SortDirection,
  NumberExtractionMode,
  SequencerResult,
  ParsedM3uEntry,
} from '../services/playlistSequencerService';
import { addBrowserDownload } from '../services/browserStorage';

interface PlaylistSequencerModalProps {
  isOpen: boolean;
  onClose: () => void;
  lang: Language;
  onPlayChannel?: (channel: StreamChannel) => void;
  onLoadChannelsToApp?: (channels: StreamChannel[]) => void;
}

const PREVIEW_PAGE_SIZE = 150;

function fallbackCopyText(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.left = '-999999px';
    textarea.style.top = '-999999px';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Pure client-side Blob download (100% compatible with GitHub Pages and static hosting)
 */
function triggerClientM3uDownload(content: string, fileName: string): void {
  const blob = new Blob([content], { type: 'audio/x-mpegurl;charset=utf-8' });
  const blobUrl = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    if (document.body.contains(link)) {
      document.body.removeChild(link);
    }
    window.URL.revokeObjectURL(blobUrl);
  }, 2000);
}

/**
 * Renders a stream URL with the extracted number visually highlighted for instant verification
 */
function renderHighlightedUrl(url: string, extractedNum: string | null): React.ReactNode {
  if (!extractedNum) {
    return <span className="text-slate-500">{url}</span>;
  }

  // Highlight the last occurrence of extractedNum in the path/query portion (after host)
  const protoEnd = url.indexOf('://');
  const pathStart = protoEnd !== -1 ? url.indexOf('/', protoEnd + 3) : 0;
  const searchAreaStart = pathStart !== -1 ? pathStart : 0;
  const matchIdx = url.lastIndexOf(extractedNum);

  if (matchIdx < searchAreaStart) {
    return <span className="text-slate-600">{url}</span>;
  }

  const before = url.slice(0, matchIdx);
  const numPart = url.slice(matchIdx, matchIdx + extractedNum.length);
  const after = url.slice(matchIdx + extractedNum.length);

  return (
    <>
      <span className="text-slate-500">{before}</span>
      <span className="px-1 py-0.5 rounded bg-cyan-100 text-cyan-900 font-black border border-cyan-300/80">
        {numPart}
      </span>
      <span className="text-slate-500">{after}</span>
    </>
  );
}

export const PlaylistSequencerModal: React.FC<PlaylistSequencerModalProps> = ({
  isOpen,
  onClose,
  lang,
  onPlayChannel,
  onLoadChannelsToApp,
}) => {
  const isHindi = lang === 'hi';
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const [rawInput, setRawInput] = useState('');
  const [sourceFileName, setSourceFileName] = useState<string>('');
  const [direction, setDirection] = useState<SortDirection>('asc');
  const [extractionMode, setExtractionMode] = useState<NumberExtractionMode>('smart_url_id');
  const [sortWithinGroups, setSortWithinGroups] = useState(false);

  const [hasSorted, setHasSorted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeOutputTab, setActiveOutputTab] = useState<'preview' | 'raw'>('preview');
  const [previewSearch, setPreviewSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(PREVIEW_PAGE_SIZE);

  const [copied, setCopied] = useState(false);
  const [downloaded, setDownloaded] = useState(false);

  // Compute sorted result purely on client-side whenever user triggers sort or tweaks options after sorting
  const result: SequencerResult | null = useMemo(() => {
    if (!hasSorted || !rawInput.trim()) return null;
    return sortM3uPlaylistByUrlNumber(rawInput, {
      direction,
      extractionMode,
      sortWithinGroups,
    });
  }, [hasSorted, rawInput, direction, extractionMode, sortWithinGroups]);

  const filteredEntries: Array<{ entry: ParsedM3uEntry; sortedPosition: number }> = useMemo(() => {
    if (!result) return [];
    const q = previewSearch.trim().toLowerCase();
    const mapped = result.entries.map((entry, idx) => ({
      entry,
      sortedPosition: idx + 1,
    }));
    if (!q) return mapped;
    return mapped.filter(
      ({ entry }) =>
        entry.displayName.toLowerCase().includes(q) ||
        entry.groupTitle.toLowerCase().includes(q) ||
        entry.url.toLowerCase().includes(q) ||
        (entry.extractedNumberStr && entry.extractedNumberStr.includes(q))
    );
  }, [result, previewSearch]);

  if (!isOpen) return null;

  const handleSort = () => {
    setError(null);
    if (!rawInput.trim()) {
      setError(
        isHindi
          ? 'कृपया पहले अपनी M3U / M3U8 प्लेलिस्ट पेस्ट करें या फ़ाइल अपलोड करें।'
          : 'Please paste your M3U / M3U8 playlist or upload a file first.'
      );
      return;
    }

    const testRun = sortM3uPlaylistByUrlNumber(rawInput, {
      direction,
      extractionMode,
      sortWithinGroups,
    });

    if (testRun.totalChannels === 0) {
      setError(
        isHindi
          ? 'इस टेक्स्ट में कोई मान्य स्ट्रीम URL नहीं मिला। कृपया सही M3U प्लेलिस्ट पेस्ट करें।'
          : 'No valid stream URLs found in the pasted text. Please paste a valid M3U playlist.'
      );
      setHasSorted(false);
      return;
    }

    setVisibleCount(PREVIEW_PAGE_SIZE);
    setHasSorted(true);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);

    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = typeof ev.target?.result === 'string' ? ev.target.result : '';
      if (!text.trim()) {
        setError(isHindi ? 'अपलोड की गई फ़ाइल खाली है।' : 'The uploaded file is empty.');
        return;
      }
      setRawInput(text);
      setSourceFileName(file.name.replace(/\.(m3u8?|txt)$/i, ''));
      setVisibleCount(PREVIEW_PAGE_SIZE);
      setHasSorted(true);
    };
    reader.onerror = () => {
      setError(isHindi ? 'फ़ाइल पढ़ने में त्रुटि हुई।' : 'Failed to read the selected file.');
    };
    reader.readAsText(file, 'utf-8');
    // Reset input so same file can be re-selected
    e.target.value = '';
  };

  const handlePasteClipboard = async () => {
    setError(null);
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        setRawInput(text);
        setHasSorted(false);
      } else {
        setError(isHindi ? 'क्लिपबोर्ड खाली है।' : 'Clipboard is empty.');
      }
    } catch {
      setError(
        isHindi
          ? 'क्लिपबोर्ड एक्सेस ब्लॉक है। कृपया सीधे बॉक्स में Ctrl+V से पेस्ट करें।'
          : 'Clipboard access blocked by browser. Please paste directly using Ctrl+V.'
      );
      textareaRef.current?.focus();
    }
  };

  const handleLoadSample = () => {
    setError(null);
    setRawInput(SAMPLE_UNSORTED_M3U);
    setSourceFileName('sample_iptv');
    setVisibleCount(PREVIEW_PAGE_SIZE);
    setHasSorted(true);
  };

  const handleReset = () => {
    setRawInput('');
    setSourceFileName('');
    setHasSorted(false);
    setError(null);
    setPreviewSearch('');
    setVisibleCount(PREVIEW_PAGE_SIZE);
    setCopied(false);
    setDownloaded(false);
    setTimeout(() => textareaRef.current?.focus(), 50);
  };

  const handleCopyOutput = async () => {
    if (!result || !result.sortedM3u) return;
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(result.sortedM3u);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      ok = fallbackCopyText(result.sortedM3u);
    }
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  };

  const handleDownloadOutput = () => {
    if (!result || !result.sortedM3u) return;
    const baseName = sourceFileName
      ? sourceFileName.replace(/[^a-zA-Z0-9_-]/g, '_')
      : 'sequenced_playlist';
    const dateTag = new Date().toISOString().slice(0, 10);
    const fileName = `${baseName}_sorted_${direction}_${dateTag}.m3u`;

    triggerClientM3uDownload(result.sortedM3u, fileName);

    // Record in client-side download history
    try {
      const sizeKb = Math.max(1, Math.round(new Blob([result.sortedM3u]).size / 1024));
      addBrowserDownload({
        fileName,
        format: `Sequenced M3U (${direction.toUpperCase()})`,
        size: `${sizeKb} KB`,
        url: 'client://playlist-sequencer',
      });
    } catch {
      // ignore storage errors
    }

    setDownloaded(true);
    setTimeout(() => setDownloaded(false), 3000);
  };

  const handleLoadToApp = () => {
    if (!result || !onLoadChannelsToApp) return;
    const converted = convertSequencedEntriesToChannels(result.entries);
    onLoadChannelsToApp(converted);
    onClose();
  };

  const handlePlayEntry = (entry: ParsedM3uEntry, pos: number) => {
    if (!onPlayChannel) return;
    onPlayChannel({
      num: pos,
      name: entry.displayName,
      stream_type: 'live',
      stream_id: entry.extractedNumberStr || pos,
      stream_icon: entry.logoUrl,
      category_id: entry.groupTitle.toLowerCase().replace(/[^a-z0-9]/g, '_') || 'general',
      category_name: entry.groupTitle,
      direct_source: entry.url.trim(),
      epg_channel_id: '',
      added: String(Math.floor(Date.now() / 1000)),
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4 bg-slate-950/70 backdrop-blur-sm overflow-y-auto animate-in fade-in duration-200">
      <div className="bg-white border border-slate-200 rounded-2xl sm:rounded-3xl shadow-2xl max-w-5xl w-full overflow-hidden flex flex-col my-auto max-h-[94vh]">
        {/* Modal Header */}
        <div className="p-4 sm:p-5 border-b border-slate-100 flex items-center justify-between gap-3 bg-gradient-to-r from-slate-50 via-white to-cyan-50/60 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-cyan-500 to-teal-600 text-white flex items-center justify-center shadow-md shadow-cyan-500/25 shrink-0">
              <ArrowUp01 className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-black text-slate-900 tracking-tight truncate">
                  {isHindi
                    ? 'Playlist Sequencer – URL Number Sorter'
                    : 'Playlist Sequencer – URL Number Sorter'}
                </h2>
                <span className="px-2 py-0.5 rounded-md text-[10px] font-extrabold bg-cyan-100 text-cyan-800 border border-cyan-200 shrink-0">
                  Box 07 · 100% Client-Side
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-0.5 truncate">
                {isHindi
                  ? 'बिना किसी मेटाडेटा (नाम/लोगो/ग्रुप) को बदले M3U चैनलों को URL नंबर के अनुसार सटीक संख्यात्मक क्रम (75 → 99 → 175) में सॉर्ट करें'
                  : 'Sort M3U channels in true numerical order by URL ID (75 → 99 → 175) while keeping all metadata 100% intact'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer shrink-0"
            title={isHindi ? 'बंद करें' : 'Close'}
            aria-label="Close Playlist Sequencer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Content Body */}
        <div className="p-4 sm:p-5 overflow-y-auto space-y-4 flex-1">
          {/* Input Section */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="playlist-sequencer-input"
                className="text-xs font-extrabold uppercase tracking-wider text-slate-700 flex items-center gap-1.5"
              >
                <FileCode2 className="w-3.5 h-3.5 text-cyan-600" />
                <span>
                  {isHindi
                    ? 'M3U / M3U8 प्लेलिस्ट पेस्ट करें या फ़ाइल चुनें'
                    : 'Paste M3U / M3U8 Playlist or Upload File'}
                </span>
              </label>

              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".m3u,.m3u8,.txt"
                  onChange={handleFileUpload}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-cyan-50 hover:bg-cyan-100 text-cyan-800 border border-cyan-200 rounded-lg text-[11px] font-bold transition-colors cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{isHindi ? '.m3u अपलोड' : 'Upload .m3u'}</span>
                </button>

                <button
                  type="button"
                  onClick={handlePasteClipboard}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200/80 text-slate-700 border border-slate-200 rounded-lg text-[11px] font-bold transition-colors cursor-pointer"
                >
                  <ClipboardPaste className="w-3.5 h-3.5" />
                  <span>{isHindi ? 'पेस्ट करें' : 'Paste'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleLoadSample}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-lg text-[11px] font-bold transition-colors cursor-pointer"
                  title={isHindi ? '75, 99, 175 उदाहरण लोड करें' : 'Load sample with 175, 99, 75 URLs'}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{isHindi ? 'सैंपल लोड करें (75/99/175)' : 'Load Sample (75/99/175)'}</span>
                </button>

                {rawInput && (
                  <button
                    type="button"
                    onClick={handleReset}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-[11px] font-bold transition-colors cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{isHindi ? 'रीसेट' : 'Clear'}</span>
                  </button>
                )}
              </div>
            </div>

            <textarea
              id="playlist-sequencer-input"
              ref={textareaRef}
              value={rawInput}
              onChange={(e) => {
                setRawInput(e.target.value);
                if (error) setError(null);
              }}
              rows={6}
              spellCheck={false}
              placeholder={
                isHindi
                  ? '#EXTM3U\n#EXTINF:-1 tvg-logo="..." group-title="Sports",Channel A\nhttp://server.com:8080/live/user/pass/175.m3u8\n#EXTINF:-1 tvg-logo="..." group-title="News",Channel B\nhttp://server.com:8080/live/user/pass/99.m3u8\n#EXTINF:-1 tvg-logo="..." group-title="Movies",Channel C\nhttp://server.com:8080/live/user/pass/75.m3u8'
                  : '#EXTM3U\n#EXTINF:-1 tvg-logo="..." group-title="Sports",Channel A\nhttp://server.com:8080/live/user/pass/175.m3u8\n#EXTINF:-1 tvg-logo="..." group-title="News",Channel B\nhttp://server.com:8080/live/user/pass/99.m3u8\n#EXTINF:-1 tvg-logo="..." group-title="Movies",Channel C\nhttp://server.com:8080/live/user/pass/75.m3u8'
              }
              className="w-full p-3 bg-slate-50/80 border border-slate-200 rounded-xl text-xs font-mono text-slate-800 placeholder-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-cyan-500/20 focus:border-cyan-500 resize-y leading-relaxed"
            />
          </div>

          {/* Sort Options & Trigger Bar */}
          <div className="p-3 sm:p-3.5 bg-slate-50 border border-slate-200/80 rounded-xl flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              {/* Direction Toggle */}
              <div className="inline-flex items-center p-0.5 bg-white border border-slate-200 rounded-lg shadow-2xs">
                <button
                  type="button"
                  onClick={() => setDirection('asc')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                    direction === 'asc'
                      ? 'bg-cyan-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <ArrowUp01 className="w-3.5 h-3.5" />
                  <span>{isHindi ? 'बढ़ता क्रम (75 → 99 → 175)' : 'Asc (75 → 99 → 175)'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDirection('desc')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                    direction === 'desc'
                      ? 'bg-cyan-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <ArrowDown10 className="w-3.5 h-3.5" />
                  <span>{isHindi ? 'घटता क्रम (175 → 99 → 75)' : 'Desc (175 → 99 → 75)'}</span>
                </button>
              </div>

              {/* Extraction Strategy Selector */}
              <div className="inline-flex items-center gap-1.5 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 shadow-2xs">
                <SlidersHorizontal className="w-3.5 h-3.5 text-cyan-600 shrink-0" />
                <select
                  value={extractionMode}
                  onChange={(e) => setExtractionMode(e.target.value as NumberExtractionMode)}
                  className="text-xs font-bold text-slate-700 bg-transparent focus:outline-none cursor-pointer"
                  aria-label="URL number extraction strategy"
                >
                  <option value="smart_url_id">
                    {isHindi ? 'स्मार्ट URL ID (अनुशंसित)' : 'Smart URL ID (Recommended)'}
                  </option>
                  <option value="last_path_number">
                    {isHindi ? 'पाथ का अंतिम नंबर' : 'Last Number in Path'}
                  </option>
                  <option value="first_path_number">
                    {isHindi ? 'पाथ का पहला नंबर' : 'First Number in Path'}
                  </option>
                  <option value="query_param">
                    {isHindi ? 'क्वेरी पैरामीटर (?id=...)' : 'Query Parameter (?id=...)'}
                  </option>
                </select>
              </div>

              {/* Group-wise toggle */}
              <label className="inline-flex items-center gap-2 px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-bold text-slate-700 cursor-pointer select-none shadow-2xs hover:border-cyan-300 transition-colors">
                <input
                  type="checkbox"
                  checked={sortWithinGroups}
                  onChange={(e) => setSortWithinGroups(e.target.checked)}
                  className="w-3.5 h-3.5 rounded accent-cyan-600 cursor-pointer"
                />
                <Layers className="w-3.5 h-3.5 text-slate-400" />
                <span>{isHindi ? 'ग्रुप के अंदर सॉर्ट करें' : 'Sort Within Groups'}</span>
              </label>
            </div>

            {/* Primary Action Button */}
            <button
              type="button"
              onClick={handleSort}
              className="px-4 py-2.5 bg-gradient-to-r from-cyan-600 to-teal-600 hover:from-cyan-700 hover:to-teal-700 text-white font-extrabold text-xs sm:text-sm rounded-xl shadow-sm shadow-cyan-600/25 flex items-center justify-center gap-2 transition-all cursor-pointer active:scale-[0.98] shrink-0"
            >
              <ListOrdered className="w-4 h-4" />
              <span>
                {isHindi ? 'संख्यात्मक क्रम में सॉर्ट करें' : 'Sort Playlist Numerically'}
              </span>
            </button>
          </div>

          {/* Error Alert */}
          {error && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 text-xs sm:text-sm flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <p className="font-semibold">{error}</p>
            </div>
          )}

          {/* Sorted Output Section */}
          {result && result.totalChannels > 0 && (
            <div className="space-y-3.5 animate-in fade-in duration-200">
              {/* Integrity & Metrics Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/80">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                    {isHindi ? 'कुल चैनल' : 'Total Channels'}
                  </span>
                  <span className="text-base font-black text-slate-900 font-mono">
                    {result.totalChannels.toLocaleString()}
                  </span>
                </div>

                <div className="p-2.5 rounded-xl bg-cyan-50/70 border border-cyan-200/80">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-cyan-700 block">
                    {isHindi ? 'संख्यात्मक URL' : 'Numbered URLs'}
                  </span>
                  <span className="text-base font-black text-cyan-900 font-mono">
                    {result.numberedChannels.toLocaleString()}
                  </span>
                </div>

                <div className="p-2.5 rounded-xl bg-indigo-50/70 border border-indigo-200/80">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-700 block">
                    {isHindi ? 'नंबर रेंज (Min → Max)' : 'Number Range'}
                  </span>
                  <span className="text-sm font-black text-indigo-900 font-mono truncate block mt-0.5">
                    {result.minNumber !== null && result.maxNumber !== null
                      ? `${result.minNumber} → ${result.maxNumber}`
                      : '—'}
                  </span>
                </div>

                <div className="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200/80">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800 block">
                    {isHindi ? 'क्रम बदला गया' : 'Reordered'}
                  </span>
                  <span className="text-base font-black text-amber-900 font-mono">
                    {result.movedCount.toLocaleString()}
                  </span>
                </div>

                <div className="p-2.5 rounded-xl bg-emerald-50/80 border border-emerald-200/80 col-span-2 sm:col-span-1">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 flex items-center gap-1">
                    <ShieldCheck className="w-3 h-3" />
                    {isHindi ? 'मेटाडेटा सुरक्षा' : 'Metadata Lock'}
                  </span>
                  <span className="text-xs font-extrabold text-emerald-900 block mt-1">
                    {isHindi
                      ? `100% सुरक्षित (${result.sortTimeMs}ms)`
                      : `100% Untouched (${result.sortTimeMs}ms)`}
                  </span>
                </div>
              </div>

              {/* Action Buttons Bar: Download, Copy, Load in App */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 p-3 bg-gradient-to-r from-cyan-50/70 via-white to-emerald-50/70 border border-cyan-200/80 rounded-xl">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveOutputTab('preview')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                      activeOutputTab === 'preview'
                        ? 'bg-slate-900 text-white shadow-2xs'
                        : 'bg-white text-slate-600 border border-slate-200 hover:text-slate-900'
                    }`}
                  >
                    {isHindi ? 'सॉर्टेड प्रीव्यू' : 'Sorted Preview'} ({result.totalChannels})
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveOutputTab('raw')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                      activeOutputTab === 'raw'
                        ? 'bg-slate-900 text-white shadow-2xs'
                        : 'bg-white text-slate-600 border border-slate-200 hover:text-slate-900'
                    }`}
                  >
                    {isHindi ? 'रॉ M3U आउटपुट' : 'Raw M3U Output'}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopyOutput}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-800 border border-slate-200 hover:border-slate-300 rounded-xl text-xs font-bold shadow-2xs transition-all cursor-pointer active:scale-[0.98]"
                  >
                    {copied ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                        <span className="text-emerald-700">
                          {isHindi ? 'कॉपी हो गया!' : 'Copied!'}
                        </span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5 text-slate-500" />
                        <span>{isHindi ? 'सॉर्टेड M3U कॉपी करें' : 'Copy Sorted M3U'}</span>
                      </>
                    )}
                  </button>

                  {onLoadChannelsToApp && (
                    <button
                      type="button"
                      onClick={handleLoadToApp}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-xs transition-all cursor-pointer active:scale-[0.98]"
                    >
                      <Tv className="w-3.5 h-3.5" />
                      <span>{isHindi ? 'प्लेयर में लोड करें' : 'Load in Player'}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleDownloadOutput}
                    className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-extrabold shadow-sm shadow-emerald-600/20 transition-all cursor-pointer active:scale-[0.98]"
                  >
                    {downloaded ? (
                      <>
                        <Check className="w-4 h-4" />
                        <span>{isHindi ? 'डाउनलोड शुरू!' : 'Downloaded!'}</span>
                      </>
                    ) : (
                      <>
                        <Download className="w-4 h-4" />
                        <span>{isHindi ? 'सॉर्टेड .M3U डाउनलोड करें' : 'Download Sorted .M3U'}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Output Tab 1: Visual Preview Table */}
              {activeOutputTab === 'preview' && (
                <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
                  {/* Search Filter Bar */}
                  <div className="p-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                    <div className="relative flex-1 min-w-[200px]">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={previewSearch}
                        onChange={(e) => {
                          setPreviewSearch(e.target.value);
                          setVisibleCount(PREVIEW_PAGE_SIZE);
                        }}
                        placeholder={
                          isHindi
                            ? 'चैनल नाम, ग्रुप या URL नंबर खोजें...'
                            : 'Filter by channel name, group, or URL number...'
                        }
                        className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                    <span className="text-[11px] font-bold text-slate-500 font-mono">
                      {isHindi
                        ? `${Math.min(visibleCount, filteredEntries.length)} / ${filteredEntries.length} दिख रहे हैं`
                        : `Showing ${Math.min(visibleCount, filteredEntries.length)} of ${filteredEntries.length}`}
                    </span>
                  </div>

                  {/* Table */}
                  <div className="max-h-72 overflow-y-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="sticky top-0 bg-slate-100/95 backdrop-blur-xs border-b border-slate-200 text-[10px] font-black uppercase tracking-wider text-slate-600">
                        <tr>
                          <th className="py-2 px-3 w-14">#</th>
                          <th className="py-2 px-3 w-28">
                            {isHindi ? 'URL नंबर' : 'URL Number'}
                          </th>
                          <th className="py-2 px-3">
                            {isHindi ? 'चैनल (मेटाडेटा सुरक्षित)' : 'Channel (Metadata Preserved)'}
                          </th>
                          <th className="py-2 px-3 hidden md:table-cell">
                            {isHindi ? 'स्ट्रीम URL' : 'Stream URL'}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-xs">
                        {filteredEntries.slice(0, visibleCount).map(({ entry, sortedPosition }) => (
                          <tr
                            key={`${entry.originalIndex}-${sortedPosition}`}
                            className="hover:bg-cyan-50/40 transition-colors"
                          >
                            <td className="py-2 px-3 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                              <span className="font-bold text-slate-800">{sortedPosition}</span>
                              {entry.originalIndex + 1 !== sortedPosition && (
                                <span
                                  className="ml-1 text-[10px] text-slate-400"
                                  title={`Original position: #${entry.originalIndex + 1}`}
                                >
                                  (←{entry.originalIndex + 1})
                                </span>
                              )}
                            </td>

                            <td className="py-2 px-3 whitespace-nowrap">
                              {entry.extractedNumberStr !== null ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-cyan-100/90 text-cyan-900 border border-cyan-300/80 font-mono text-[11px] font-black">
                                  #{entry.extractedBigInt?.toString()}
                                </span>
                              ) : (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-100 text-slate-500 border border-slate-200 text-[10px] font-bold">
                                  {isHindi ? 'बिना नंबर' : 'No ID'}
                                </span>
                              )}
                            </td>

                            <td className="py-2 px-3 min-w-[180px]">
                              <div className="flex items-center gap-2">
                                {entry.logoUrl ? (
                                  <img
                                    src={entry.logoUrl}
                                    alt=""
                                    loading="lazy"
                                    onError={(e) => {
                                      (e.currentTarget as HTMLImageElement).style.display = 'none';
                                    }}
                                    className="w-6 h-6 rounded object-contain bg-slate-100 border border-slate-200 p-0.5 shrink-0"
                                  />
                                ) : (
                                  <div className="w-6 h-6 rounded bg-slate-100 border border-slate-200 flex items-center justify-center text-[10px] font-bold text-slate-400 shrink-0">
                                    TV
                                  </div>
                                )}
                                <div className="min-w-0">
                                  <button
                                    type="button"
                                    onClick={() => handlePlayEntry(entry, sortedPosition)}
                                    disabled={!onPlayChannel}
                                    className="font-bold text-slate-900 hover:text-cyan-700 truncate block max-w-[220px] text-left cursor-pointer disabled:cursor-default"
                                    title={entry.displayName}
                                  >
                                    {entry.displayName}
                                  </button>
                                  <span className="text-[10px] font-semibold text-slate-500 block truncate max-w-[220px]">
                                    {entry.groupTitle}
                                  </span>
                                </div>
                              </div>
                            </td>

                            <td className="py-2 px-3 font-mono text-[11px] hidden md:table-cell max-w-[340px] truncate">
                              <span title={entry.url}>
                                {renderHighlightedUrl(entry.url.trim(), entry.extractedNumberStr)}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>

                    {filteredEntries.length > visibleCount && (
                      <div className="p-2.5 text-center border-t border-slate-100 bg-slate-50">
                        <button
                          type="button"
                          onClick={() => setVisibleCount((prev) => prev + PREVIEW_PAGE_SIZE)}
                          className="px-3.5 py-1.5 bg-white hover:bg-cyan-50 text-cyan-800 border border-cyan-200 rounded-lg text-xs font-bold cursor-pointer transition-colors"
                        >
                          {isHindi
                            ? `और चैनल दिखाएँ (+${Math.min(PREVIEW_PAGE_SIZE, filteredEntries.length - visibleCount)})`
                            : `Show More Channels (+${Math.min(PREVIEW_PAGE_SIZE, filteredEntries.length - visibleCount)})`}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Output Tab 2: Raw Lossless M3U Text */}
              {activeOutputTab === 'raw' && (
                <div className="space-y-1.5">
                  <textarea
                    readOnly
                    value={
                      result.sortedM3u.length > 250000
                        ? result.sortedM3u.slice(0, 250000) +
                          `\n\n# ... (${result.totalChannels.toLocaleString()} channels total — click "Download Sorted .M3U" or "Copy Sorted M3U" for complete file)`
                        : result.sortedM3u
                    }
                    rows={10}
                    spellCheck={false}
                    className="w-full p-3 bg-slate-950 text-emerald-300 border border-slate-800 rounded-xl text-[11px] font-mono leading-relaxed focus:outline-none"
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
