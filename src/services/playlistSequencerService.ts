/**
 * Playlist Sequencer – URL Number Sorter Service (100% Client-Side)
 *
 * Parses M3U / M3U8 playlists losslessly without modifying ANY channel metadata
 * (#EXTINF attributes, channel name, tvg-logo, tvg-id, group-title, #EXTVLCOPT,
 * #KODIPROP, etc.) or stream URLs, and sorts entries in exact numerical order
 * based on numbers extracted from each channel's stream URL.
 */

import { StreamChannel } from '../types';

export type SortDirection = 'asc' | 'desc';

export type NumberExtractionMode =
  | 'smart_url_id'
  | 'last_path_number'
  | 'first_path_number'
  | 'query_param';

export interface SequencerOptions {
  direction: SortDirection;
  extractionMode: NumberExtractionMode;
  sortWithinGroups: boolean;
}

export interface ParsedM3uEntry {
  originalIndex: number;
  /** All metadata/directive lines preceding the URL, preserved verbatim */
  metadataLines: string[];
  /** Exact stream URL line, preserved verbatim */
  url: string;
  /** Extracted display fields (read-only, used solely for UI preview) */
  displayName: string;
  groupTitle: string;
  logoUrl: string;
  /** Extracted numeric token info from URL */
  extractedNumberStr: string | null;
  extractedBigInt: bigint | null;
}

export interface SequencerResult {
  headerLines: string[];
  entries: ParsedM3uEntry[];
  sortedM3u: string;
  totalChannels: number;
  numberedChannels: number;
  unnumberedChannels: number;
  movedCount: number;
  minNumber: string | null;
  maxNumber: string | null;
  sortTimeMs: number;
  lineEnding: '\r\n' | '\n';
}

const KNOWN_MEDIA_EXTENSIONS_REGEX =
  /\.(m3u8|m3u|mp4|m4v|m4s|m4a|mp3|ts|mkv|flv|mpd|webm|avi|mov|aac|ogg|opus|wmv|3gp)$/i;

const PRIORITY_QUERY_KEYS = [
  'id',
  'ch',
  'channel',
  'channel_id',
  'stream',
  'stream_id',
  'num',
  'number',
  'cid',
  'sid',
  'vid',
  'v',
  'p',
  'c',
];

/**
 * Safely strips known media extensions (like .m3u8, .mp4, .ts) from a path segment
 * so digits in extensions (e.g., "8" in ".m3u8" or "4" in ".mp4") are never mistaken
 * for the channel number.
 */
function stripMediaExtension(segment: string): string {
  return segment.replace(KNOWN_MEDIA_EXTENSIONS_REGEX, '');
}

/**
 * Extracts a numeric string from a URL according to the selected strategy.
 * Explicitly ignores protocol, domain/IP address, port numbers (e.g. :8080),
 * and media file extensions (e.g. .m3u8, .mp4) so channel numbers like
 * 75, 99, 175 are always extracted accurately.
 */
export function extractUrlNumber(
  rawUrl: string,
  mode: NumberExtractionMode = 'smart_url_id'
): { rawStr: string; value: bigint } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let pathname = '';
  let search = '';
  let searchParams: URLSearchParams | null = null;

  try {
    const parsed = new URL(trimmed);
    pathname = parsed.pathname || '';
    search = parsed.search || '';
    searchParams = parsed.searchParams;
  } catch {
    // Fallback for relative or non-standard URLs
    const withoutProto = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
    const qIdx = withoutProto.indexOf('?');
    const hashIdx = withoutProto.indexOf('#');
    const endIdx = hashIdx !== -1 ? hashIdx : withoutProto.length;
    if (qIdx !== -1 && qIdx < endIdx) {
      pathname = withoutProto.slice(0, qIdx);
      search = withoutProto.slice(qIdx, endIdx);
      try {
        searchParams = new URLSearchParams(search);
      } catch {
        searchParams = null;
      }
    } else {
      pathname = withoutProto.slice(0, endIdx);
    }
  }

  const segments = pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  const cleanedSegments = segments.map((seg, idx) =>
    idx === segments.length - 1 ? stripMediaExtension(seg) : seg
  );

  // Helper to return the last numeric sequence in a string
  const getLastNumber = (str: string): { rawStr: string; value: bigint } | null => {
    const matches = str.match(/\d+/g);
    if (!matches || matches.length === 0) return null;
    const rawStr = matches[matches.length - 1];
    return { rawStr, value: BigInt(rawStr) };
  };

  // Helper to return the first numeric sequence in a string
  const getFirstNumber = (str: string): { rawStr: string; value: bigint } | null => {
    const match = str.match(/\d+/);
    if (!match) return null;
    const rawStr = match[0];
    return { rawStr, value: BigInt(rawStr) };
  };

  // Helper to search query params
  const extractFromQuery = (): { rawStr: string; value: bigint } | null => {
    if (searchParams) {
      // 1. Check common channel/stream ID parameter names first
      for (const key of PRIORITY_QUERY_KEYS) {
        const val = searchParams.get(key);
        if (val) {
          const found = getLastNumber(stripMediaExtension(val));
          if (found) return found;
        }
      }
      // 2. Check all query params for purely numeric values
      for (const [, val] of searchParams.entries()) {
        const cleanVal = stripMediaExtension(val.trim());
        if (/^\d+$/.test(cleanVal)) {
          return { rawStr: cleanVal, value: BigInt(cleanVal) };
        }
      }
      // 3. Fallback to any numeric value in query string
      for (const [, val] of searchParams.entries()) {
        const found = getLastNumber(stripMediaExtension(val));
        if (found) return found;
      }
    } else if (search) {
      return getLastNumber(stripMediaExtension(search));
    }
    return null;
  };

  if (mode === 'query_param') {
    const qFound = extractFromQuery();
    if (qFound) return qFound;
    // Fallback to last path segment if query had no numbers
    for (let i = cleanedSegments.length - 1; i >= 0; i--) {
      const found = getLastNumber(cleanedSegments[i]);
      if (found) return found;
    }
    return null;
  }

  if (mode === 'first_path_number') {
    for (let i = 0; i < cleanedSegments.length; i++) {
      const found = getFirstNumber(cleanedSegments[i]);
      if (found) return found;
    }
    return extractFromQuery();
  }

  if (mode === 'last_path_number') {
    for (let i = cleanedSegments.length - 1; i >= 0; i--) {
      const found = getLastNumber(cleanedSegments[i]);
      if (found) return found;
    }
    return extractFromQuery();
  }

  // Default: 'smart_url_id'
  // 1. Check last path segment first (e.g., /live/user123/pass456/99.m3u8 -> 99, /ch_175.ts -> 175)
  if (cleanedSegments.length > 0) {
    const lastSeg = cleanedSegments[cleanedSegments.length - 1];
    // Purely numeric filename (highest confidence: e.g. /99.ts, /175.m3u8, /0075)
    if (/^\d+$/.test(lastSeg)) {
      return { rawStr: lastSeg, value: BigInt(lastSeg) };
    }
    // Filename containing digits (e.g. ch99, stream_175, channel-75)
    const lastSegNum = getLastNumber(lastSeg);
    if (lastSegNum) {
      return lastSegNum;
    }
  }

  // 2. If last path segment was generic (e.g. /play.php, /index.m3u8, /playlist.m3u8), check query params first
  if (search) {
    const qFound = extractFromQuery();
    if (qFound) return qFound;
  }

  // 3. Walk backwards through preceding path segments (e.g. /live/75/index.m3u8 -> 75, /channel99/master.m3u8 -> 99)
  for (let i = cleanedSegments.length - 2; i >= 0; i--) {
    const seg = cleanedSegments[i];
    if (/^\d+$/.test(seg)) {
      return { rawStr: seg, value: BigInt(seg) };
    }
    const segNum = getLastNumber(seg);
    if (segNum) {
      return segNum;
    }
  }

  // 4. Final fallback: any query param number or full URL number
  const qFallback = extractFromQuery();
  if (qFallback) return qFallback;

  return null;
}

/**
 * Extracts read-only display metadata from #EXTINF lines for preview purposes only.
 * Does NOT alter any source lines.
 */
function extractDisplayMeta(
  metadataLines: string[],
  url: string,
  index: number
): { displayName: string; groupTitle: string; logoUrl: string } {
  let displayName = '';
  let groupTitle = '';
  let logoUrl = '';

  for (const line of metadataLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#EXTINF:')) {
      const logoMatch = trimmed.match(/tvg-logo="([^"]*)"/i);
      const groupMatch = trimmed.match(/group-title="([^"]*)"/i);
      const tvgNameMatch = trimmed.match(/tvg-name="([^"]*)"/i);

      if (logoMatch && logoMatch[1]) logoUrl = logoMatch[1];
      if (groupMatch && groupMatch[1]) groupTitle = groupMatch[1];

      // Channel name sits after the last comma outside quotes (usually simply last comma)
      const commaIdx = trimmed.lastIndexOf(',');
      if (commaIdx !== -1) {
        const afterComma = trimmed.slice(commaIdx + 1).trim();
        if (afterComma) displayName = afterComma;
      }
      if (!displayName && tvgNameMatch && tvgNameMatch[1]) {
        displayName = tvgNameMatch[1].trim();
      }
    } else if (trimmed.startsWith('#EXTGRP:') && !groupTitle) {
      groupTitle = trimmed.slice('#EXTGRP:'.length).trim();
    }
  }

  if (!displayName) {
    // Derive fallback label from URL filename without mutating anything
    const lastPart = url.split('/').pop()?.split('?')[0] || `Channel ${index + 1}`;
    displayName = lastPart;
  }

  return {
    displayName,
    groupTitle: groupTitle || 'Ungrouped',
    logoUrl,
  };
}

/**
 * Losslessly parses an M3U / M3U8 playlist string and sorts channel blocks numerically
 * by numbers inside their URLs, keeping all metadata lines byte-for-byte intact.
 */
export function sortM3uPlaylistByUrlNumber(
  rawContent: string,
  options: SequencerOptions = {
    direction: 'asc',
    extractionMode: 'smart_url_id',
    sortWithinGroups: false,
  }
): SequencerResult {
  const startTime = performance.now();
  const lineEnding: '\r\n' | '\n' = rawContent.includes('\r\n') ? '\r\n' : '\n';
  const rawLines = rawContent.split(/\r?\n/);

  const headerLines: string[] = [];
  const entries: ParsedM3uEntry[] = [];
  let pendingMeta: string[] = [];
  let seenFirstEntryOrExtinf = false;

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      continue;
    }

    if (trimmed.startsWith('#')) {
      const upper = trimmed.toUpperCase();
      // Preserve top-level playlist headers before any channel block starts
      if (
        !seenFirstEntryOrExtinf &&
        (upper.startsWith('#EXTM3U') ||
          upper.startsWith('#EXT-X-VERSION') ||
          upper.startsWith('#EXT-X-SESSION') ||
          upper.startsWith('#PLAYLIST:') ||
          (!upper.startsWith('#EXTINF') &&
            !upper.startsWith('#EXTVLCOPT') &&
            !upper.startsWith('#EXTGRP') &&
            !upper.startsWith('#KODIPROP') &&
            !upper.startsWith('#EXTHTTP')))
      ) {
        headerLines.push(rawLine);
      } else {
        seenFirstEntryOrExtinf = true;
        pendingMeta.push(rawLine);
      }
    } else {
      // Non-comment line = Stream URL
      seenFirstEntryOrExtinf = true;
      const originalIndex = entries.length;
      const meta = extractDisplayMeta(pendingMeta, trimmed, originalIndex);
      const numInfo = extractUrlNumber(trimmed, options.extractionMode);

      entries.push({
        originalIndex,
        metadataLines: pendingMeta,
        url: rawLine,
        displayName: meta.displayName,
        groupTitle: meta.groupTitle,
        logoUrl: meta.logoUrl,
        extractedNumberStr: numInfo ? numInfo.rawStr : null,
        extractedBigInt: numInfo ? numInfo.value : null,
      });

      pendingMeta = [];
    }
  }

  // Ensure standard #EXTM3U header if input had channels but no header
  const finalHeaderLines =
    headerLines.length > 0 ? headerLines : entries.length > 0 ? ['#EXTM3U'] : [];

  // Record first-seen order of groups if sortWithinGroups is enabled
  const groupOrderMap = new Map<string, number>();
  if (options.sortWithinGroups) {
    entries.forEach((entry) => {
      if (!groupOrderMap.has(entry.groupTitle)) {
        groupOrderMap.set(entry.groupTitle, groupOrderMap.size);
      }
    });
  }

  // Strict numerical comparison using BigInt (guarantees 75 < 99 < 175, never lexicographic)
  const sortedEntries = [...entries].sort((a, b) => {
    if (options.sortWithinGroups) {
      const gA = groupOrderMap.get(a.groupTitle) ?? Number.MAX_SAFE_INTEGER;
      const gB = groupOrderMap.get(b.groupTitle) ?? Number.MAX_SAFE_INTEGER;
      if (gA !== gB) return gA - gB;
    }

    const aHasNum = a.extractedBigInt !== null;
    const bHasNum = b.extractedBigInt !== null;

    // Entries without any URL number are always placed at the end, keeping original order
    if (aHasNum && !bHasNum) return -1;
    if (!aHasNum && bHasNum) return 1;
    if (!aHasNum && !bHasNum) return a.originalIndex - b.originalIndex;

    const valA = a.extractedBigInt!;
    const valB = b.extractedBigInt!;

    if (valA !== valB) {
      if (options.direction === 'asc') {
        return valA < valB ? -1 : 1;
      } else {
        return valA > valB ? -1 : 1;
      }
    }

    // Stable tie-breaker: preserve original order
    return a.originalIndex - b.originalIndex;
  });

  // Compute statistics
  let numberedChannels = 0;
  let unnumberedChannels = 0;
  let movedCount = 0;
  let minVal: bigint | null = null;
  let maxVal: bigint | null = null;

  sortedEntries.forEach((entry, newIdx) => {
    if (entry.originalIndex !== newIdx) {
      movedCount++;
    }
    if (entry.extractedBigInt !== null) {
      numberedChannels++;
      if (minVal === null || entry.extractedBigInt < minVal) minVal = entry.extractedBigInt;
      if (maxVal === null || entry.extractedBigInt > maxVal) maxVal = entry.extractedBigInt;
    } else {
      unnumberedChannels++;
    }
  });

  // Reconstruct M3U byte-for-byte with original metadata lines and URLs untouched
  const outputLines: string[] = [...finalHeaderLines];
  for (const entry of sortedEntries) {
    for (const metaLine of entry.metadataLines) {
      outputLines.push(metaLine);
    }
    outputLines.push(entry.url);
  }

  const sortedM3u = outputLines.join(lineEnding) + (outputLines.length > 0 ? lineEnding : '');
  const sortTimeMs = Math.max(0.1, Number((performance.now() - startTime).toFixed(2)));

  return {
    headerLines: finalHeaderLines,
    entries: sortedEntries,
    sortedM3u,
    totalChannels: sortedEntries.length,
    numberedChannels,
    unnumberedChannels,
    movedCount,
    minNumber: minVal !== null ? (minVal as bigint).toString() : null,
    maxNumber: maxVal !== null ? (maxVal as bigint).toString() : null,
    sortTimeMs,
    lineEnding,
  };
}

/**
 * Converts sorted entries into StreamChannel objects for loading into the in-app player
 */
export function convertSequencedEntriesToChannels(entries: ParsedM3uEntry[]): StreamChannel[] {
  return entries.map((entry, idx) => {
    const groupSlug =
      entry.groupTitle.toLowerCase().replace(/[^a-z0-9]/g, '_') || 'general';
    return {
      num: idx + 1,
      name: entry.displayName,
      stream_type: 'live',
      stream_id: entry.extractedNumberStr || idx + 1,
      stream_icon: entry.logoUrl,
      category_id: groupSlug,
      category_name: entry.groupTitle,
      direct_source: entry.url.trim(),
      epg_channel_id: '',
      added: String(Math.floor(Date.now() / 1000)),
    };
  });
}

/**
 * Sample M3U playlist demonstrating numerical ordering (75 -> 99 -> 175 instead of string sort)
 */
export const SAMPLE_UNSORTED_M3U = `#EXTM3U x-tvg-url="https://epg.example.com/guide.xml"
#EXTINF:-1 tvg-id="sports.175" tvg-name="Star Sports 1 HD" tvg-logo="https://upload.wikimedia.org/wikipedia/commons/thumb/5/55/Star_Sports_1_HD_logo.png/120px-Star_Sports_1_HD_logo.png" group-title="Sports HD",Star Sports 1 HD
http://iptv-panel.example.com:8080/live/user786/pass901/175.m3u8
#EXTINF:-1 tvg-id="news.99" tvg-name="Aaj Tak Live HD" tvg-logo="https://upload.wikimedia.org/wikipedia/commons/thumb/2/28/Aaj_tak_logo.png/120px-Aaj_tak_logo.png" group-title="Hindi News",Aaj Tak Live HD
http://iptv-panel.example.com:8080/live/user786/pass901/99.m3u8
#EXTINF:-1 tvg-id="movies.75" tvg-name="Sony Max HD" tvg-logo="https://upload.wikimedia.org/wikipedia/commons/thumb/3/3c/Sony_Max_logo.png/120px-Sony_Max_logo.png" group-title="Hindi Movies",Sony Max HD
http://iptv-panel.example.com:8080/live/user786/pass901/75.m3u8
#EXTINF:-1 tvg-id="music.1005" tvg-name="9XM Music HD" tvg-logo="https://upload.wikimedia.org/wikipedia/commons/thumb/a/a9/9XM_logo.png/120px-9XM_logo.png" group-title="Music",9XM Music HD
http://iptv-panel.example.com:8080/live/user786/pass901/1005.ts
#EXTINF:-1 tvg-id="kids.9" tvg-name="Cartoon Network HD" tvg-logo="https://upload.wikimedia.org/wikipedia/commons/thumb/8/80/Cartoon_Network_2010_logo.svg/120px-Cartoon_Network_2010_logo.svg.png" group-title="Kids",Cartoon Network HD
http://iptv-panel.example.com:8080/live/user786/pass901/9.m3u8
#EXTINF:-1 tvg-id="ent.42" tvg-name="Colors TV HD" tvg-logo="https://upload.wikimedia.org/wikipedia/commons/thumb/8/87/Colors_TV_logo.svg/120px-Colors_TV_logo.svg.png" group-title="Entertainment",Colors TV HD
http://iptv-panel.example.com:8080/live/user786/pass901/42.ts
#EXTINF:-1 tvg-id="doc.100" tvg-name="Discovery Science HD" tvg-logo="https://upload.wikimedia.org/wikipedia/commons/thumb/f/f1/Discovery_Science_logo.png/120px-Discovery_Science_logo.png" group-title="Infotainment",Discovery Science HD
http://iptv-panel.example.com:8080/live/user786/pass901/100.m3u8`;
