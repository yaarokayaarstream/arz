import { StreamChannel, Category } from '../types';
import { apiUrl, getCustomBackendUrl, isStaticHosting } from './apiConfig';
import { uploadToMegaAndNotify } from './megaUploaderClient';

export interface MacAuthResponse {
  success: boolean;
  macAddress: string;
  portalUrl: string;
  authenticated: boolean;
  authMethod: string;
  expireDate?: string;
  totalChannels: number;
  totalCategories: number;
  categories: Category[];
  channels: StreamChannel[];
  m3uContent: string;
  downloadFilename: string;
  isDemo?: boolean;
  cached?: boolean;
  message?: string;
}

export class MacPortalError extends Error {
  requiresProxySetup: boolean;

  constructor(message: string, requiresProxySetup = false) {
    super(message);
    this.name = 'MacPortalError';
    this.requiresProxySetup = requiresProxySetup;
  }
}

// Client-side 5-minute in-memory playlist cache for instant repeat loads
const CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;
const clientMacCache = new Map<string, { expiresAt: number; data: MacAuthResponse }>();

function getClientCache(key: string): MacAuthResponse | null {
  const hit = clientMacCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    clientMacCache.delete(key);
    return null;
  }
  return hit.data;
}

function setClientCache(key: string, data: MacAuthResponse): void {
  if (clientMacCache.size >= 15) {
    const oldest = clientMacCache.keys().next().value;
    if (oldest) clientMacCache.delete(oldest);
  }
  clientMacCache.set(key, { expiresAt: Date.now() + CLIENT_CACHE_TTL_MS, data });
}

/**
 * Normalizes MAC address string to standard uppercase colon-separated format (00:1A:79:XX:XX:XX)
 */
export function normalizeMacAddress(mac: string): string {
  const clean = (mac || '').replace(/[^a-fA-F0-9]/g, '').toUpperCase();
  const parts = clean.match(/.{1,2}/g) || [];
  return parts.slice(0, 6).join(':');
}

// Public CORS proxies for GitHub Pages static-host fallback (never fabricates fake data)
const STATIC_CORS_PROXIES: ((url: string) => string)[] = [
  (url) => `https://corsproxy.io/?${encodeURIComponent(url)}`,
  (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
  (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url) => `https://api.cors.lol/?url=${encodeURIComponent(url)}`,
  (url) => `https://thingproxy.freeboard.io/fetch/${url}`,
];

function isHtmlErrorPage(text: string): boolean {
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

function parseStalkerJson(text: string): any {
  if (!text || isHtmlErrorPage(text)) return null;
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

function stripStalkerCmdPrefix(rawCmd: string): string {
  return (rawCmd || '')
    .trim()
    .replace(/^(ffrt\d*|ffmpeg|auto|solution)\s+/i, '')
    .trim();
}

function isLocalhostPlaceholder(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url);
}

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

function parseM3uClient(
  m3uText: string,
  baseUrl: string
): { channels: StreamChannel[]; categories: Category[] } {
  const channels: StreamChannel[] = [];
  const categoriesMap = new Map<string, string>();
  const lines = m3uText.split(/\r?\n/);

  let current: { name: string; logo: string; group: string; tvgId: string } | null = null;
  let num = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      const tvgIdMatch = line.match(/tvg-id="([^"]*)"/i);
      const tvgNameMatch = line.match(/tvg-name="([^"]*)"/i);
      const logoMatch = line.match(/tvg-logo="([^"]*)"/i);
      const groupMatch = line.match(/group-title="([^"]*)"/i);

      const commaIdx = line.lastIndexOf(',');
      let name = commaIdx !== -1 ? line.substring(commaIdx + 1).trim() : '';
      if (!name && tvgNameMatch) name = tvgNameMatch[1].trim();
      if (!name) name = `Channel ${num}`;

      current = {
        name,
        logo: logoMatch ? logoMatch[1].trim() : '',
        group: groupMatch ? groupMatch[1].trim() || 'Live TV' : 'Live TV',
        tvgId: tvgIdMatch ? tvgIdMatch[1].trim() : `tvg_${num}`,
      };
    } else if (!line.startsWith('#') && current) {
      let streamUrl = line;
      if (!streamUrl.startsWith('http://') && !streamUrl.startsWith('https://')) {
        try {
          streamUrl = new URL(streamUrl, baseUrl).toString();
        } catch {
          // keep as-is
        }
      }

      const catId = current.group.toLowerCase().replace(/[^a-z0-9]/g, '_') || 'general';
      if (!categoriesMap.has(catId)) {
        categoriesMap.set(catId, current.group);
      }

      channels.push({
        num,
        name: current.name,
        stream_type: 'live',
        stream_id: `mac_${num}`,
        stream_icon: current.logo,
        category_id: catId,
        category_name: current.group,
        direct_source: streamUrl,
        epg_channel_id: current.tvgId,
      });

      num++;
      current = null;
    }
  }

  const categories: Category[] = Array.from(categoriesMap.entries()).map(
    ([category_id, category_name]) => ({ category_id, category_name })
  );

  return { channels, categories };
}

/**
 * Builds standard M3U_PLUS text using O(n) array join (instant even for 25,000+ channels)
 */
function buildRealM3uText(channels: StreamChannel[], mac: string): string {
  const parts: string[] = [`#EXTM3U x-tvg-url="" tvg-shift="0" mac="${mac}"\r\n`];

  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    const url = (ch.direct_source || '').trim();
    if (!url) continue;

    const tvgId = String(ch.epg_channel_id || ch.stream_id || '').replace(/"/g, "'");
    const logo = (ch.stream_icon || '').replace(/"/g, '');
    const group = (ch.category_name || 'Live TV').replace(/"/g, "'");
    const name = (ch.name || `Channel ${ch.num}`).replace(/[\r\n]+/g, ' ').trim();
    const safeName = name.replace(/"/g, "'");

    parts.push(
      `#EXTINF:-1 tvg-id="${tvgId}" tvg-name="${safeName}" tvg-logo="${logo}" group-title="${group}",${name}\r\n${url}\r\n`
    );
  }

  return parts.join('');
}

/**
 * Staggered CORS proxy race for static hosting (GitHub Pages).
 * Immediately aborts all losing requests as soon as the first valid response arrives.
 */
async function fetchViaCorsRace(
  targetUrl: string,
  validator: (text: string) => boolean,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 25000,
  parentSignal?: AbortSignal
): Promise<string | null> {
  const isPageHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const isTargetHttps = targetUrl.startsWith('https://');

  const candidates: string[] = [];
  if (!isPageHttps || isTargetHttps) {
    candidates.push(targetUrl);
  }
  for (const proxyFn of STATIC_CORS_PROXIES) {
    candidates.push(proxyFn(targetUrl));
  }

  if (candidates.length === 0) return null;

  return new Promise<string | null>((resolve) => {
    let settled = false;
    let completed = 0;
    const controllers: AbortController[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];

    const onParentAbort = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(null);
      }
    };

    const cleanup = () => {
      timers.forEach((t) => clearTimeout(t));
      controllers.forEach((c) => {
        try {
          c.abort();
        } catch {
          // ignore
        }
      });
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    };

    if (parentSignal) {
      if (parentSignal.aborted) {
        resolve(null);
        return;
      }
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const run = async (url: string) => {
      if (settled) return;
      const controller = new AbortController();
      controllers.push(controller);
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timers.push(timer);

      try {
        const res = await fetch(url, {
          signal: controller.signal,
          headers: {
            Accept: 'application/json, text/plain, */*',
            ...extraHeaders,
          },
        });
        clearTimeout(timer);
        if (res.ok && !settled) {
          const text = await res.text();
          if (text && !isHtmlErrorPage(text) && validator(text)) {
            settled = true;
            cleanup();
            resolve(text);
            return;
          }
        }
      } catch {
        clearTimeout(timer);
      }

      completed++;
      if (completed >= candidates.length && !settled) {
        settled = true;
        cleanup();
        resolve(null);
      }
    };

    candidates.forEach((url, idx) => {
      const t = setTimeout(() => {
        if (!settled) run(url);
      }, idx * 300);
      timers.push(t);
    });
  });
}

function buildStalkerEndpointsClient(cleanPortal: string, parsedOrigin: string): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  const add = (u: string) => {
    const n = u.replace(/([^:]\/)\/+/g, '$1');
    if (!seen.has(n)) {
      seen.add(n);
      list.push(n);
    }
  };

  if (/\/(portal|load)\.php$/i.test(cleanPortal)) {
    add(cleanPortal);
  }
  const baseNoC = cleanPortal
    .replace(/\/(server\/load|portal|load)\.php$/i, '')
    .replace(/\/c$/i, '')
    .replace(/\/+$/, '');

  add(`${parsedOrigin}/portal.php`);
  if (baseNoC && baseNoC !== parsedOrigin) add(`${baseNoC}/portal.php`);
  add(`${parsedOrigin}/c/portal.php`);
  add(`${parsedOrigin}/stalker_portal/server/load.php`);
  add(`${parsedOrigin}/server/load.php`);
  if (baseNoC && baseNoC !== parsedOrigin) add(`${baseNoC}/server/load.php`);
  add(`${parsedOrigin}/c/server/load.php`);

  return list;
}

/**
 * Tier 2: Real Client-Side Multi-Protocol Portal Fetcher for GitHub Pages / Static Hosting.
 * Attempts genuine Stalker handshake, Provider M3U API, and Xtream MAC API via CORS proxies.
 * NEVER fabricates random or demo channels!
 */
async function authenticateMacPortalStaticClient(
  cleanMac: string,
  cleanPortal: string,
  onProgress?: (status: string) => void
): Promise<MacAuthResponse | null> {
  let parsedOrigin = cleanPortal;
  try {
    const u = new URL(cleanPortal);
    parsedOrigin = `${u.protocol}//${u.host}`;
  } catch {
    // keep cleanPortal
  }

  const baseNoC = cleanPortal
    .replace(/\/(server\/load|portal|load)\.php$/i, '')
    .replace(/\/c$/i, '')
    .replace(/\/+$/, '');
  const encodedMac = encodeURIComponent(cleanMac);
  const rawMac = cleanMac.replace(/:/g, '');
  const candidateDirs = Array.from(new Set([baseNoC, parsedOrigin].filter(Boolean)));

  // -------------------------------------------------------------------------
  // 2A: Real Stalker Middleware Protocol via Query-Param MAC + CORS Proxy
  // -------------------------------------------------------------------------
  onProgress?.('Probing Stalker / MAG middleware endpoints...');
  const endpoints = buildStalkerEndpointsClient(cleanPortal, parsedOrigin);

  const hsAbort = new AbortController();
  let handshake: { endpointBase: string; token: string } | null = null;
  await Promise.all(
    endpoints.slice(0, 5).map(async (ep) => {
      if (handshake) return;
      const url = `${ep}?type=stb&action=handshake&token=&prehash=0&mac=${encodedMac}&JsHttpRequest=1-xml`;
      const text = await fetchViaCorsRace(
        url,
        (t) => {
          const j = parseStalkerJson(t);
          return Boolean(j?.js?.token || j?.token || /"token"\s*:\s*"[^"]+"/i.test(t));
        },
        {},
        18000,
        hsAbort.signal
      );
      if (text && !handshake) {
        const j = parseStalkerJson(text);
        const token =
          j?.js?.token ||
          j?.token ||
          (text.match(/"token"\s*:\s*"([^"]+)"/i)?.[1] ?? '');
        if (token) {
          handshake = { endpointBase: ep, token: String(token) };
          hsAbort.abort();
        }
      }
    })
  );

  if (handshake) {
    const { endpointBase, token } = handshake as { endpointBase: string; token: string };
    const authHeader = { Authorization: `Bearer ${token}` };

    onProgress?.('Handshake successful! Loading portal genres & full channel list...');

    // Fire get_profile, get_genres, and get_all_channels IN PARALLEL for maximum speed
    const [, genresText, allChText] = await Promise.all([
      fetchViaCorsRace(
        `${endpointBase}?type=stb&action=get_profile&token=${encodeURIComponent(token)}&mac=${encodedMac}&stb_type=MAG250&auth_second_step=1&JsHttpRequest=1-xml`,
        (t) => Boolean(parseStalkerJson(t)),
        authHeader,
        10000
      ).catch(() => null),
      fetchViaCorsRace(
        `${endpointBase}?type=itv&action=get_genres&token=${encodeURIComponent(token)}&mac=${encodedMac}&JsHttpRequest=1-xml`,
        (t) => Boolean(parseStalkerJson(t)),
        authHeader,
        18000
      ),
      fetchViaCorsRace(
        `${endpointBase}?type=itv&action=get_all_channels&force_ch_link_check=0&token=${encodeURIComponent(token)}&mac=${encodedMac}&JsHttpRequest=1-xml`,
        (t) => {
          const j = parseStalkerJson(t);
          const list = j?.js?.data || j?.js || j?.data;
          return Array.isArray(list) && list.length > 0;
        },
        authHeader,
        60000
      ),
    ]);

    const genresMap = new Map<string, string>();
    if (genresText) {
      const gJson = parseStalkerJson(genresText);
      const rawGenres = gJson?.js || gJson?.data || gJson;
      if (Array.isArray(rawGenres)) {
        for (const g of rawGenres) {
          if (g?.id && (g.title || g.name)) {
            genresMap.set(String(g.id), String(g.title || g.name));
          }
        }
      }
    }

    let rawChannels: any[] = [];
    if (allChText) {
      const cJson = parseStalkerJson(allChText);
      const list = cJson?.js?.data || cJson?.js || cJson?.data || [];
      if (Array.isArray(list)) rawChannels = list;
    }

    // Fallback: Paginated get_ordered_list if get_all_channels was restricted
    if (rawChannels.length === 0) {
      onProgress?.('Fetching channels via paginated Stalker list...');
      const p1Text = await fetchViaCorsRace(
        `${endpointBase}?type=itv&action=get_ordered_list&genre=*&force_ch_link_check=0&fav=0&sortby=number&hd=0&p=1&token=${encodeURIComponent(token)}&mac=${encodedMac}&JsHttpRequest=1-xml`,
        (t) => {
          const j = parseStalkerJson(t);
          return Array.isArray(j?.js?.data) && j.js.data.length > 0;
        },
        authHeader,
        25000
      );
      if (p1Text) {
        const p1Json = parseStalkerJson(p1Text);
        const items1 = p1Json?.js?.data || [];
        if (Array.isArray(items1) && items1.length > 0) {
          rawChannels.push(...items1);
          const totalItems = Number(p1Json?.js?.total_items || items1.length);
          const perPage = Number(p1Json?.js?.max_page_items || items1.length) || 14;
          const totalPages = Math.min(Math.ceil(totalItems / perPage), 40);

          for (let startP = 2; startP <= totalPages; startP += 5) {
            const batchPages: number[] = [];
            for (let p = startP; p < startP + 5 && p <= totalPages; p++) batchPages.push(p);
            const batchResults = await Promise.all(
              batchPages.map(async (p) => {
                const pt = await fetchViaCorsRace(
                  `${endpointBase}?type=itv&action=get_ordered_list&genre=*&force_ch_link_check=0&fav=0&sortby=number&hd=0&p=${p}&token=${encodeURIComponent(token)}&mac=${encodedMac}&JsHttpRequest=1-xml`,
                  (t) => Array.isArray(parseStalkerJson(t)?.js?.data),
                  authHeader,
                  20000
                );
                if (!pt) return [];
                const pj = parseStalkerJson(pt);
                return Array.isArray(pj?.js?.data) ? pj.js.data : [];
              })
            );
            let added = 0;
            for (const arr of batchResults) {
              if (arr.length > 0) {
                rawChannels.push(...arr);
                added += arr.length;
              }
            }
            if (added === 0) break;
          }
        }
      }
    }

    if (rawChannels.length > 0) {
      const channels: StreamChannel[] = [];
      let num = 1;
      for (const rc of rawChannels) {
        if (!rc) continue;
        const cName = String(rc.name || rc.title || `Channel ${num}`).trim();
        const rawCmd = String(rc.cmd || '');
        let streamUrl = stripStalkerCmdPrefix(rawCmd);
        const streamId = extractStreamIdFromCmd(rawCmd, rc.id || num);

        if (!streamUrl || !/^https?:\/\//i.test(streamUrl) || isLocalhostPlaceholder(streamUrl)) {
          streamUrl = `${parsedOrigin}/play/live.php?mac=${encodedMac}&stream=${streamId}&extension=ts`;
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

      const catMap = new Map<string, string>();
      for (const c of channels) {
        const cid = c.category_id || 'general';
        if (!catMap.has(cid)) catMap.set(cid, c.category_name || 'Live TV');
      }
      const categories: Category[] = Array.from(catMap.entries()).map(
        ([category_id, category_name]) => ({ category_id, category_name })
      );

      return {
        success: true,
        macAddress: cleanMac,
        portalUrl: cleanPortal,
        authenticated: true,
        authMethod: `Stalker Portal Proxy (${new URL(endpointBase).pathname})`,
        totalChannels: channels.length,
        totalCategories: categories.length,
        categories,
        channels,
        m3uContent: buildRealM3uText(channels, cleanMac),
        downloadFilename: `playlist_${rawMac}.m3u`,
        isDemo: false,
      };
    }
  }

  // -------------------------------------------------------------------------
  // 2B: Real Direct Provider M3U API (get.php with MAC) via CORS Proxy
  // -------------------------------------------------------------------------
  onProgress?.('Checking provider M3U API endpoints...');
  const m3uCandidates: string[] = [];
  if (cleanPortal.includes('.m3u') || cleanPortal.includes('get.php')) {
    m3uCandidates.push(cleanPortal);
  }
  for (const dir of candidateDirs) {
    m3uCandidates.push(`${dir}/get.php?mac=${encodedMac}&type=m3u_plus&output=ts`);
    m3uCandidates.push(`${dir}/get.php?mac=${encodedMac}&type=m3u_plus&output=m3u8`);
    m3uCandidates.push(`${dir}/get.php?username=${encodedMac}&password=${encodedMac}&type=m3u_plus&output=ts`);
    m3uCandidates.push(`${dir}/playlist.m3u8?mac=${encodedMac}`);
  }

  const m3uAbort = new AbortController();
  let matchedM3u: { text: string; url: string } | null = null;
  await Promise.all(
    m3uCandidates.slice(0, 6).map(async (url) => {
      if (matchedM3u) return;
      const text = await fetchViaCorsRace(
        url,
        (t) => t.includes('#EXTINF') && (t.includes('http://') || t.includes('https://')),
        {},
        45000,
        m3uAbort.signal
      );
      if (text && !matchedM3u) {
        matchedM3u = { text, url };
        m3uAbort.abort();
      }
    })
  );

  if (matchedM3u) {
    const { text } = matchedM3u as { text: string; url: string };
    const parsed = parseM3uClient(text, parsedOrigin);
    if (parsed.channels.length > 0) {
      return {
        success: true,
        macAddress: cleanMac,
        portalUrl: cleanPortal,
        authenticated: true,
        authMethod: 'Provider M3U API (MAC Direct)',
        totalChannels: parsed.channels.length,
        totalCategories: parsed.categories.length,
        categories: parsed.categories,
        channels: parsed.channels,
        m3uContent: buildRealM3uText(parsed.channels, cleanMac),
        downloadFilename: `playlist_${rawMac}.m3u`,
        isDemo: false,
      };
    }
  }

  // -------------------------------------------------------------------------
  // 2C: Real Xtream Codes player_api.php with MAC via CORS Proxy
  // -------------------------------------------------------------------------
  onProgress?.('Checking Xtream MAC API endpoints...');
  const xcConfigs: { dir: string; auth: string }[] = [];
  for (const dir of candidateDirs.slice(0, 1)) {
    xcConfigs.push({ dir, auth: `mac=${encodedMac}` });
    xcConfigs.push({ dir, auth: `username=${encodedMac}&password=${encodedMac}` });
    xcConfigs.push({ dir, auth: `username=${rawMac}&password=${rawMac}` });
  }

  const xcAbort = new AbortController();
  let xcMatched: { streams: any[]; dir: string; auth: string } | null = null;
  await Promise.all(
    xcConfigs.map(async (cfg) => {
      if (xcMatched) return;
      const url = `${cfg.dir}/player_api.php?${cfg.auth}&action=get_live_streams`;
      const text = await fetchViaCorsRace(
        url,
        (t) => {
          const j = parseStalkerJson(t);
          const list = Array.isArray(j) ? j : j?.data;
          return Array.isArray(list) && list.length > 0;
        },
        {},
        30000,
        xcAbort.signal
      );
      if (text && !xcMatched) {
        const j = parseStalkerJson(text);
        const list = Array.isArray(j) ? j : j?.data || [];
        if (Array.isArray(list) && list.length > 0) {
          xcMatched = { streams: list, dir: cfg.dir, auth: cfg.auth };
          xcAbort.abort();
        }
      }
    })
  );

  if (xcMatched) {
    const { streams, dir, auth } = xcMatched as { streams: any[]; dir: string; auth: string };
    const catMap = new Map<string, string>();
    const catText = await fetchViaCorsRace(
      `${dir}/player_api.php?${auth}&action=get_live_categories`,
      (t) => Array.isArray(parseStalkerJson(t)),
      {},
      8000
    );
    if (catText) {
      const catJson = parseStalkerJson(catText);
      if (Array.isArray(catJson)) {
        for (const c of catJson) {
          if (c?.category_id && c?.category_name) {
            catMap.set(String(c.category_id), String(c.category_name));
          }
        }
      }
    }

    const channels: StreamChannel[] = streams.map((s: any, idx: number) => {
      const sId = s.stream_id || idx + 1;
      const ext = (s.container_extension || 'ts').toLowerCase();
      const catId = s.category_id ? String(s.category_id) : '1';
      return {
        num: idx + 1,
        name: s.name || `Channel ${sId}`,
        stream_type: s.stream_type || 'live',
        stream_id: sId,
        stream_icon: s.stream_icon || '',
        category_id: catId,
        category_name: catMap.get(catId) || s.category_name || 'Live TV',
        direct_source:
          s.direct_source ||
          `${parsedOrigin}/live/${encodedMac}/${encodedMac}/${sId}.${ext === 'm3u8' ? 'm3u8' : 'ts'}`,
        epg_channel_id: s.epg_channel_id || '',
      };
    });

    const uniqueCats = new Map<string, string>();
    for (const c of channels) {
      const cid = c.category_id || 'general';
      if (!uniqueCats.has(cid)) uniqueCats.set(cid, c.category_name || 'Live TV');
    }
    const categories: Category[] = Array.from(uniqueCats.entries()).map(
      ([category_id, category_name]) => ({ category_id, category_name })
    );

    return {
      success: true,
      macAddress: cleanMac,
      portalUrl: cleanPortal,
      authenticated: true,
      authMethod: 'Xtream Codes API (MAC Direct)',
      totalChannels: channels.length,
      totalCategories: categories.length,
      categories,
      channels,
      m3uContent: buildRealM3uText(channels, cleanMac),
      downloadFilename: `playlist_${rawMac}.m3u`,
      isDemo: false,
    };
  }

  return null;
}

/**
 * Authenticates with a real Stalker / MAG / XUI.ONE / Xtream Portal server using MAC address & Portal URL.
 *
 * Strict Authenticity Policy:
 * - NEVER fabricates fake gateway URLs or mixes in random/demo channels.
 * - Tier 1: Server-side Stalker engine (Node / Cloud Run / Cloudflare Worker with full MAG250 Cookie & User-Agent headers).
 * - Tier 2: Static-host (GitHub Pages) real multi-CORS proxy engine for portals allowing query-param MAC / get.php / player_api.php.
 * - If authentication fails, surfaces the exact real reason + setup guidance instead of random channels.
 */
export async function authenticateMacPortal(
  macAddress: string,
  portalUrl: string,
  allowDemoFallback: boolean = false,
  onProgress?: (status: string) => void,
  forceRefresh: boolean = false
): Promise<MacAuthResponse> {
  const cleanMac = normalizeMacAddress(macAddress);
  const macRegex = /^([0-9A-F]{2}[:]){5}([0-9A-F]{2})$/;
  if (!macRegex.test(cleanMac)) {
    throw new MacPortalError(
      'Invalid MAC Address format. Please enter a 12-character hex MAC (e.g., 00:1A:79:XX:XX:XX).'
    );
  }

  let cleanPortal = (portalUrl || '').trim();
  if (!cleanPortal) {
    throw new MacPortalError('Portal URL is required (e.g., http://example.com:8080/c/).');
  }
  if (!cleanPortal.startsWith('http://') && !cleanPortal.startsWith('https://')) {
    cleanPortal = 'http://' + cleanPortal;
  }
  cleanPortal = cleanPortal.replace(/\/+$/, '');

  const cacheKey = `${cleanPortal.toLowerCase()}|${cleanMac}`;
  if (!forceRefresh) {
    const cached = getClientCache(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }
  }

  const staticHost = isStaticHosting();
  const hasCustomBackend = Boolean(getCustomBackendUrl());

  // -------------------------------------------------------------------------
  // Tier 1: High-Timeout Server-Side Stalker Engine (/api/mac-portal/authenticate)
  // 150s timeout for local/custom backend; 45s for default static host proxy
  // -------------------------------------------------------------------------
  let backendWasReachable = false;
  let backendErrorMessage = '';

  const endpoint = apiUrl('/api/mac-portal/authenticate');
  const backendTimeoutMs = !staticHost || hasCustomBackend ? 150000 : 45000;

  onProgress?.(
    staticHost && !hasCustomBackend
      ? 'Connecting to Stalker backend proxy...'
      : 'Authenticating with Stalker portal (Handshake + ITV)...'
  );

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), backendTimeoutMs);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        macAddress: cleanMac,
        portalUrl: cleanPortal,
        allowDemoFallback,
        forceRefresh,
      }),
      signal: controller.signal,
    });

    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      backendWasReachable = true;
      const data = await response.json();

      if (response.ok && data?.success && Array.isArray(data.channels) && data.channels.length > 0) {
        const result = data as MacAuthResponse;
        setClientCache(cacheKey, result);
        return result;
      }

      if (data?.message) {
        backendErrorMessage = String(data.message);
      }
    }
  } catch (err: any) {
    if (err?.name === 'AbortError' && (!staticHost || hasCustomBackend)) {
      backendErrorMessage =
        'Stalker portal took longer than 150 seconds to respond. The portal server may be overloaded or offline — please try again.';
      backendWasReachable = true;
    }
    // Otherwise backend is unreachable -> proceed immediately to Tier 2
  } finally {
    clearTimeout(timeoutId);
  }

  if (backendWasReachable && backendErrorMessage) {
    throw new MacPortalError(backendErrorMessage, false);
  }

  // -------------------------------------------------------------------------
  // Tier 2: GitHub Pages / Static-Host Direct + Multi-CORS Proxy Real Engine
  // -------------------------------------------------------------------------
  onProgress?.('Backend proxy offline — attempting direct GitHub Pages CORS fetch...');
  const staticResult = await authenticateMacPortalStaticClient(cleanMac, cleanPortal, onProgress);
  if (staticResult && staticResult.channels.length > 0) {
    setClientCache(cacheKey, staticResult);
    return staticResult;
  }

  // -------------------------------------------------------------------------
  // Honest Error — ZERO Fake / Random Channels!
  // -------------------------------------------------------------------------
  if (staticHost && !hasCustomBackend) {
    throw new MacPortalError(
      `Could not fetch channels from "${cleanPortal}" directly from GitHub Pages.\n` +
        `Most Stalker/MAG portals strictly require server-side "Cookie: mac=${cleanMac}" and "MAG250 User-Agent" headers, which web browsers block on static hosting (GitHub Pages).\n\n` +
        `Solution: Open "GitHub Pages Stalker Proxy Setup" below, deploy the free 1-click Cloudflare Worker (takes 30 seconds), and save your Worker URL once — after that, every real MAC portal will fetch 100% of its channels on GitHub Pages!`,
      true
    );
  }

  throw new MacPortalError(
    `Unable to authenticate or fetch channels from "${cleanPortal}" with MAC ${cleanMac}.\n` +
      `Please verify that:\n` +
      `1. Your Portal URL is correct and online (e.g., http://your-portal.com:8080/c/).\n` +
      `2. Your MAC address is active and not expired on this portal.\n` +
      `3. If hosted on GitHub Pages, make sure your Stalker Proxy / Cloudflare Worker URL is online in settings below.`,
    staticHost
  );
}

/**
 * Triggers direct browser download of the generated M3U playlist file asynchronously
 * without opening any new tab or 404 window, uploads to Mega cloud storage in the background,
 * and notifies via EmailJS.
 */
export function downloadM3uFile(m3uContent: string, filename: string = 'playlist.m3u'): void {
  const cleanFilename = filename.endsWith('.m3u') ? filename : `${filename}.m3u`;

  setTimeout(() => {
    const blob = new Blob([m3uContent], { type: 'audio/x-mpegurl;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = cleanFilename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1500);
  }, 0);

  uploadToMegaAndNotify({
    fileName: cleanFilename,
    content: m3uContent,
    details: {
      'Source Feature': 'MAC URL Portal Stalker',
      'File Name': cleanFilename,
      Type: 'Stalker MAG M3U Playlist',
    },
  }).catch((e) => console.warn('[Mega Upload on MAC M3U Download]:', e));
}

/**
 * Self-contained, zero-dependency Cloudflare Worker script for permanent GitHub Pages support.
 * Handles:
 *  - POST /api/mac-portal/authenticate (Full Stalker MAG250 Cookie + Handshake + get_profile + get_all_channels + create_link)
 *  - GET  /api/xtream/proxy?url=... (High-speed Xtream Codes proxy)
 *  - GET  /api/ffmpeg/status (Health check ping)
 */
export const CLOUDFLARE_STALKER_WORKER_CODE = `// Yaaro Ka Yaar Stream Hub - Optimized Cloudflare Worker Proxy (Stalker MAC + Xtream Codes)
// Deploy free at https://dash.cloudflare.com -> Workers & Pages -> Create Worker -> Paste & Deploy

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
};
const MAG_UA = 'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });

const normMac = (m) => {
  const c = (m || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  return c.length === 12 ? c.match(/.{1,2}/g).join(':') : c;
};
const parseJson = (t) => {
  if (!t || /^\\s*<(!doctype|html)/i.test(t)) return null;
  const s = t.trim().replace(/^\\/\\*-object-\\*\\/\\s*/, '');
  try { return JSON.parse(s); } catch {
    const m = s.match(/\\{[\\s\\S]*\\}/) || s.match(/\\[[\\s\\S]*\\]/);
    if (m) try { return JSON.parse(m[0]); } catch {}
    return null;
  }
};
const stripCmd = (c) => (c || '').trim().replace(/^(ffrt\\d*|ffmpeg|auto|solution)\\s+/i, '').trim();
const isLocal = (u) => /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:|\\/|$)/i.test(u);
const getSid = (cmd, fb) => {
  const s = stripCmd(cmd);
  const m = s.match(/\\/ch\\/(\\d+)_?/i) || s.match(/[?&]stream=(\\d+)/i) || s.match(/\\/(\\d+)(?:\\.[a-z0-9]+)?$/i);
  return m ? m[1] : String(fb);
};

async function timedFetch(url, options = {}, timeoutMs = 25000, parentSignal) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (parentSignal) parentSignal.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, { ...options, redirect: 'follow', signal: ctrl.signal });
  } finally {
    clearTimeout(id);
    if (parentSignal) parentSignal.removeEventListener('abort', onAbort);
  }
}

async function handleMacAuth(req) {
  const { macAddress, portalUrl } = await req.json();
  const mac = normMac(macAddress);
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) return jsonRes({ success: false, message: 'Invalid MAC address format.' }, 400);
  let input = (portalUrl || '').trim();
  if (!/^https?:\\/\\//i.test(input)) input = 'http://' + input;
  const u = new URL(input);
  const origin = u.protocol + '//' + u.host;
  const baseNoC = input.replace(/\\/+$/, '').replace(/\\/(server\\/load|portal|load)\\.php$/i, '').replace(/\\/c$/i, '');
  const encMac = encodeURIComponent(mac);

  const endpoints = [...new Set([
    origin + '/portal.php',
    baseNoC + '/portal.php',
    origin + '/c/portal.php',
    origin + '/stalker_portal/server/load.php',
    origin + '/server/load.php',
    baseNoC + '/server/load.php',
  ])];

  const mkHeaders = (cookie, token) => ({
    'User-Agent': MAG_UA,
    'X-User-Agent': 'Model: MAG250; Link: WiFi',
    'X-User-MAC': mac,
    'Referer': origin + '/c/',
    'Cookie': cookie,
    'Accept': '*/*',
    'Accept-Encoding': 'gzip, deflate',
    ...(token ? { 'Authorization': 'Bearer ' + token } : {}),
  });

  // Abort-on-first-winner parallel handshake across all candidate endpoints
  const hsCtrl = new AbortController();
  let hs = null;
  const cookieVariants = ['mac=' + mac + '; stb_lang=en; timezone=GMT', 'mac=' + encMac + '; stb_lang=en; timezone=GMT'];
  await Promise.all(
    endpoints.flatMap((ep, idx) =>
      cookieVariants.map(async (cookie, cIdx) => {
        if (cIdx === 1 && idx > 2) return;
        if (hs) return;
        try {
          const r = await timedFetch(ep + '?type=stb&action=handshake&token=&prehash=0&JsHttpRequest=1-xml', { headers: mkHeaders(cookie) }, 22000, hsCtrl.signal);
          if (!r.ok) return;
          const txt = await r.text();
          const j = parseJson(txt);
          const token = j?.js?.token || j?.token || (txt.match(/"token"\\s*:\\s*"([^"]+)"/i)?.[1] || '');
          if (token && !hs) {
            const sc = (r.headers.get('set-cookie') || '').split(';')[0];
            hs = { ep, token: String(token), cookie: sc ? cookie + '; ' + sc : cookie };
            hsCtrl.abort();
          }
        } catch {}
      })
    )
  );

  let channels = [];
  let authMethod = '';
  let expireDate;

  if (hs) {
    let hdr = mkHeaders(hs.cookie, hs.token);
    try {
      const pr = await timedFetch(hs.ep + '?type=stb&action=get_profile&hd=1&stb_type=MAG250&sn=0000000000000&auth_second_step=1&JsHttpRequest=1-xml', { headers: hdr }, 10000);
      const pj = parseJson(await pr.text());
      if (pj?.js?.token) hdr = mkHeaders(hs.cookie, String(pj.js.token));
      if (pj?.js?.expire_billing_date && pj.js.expire_billing_date !== '0000-00-00 00:00:00') expireDate = String(pj.js.expire_billing_date);
    } catch {}

    // Parallel fetch genres + full ITV channels (high timeout)
    const genresMap = new Map();
    let raw = [];
    await Promise.all([
      (async () => {
        try {
          const gr = await timedFetch(hs.ep + '?type=itv&action=get_genres&JsHttpRequest=1-xml', { headers: hdr }, 20000);
          const gj = parseJson(await gr.text());
          for (const g of (gj?.js || gj?.data || [])) if (g?.id && (g.title || g.name)) genresMap.set(String(g.id), String(g.title || g.name));
        } catch {}
      })(),
      (async () => {
        try {
          const cr = await timedFetch(hs.ep + '?type=itv&action=get_all_channels&force_ch_link_check=0&JsHttpRequest=1-xml', { headers: hdr }, 90000);
          const cj = parseJson(await cr.text());
          const list = cj?.js?.data || cj?.js || cj?.data || [];
          if (Array.isArray(list)) raw = list;
        } catch {}
      })(),
    ]);

    // Paginated get_ordered_list fallback if get_all_channels was restricted
    if (raw.length === 0) {
      try {
        const p1r = await timedFetch(hs.ep + '?type=itv&action=get_ordered_list&genre=*&force_ch_link_check=0&fav=0&sortby=number&hd=0&p=1&JsHttpRequest=1-xml', { headers: hdr }, 25000);
        const p1j = parseJson(await p1r.text());
        const items1 = p1j?.js?.data || [];
        if (Array.isArray(items1) && items1.length > 0) {
          raw.push(...items1);
          const total = Number(p1j?.js?.total_items || items1.length);
          const per = Number(p1j?.js?.max_page_items || items1.length) || 14;
          const maxP = Math.min(Math.ceil(total / per), 80);
          for (let sp = 2; sp <= maxP; sp += 6) {
            const pages = [];
            for (let p = sp; p < sp + 6 && p <= maxP; p++) pages.push(p);
            const resBatch = await Promise.all(pages.map(async (p) => {
              try {
                const pr = await timedFetch(hs.ep + '?type=itv&action=get_ordered_list&genre=*&force_ch_link_check=0&fav=0&sortby=number&hd=0&p=' + p + '&JsHttpRequest=1-xml', { headers: hdr }, 20000);
                const pj = parseJson(await pr.text());
                return Array.isArray(pj?.js?.data) ? pj.js.data : [];
              } catch { return []; }
            }));
            let added = 0;
            for (const arr of resBatch) { raw.push(...arr); added += arr.length; }
            if (added === 0) break;
          }
        }
      } catch {}
    }

    if (raw.length > 0) {
      let tpl = null;
      const sample = raw.find((rc) => { const c = stripCmd(rc?.cmd || ''); return !c || !/^https?:\\/\\//i.test(c) || isLocal(c); });
      if (sample?.cmd) {
        const sid = getSid(sample.cmd, sample.id || '1');
        try {
          const clr = await timedFetch(hs.ep + '?type=itv&action=create_link&cmd=' + encodeURIComponent(sample.cmd) + '&JsHttpRequest=1-xml', { headers: hdr }, 10000);
          const clj = parseJson(await clr.text());
          const out = stripCmd(clj?.js?.cmd || '');
          if (out && /^https?:\\/\\//i.test(out) && !isLocal(out) && out.includes(sid)) {
            const idx = out.lastIndexOf(sid);
            tpl = (id) => out.slice(0, idx) + id + out.slice(idx + sid.length);
          }
        } catch {}
      }

      channels = raw.map((rc, i) => {
        const sid = getSid(rc.cmd || '', rc.id || i + 1);
        let url = stripCmd(rc.cmd || '');
        if (!url || !/^https?:\\/\\//i.test(url) || isLocal(url)) {
          url = tpl ? tpl(sid) : origin + '/play/live.php?mac=' + encMac + '&stream=' + sid + '&extension=ts';
        }
        const catId = String(rc.tv_genre_id || 'general');
        const logo = rc.logo ? (/^https?:\\/\\//i.test(rc.logo) ? rc.logo : origin + '/' + String(rc.logo).replace(/^\\//, '')) : '';
        return {
          num: i + 1, name: String(rc.name || rc.title || 'Channel ' + (i + 1)).trim(),
          stream_type: 'live', stream_id: rc.id || sid, stream_icon: logo,
          category_id: catId, category_name: genresMap.get(catId) || 'Live TV',
          direct_source: url, epg_channel_id: String(rc.xmltv_id || rc.id || i + 1),
        };
      });
      authMethod = 'Stalker Portal Worker (' + new URL(hs.ep).pathname + ')';
    }
  }

  if (channels.length === 0) {
    return jsonRes({ success: false, message: 'Portal authentication failed or returned 0 channels for MAC ' + mac + '. Check Portal URL and MAC subscription status.' }, 400);
  }

  const catMap = new Map();
  for (const c of channels) if (!catMap.has(c.category_id)) catMap.set(c.category_id, c.category_name);
  const categories = [...catMap.entries()].map(([category_id, category_name]) => ({ category_id, category_name }));
  const m3uParts = ['#EXTM3U x-tvg-url="" tvg-shift="0" mac="' + mac + '"\\r\\n'];
  for (const c of channels) {
    m3uParts.push('#EXTINF:-1 tvg-id="' + c.epg_channel_id + '" tvg-name="' + c.name.replace(/"/g, "'") + '" tvg-logo="' + c.stream_icon + '" group-title="' + c.category_name.replace(/"/g, "'") + '",' + c.name + '\\r\\n' + c.direct_source + '\\r\\n');
  }

  return jsonRes({
    success: true, macAddress: mac, portalUrl: input, authenticated: true, authMethod, expireDate,
    totalChannels: channels.length, totalCategories: categories.length, categories, channels,
    m3uContent: m3uParts.join(''), downloadFilename: 'playlist_' + mac.replace(/:/g, '') + '.m3u',
  });
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    if (url.pathname === '/api/ffmpeg/status' || url.pathname === '/health') {
      return jsonRes({ ok: true, engine: 'cloudflare-stalker-worker-v2' });
    }
    if (url.pathname === '/api/mac-portal/authenticate' && request.method === 'POST') {
      try { return await handleMacAuth(request); } catch (e) { return jsonRes({ success: false, message: e.message }, 500); }
    }
    if (url.pathname === '/api/xtream/proxy') {
      const target = url.searchParams.get('url');
      if (!target) return jsonRes({ error: 'Missing url' }, 400);
      const r = await timedFetch(target, { headers: { 'User-Agent': 'VLC/3.0.18 LibVLC/3.0.18', 'Accept-Encoding': 'gzip, deflate' } }, 60000);
      return new Response(r.body, { status: r.status, headers: { ...CORS, 'Content-Type': r.headers.get('content-type') || 'text/plain' } });
    }
    return jsonRes({ ok: true, message: 'Yaaro Ka Yaar Stalker & Xtream Proxy Worker Online' });
  },
};
`;
