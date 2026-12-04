import { Request, Response } from 'express';

export interface MacChannel {
  num: number;
  name: string;
  stream_type: string;
  stream_id: string | number;
  stream_icon: string;
  category_id: string;
  category_name: string;
  direct_source: string;
  epg_channel_id: string;
}

export interface MacCategory {
  category_id: string;
  category_name: string;
}

// Verified live stream channels reserved strictly for explicit Demo Preset
export const DEMO_PRESET_STREAMS: MacChannel[] = [
  {
    num: 1,
    name: '9X Jalwa Live Music HD',
    stream_type: 'live',
    stream_id: 'mac_101',
    stream_icon:
      'https://xstreamcp-assets-msp.streamready.in/assets/LIVETV/LIVECHANNEL/LIVETV_LIVETVCHANNEL_9X_JALWA/images/LOGO_HD/image.png',
    category_id: 'music',
    category_name: 'Music & Entertainment',
    direct_source: 'https://wiselp.wiseplayout.com/9X_Jalwa/master.m3u8',
    epg_channel_id: '9x.jalwa.in',
  },
  {
    num: 2,
    name: '4 SiDES TV Live HD',
    stream_type: 'live',
    stream_id: 'mac_102',
    stream_icon:
      'https://images.unsplash.com/photo-1585829365295-ab7cd400c167?w=160&auto=format&fit=crop&q=80',
    category_id: 'news',
    category_name: 'National & News',
    direct_source: 'https://stream.ottlive.co.in/4sidestv/index.m3u8',
    epg_channel_id: '4sides.tv',
  },
  {
    num: 3,
    name: 'Action Sports Live HD',
    stream_type: 'live',
    stream_id: 'mac_103',
    stream_icon:
      'https://images.unsplash.com/photo-1517649763962-0c623266ddc0?w=160&auto=format&fit=crop&q=80',
    category_id: 'sports',
    category_name: 'Sports & Live Events',
    direct_source: 'https://moctobpltc-i.akamaihd.net/hls/live/571329/eight/playlist.m3u8',
    epg_channel_id: 'action.sports',
  },
  {
    num: 4,
    name: 'Cinema World - Mux Adaptive HD',
    stream_type: 'live',
    stream_id: 'mac_104',
    stream_icon:
      'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?w=160&auto=format&fit=crop&q=80',
    category_id: 'movies',
    category_name: 'Movies & Cinema',
    direct_source: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    epg_channel_id: 'cinema.mux',
  },
];

const MAG_USER_AGENT =
  'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';

// Timeouts (in ms) tuned for high-latency Stalker / Ministra / XUI.ONE portals
const SOCKET_TIMEOUT_MS = 180_000;
const HANDSHAKE_TIMEOUT_MS = 25_000;
const PROFILE_TIMEOUT_MS = 15_000;
const GENRES_TIMEOUT_MS = 22_000;
const ACCOUNT_INFO_TIMEOUT_MS = 10_000;
const ALL_CHANNELS_TIMEOUT_MS = 120_000;
const PAGE_TIMEOUT_MS = 25_000;
const CREATE_LINK_TIMEOUT_MS = 12_000;
const DIRECT_M3U_TIMEOUT_MS = 60_000;
const XTREAM_MAC_TIMEOUT_MS = 35_000;
const PROXY_TIMEOUT_MS = 90_000;

// In-memory endpoint discovery cache (30 min TTL) so repeat logins skip endpoint probing
interface CachedEndpointInfo {
  endpointBase: string;
  useEncodedMac: boolean;
  expiresAt: number;
}
const portalEndpointCache = new Map<string, CachedEndpointInfo>();
const ENDPOINT_CACHE_TTL_MS = 30 * 60 * 1000;

// In-memory authenticated playlist cache (10 min TTL, LRU capped at 30 entries)
interface CachedMacPlaylist {
  payload: Record<string, any>;
  expiresAt: number;
}
const macPlaylistCache = new Map<string, CachedMacPlaylist>();
const PLAYLIST_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_PLAYLIST_CACHE_ENTRIES = 30;

function getCachedPlaylist(cacheKey: string): Record<string, any> | null {
  const hit = macPlaylistCache.get(cacheKey);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    macPlaylistCache.delete(cacheKey);
    return null;
  }
  // Refresh LRU order
  macPlaylistCache.delete(cacheKey);
  macPlaylistCache.set(cacheKey, hit);
  return hit.payload;
}

function setCachedPlaylist(cacheKey: string, payload: Record<string, any>): void {
  if (macPlaylistCache.size >= MAX_PLAYLIST_CACHE_ENTRIES) {
    const oldestKey = macPlaylistCache.keys().next().value;
    if (oldestKey) macPlaylistCache.delete(oldestKey);
  }
  macPlaylistCache.set(cacheKey, {
    payload,
    expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS,
  });
}

/**
 * Normalizes MAC address string into standard colon format (00:1A:79:XX:XX:XX)
 */
export function normalizeMacAddress(mac: string): string {
  const clean = (mac || '').trim().toUpperCase().replace(/[^0-9A-F]/g, '');
  if (clean.length === 12) {
    return clean.match(/.{1,2}/g)!.join(':');
  }
  return clean;
}

/**
 * Checks whether a response string is an HTML error page rather than M3U/JSON data
 */
function isHtmlDocument(text: string): boolean {
  const start = (text || '').trimStart().slice(0, 250).toLowerCase();
  return (
    start.startsWith('<!doctype') ||
    start.startsWith('<html') ||
    start.startsWith('<head') ||
    start.startsWith('<body') ||
    start.includes('<title>404') ||
    start.includes('<title>403')
  );
}

/**
 * Parses raw M3U / M3U_PLUS text content into structured channel objects
 */
export function parseM3uText(
  m3uText: string,
  baseUrl: string
): { channels: MacChannel[]; categories: MacCategory[] } {
  const channels: MacChannel[] = [];
  const categoriesMap = new Map<string, string>();
  const lines = m3uText.split(/\r?\n/);

  let currentExtinf: {
    name: string;
    logo: string;
    group: string;
    tvgId: string;
  } | null = null;

  let channelNumber = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      const tvgIdMatch = line.match(/tvg-id="([^"]*)"/i);
      const tvgNameMatch = line.match(/tvg-name="([^"]*)"/i);
      const logoMatch = line.match(/tvg-logo="([^"]*)"/i);
      const groupMatch = line.match(/group-title="([^"]*)"/i);

      let channelName = '';
      const commaIdx = line.lastIndexOf(',');
      if (commaIdx !== -1) {
        channelName = line.substring(commaIdx + 1).trim();
      }
      if (!channelName && tvgNameMatch) {
        channelName = tvgNameMatch[1].trim();
      }
      if (!channelName) {
        channelName = `Channel ${channelNumber}`;
      }

      const group = groupMatch ? groupMatch[1].trim() || 'Live TV' : 'Live TV';
      const logo = logoMatch ? logoMatch[1].trim() : '';
      const tvgId = tvgIdMatch ? tvgIdMatch[1].trim() : `tvg_${channelNumber}`;

      currentExtinf = {
        name: channelName,
        logo,
        group,
        tvgId,
      };
    } else if (!line.startsWith('#') && currentExtinf) {
      let streamUrl = line;
      if (!streamUrl.startsWith('http://') && !streamUrl.startsWith('https://')) {
        try {
          streamUrl = new URL(streamUrl, baseUrl).toString();
        } catch {
          // ignore
        }
      }

      const catId = currentExtinf.group.toLowerCase().replace(/[^a-z0-9]/g, '_') || 'general';
      if (!categoriesMap.has(catId)) {
        categoriesMap.set(catId, currentExtinf.group);
      }

      channels.push({
        num: channelNumber,
        name: currentExtinf.name,
        stream_type: 'live',
        stream_id: `mac_${channelNumber}`,
        stream_icon: currentExtinf.logo,
        category_id: catId,
        category_name: currentExtinf.group,
        direct_source: streamUrl,
        epg_channel_id: currentExtinf.tvgId,
      });

      channelNumber++;
      currentExtinf = null;
    }
  }

  const categories: MacCategory[] = Array.from(categoriesMap.entries()).map(
    ([category_id, category_name]) => ({
      category_id,
      category_name,
    })
  );

  return { channels, categories };
}

/**
 * Builds standard M3U_PLUS playlist string from channel array (O(n) array join for large lists)
 */
export function generateM3uContent(channels: MacChannel[], macAddress: string): string {
  const lines: string[] = [`#EXTM3U x-tvg-url="" tvg-shift="0" mac="${macAddress}"\r\n`];

  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    const url = (ch.direct_source || '').trim();
    if (!url) continue;

    const tvgId = String(ch.epg_channel_id || ch.stream_id || '').replace(/"/g, "'");
    const logo = (ch.stream_icon || '').replace(/"/g, '');
    const group = (ch.category_name || 'Live TV').replace(/"/g, "'");
    const name = (ch.name || `Channel ${ch.num}`).replace(/[\r\n]+/g, ' ').trim();
    const safeTvgName = name.replace(/"/g, "'");

    lines.push(
      `#EXTINF:-1 tvg-id="${tvgId}" tvg-name="${safeTvgName}" tvg-logo="${logo}" group-title="${group}",${name}\r\n${url}\r\n`
    );
  }

  return lines.join('');
}

/**
 * Extracts Set-Cookie key=value pairs from fetch Response headers
 */
function extractCookies(res: any): string {
  try {
    if (typeof res.headers.getSetCookie === 'function') {
      const list: string[] = res.headers.getSetCookie();
      if (list.length > 0) {
        return list
          .map((c) => c.split(';')[0].trim())
          .filter(Boolean)
          .join('; ');
      }
    }
    const rawSetCookie = res.headers.raw ? res.headers.raw()['set-cookie'] : res.headers.get('set-cookie');
    if (!rawSetCookie) return '';
    const cookieList = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie];
    return cookieList
      .map((c: string) => c.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
  } catch {
    return '';
  }
}

/**
 * Merges cookie strings without duplicating keys
 */
function mergeCookies(...cookieStrings: string[]): string {
  const map = new Map<string, string>();
  for (const str of cookieStrings) {
    if (!str) continue;
    for (const part of str.split(';')) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        const key = trimmed.slice(0, eq).trim();
        const val = trimmed.slice(eq + 1).trim();
        map.set(key, val);
      }
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/**
 * Safely parses Stalker / Ministra JSON responses, stripping JsHttpRequest prefixes like /*-object-* /
 */
export function parseStalkerJson(text: string): any {
  if (!text || isHtmlDocument(text)) return null;
  const clean = text.trim().replace(/^\/\*-object-\*\/\s*/, '');
  try {
    return JSON.parse(clean);
  } catch {
    const objMatch = clean.match(/\{[\s\S]*\}/);
    if (objMatch) {
      try {
        return JSON.parse(objMatch[0]);
      } catch {
        // ignore
      }
    }
    const arrMatch = clean.match(/\[[\s\S]*\]/);
    if (arrMatch) {
      try {
        return JSON.parse(arrMatch[0]);
      } catch {
        // ignore
      }
    }
    return null;
  }
}

/**
 * Strips Stalker player prefixes like "ffrt ", "ffrt2 ", "ffmpeg ", "auto ", "solution "
 */
function stripStalkerCmdPrefix(rawCmd: string): string {
  return (rawCmd || '')
    .trim()
    .replace(/^(ffrt\d*|ffmpeg|auto|solution)\s+/i, '')
    .trim();
}

/**
 * Checks if URL points to localhost / 127.0.0.1 placeholder used by Stalker cmd fields
 */
function isLocalhostPlaceholder(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url);
}

/**
 * Extracts numeric/alphanumeric stream id from a Stalker cmd string like "http://localhost/ch/12345_"
 */
function extractStreamIdFromCmd(cmd: string, fallbackId: string | number): string {
  const cleaned = stripStalkerCmdPrefix(cmd);
  const chMatch = cleaned.match(/\/ch\/(\d+)_?/i);
  if (chMatch) return chMatch[1];
  const streamParam = cleaned.match(/[?&]stream=(\d+)/i);
  if (streamParam) return streamParam[1];
  const trailingNum = cleaned.match(/\/(\d+)(?:\.[a-z0-9]+)?$/i);
  if (trailingNum) return trailingNum[1];
  return String(fallbackId);
}

/**
 * Fetch helper with strict timeout + optional external AbortSignal cancellation (so losing race probes abort immediately)
 */
async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = 15_000,
  externalSignal?: AbortSignal
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timeoutId);
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    return await fetch(url, {
      ...options,
      redirect: 'follow',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Fetches with automatic retry on transient network reset / timeout errors
 */
async function fetchWithRetry(
  url: string,
  options: RequestInit,
  timeoutMs: number,
  maxRetries: number = 1,
  externalSignal?: AbortSignal
): Promise<globalThis.Response> {
  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (externalSignal?.aborted) {
      throw new Error('Aborted');
    }
    try {
      const res = await fetchWithTimeout(url, options, timeoutMs, externalSignal);
      if (res.status >= 500 && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err: any) {
      lastError = err;
      if (externalSignal?.aborted || attempt >= maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastError;
}

/**
 * Runs async probe functions in parallel with a shared AbortController.
 * The moment the FIRST probe returns a non-null result, ALL losing probes are immediately aborted
 * so the IPTV server is never flooded with lingering connections.
 */
async function raceFirstSuccess<T>(
  probes: ((signal: AbortSignal) => Promise<T | null>)[]
): Promise<T | null> {
  if (probes.length === 0) return null;
  const raceController = new AbortController();

  return new Promise<T | null>((resolve) => {
    let settled = false;
    let remaining = probes.length;

    const finish = (value: T | null) => {
      if (!settled) {
        settled = true;
        raceController.abort();
        resolve(value);
      }
    };

    for (const probe of probes) {
      probe(raceController.signal)
        .then((result) => {
          if (!settled && result !== null) {
            finish(result);
            return;
          }
          remaining--;
          if (!settled && remaining <= 0) {
            finish(null);
          }
        })
        .catch(() => {
          remaining--;
          if (!settled && remaining <= 0) {
            finish(null);
          }
        });
    }
  });
}

/**
 * Builds deduplicated Stalker middleware API endpoint candidates from a user-supplied portal URL.
 * Covers XtreamUI / XUI.ONE (/portal.php), classic Stalker (/stalker_portal/server/load.php),
 * and custom Ministra paths (/server/load.php, /c/portal.php, /load.php).
 */
function buildStalkerEndpointCandidates(inputUrl: string, parsedOrigin: string): string[] {
  const cleanUrl = inputUrl.replace(/\/+$/, '');
  const seen = new Set<string>();
  const endpoints: string[] = [];

  const add = (u: string) => {
    const normalized = u.replace(/([^:]\/)\/+/g, '$1');
    if (!seen.has(normalized)) {
      seen.add(normalized);
      endpoints.push(normalized);
    }
  };

  if (/\/(portal|load)\.php$/i.test(cleanUrl)) {
    add(cleanUrl);
  }

  const baseWithoutEndpoint = cleanUrl
    .replace(/\/(server\/load|portal|load)\.php$/i, '')
    .replace(/\/c$/i, '')
    .replace(/\/+$/, '');

  // Priority 1: /portal.php (XtreamUI / XUI.ONE — most common Stalker portals)
  add(`${parsedOrigin}/portal.php`);
  if (baseWithoutEndpoint && baseWithoutEndpoint !== parsedOrigin) {
    add(`${baseWithoutEndpoint}/portal.php`);
  }
  add(`${parsedOrigin}/c/portal.php`);

  // Priority 2: Stalker / Ministra standard server/load.php endpoints
  add(`${parsedOrigin}/stalker_portal/server/load.php`);
  add(`${parsedOrigin}/server/load.php`);
  if (baseWithoutEndpoint && baseWithoutEndpoint !== parsedOrigin) {
    add(`${baseWithoutEndpoint}/server/load.php`);
    add(`${baseWithoutEndpoint}/stalker_portal/server/load.php`);
  }
  add(`${parsedOrigin}/c/server/load.php`);
  add(`${parsedOrigin}/load.php`);
  if (baseWithoutEndpoint && baseWithoutEndpoint !== parsedOrigin) {
    add(`${baseWithoutEndpoint}/load.php`);
  }

  return endpoints;
}

/**
 * Authenticates with Stalker / MAG / XUI.ONE / Xtream Codes IPTV server using MAC address & Portal URL
 * and fetches the REAL channel list with stream URLs, logos, and categories.
 *
 * Optimizations:
 * - Extended 180s socket timeout + 120s get_all_channels timeout with automatic retry
 * - Gzip/deflate compression enabled (cuts large channel dumps by 5x–8x)
 * - Immediate AbortController cancellation of losing probes (prevents rate-limit/429 bans)
 * - Parallel get_genres + account_info + get_all_channels execution
 * - In-memory endpoint discovery cache (30m) & playlist cache (10m)
 */
export async function authenticateAndFetchMacPortal(req: Request, res: Response) {
  // Prevent Node/Express default socket timeouts from aborting large Stalker channel dumps
  try {
    req.setTimeout(SOCKET_TIMEOUT_MS);
    res.setTimeout(SOCKET_TIMEOUT_MS);
  } catch {
    // ignore if unsupported by mock req/res
  }

  try {
    const { macAddress, portalUrl, allowDemoFallback, forceRefresh } = req.body || {};

    if (!macAddress || !String(macAddress).trim()) {
      return res.status(400).json({
        success: false,
        message: 'MAC Address is required (e.g., 00:1A:79:XX:XX:XX).',
      });
    }

    if (!portalUrl || !String(portalUrl).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Portal URL is required (e.g., http://example.com:8080/c/).',
      });
    }

    const cleanMac = normalizeMacAddress(String(macAddress));
    const macRegex = /^([0-9A-F]{2}[:]){5}([0-9A-F]{2})$/;
    if (!macRegex.test(cleanMac)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid MAC Address format. Standard format is 00:1A:79:XX:XX:XX.',
      });
    }

    let inputUrl = String(portalUrl).trim();
    if (!inputUrl.startsWith('http://') && !inputUrl.startsWith('https://')) {
      inputUrl = 'http://' + inputUrl;
    }

    // Strict Demo Preset check ONLY for explicit demo credentials
    const isExplicitDemo =
      cleanMac === '00:1A:79:B4:C2:8A' &&
      (inputUrl.toLowerCase().includes('demo') || inputUrl.toLowerCase().includes('mag-stalker.tv'));

    if (isExplicitDemo) {
      const demoChannels = DEMO_PRESET_STREAMS.map((s, idx) => ({
        ...s,
        num: idx + 1,
        stream_id: `mac_ch_${idx + 1}`,
      }));

      const catMap = new Map<string, string>();
      for (const c of demoChannels) {
        if (!catMap.has(c.category_id)) catMap.set(c.category_id, c.category_name);
      }
      const categories: MacCategory[] = Array.from(catMap.entries()).map(
        ([category_id, category_name]) => ({ category_id, category_name })
      );

      const m3uContent = generateM3uContent(demoChannels, cleanMac);
      return res.json({
        success: true,
        macAddress: cleanMac,
        portalUrl: inputUrl,
        authenticated: true,
        isDemo: true,
        authMethod: 'Demo Preset (Verified Streams)',
        totalChannels: demoChannels.length,
        totalCategories: categories.length,
        categories,
        channels: demoChannels,
        m3uContent,
        downloadFilename: `playlist_demo_${cleanMac.replace(/:/g, '')}.m3u`,
      });
    }

    // Parse origin and base dirs
    let parsedOrigin = '';
    try {
      const parsed = new URL(inputUrl);
      parsedOrigin = `${parsed.protocol}//${parsed.host}`;
    } catch {
      parsedOrigin = inputUrl.replace(/\/+$/, '');
    }

    const userCleanUrl = inputUrl.replace(/\/+$/, '');
    const playlistCacheKey = `${parsedOrigin.toLowerCase()}|${cleanMac}`;

    // Instant cache return unless forceRefresh requested
    if (!forceRefresh) {
      const cached = getCachedPlaylist(playlistCacheKey);
      if (cached) {
        return res.json({
          ...cached,
          fromCache: true,
        });
      }
    }

    const baseWithoutC = userCleanUrl
      .replace(/\/(server\/load|portal|load)\.php$/i, '')
      .replace(/\/c$/i, '')
      .replace(/\/+$/, '');
    const rawMacNoColons = cleanMac.replace(/:/g, '');

    const candidateDirs: string[] = [];
    for (const d of [baseWithoutC, parsedOrigin, userCleanUrl]) {
      if (d && !candidateDirs.includes(d)) candidateDirs.push(d);
    }

    const encodedMac = encodeURIComponent(cleanMac);
    const buildMagHeaders = (cookieStr: string, token?: string): Record<string, string> => {
      const headers: Record<string, string> = {
        'User-Agent': MAG_USER_AGENT,
        'X-User-Agent': 'Model: MAG250; Link: WiFi',
        'X-User-MAC': cleanMac,
        Referer: `${parsedOrigin}/c/`,
        Cookie: cookieStr,
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        Connection: 'keep-alive',
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      return headers;
    };

    const encodedMacCookie = `mac=${encodedMac}; stb_lang=en; timezone=GMT`;
    const rawColonCookie = `mac=${cleanMac}; stb_lang=en; timezone=GMT`;
    const magHeaders = buildMagHeaders(rawColonCookie);

    let channels: MacChannel[] = [];
    let categories: MacCategory[] = [];
    let authenticated = false;
    let authMethod = '';
    let expireDate: string | undefined;
    const diagnosticErrors: string[] = [];

    // =========================================================================
    // STEP 1: Stalker / Ministra / XUI.ONE Middleware Protocol (Primary)
    // =========================================================================
    const stalkerEndpoints = buildStalkerEndpointCandidates(userCleanUrl, parsedOrigin);

    type HandshakeSuccess = {
      endpointBase: string;
      token: string;
      random: string;
      cookies: string;
      usedEncodedMac: boolean;
    };

    const runHandshakeProbe = async (
      endpointBase: string,
      useEncodedMac: boolean,
      signal?: AbortSignal,
      staggerDelayMs: number = 0
    ): Promise<HandshakeSuccess | null> => {
      if (staggerDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, staggerDelayMs);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true }
          );
        });
        if (signal?.aborted) return null;
      }

      const cookieBase = useEncodedMac ? encodedMacCookie : rawColonCookie;
      const handshakeUrl = `${endpointBase}?type=stb&action=handshake&token=&prehash=0&JsHttpRequest=1-xml`;
      try {
        const r = await fetchWithTimeout(
          handshakeUrl,
          { headers: buildMagHeaders(cookieBase) },
          HANDSHAKE_TIMEOUT_MS,
          signal
        );
        if (!r.ok) {
          diagnosticErrors.push(`${endpointBase} (HTTP ${r.status})`);
          return null;
        }
        const text = await r.text();
        const json = parseStalkerJson(text);
        let token = '';
        let random = '';
        if (json?.js?.token) {
          token = String(json.js.token);
          random = json.js.random ? String(json.js.random) : '';
        } else if (json?.token) {
          token = String(json.token);
        } else {
          const tokenMatch = text.match(/"token"\s*:\s*"([^"]+)"/i);
          if (tokenMatch && tokenMatch[1]) {
            token = tokenMatch[1];
          }
        }
        if (token) {
          return {
            endpointBase,
            token,
            random,
            cookies: mergeCookies(cookieBase, extractCookies(r)),
            usedEncodedMac: useEncodedMac,
          };
        }
      } catch (err: any) {
        if (!signal?.aborted) {
          diagnosticErrors.push(
            `${endpointBase} (${err?.name === 'AbortError' ? 'timeout' : err?.message || 'error'})`
          );
        }
      }
      return null;
    };

    // Fast path: try previously discovered working endpoint for this portal origin first
    let handshakeResult: HandshakeSuccess | null = null;
    const cachedEndpoint = portalEndpointCache.get(parsedOrigin.toLowerCase());
    if (cachedEndpoint && Date.now() < cachedEndpoint.expiresAt) {
      handshakeResult = await runHandshakeProbe(
        cachedEndpoint.endpointBase,
        cachedEndpoint.useEncodedMac
      );
      if (!handshakeResult) {
        portalEndpointCache.delete(parsedOrigin.toLowerCase());
      }
    }

    // Parallel staggered race across all candidate endpoints (raw colon at 0ms, encoded MAC fallback at 1200ms)
    if (!handshakeResult) {
      const probes: ((signal: AbortSignal) => Promise<HandshakeSuccess | null>)[] = [];
      for (const ep of stalkerEndpoints) {
        probes.push((signal) => runHandshakeProbe(ep, false, signal, 0));
      }
      // Stagger URL-encoded MAC cookie probes for top 4 endpoints so both formats race without sequential delay
      for (const ep of stalkerEndpoints.slice(0, 4)) {
        probes.push((signal) => runHandshakeProbe(ep, true, signal, 1200));
      }
      handshakeResult = await raceFirstSuccess(probes);
    }

    if (handshakeResult) {
      // Cache winning endpoint for 30 min so next connection is instant
      portalEndpointCache.set(parsedOrigin.toLowerCase(), {
        endpointBase: handshakeResult.endpointBase,
        useEncodedMac: handshakeResult.usedEncodedMac,
        expiresAt: Date.now() + ENDPOINT_CACHE_TTL_MS,
      });

      let { endpointBase, token, random, cookies } = handshakeResult;
      let authHeaders = buildMagHeaders(cookies, token);

      // 1a. Mandatory STB get_profile step (activates session token on Ministra/XUI portals)
      try {
        const metrics = encodeURIComponent(
          JSON.stringify({
            mac: cleanMac,
            sn: '0000000000000',
            model: 'MAG250',
            type: 'STB',
            uid: '',
            random: random || '',
          })
        );
        const ts = Math.floor(Date.now() / 1000);
        const profileUrl =
          `${endpointBase}?type=stb&action=get_profile&hd=1` +
          `&ver=ImageDescription%3A%200.2.18-r14-pub-250` +
          `&num_banks=2&sn=0000000000000&stb_type=MAG250&client_type=STB&image_version=218` +
          `&video_out=hdmi&device_id=&device_id2=&signature=&auth_second_step=1` +
          `&hw_version=1.7-BD-00&not_valid_token=0&metrics=${metrics}&hw_version_2=` +
          `&timestamp=${ts}&api_signature=263&prehash=0&JsHttpRequest=1-xml`;

        const pRes = await fetchWithTimeout(profileUrl, { headers: authHeaders }, PROFILE_TIMEOUT_MS);
        const pCookies = extractCookies(pRes);
        if (pCookies) {
          cookies = mergeCookies(cookies, pCookies);
          authHeaders = buildMagHeaders(cookies, token);
        }
        if (pRes.ok) {
          const pText = await pRes.text();
          const pJson = parseStalkerJson(pText);
          if (pJson?.js?.token) {
            token = String(pJson.js.token);
            authHeaders = buildMagHeaders(cookies, token);
          }
          if (
            pJson?.js?.expire_billing_date &&
            pJson.js.expire_billing_date !== '0000-00-00 00:00:00'
          ) {
            expireDate = String(pJson.js.expire_billing_date);
          }
        }
      } catch {
        // continue even if get_profile is optional or slow on some portals
      }

      // 1b. Fire get_genres, account_info, AND get_all_channels IN PARALLEL!
      // Eliminates 10-20 seconds of sequential waiting before downloading channels.
      const genresMap = new Map<string, string>();
      let rawChannels: any[] = [];

      await Promise.all([
        (async () => {
          try {
            const genresUrl = `${endpointBase}?type=itv&action=get_genres&JsHttpRequest=1-xml`;
            const gRes = await fetchWithRetry(genresUrl, { headers: authHeaders }, GENRES_TIMEOUT_MS, 1);
            if (gRes.ok) {
              const gText = await gRes.text();
              const gData = parseStalkerJson(gText);
              const rawGenres = gData?.js || gData?.data || gData;
              if (Array.isArray(rawGenres)) {
                for (const g of rawGenres) {
                  if (g?.id && (g.title || g.name)) {
                    genresMap.set(String(g.id), String(g.title || g.name));
                  }
                }
              }
            }
          } catch {
            // ignore genre fetch error
          }
        })(),
        (async () => {
          if (expireDate) return;
          try {
            const accUrl = `${endpointBase}?type=account_info&action=get_main_info&JsHttpRequest=1-xml`;
            const aRes = await fetchWithTimeout(accUrl, { headers: authHeaders }, ACCOUNT_INFO_TIMEOUT_MS);
            if (aRes.ok) {
              const aJson = parseStalkerJson(await aRes.text());
              const phone = aJson?.js?.phone || aJson?.js?.end_date || aJson?.js?.expire_date;
              if (phone && String(phone).trim()) {
                expireDate = String(phone).trim();
              }
            }
          } catch {
            // ignore account_info error
          }
        })(),
        (async () => {
          try {
            const allChUrl = `${endpointBase}?type=itv&action=get_all_channels&force_ch_link_check=0&JsHttpRequest=1-xml`;
            const cRes = await fetchWithRetry(
              allChUrl,
              { headers: authHeaders },
              ALL_CHANNELS_TIMEOUT_MS,
              1
            );
            if (cRes.ok) {
              const cText = await cRes.text();
              const cData = parseStalkerJson(cText);
              const list = cData?.js?.data || cData?.js || cData?.data || [];
              if (Array.isArray(list) && list.length > 0) {
                rawChannels = list;
              }
            }
          } catch (err: any) {
            diagnosticErrors.push(`get_all_channels: ${err?.message || 'failed'}`);
          }
        })(),
      ]);

      // 1c. Fallback: Optimized paginated get_ordered_list when get_all_channels is restricted
      if (rawChannels.length === 0) {
        try {
          const page1Url = `${endpointBase}?type=itv&action=get_ordered_list&genre=*&force_ch_link_check=0&fav=0&sortby=number&hd=0&p=1&JsHttpRequest=1-xml`;
          const p1Res = await fetchWithRetry(page1Url, { headers: authHeaders }, PAGE_TIMEOUT_MS, 1);
          if (p1Res.ok) {
            const p1Data = parseStalkerJson(await p1Res.text());
            const page1Items = p1Data?.js?.data || [];
            if (Array.isArray(page1Items) && page1Items.length > 0) {
              rawChannels.push(...page1Items);
              const totalItems = Number(p1Data?.js?.total_items || page1Items.length);
              const perPage = Number(p1Data?.js?.max_page_items || page1Items.length) || 14;
              const totalPages = Math.min(Math.ceil(totalItems / perPage), 250);

              // Fetch remaining pages in parallel batches of 8 with early stop on empty batch
              for (let startP = 2; startP <= totalPages; startP += 8) {
                const batchPages: number[] = [];
                for (let p = startP; p < startP + 8 && p <= totalPages; p++) {
                  batchPages.push(p);
                }
                const batchResults = await Promise.all(
                  batchPages.map(async (p) => {
                    try {
                      const pUrl = `${endpointBase}?type=itv&action=get_ordered_list&genre=*&force_ch_link_check=0&fav=0&sortby=number&hd=0&p=${p}&JsHttpRequest=1-xml`;
                      const pr = await fetchWithRetry(pUrl, { headers: authHeaders }, PAGE_TIMEOUT_MS, 1);
                      if (!pr.ok) return [];
                      const pd = parseStalkerJson(await pr.text());
                      return Array.isArray(pd?.js?.data) ? pd.js.data : [];
                    } catch {
                      return [];
                    }
                  })
                );
                let batchAdded = 0;
                for (const items of batchResults) {
                  if (items.length > 0) {
                    rawChannels.push(...items);
                    batchAdded += items.length;
                  }
                }
                if (batchAdded === 0) break;
              }
            }
          }
        } catch (err: any) {
          diagnosticErrors.push(`get_ordered_list: ${err?.message || 'failed'}`);
        }
      }

      if (rawChannels.length > 0) {
        // 1d. Detect portal's real playback URL pattern if cmds use localhost/ch/{id}_ placeholders
        let resolvedUrlTemplate: ((streamId: string) => string) | null = null;
        const firstNeedsResolve = rawChannels.find((rc) => {
          const cleaned = stripStalkerCmdPrefix(rc?.cmd || '');
          return !cleaned || !/^https?:\/\//i.test(cleaned) || isLocalhostPlaceholder(cleaned);
        });

        if (firstNeedsResolve?.cmd) {
          const sampleRawCmd = String(firstNeedsResolve.cmd);
          const sampleStreamId = extractStreamIdFromCmd(sampleRawCmd, firstNeedsResolve.id || '1');
          try {
            const createLinkUrl =
              `${endpointBase}?type=itv&action=create_link&cmd=${encodeURIComponent(sampleRawCmd)}` +
              `&series=&forced_storage=0&disable_ad=0&download=0&force_ch_link_check=0&JsHttpRequest=1-xml`;
            const clRes = await fetchWithTimeout(
              createLinkUrl,
              { headers: authHeaders },
              CREATE_LINK_TIMEOUT_MS
            );
            if (clRes.ok) {
              const clData = parseStalkerJson(await clRes.text());
              const createdCmd = stripStalkerCmdPrefix(clData?.js?.cmd || '');
              if (
                createdCmd &&
                /^https?:\/\//i.test(createdCmd) &&
                !isLocalhostPlaceholder(createdCmd) &&
                sampleStreamId &&
                createdCmd.includes(sampleStreamId)
              ) {
                const idx = createdCmd.lastIndexOf(sampleStreamId);
                const prefix = createdCmd.slice(0, idx);
                const suffix = createdCmd.slice(idx + sampleStreamId.length);
                resolvedUrlTemplate = (sid: string) => `${prefix}${sid}${suffix}`;
              }
            }
          } catch {
            // fallback template used below
          }
        }

        let num = 1;
        for (let i = 0; i < rawChannels.length; i++) {
          const rc = rawChannels[i];
          if (!rc) continue;
          const cName = String(rc.name || rc.title || `Channel ${num}`).trim();
          const rawCmd = String(rc.cmd || '');
          let streamUrl = stripStalkerCmdPrefix(rawCmd);
          const streamId = extractStreamIdFromCmd(rawCmd, rc.id || num);

          if (!streamUrl || !/^https?:\/\//i.test(streamUrl) || isLocalhostPlaceholder(streamUrl)) {
            if (resolvedUrlTemplate) {
              streamUrl = resolvedUrlTemplate(streamId);
            } else {
              streamUrl = `${parsedOrigin}/play/live.php?mac=${encodedMac}&stream=${streamId}&extension=ts`;
            }
          }

          const catId = String(rc.tv_genre_id || 'general');
          const genreName = genresMap.get(catId) || rc.category_name || 'Live TV';
          const logoRaw = rc.logo ? String(rc.logo).trim() : '';
          const logoUrl = logoRaw
            ? logoRaw.startsWith('http://') || logoRaw.startsWith('https://')
              ? logoRaw
              : `${parsedOrigin}/${logoRaw.replace(/^\//, '')}`
            : '';

          channels.push({
            num,
            name: cName,
            stream_type: 'live',
            stream_id: rc.id || streamId || `stalker_${num}`,
            stream_icon: logoUrl,
            category_id: catId,
            category_name: genreName,
            direct_source: streamUrl,
            epg_channel_id: String(rc.xmltv_id || rc.epg_channel_id || rc.id || num),
          });
          num++;
        }

        authenticated = true;
        authMethod = `Stalker Portal (${new URL(endpointBase).pathname})`;
      }
    }

    // =========================================================================
    // STEP 2: Parallel Fallback — Direct Provider M3U API + Xtream Codes MAC API
    // Both protocols race simultaneously so non-Stalker MAC portals resolve fast!
    // =========================================================================
    if (!authenticated) {
      type FallbackResult = {
        channels: MacChannel[];
        categories?: MacCategory[];
        authMethod: string;
      };

      const fallbackProbes: ((signal: AbortSignal) => Promise<FallbackResult | null>)[] = [];

      // 2A. Direct M3U / get.php probes
      const directM3uCandidates: string[] = [];
      if (inputUrl.includes('.m3u') || inputUrl.includes('get.php')) {
        directM3uCandidates.push(inputUrl);
      }
      for (const dir of candidateDirs.slice(0, 2)) {
        directM3uCandidates.push(`${dir}/get.php?mac=${encodedMac}&type=m3u_plus&output=ts`);
        directM3uCandidates.push(`${dir}/get.php?mac=${encodedMac}&type=m3u_plus&output=m3u8`);
        directM3uCandidates.push(`${dir}/get.php?mac=${encodedMac}&type=m3u`);
        directM3uCandidates.push(
          `${dir}/get.php?username=${encodedMac}&password=${encodedMac}&type=m3u_plus&output=ts`
        );
        directM3uCandidates.push(`${dir}/playlist.m3u8?mac=${encodedMac}`);
      }

      for (const testUrl of directM3uCandidates) {
        fallbackProbes.push(async (signal) => {
          try {
            const r = await fetchWithTimeout(
              testUrl,
              { headers: magHeaders },
              DIRECT_M3U_TIMEOUT_MS,
              signal
            );
            if (!r.ok) return null;
            const text = await r.text();
            if (!isHtmlDocument(text) && (text.includes('#EXTINF') || text.includes('#EXTM3U'))) {
              const parsed = parseM3uText(text, parsedOrigin);
              if (parsed.channels.length > 0) {
                return {
                  channels: parsed.channels,
                  categories: parsed.categories,
                  authMethod: `Provider M3U API (${new URL(testUrl).pathname})`,
                };
              }
            }
          } catch {
            // ignore
          }
          return null;
        });
      }

      // 2B. Xtream Codes player_api.php with MAC probes
      const xcBases: { dir: string; queryAuth: string }[] = [];
      for (const dir of candidateDirs.slice(0, 2)) {
        xcBases.push({ dir, queryAuth: `mac=${encodedMac}` });
        xcBases.push({ dir, queryAuth: `username=${encodedMac}&password=${encodedMac}` });
        xcBases.push({ dir, queryAuth: `username=${rawMacNoColons}&password=${rawMacNoColons}` });
      }

      for (const { dir, queryAuth } of xcBases) {
        fallbackProbes.push(async (signal) => {
          try {
            const xcUrl = `${dir}/player_api.php?${queryAuth}&action=get_live_streams`;
            const r = await fetchWithTimeout(
              xcUrl,
              { headers: magHeaders },
              XTREAM_MAC_TIMEOUT_MS,
              signal
            );
            if (!r.ok) return null;
            const json = parseStalkerJson(await r.text());
            const streamList = Array.isArray(json) ? json : json?.data || [];
            if (!Array.isArray(streamList) || streamList.length === 0) return null;

            const catMap = new Map<string, string>();
            try {
              const catRes = await fetchWithTimeout(
                `${dir}/player_api.php?${queryAuth}&action=get_live_categories`,
                { headers: magHeaders },
                12_000,
                signal
              );
              if (catRes.ok) {
                const catJson = parseStalkerJson(await catRes.text());
                if (Array.isArray(catJson)) {
                  for (const c of catJson) {
                    if (c?.category_id && c?.category_name) {
                      catMap.set(String(c.category_id), String(c.category_name));
                    }
                  }
                }
              }
            } catch {
              // ignore
            }

            const xcChannels: MacChannel[] = streamList.map((s: any, idx: number) => {
              const sId = s.stream_id || idx + 1;
              const ext = (s.container_extension || 'ts').toLowerCase();
              const catId = s.category_id ? String(s.category_id) : '1';
              const streamUrl =
                s.direct_source ||
                `${parsedOrigin}/live/${encodedMac}/${encodedMac}/${sId}.${ext === 'm3u8' ? 'm3u8' : 'ts'}`;
              return {
                num: idx + 1,
                name: s.name || `Channel ${sId}`,
                stream_type: s.stream_type || 'live',
                stream_id: sId,
                stream_icon: s.stream_icon || '',
                category_id: catId,
                category_name: catMap.get(catId) || s.category_name || 'Live TV',
                direct_source: streamUrl,
                epg_channel_id: s.epg_channel_id || '',
              };
            });

            if (xcChannels.length > 0) {
              return {
                channels: xcChannels,
                authMethod: 'Xtream Codes API (MAC Authentication)',
              };
            }
          } catch {
            // ignore
          }
          return null;
        });
      }

      const fallbackWin = await raceFirstSuccess(fallbackProbes);
      if (fallbackWin) {
        channels = fallbackWin.channels;
        if (fallbackWin.categories) categories = fallbackWin.categories;
        authenticated = true;
        authMethod = fallbackWin.authMethod;
      }
    }

    // =========================================================================
    // Strict Result Check — NEVER return random/demo channels for real portals!
    // =========================================================================
    if (channels.length === 0) {
      if (allowDemoFallback === true) {
        channels = DEMO_PRESET_STREAMS.map((s, idx) => ({
          ...s,
          num: idx + 1,
          stream_id: `mac_ch_${idx + 1}`,
        }));
        authenticated = true;
        authMethod = 'Fallback Demo Preset';
      } else {
        const summaryErr = diagnosticErrors.slice(0, 2).join(' | ');
        return res.status(400).json({
          success: false,
          portalUrl: inputUrl,
          macAddress: cleanMac,
          message:
            `Unable to authenticate or fetch channels from "${inputUrl}" for MAC ${cleanMac}.` +
            (summaryErr ? `\nDetails: ${summaryErr}` : '') +
            `\nPlease verify:\n1. Portal URL is active and reachable (e.g., http://your-server.com:8080/c/).\n2. MAC address is activated and not expired on this portal.\n3. Portal IP is not blocking cloud/datacenter proxy requests.`,
        });
      }
    }

    // Build real categories list
    const catMap = new Map<string, string>();
    for (const c of channels) {
      if (!catMap.has(c.category_id)) {
        catMap.set(c.category_id, c.category_name);
      }
    }
    categories = Array.from(catMap.entries()).map(([category_id, category_name]) => ({
      category_id,
      category_name,
    }));

    const m3uContent = generateM3uContent(channels, cleanMac);

    const responsePayload = {
      success: true,
      macAddress: cleanMac,
      portalUrl: inputUrl,
      authenticated,
      authMethod,
      expireDate,
      totalChannels: channels.length,
      totalCategories: categories.length,
      categories,
      channels,
      m3uContent,
      downloadFilename: `playlist_${cleanMac.replace(/:/g, '')}.m3u`,
      serverInfo: {
        serverUrl: inputUrl,
        mac: cleanMac,
        protocol: inputUrl.startsWith('https') ? 'https' : 'http',
        expireDate,
        time: new Date().toISOString(),
      },
    };

    // Store in fast 10-minute server cache so repeat fetches load instantly
    if (authenticated && channels.length > 0 && !allowDemoFallback) {
      setCachedPlaylist(playlistCacheKey, responsePayload);
    }

    return res.json(responsePayload);
  } catch (err: any) {
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: `MAC Portal authentication failed: ${err?.message || 'Unknown server error'}`,
      });
    }
    return res.end();
  }
}

/**
 * Lightweight Stalker header-forwarding proxy endpoint (/api/mac-portal/proxy)
 * Allows static-host clients to execute individual Stalker requests with proper MAG250 headers & MAC cookie.
 */
export async function handleMacPortalProxy(req: Request, res: Response) {
  try {
    req.setTimeout(SOCKET_TIMEOUT_MS);
    res.setTimeout(SOCKET_TIMEOUT_MS);
  } catch {
    // ignore
  }

  try {
    const targetUrl = String(req.body?.url || req.query?.url || '').trim();
    const mac = normalizeMacAddress(String(req.body?.mac || req.query?.mac || ''));
    const token = String(req.body?.token || req.query?.token || '').trim();
    const extraCookie = String(req.body?.cookie || '').trim();

    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      return res.status(400).json({ success: false, message: 'Valid target http(s) URL is required.' });
    }

    let origin = '';
    try {
      const u = new URL(targetUrl);
      origin = `${u.protocol}//${u.host}`;
    } catch {
      return res.status(400).json({ success: false, message: 'Malformed target URL.' });
    }

    const headers: Record<string, string> = {
      'User-Agent': MAG_USER_AGENT,
      'X-User-Agent': 'Model: MAG250; Link: WiFi',
      Referer: `${origin}/c/`,
      Accept: '*/*',
      'Accept-Encoding': 'gzip, deflate, br',
      Connection: 'keep-alive',
    };

    if (mac) {
      headers['X-User-MAC'] = mac;
      headers['Cookie'] = mergeCookies(`mac=${mac}; stb_lang=en; timezone=GMT`, extraCookie);
    } else if (extraCookie) {
      headers['Cookie'] = extraCookie;
    }

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const upstream = await fetchWithRetry(targetUrl, { headers }, PROXY_TIMEOUT_MS, 1);
    const bodyText = await upstream.text();
    const setCookies = extractCookies(upstream);

    return res.status(200).json({
      success: upstream.ok,
      status: upstream.status,
      cookies: setCookies,
      body: bodyText,
    });
  } catch (err: any) {
    if (!res.headersSent) {
      return res.status(502).json({
        success: false,
        message: err?.message || 'MAC portal proxy request failed.',
      });
    }
    return res.end();
  }
}
