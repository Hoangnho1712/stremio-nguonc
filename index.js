const { addonBuilder, getRouter } = require('stremio-addon-sdk');
const express = require('express');
const axios = require('axios');
const https = require('https');
const os = require('os');
const { AsyncLocalStorage } = require('async_hooks');

const ADDON_VERSION = '11.6.0';
const IS_VERCEL = Boolean(process.env.VERCEL);
const ADDON_ID = process.env.ADDON_ID || (IS_VERCEL ? 'org.nguonc.stremio.v86' : 'org.nguonc.stremio.local');
const ADDON_NAME = process.env.ADDON_NAME || (IS_VERCEL ? 'NguonC + KKPhim (Direct Không QC)' : 'NguonC + KKPhim (PC Nhà • Không QC)');
const STREAM_SOURCE_LABEL = IS_VERCEL ? '⚡ KKPhim (Không QC)' : '⚡ KKPhim PC (Không QC)';
const NGUONC_API = 'https://phim.nguonc.com/api';
const KKPHIM_API = 'https://phimapi.com';
const KKPHIM_IMG_CDN = 'https://phimimg.com';
const PORT = process.env.PORT || 7000;

const requestContext = new AsyncLocalStorage();

// Tối ưu cho Vercel Serverless: Tái sử dụng kết nối TLS trong cùng 1 lần gọi (giảm 150-300ms/request)
// nhưng giới hạn chặt số socket rảnh và tự đóng nhanh sau khi xử lý xong.
const httpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 1000,
    maxSockets: 32,
    maxFreeSockets: 8,
    timeout: 8000,
    rejectUnauthorized: false
});

const CLIENT_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*'
};

const http = axios.create({
    headers: CLIENT_HEADERS,
    httpsAgent,
    timeout: 4000
});

// ============================================================================
// BỘ NHỚ ĐỆM LRU + CHỐNG GỌI TRÙNG ĐỒNG THỜI (IN-FLIGHT DEDUPLICATION)
// ============================================================================
const MAX_CACHE_ITEMS = 1500;
const cache = new Map();
const inflight = new Map();

function getCache(key) {
    const item = cache.get(key);
    if (!item) return null;
    if (Date.now() > item.expiry) {
        cache.delete(key);
        return null;
    }
    // Cập nhật vị trí LRU (đưa lên mới nhất)
    cache.delete(key);
    cache.set(key, item);
    return item.value;
}

function setCache(key, value, ttlSeconds = 1800) {
    if (cache.has(key)) {
        cache.delete(key);
    } else if (cache.size >= MAX_CACHE_ITEMS) {
        // Chỉ xóa 1 phần tử cũ nhất thay vì xóa trắng toàn bộ cache
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, { value, expiry: Date.now() + ttlSeconds * 1000 });
}

async function withDedup(key, fn) {
    if (inflight.has(key)) return inflight.get(key);
    const promise = (async () => {
        try {
            return await fn();
        } finally {
            inflight.delete(key);
        }
    })();
    inflight.set(key, promise);
    return promise;
}

// ============================================================================
// CẤU HÌNH MANIFEST STREMIO
// ============================================================================
const builder = new addonBuilder({
    id: ADDON_ID,
    version: ADDON_VERSION,
    name: ADDON_NAME,
    description: IS_VERCEL
        ? 'Bản Vercel online: Lọc sạch quảng cáo m3u8 KKPhim, tốc độ cao, tự chuyển tập, chuẩn Poster/Banner'
        : 'Bản chạy trực tiếp trên PC nhà (IP Việt Nam): Lọc sạch 100% quảng cáo KKPhim, không bao giờ bị chặn 404',
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series', 'anime'],
    idPrefixes: ['tt', 'nguonc_'],
    catalogs: [
        {
            type: 'movie',
            id: 'nguonc_movies',
            name: 'NguonC - Phim Lẻ',
            extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }]
        },
        {
            type: 'series',
            id: 'nguonc_series',
            name: 'NguonC - Phim Bộ',
            extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }]
        },
        {
            type: 'anime',
            id: 'nguonc_hoathinh',
            name: 'NguonC - Hoạt Hình',
            extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }]
        }
    ]
});

// ============================================================================
// HÀM TIỆN ÍCH XỬ LÝ CHUỖI, HÌNH ẢNH, TẬP PHIM & KHỚP TÌM KIẾM
// ============================================================================
function normalizeStr(str) {
    if (!str) return '';
    return String(str)
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function stripHtml(html) {
    if (!html) return '';
    return String(html)
        .replace(/<[^>]*>?/gm, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#039;|&apos;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

function resolveImageUrl(url, cdnDomain = KKPHIM_IMG_CDN) {
    if (!url) return undefined;
    const clean = String(url).trim();
    if (!clean) return undefined;
    if (clean.startsWith('http://') || clean.startsWith('https://')) return clean;
    return `${cdnDomain.replace(/\/$/, '')}/${clean.replace(/^\//, '')}`;
}

/**
 * Chuẩn hóa đúng tỷ lệ khung hình của Stremio:
 * - NguonC: thumb_url là ảnh dọc 2:3 (336x504), poster_url là ảnh ngang 16:9 (1280x720)
 * - KKPhim: poster_url là ảnh dọc 2:3 (500x750), thumb_url là ảnh ngang 16:9 (780x439)
 */
function extractArtwork(item, source = 'nguonc', cdnDomain = KKPHIM_IMG_CDN) {
    if (!item) return { poster: undefined, background: undefined };
    if (source === 'kkphim') {
        const poster = resolveImageUrl(item.poster_url || item.thumb_url, cdnDomain);
        const background = resolveImageUrl(item.thumb_url || item.poster_url, cdnDomain);
        return { poster, background };
    }
    const poster = resolveImageUrl(item.thumb_url || item.poster_url);
    const background = resolveImageUrl(item.poster_url || item.thumb_url);
    return { poster, background };
}

function splitTitleAliases(title) {
    if (!title) return [];
    return String(title)
        .split(/[\/|]+/)
        .map(s => s.replace(/\(\s*(?:season|phan|phần|mùa|mua|part)\s*\d+\s*\)/gi, '').trim())
        .filter(Boolean);
}

const SINGLE_EP_KEYWORDS = ['full', 'hd', 'fhd', 'cam', 'hdcam', 'vietsub', 'thuyet minh', 'long tieng', 'nosub', 'raw'];

function parseEpisodeNumber(str) {
    if (str === null || str === undefined) return null;
    const raw = normalizeStr(str);
    if (!raw) return null;

    // Loại bỏ hậu tố độ phân giải / chuẩn nén để tránh bắt nhầm "Tập 1 1080p" thành 1080
    const cleaned = raw
        .replace(/\b(2160p|1440p|1080p|720p|480p|360p|4k|2k|h264|h265|x264|x265|hevc|aac|bluray|webdl)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!cleaned) return null;

    // 1. Ưu tiên bắt chính xác sau từ khóa tập / ep / episode
    const explicitMatch = cleaned.match(/\b(?:tap|ep|episode)\s*0*(\d+)\b/);
    if (explicitMatch) return parseInt(explicitMatch[1], 10);

    // 2. Nếu chỉ là số thuần túy (VD: "01", "12")
    if (/^\d+$/.test(cleaned)) return parseInt(cleaned, 10);

    // 3. Từ khóa phim lẻ / bản full 1 tập
    if (SINGLE_EP_KEYWORDS.some(k => cleaned === k || cleaned.startsWith(`${k} `) || cleaned.endsWith(` ${k}`))) {
        return 1;
    }

    // 4. Bắt cụm số hợp lý (bỏ qua các số giống năm phát hành 1900-2099 nếu có nhiều số)
    const matches = cleaned.match(/\d+/g);
    if (!matches || matches.length === 0) return null;
    const nums = matches.map(n => parseInt(n, 10));
    const nonYearNums = nums.filter(n => n < 1900 || n > 2100);
    const candidates = nonYearNums.length > 0 ? nonYearNums : nums;
    return candidates[candidates.length - 1];
}

function findEpisodeItem(epItems, episodeTarget, type) {
    if (!Array.isArray(epItems) || epItems.length === 0) return null;
    if (type === 'movie') return epItems[0];

    const found = epItems.find(ep => {
        const numFromName = parseEpisodeNumber(ep.name);
        if (numFromName === episodeTarget) return true;
        const numFromSlug = parseEpisodeNumber(ep.slug);
        return numFromSlug === episodeTarget;
    });

    if (found) return found;

    // Chỉ fallback về phần tử đầu tiên ở Tập 1 khi server chứa duy nhất 1 bản Full (tránh phát nhầm Tập mới nhất)
    if (episodeTarget === 1 && epItems.length === 1) {
        const onlyNum = parseEpisodeNumber(epItems[0].name) ?? parseEpisodeNumber(epItems[0].slug);
        if (onlyNum === null || onlyNum === 1) return epItems[0];
    }
    return null;
}

function detectExplicitSeason(normText) {
    if (!normText) return null;
    const m = normText.match(/\b(?:phan|season|mua|part)\s*0*([1-9]\d?)\b/) || normText.match(/\bs0*([2-9]\d?)\b/);
    return m ? parseInt(m[1], 10) : null;
}

function pickBestSearchMatch(items, queries, targetYear, seasonTarget = 1, imdbId = null) {
    if (!Array.isArray(items) || items.length === 0) return null;

    const expandedQueries = [];
    for (const q of queries) {
        if (!q) continue;
        expandedQueries.push(q, ...splitTitleAliases(q));
    }
    const normQueries = [...new Set(expandedQueries.map(q => normalizeStr(q)).filter(Boolean))];

    let bestItem = null;
    let bestScore = -999;

    for (const item of items) {
        let score = 0;

        // 1. Khớp tuyệt đối theo IMDb ID nếu API nguồn có trả về
        const itemImdbId = item.imdb?.id || (typeof item.imdb === 'string' ? item.imdb : null);
        if (imdbId && itemImdbId && itemImdbId === imdbId) {
            score += 200;
        }

        const rawOrigin = item.original_name || item.origin_name || '';
        const candidateTitles = [
            item.name,
            rawOrigin,
            ...splitTitleAliases(rawOrigin),
            ...(Array.isArray(item.alternative_names) ? item.alternative_names : [])
        ]
            .map(t => normalizeStr(t))
            .filter(Boolean);

        const combinedText = `${normalizeStr(item.name)} ${normalizeStr(rawOrigin)}`.trim();

        // 2. Chấm điểm độ khớp tên phim
        let bestTitleScore = 0;
        for (const q of normQueries) {
            for (const title of candidateTitles) {
                if (title === q) {
                    bestTitleScore = Math.max(bestTitleScore, 70);
                } else {
                    // Bỏ hậu tố phần/mùa để so sánh tên gốc chính xác
                    const baseTitle = title.replace(/\b(?:phan|season|mua|part)\s*\d+\b/g, '').replace(/\s+/g, ' ').trim();
                    if (baseTitle && baseTitle === q) {
                        bestTitleScore = Math.max(bestTitleScore, 65);
                    } else if (title.includes(q) || (q.length >= 5 && q.includes(title) && title.length >= 4)) {
                        bestTitleScore = Math.max(bestTitleScore, 30);
                    } else {
                        // Chấm điểm theo tỷ lệ khớp từ khóa (Token overlap)
                        const qWords = q.split(' ').filter(w => w.length > 1);
                        if (qWords.length >= 2) {
                            const tSet = new Set(title.split(' '));
                            const matchedWords = qWords.filter(w => tSet.has(w)).length;
                            const ratio = matchedWords / qWords.length;
                            if (ratio >= 0.75) bestTitleScore = Math.max(bestTitleScore, 28);
                        }
                    }
                }
            }
        }
        score += bestTitleScore;

        // 3. Chấm điểm Season / Phần phim (rất quan trọng với Anime & Series nhiều mùa)
        const itemTmdbSeason = item.tmdb?.season ? parseInt(item.tmdb.season, 10) : null;
        const explicitSeason = detectExplicitSeason(combinedText);

        if (itemTmdbSeason) {
            if (itemTmdbSeason === seasonTarget) score += 60;
            else score -= 40;
        } else if (seasonTarget > 1) {
            if (explicitSeason === seasonTarget) score += 55;
            else if (explicitSeason && explicitSeason !== seasonTarget) score -= 45;
            else score -= 10;
        } else if (seasonTarget === 1) {
            if (explicitSeason && explicitSeason > 1) score -= 40;
        }

        // 4. Chấm điểm Năm phát hành (xử lý lệch năm của Cinemeta khi mở Season 2+)
        const itemYear = parseInt(item.year, 10);
        if (targetYear && itemYear) {
            if (seasonTarget === 1) {
                if (itemYear === targetYear) score += 30;
                else if (Math.abs(itemYear - targetYear) <= 1) score += 12;
                else if (Math.abs(itemYear - targetYear) >= 3) score -= 15;
            } else {
                // Với Season > 1, targetYear của Cinemeta là năm của Season 1 nên năm thực tế phải >= targetYear
                if (itemYear >= targetYear && itemYear <= targetYear + seasonTarget * 3) score += 15;
                else if (itemYear < targetYear) score -= 20;
            }
        }

        if (score > bestScore) {
            bestScore = score;
            bestItem = item;
        }
    }

    // Ngưỡng an toàn: Từ chối trả kết quả rác nếu không đạt tối thiểu 25 điểm
    return bestScore >= 25 ? bestItem : null;
}

function classifyServerAudio(serverName = '') {
    const norm = normalizeStr(serverName);
    if (norm.includes('thuyet minh') || /\btm\b/.test(norm)) {
        return { badge: '🎙️ Thuyết Minh', group: 'thuyetminh', priority: 2 };
    }
    if (norm.includes('long tieng') || /\blt\b/.test(norm)) {
        return { badge: '🔊 Lồng Tiếng', group: 'longtieng', priority: 3 };
    }
    return { badge: '🇻🇳 Vietsub', group: 'vietsub', priority: 1 };
}

// ============================================================================
// BỘ LỌC QUẢNG CÁO HLS (.M3U8) — XÓA SẠCH ĐOẠN CHÈN GIỮA PHIM (PHÚT 3, PHÚT 15...)
// Chỉ xử lý file text .m3u8 (~20KB) trên Vercel; video .ts vẫn phát 100% trực tiếp từ CDN!
// ============================================================================
const CONVERT_AD_RE = /(?:^|\/)convertv\d+\//i;

const AD_SEGMENT_PATTERNS = [
    /(?:^|\/)v\d+\/[a-f0-9]{16,}\//i,
    /(?:^|\/)(?:adjump|ads|advert|quangcao|preroll|midroll)\//i
];

const HLS_PLAYLIST_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
    'Origin': 'https://player.phimapi.com',
    'Referer': 'https://player.phimapi.com/'
};

function stripConvertSubdir(absUrl) {
    return absUrl.replace(/\/convertv\d+\//i, '/');
}

async function fetchPlaylistText(url) {
    // 1. Ưu tiên native fetch (HTTP/2 + chuẩn TLS trình duyệt hiện đại) kèm Referer của player KKPhim
    if (typeof fetch === 'function') {
        try {
            const res = await fetch(url, {
                headers: HLS_PLAYLIST_HEADERS,
                signal: AbortSignal.timeout(4500)
            });
            if (res.ok) return await res.text();
            if (res.status === 403 || res.status === 401) {
                const retryRes = await fetch(url, {
                    headers: { 'User-Agent': HLS_PLAYLIST_HEADERS['User-Agent'], 'Accept': '*/*' },
                    signal: AbortSignal.timeout(4500)
                });
                if (retryRes.ok) return await retryRes.text();
                throw new Error(`HLS_HTTP_${retryRes.status}`);
            }
            throw new Error(`HLS_HTTP_${res.status}`);
        } catch (err) {
            if (String(err?.message || '').startsWith('HLS_HTTP_')) throw err;
        }
    }

    // 2. Dự phòng qua axios (hỗ trợ rejectUnauthorized: false nếu chứng chỉ SSL của CDN bị lỗi)
    const axRes = await http.get(url, {
        headers: HLS_PLAYLIST_HEADERS,
        responseType: 'text',
        timeout: 4500
    });
    return typeof axRes.data === 'string' ? axRes.data : String(axRes.data || '');
}

function isSafeM3u8Url(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const host = u.hostname.toLowerCase();
        if (
            host === 'localhost' ||
            host === '::1' ||
            host.startsWith('127.') ||
            host.startsWith('10.') ||
            host.startsWith('192.168.') ||
            host.startsWith('169.254.') ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(host)
        ) {
            return false;
        }
        return u.pathname.toLowerCase().includes('.m3u8') || u.search.toLowerCase().includes('.m3u8');
    } catch {
        return false;
    }
}

function resolveTagUriAttr(line, baseUrl) {
    return line.replace(/URI="([^"]+)"/i, (_, uri) => {
        try {
            return `URI="${new URL(uri, baseUrl).href}"`;
        } catch {
            return `URI="${uri}"`;
        }
    });
}

function getSegmentPrefix(absUrl) {
    try {
        const u = new URL(absUrl);
        const lastSlash = u.pathname.lastIndexOf('/');
        return `${u.origin}${lastSlash >= 0 ? u.pathname.slice(0, lastSlash + 1) : '/'}`;
    } catch {
        return '';
    }
}

function stripAdsFromMediaPlaylist(rawText, playlistUrl) {
    const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

    // Tách phần header playlist và phần danh sách segment theo từng khối #EXT-X-DISCONTINUITY
    const headerLines = [];
    const sections = [];
    let currentSection = { bounded: false, entries: [], totalDuration: 0 };
    let pendingMeta = [];
    let seenFirstSegmentOrDisc = false;
    let totalSegments = 0;
    const prefixCounts = new Map();

    for (const line of lines) {
        if (line === '#EXT-X-ENDLIST') continue;

        if (line === '#EXT-X-DISCONTINUITY') {
            seenFirstSegmentOrDisc = true;
            if (currentSection.entries.length > 0) {
                sections.push(currentSection);
            }
            currentSection = { bounded: true, entries: [], totalDuration: 0 };
            pendingMeta = [];
            continue;
        }

        if (line.startsWith('#')) {
            const resolvedTag = line.includes('URI="') ? resolveTagUriAttr(line, playlistUrl) : line;
            if (!seenFirstSegmentOrDisc && !line.startsWith('#EXTINF:') && !line.startsWith('#EXT-X-KEY') && !line.startsWith('#EXT-X-BYTERANGE')) {
                headerLines.push(resolvedTag);
            } else {
                pendingMeta.push(resolvedTag);
            }
            continue;
        }

        // Dòng URI của segment (.ts / .m4s / ...)
        seenFirstSegmentOrDisc = true;
        let absUrl = line;
        try {
            absUrl = new URL(line, playlistUrl).href;
        } catch {}

        let duration = 0;
        for (const m of pendingMeta) {
            const dm = m.match(/^#EXTINF:([\d.]+)/);
            if (dm) duration = parseFloat(dm[1]) || 0;
        }

        const prefix = getSegmentPrefix(absUrl);
        prefixCounts.set(prefix, (prefixCounts.get(prefix) || 0) + 1);
        totalSegments++;

        currentSection.entries.push({
            meta: pendingMeta,
            rawUri: line,
            absUrl,
            prefix,
            duration
        });
        currentSection.totalDuration += duration;
        pendingMeta = [];
    }

    if (currentSection.entries.length > 0) {
        sections.push(currentSection);
    }

    // Xác định thư mục CDN chính của phim (chiếm đa số segment)
    let dominantPrefix = '';
    let maxPrefixCount = 0;
    for (const [prefix, count] of prefixCounts.entries()) {
        if (count > maxPrefixCount) {
            maxPrefixCount = count;
            dominantPrefix = prefix;
        }
    }

    // Phân loại từng section:
    // - 'restore_clean': Đoạn convertv*/ ở phút ~3 -> tráo thẳng về file .ts gốc sạch không quảng cáo ở thư mục cha (không cần gửi HEAD tới CDN)
    // - 'drop_midroll': Đoạn quảng cáo chèn rời ở phút 15 (/v9/<hash>/segment_*.ts, adjump...) -> xóa bỏ hoàn toàn
    // - 'keep': Đoạn phim gốc bình thường
    let removedCount = 0;
    let restoredCount = 0;
    const sectionActions = sections.map((sec, idx) => {
        const isLastSection = idx === sections.length - 1;

        const isConvertAd = sec.entries.some(e => CONVERT_AD_RE.test(e.rawUri) || CONVERT_AD_RE.test(e.absUrl));
        if (isConvertAd) {
            restoredCount += sec.entries.length;
            return 'restore_clean';
        }

        const hasExplicitAdUri = sec.entries.some(e =>
            AD_SEGMENT_PATTERNS.some(re => re.test(e.rawUri) || re.test(e.absUrl))
        );
        const allDifferentPrefix = dominantPrefix && sec.entries.every(e => e.prefix !== dominantPrefix);
        const isShortAlienBlock = sec.bounded && !isLastSection && allDifferentPrefix && sec.totalDuration <= 120 && sec.entries.length <= 30;

        if (hasExplicitAdUri || isShortAlienBlock) {
            removedCount += sec.entries.length;
            return 'drop_midroll';
        }
        return 'keep';
    });

    // Cơ chế an toàn: Không bao giờ xóa quá 25% tổng segment của phim
    const shouldDrop = totalSegments > 0 && removedCount / totalSegments <= 0.25;

    const output = [...headerLines];
    for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        const action = sectionActions[i];

        if (shouldDrop && action === 'drop_midroll') {
            continue;
        }

        for (const entry of sec.entries) {
            const finalUrl = action === 'restore_clean' ? stripConvertSubdir(entry.absUrl) : entry.absUrl;
            for (const m of entry.meta) output.push(m);
            output.push(finalUrl);
        }
    }
    output.push('#EXT-X-ENDLIST');
    return {
        playlist: output.join('\n') + '\n',
        removedSegments: shouldDrop ? removedCount : 0,
        restoredSegments: restoredCount,
        totalSegments
    };
}

async function buildCleanM3u8(targetUrl, selfBaseUrl) {
    const cacheKey = `clean_m3u8_v5:${targetUrl}`;
    const cached = getCache(cacheKey);
    if (cached) return cached;

    return withDedup(cacheKey, async () => {
        const rawText = await fetchPlaylistText(targetUrl);
        if (!rawText.includes('#EXTM3U')) {
            throw new Error('Invalid M3U8 payload');
        }

        // Nếu là Master Playlist chứa danh sách độ phân giải (#EXT-X-STREAM-INF)
        if (rawText.includes('#EXT-X-STREAM-INF')) {
            const lines = rawText.split(/\r?\n/);
            const variantUrls = [];
            for (let i = 0; i < lines.length; i++) {
                const l = lines[i].trim();
                if (l && !l.startsWith('#')) {
                    try {
                        variantUrls.push(new URL(l, targetUrl).href);
                    } catch {}
                }
            }

            // KKPhim gần như luôn chỉ có 1 độ phân giải duy nhất -> tải và lọc thẳng trong 1 lượt luôn!
            if (variantUrls.length === 1) {
                const subText = await fetchPlaylistText(variantUrls[0]);
                const cleaned = stripAdsFromMediaPlaylist(subText, variantUrls[0]);
                setCache(cacheKey, cleaned.playlist, 3600);
                return cleaned.playlist;
            }

            // Nếu có nhiều độ phân giải: viết lại từng nhánh trỏ qua /clean.m3u8 của chính server
            const rewritten = lines.map(rawLine => {
                const l = rawLine.trim();
                if (!l) return '';
                if (l.startsWith('#')) {
                    return l.includes('URI="') ? resolveTagUriAttr(l, targetUrl) : l;
                }
                try {
                    const absVariant = new URL(l, targetUrl).href;
                    return selfBaseUrl
                        ? `${selfBaseUrl}/clean.m3u8?v=${ADDON_VERSION}&url=${encodeURIComponent(absVariant)}`
                        : absVariant;
                } catch {
                    return l;
                }
            }).filter(Boolean).join('\n') + '\n';

            setCache(cacheKey, rewritten, 3600);
            return rewritten;
        }

        const cleaned = stripAdsFromMediaPlaylist(rawText, targetUrl);
        setCache(cacheKey, cleaned.playlist, 3600);
        return cleaned.playlist;
    });
}

function getRequestBaseUrl() {
    const ctxUrl = requestContext.getStore()?.baseUrl;
    if (ctxUrl) return ctxUrl.replace(/\/$/, '');
    if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
    if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`.replace(/\/$/, '');
    return '';
}

function wrapCleanStreamUrl(m3u8Url, baseUrl) {
    if (!m3u8Url) return m3u8Url;
    const cleanerBase = (process.env.CLEAN_M3U8_BASE || baseUrl || '').replace(/\/$/, '');
    if (!cleanerBase) return m3u8Url;
    return `${cleanerBase}/clean.m3u8?v=${ADDON_VERSION}&url=${encodeURIComponent(m3u8Url)}`;
}

// ============================================================================
// TẦNG GỌI API NGUỒN (NGUONC, KKPHIM, CINEMETA)
// ============================================================================
async function fetchNguonC(endpoint, ttlSeconds = 1800) {
    const cacheKey = `nguonc:${endpoint}`;
    const cached = getCache(cacheKey);
    if (cached) return cached;

    return withDedup(cacheKey, async () => {
        try {
            const res = await http.get(`${NGUONC_API}${endpoint}`);
            const data = res.data;
            if (data && (data.status === 'success' || data.items || data.movie || data.film)) {
                setCache(cacheKey, data, ttlSeconds);
                return data;
            }
            return null;
        } catch (err) {
            return null;
        }
    });
}

async function fetchKKPhimBySlug(slug) {
    if (!slug || slug.startsWith('tt')) return null;
    const cacheKey = `kk_slug:${slug}`;
    const cached = getCache(cacheKey);
    if (cached) return cached;

    return withDedup(cacheKey, async () => {
        try {
            const res = await http.get(`${KKPHIM_API}/phim/${encodeURIComponent(slug)}`, { timeout: 3800 });
            if (res.data && (res.data.movie || res.data.episodes?.length > 0)) {
                setCache(cacheKey, res.data, 1800);
                return res.data;
            }
            return null;
        } catch (e) {
            return null;
        }
    });
}

async function searchKKPhim(keyword, page = 1, limit = 10) {
    if (!keyword) return { items: [], imgDomain: KKPHIM_IMG_CDN };
    const cleanKw = String(keyword).trim();
    const cacheKey = `kk_search:${cleanKw.toLowerCase()}:p${page}:l${limit}`;
    const cached = getCache(cacheKey);
    if (cached) return cached;

    return withDedup(cacheKey, async () => {
        try {
            const url = `${KKPHIM_API}/v1/api/tim-kiem?keyword=${encodeURIComponent(cleanKw)}&page=${page}&limit=${limit}`;
            const res = await http.get(url, { timeout: 3800 });
            const result = {
                items: res.data?.data?.items || res.data?.items || [],
                imgDomain: res.data?.data?.APP_DOMAIN_CDN_IMAGE || KKPHIM_IMG_CDN
            };
            if (result.items.length > 0) setCache(cacheKey, result, 1200);
            return result;
        } catch (e) {
            return { items: [], imgDomain: KKPHIM_IMG_CDN };
        }
    });
}

async function fetchKKPhimCatalog(id, page, search, limit = 20) {
    const cacheKey = `kk_cat:${id}:p${page}:l${limit}:s${search || ''}`;
    const cached = getCache(cacheKey);
    if (cached) return cached;

    return withDedup(cacheKey, async () => {
        try {
            let items = [];
            let imgDomain = KKPHIM_IMG_CDN;

            if (search) {
                const searchRes = await searchKKPhim(search, page, limit);
                items = searchRes.items;
                imgDomain = searchRes.imgDomain;
            } else {
                let url = `${KKPHIM_API}/danh-sach/phim-moi-cap-nhat?page=${page}`;
                if (id.includes('movies')) {
                    url = `${KKPHIM_API}/v1/api/danh-sach/phim-le?page=${page}&limit=${limit}`;
                } else if (id.includes('series')) {
                    url = `${KKPHIM_API}/v1/api/danh-sach/phim-bo?page=${page}&limit=${limit}`;
                } else if (id.includes('hoathinh')) {
                    url = `${KKPHIM_API}/v1/api/danh-sach/hoat-hinh?page=${page}&limit=${limit}`;
                }

                const res = await http.get(url, { timeout: 4000 });
                items = res.data?.data?.items || res.data?.items || [];
                imgDomain = res.data?.data?.APP_DOMAIN_CDN_IMAGE || KKPHIM_IMG_CDN;
            }

            const mapped = items.map(item => {
                const { poster, background } = extractArtwork(item, 'kkphim', imgDomain);
                return {
                    slug: item.slug,
                    name: item.name,
                    original_name: item.origin_name || item.original_name || '',
                    year: item.year,
                    poster,
                    background,
                    quality: item.quality || 'HD',
                    language: item.lang || 'Vietsub',
                    current_episode: item.episode_current || ''
                };
            });

            if (mapped.length > 0) setCache(cacheKey, mapped, 900);
            return mapped;
        } catch (e) {
            return [];
        }
    });
}

async function getImdbMeta(type, imdbId) {
    const cacheKey = `imdb:${type}:${imdbId}`;
    const cached = getCache(cacheKey);
    if (cached) return cached;

    return withDedup(cacheKey, async () => {
        try {
            const reqType = type === 'anime' ? 'series' : type;
            const res = await http.get(`https://v3-cinemeta.strem.io/meta/${reqType}/${imdbId}.json`, { timeout: 3500 });
            const meta = res.data?.meta;
            if (!meta?.name) return null;
            const yearMatch = String(meta.releaseInfo || meta.year || '').match(/\d{4}/);
            const info = {
                imdbId,
                name: meta.name,
                year: yearMatch ? parseInt(yearMatch[0], 10) : null
            };
            setCache(cacheKey, info, 86400);
            return info;
        } catch (err) {
            return null;
        }
    });
}

async function findBestKKPhimDetail(slug, searchKeywords, targetYear, seasonTarget = 1, imdbId = null, preloadedSlugData = undefined) {
    const uniqueKeywords = [...new Set(
        searchKeywords
            .flatMap(k => [k, ...splitTitleAliases(k)])
            .map(k => (k ? String(k).trim() : ''))
            .filter(Boolean)
    )];

    const cacheKey = `kk_resolve:${slug || ''}:${uniqueKeywords.slice(0, 3).join('|').toLowerCase()}:y${targetYear || ''}:s${seasonTarget}`;
    const cached = getCache(cacheKey);
    if (cached) return cached;

    // 1. Dùng kết quả lấy trực tiếp theo slug (áp dụng cho cả Phần 1 lẫn slug riêng của Phần 2, Phần 3...)
    if (slug && !slug.startsWith('tt')) {
        const directData = preloadedSlugData !== undefined ? preloadedSlugData : await fetchKKPhimBySlug(slug);
        if (directData?.episodes?.length > 0) {
            if (
                uniqueKeywords.length === 0 ||
                pickBestSearchMatch([directData.movie], uniqueKeywords, targetYear, seasonTarget, imdbId)
            ) {
                setCache(cacheKey, directData, 1800);
                return directData;
            }
        }
    }

    if (uniqueKeywords.length === 0) return null;

    // 2. Chạy tìm kiếm song song tối đa 2 từ khóa tốt nhất cùng lúc thay vì lặp tuần tự gây chậm Vercel
    const primaryKeywords = uniqueKeywords.slice(0, 2);
    const searchResponses = await Promise.all(primaryKeywords.map(kw => searchKKPhim(kw, 1, 8)));
    let mergedCandidates = [];
    const seenSlugs = new Set();

    for (const sr of searchResponses) {
        for (const item of sr.items) {
            if (item?.slug && !seenSlugs.has(item.slug)) {
                seenSlugs.add(item.slug);
                mergedCandidates.push(item);
            }
        }
    }

    // Nếu 2 từ khóa đầu chưa ra ứng viên khớp, thử nốt từ khóa dự phòng thứ 3 (nếu có)
    let matched = pickBestSearchMatch(mergedCandidates, uniqueKeywords, targetYear, seasonTarget, imdbId);
    if (!matched && uniqueKeywords.length > 2) {
        const fallbackSr = await searchKKPhim(uniqueKeywords[2], 1, 8);
        matched = pickBestSearchMatch(fallbackSr.items, uniqueKeywords, targetYear, seasonTarget, imdbId);
    }

    if (matched?.slug) {
        const detailData = await fetchKKPhimBySlug(matched.slug);
        if (detailData?.episodes?.length > 0) {
            setCache(cacheKey, detailData, 1800);
            return detailData;
        }
    }

    return null;
}

// ============================================================================
// 1. CATALOG HANDLER (Tải song song 20 phim/lần cuộn, chuẩn Poster dọc 2:3)
// ============================================================================
const CATALOG_PAGE_SIZE = 20;

builder.defineCatalogHandler(async ({ type, id, extra }) => {
    try {
        const skip = extra?.skip ? Math.max(0, parseInt(extra.skip, 10) || 0) : 0;
        const batchPage = Math.floor(skip / CATALOG_PAGE_SIZE) + 1;
        const searchQuery = extra?.search ? String(extra.search).trim() : '';

        const buildNguonCEndpoint = (p) => {
            if (searchQuery) return `/films/search?keyword=${encodeURIComponent(searchQuery)}&page=${p}`;
            if (id === 'nguonc_movies') return `/films/danh-sach/phim-le?page=${p}`;
            if (id === 'nguonc_series') return `/films/danh-sach/phim-bo?page=${p}`;
            if (id === 'nguonc_hoathinh') return `/films/danh-sach/hoat-hinh?page=${p}`;
            return `/films/phim-moi-cap-nhat?page=${p}`;
        };

        // NguonC trả 10 phim/trang -> gọi song song 2 trang để trả đúng 20 phim mượt mà trên Stremio
        const p1 = (batchPage - 1) * 2 + 1;
        const p2 = p1 + 1;
        const [data1, data2] = await Promise.all([
            fetchNguonC(buildNguonCEndpoint(p1), 900),
            fetchNguonC(buildNguonCEndpoint(p2), 900)
        ]);

        const extractList = (d) => {
            const arr = d?.items || d?.data?.items || d?.data || [];
            return Array.isArray(arr) ? arr : [];
        };

        const rawNguonCItems = [...extractList(data1), ...extractList(data2)];
        let normalizedItems = [];

        if (rawNguonCItems.length > 0) {
            const seen = new Set();
            for (const item of rawNguonCItems) {
                if (!item?.slug || seen.has(item.slug)) continue;
                seen.add(item.slug);
                const { poster, background } = extractArtwork(item, 'nguonc');
                normalizedItems.push({
                    slug: item.slug,
                    name: item.name,
                    original_name: item.original_name || '',
                    year: item.year,
                    description: stripHtml(item.description),
                    poster,
                    background,
                    quality: item.quality || 'HD',
                    language: item.language || 'Vietsub',
                    current_episode: item.current_episode || ''
                });
            }
        } else {
            // Dự phòng tự động sang KKPhim khi NguonC trống hoặc bảo trì
            normalizedItems = await fetchKKPhimCatalog(id, batchPage, searchQuery, CATALOG_PAGE_SIZE);
        }

        const metas = normalizedItems.map(item => {
            const badgeParts = [item.quality, item.language, item.current_episode].filter(Boolean);
            const subInfo = badgeParts.length > 0 ? `[${badgeParts.join(' • ')}]` : '';
            const descParts = [
                item.original_name ? `Tên gốc: ${item.original_name}` : '',
                subInfo,
                item.description || ''
            ].filter(Boolean);

            return {
                id: `nguonc_${item.slug}`,
                type,
                name: item.name,
                poster: item.poster,
                background: item.background,
                releaseInfo: item.year ? String(item.year) : undefined,
                description: descParts.join('\n') || item.name
            };
        });

        return {
            metas,
            cacheMaxAge: metas.length > 0 ? 900 : 60,
            staleRevalidate: 3600,
            staleError: 86400
        };
    } catch (e) {
        return { metas: [] };
    }
});

// ============================================================================
// 2. META HANDLER (Đầy đủ Thể loại, Diễn viên, Đạo diễn, Năm, Poster/Banner)
// ============================================================================
function extractNguonCGenres(categoryObj) {
    if (!categoryObj || typeof categoryObj !== 'object') return [];
    const genres = [];
    for (const groupEntry of Object.values(categoryObj)) {
        const groupName = normalizeStr(groupEntry?.group?.name || '');
        if (groupName.includes('the loai') || groupName.includes('quoc gia')) {
            const list = Array.isArray(groupEntry?.list) ? groupEntry.list : [];
            for (const c of list) {
                if (c?.name && !genres.includes(c.name)) genres.push(c.name);
            }
        }
    }
    return genres;
}

builder.defineMetaHandler(async ({ type, id }) => {
    try {
        if (!id.startsWith('nguonc_')) return { meta: null };
        const slug = id.replace('nguonc_', '').split(':')[0];

        // Gọi NguonC trước; nếu không có thì fallback ngay sang KKPhim
        let detailData = await fetchNguonC(`/film/${slug}`, 1800);
        let movie = detailData?.movie || detailData?.film;
        let servers = movie?.episodes || detailData?.episodes || [];
        let artwork = extractArtwork(movie, 'nguonc');
        let genres = extractNguonCGenres(movie?.category);
        let cast = movie?.casts
            ? String(movie.casts).split(',').map(s => s.trim()).filter(Boolean)
            : [];
        let director = movie?.director
            ? String(movie.director).split(',').map(s => s.trim()).filter(Boolean)
            : [];

        if (!movie) {
            const extData = await fetchKKPhimBySlug(slug);
            if (extData?.movie) {
                const kk = extData.movie;
                artwork = extractArtwork(kk, 'kkphim', KKPHIM_IMG_CDN);
                genres = [
                    ...(Array.isArray(kk.category) ? kk.category.map(c => c.name).filter(Boolean) : []),
                    ...(Array.isArray(kk.country) ? kk.country.map(c => c.name).filter(Boolean) : [])
                ];
                cast = Array.isArray(kk.actor) ? kk.actor.filter(Boolean) : [];
                director = Array.isArray(kk.director) ? kk.director.filter(Boolean) : [];
                movie = {
                    name: kk.name,
                    original_name: kk.origin_name || '',
                    year: kk.year,
                    time: kk.time,
                    current_episode: kk.episode_current,
                    description: kk.content || '',
                    quality: kk.quality || 'HD',
                    language: kk.lang || 'Vietsub'
                };
                servers = extData.episodes || [];
            }
        }

        if (!movie) return { meta: null };

        // Nếu NguonC ít tập hơn KKPhim hoặc chưa cập nhật tập mới, dựng danh sách tập không trùng ID
        const episodesList = [];
        if (type !== 'movie' && servers.length > 0) {
            let maxEpItems = [];
            for (const srv of servers) {
                const items = srv.items || srv.server_data || [];
                if (items.length > maxEpItems.length) maxEpItems = items;
            }

            const usedEpNums = new Set();
            maxEpItems.forEach((ep, index) => {
                let epNum = parseEpisodeNumber(ep.name) ?? parseEpisodeNumber(ep.slug) ?? (index + 1);
                if (usedEpNums.has(epNum)) {
                    epNum = index + 1;
                    while (usedEpNums.has(epNum)) epNum++;
                }
                usedEpNums.add(epNum);

                const rawName = ep.name ? String(ep.name).trim() : '';
                const title = rawName
                    ? (/^(tập|tap|ep|episode)\b/i.test(rawName) ? rawName : `Tập ${rawName}`)
                    : `Tập ${epNum}`;

                episodesList.push({
                    id: `nguonc_${slug}:${epNum}`,
                    title,
                    season: 1,
                    episode: epNum
                });
            });

            episodesList.sort((a, b) => a.episode - b.episode);
        }

        const releaseParts = [
            movie.year,
            movie.quality,
            movie.language,
            movie.current_episode
        ].filter(Boolean);

        return {
            meta: {
                id: `nguonc_${slug}`,
                type,
                name: movie.name,
                poster: artwork.poster,
                background: artwork.background,
                description: [
                    movie.original_name ? `Tên gốc: ${movie.original_name}` : '',
                    stripHtml(movie.description)
                ].filter(Boolean).join('\n\n'),
                releaseInfo: releaseParts.length > 0 ? releaseParts.join(' • ') : undefined,
                runtime: movie.time || undefined,
                genres: genres.length > 0 ? genres : undefined,
                cast: cast.length > 0 ? cast.slice(0, 10) : undefined,
                director: director.length > 0 ? director : undefined,
                videos: episodesList.length > 0 ? episodesList : undefined
            },
            cacheMaxAge: 1800,
            staleRevalidate: 7200,
            staleError: 86400
        };
    } catch (e) {
        return { meta: null };
    }
});

// ============================================================================
// 3. STREAM HANDLER (Truy vấn song song tốc độ cao + bingeGroup tự chuyển tập)
// ============================================================================
builder.defineStreamHandler(async ({ type, id }) => {
    try {
        const baseUrl = getRequestBaseUrl();
        const streamCacheKey = `stream_v115:${type}:${id}:${baseUrl}`;
        const cachedStreams = getCache(streamCacheKey);
        if (cachedStreams) {
            return {
                streams: cachedStreams,
                cacheMaxAge: 1800,
                staleRevalidate: 3600,
                staleError: 86400
            };
        }

        let slug = null;
        let imdbId = null;
        let seasonTarget = 1;
        let episodeTarget = 1;
        let imdbName = null;
        let targetYear = null;

        if (id.startsWith('nguonc_')) {
            const parts = id.replace('nguonc_', '').split(':');
            slug = parts[0];
            if (parts.length === 2) {
                episodeTarget = parseInt(parts[1], 10) || 1;
                const slugSeason = detectExplicitSeason(slug.replace(/-/g, ' '));
                if (slugSeason && slugSeason > 1) seasonTarget = slugSeason;
            } else if (parts.length >= 3) {
                seasonTarget = parseInt(parts[1], 10) || 1;
                episodeTarget = parseInt(parts[2], 10) || 1;
            }
        } else if (id.startsWith('tt')) {
            const parts = id.split(':');
            imdbId = parts[0];
            if (parts.length > 2) {
                seasonTarget = parseInt(parts[1], 10) || 1;
                episodeTarget = parseInt(parts[2], 10) || 1;
            }

            const imdbMeta = await getImdbMeta(type, imdbId);
            if (!imdbMeta) return { streams: [] };
            imdbName = imdbMeta.name;
            targetYear = imdbMeta.year;
        } else {
            return { streams: [] };
        }

        let detailData = null;
        let kkDirectSlugData = undefined;
        let preSearchedKKItems = [];

        if (slug) {
            // Chạy SONG SONG NguonC và KKPhim theo slug -> giảm một nửa thời gian chờ mở phim!
            const [ncRes, kkRes] = await Promise.all([
                fetchNguonC(`/film/${slug}`, 1800),
                fetchKKPhimBySlug(slug)
            ]);
            detailData = ncRes;
            kkDirectSlugData = kkRes;
        } else if (imdbName) {
            // Mở phim từ Cinemeta (tt...): Tìm kiếm SONG SONG trên cả NguonC và KKPhim cùng lúc
            const [ncSearchData, kkSearchData] = await Promise.all([
                fetchNguonC(`/films/search?keyword=${encodeURIComponent(imdbName)}`, 1200),
                searchKKPhim(imdbName, 1, 8)
            ]);

            preSearchedKKItems = kkSearchData.items || [];
            const ncItems = ncSearchData?.items || ncSearchData?.data?.items || ncSearchData?.data || [];
            const bestNc = pickBestSearchMatch(ncItems, [imdbName], targetYear, seasonTarget, imdbId);
            if (bestNc?.slug) {
                slug = bestNc.slug;
                detailData = await fetchNguonC(`/film/${bestNc.slug}`, 1800);
            }
        }

        const movie = detailData?.movie || detailData?.film;
        if (!targetYear && movie?.year) {
            targetYear = parseInt(movie.year, 10) || null;
        }
        if (id.startsWith('nguonc_') && movie) {
            const movieSeason = (movie.tmdb?.season ? parseInt(movie.tmdb.season, 10) : null)
                || detectExplicitSeason(normalizeStr(`${movie.name || ''} ${movie.original_name || ''}`));
            if (movieSeason && movieSeason > 1) seasonTarget = movieSeason;
        }

        const searchKeywords = [];
        const addKeyword = (kw) => {
            if (kw && !searchKeywords.includes(kw)) searchKeywords.push(kw);
        };
        addKeyword(movie?.name);
        if (movie?.original_name) {
            splitTitleAliases(movie.original_name).forEach(addKeyword);
            addKeyword(movie.original_name);
        }
        addKeyword(imdbName);
        if (slug) addKeyword(slug.replace(/-/g, ' '));

        // Giải quyết dữ liệu KKPhim (tận dụng tối đa kết quả song song đã tải sẵn)
        let kkData = null;
        if (preSearchedKKItems.length > 0) {
            const matchedFromPreSearch = pickBestSearchMatch(preSearchedKKItems, searchKeywords, targetYear, seasonTarget, imdbId);
            if (matchedFromPreSearch?.slug) {
                kkData = await fetchKKPhimBySlug(matchedFromPreSearch.slug);
            }
        }
        if (!kkData) {
            kkData = await findBestKKPhimDetail(slug, searchKeywords, targetYear, seasonTarget, imdbId, kkDirectSlugData);
        }

        const directStreams = [];
        const webStreams = [];

        // 1. Luồng phát Direct .m3u8 tốc độ cao từ KKPhim
        if (kkData?.episodes) {
            const kkMovieTitle = kkData.movie?.name || movie?.name || imdbName || '';
            const kkQuality = kkData.movie?.quality || movie?.quality || 'FHD';

            for (const server of kkData.episodes) {
                const epItems = server.server_data || server.items || [];
                const targetEp = findEpisodeItem(epItems, episodeTarget, type);
                if (!targetEp) continue;

                const m3u8Url = targetEp.link_m3u8;
                const audioInfo = classifyServerAudio(server.server_name);
                const cleanEpName = String(targetEp.name || episodeTarget).replace(/^(tập|tap|ep|episode)\s*/i, '').trim();
                const epLabel = type === 'movie' ? (cleanEpName || 'Full') : `Tập ${cleanEpName || episodeTarget}`;
                const rawServerLabel = server.server_name ? server.server_name.replace(/^#?\s*/, '') : audioInfo.badge;

                if (m3u8Url && m3u8Url.startsWith('http')) {
                    const cleanUrl = wrapCleanStreamUrl(m3u8Url, baseUrl);
                    directStreams.push({
                        _priority: audioInfo.priority,
                        stream: {
                            name: `${STREAM_SOURCE_LABEL}\n${audioInfo.badge}`,
                            title: [
                                `🎬 ${kkMovieTitle} • ${epLabel}`,
                                `📺 ${kkQuality} • ${rawServerLabel} • Đã lọc QC`
                            ].filter(Boolean).join('\n'),
                            url: cleanUrl,
                            behaviorHints: {
                                notWebReady: false,
                                bingeGroup: `nguonc-kkphim-clean-${audioInfo.group}`
                            }
                        }
                    });
                }
            }
        }

        // 2. Luồng từ NguonC (ưu tiên m3u8 nếu có, hoặc Web Embed làm dự phòng)
        const ncServers = movie?.episodes || detailData?.episodes || [];
        const ncMovieTitle = movie?.name || kkData?.movie?.name || imdbName || '';
        const ncQuality = movie?.quality || 'HD';

        for (const server of ncServers) {
            const epItems = server.items || server.server_data || [];
            const targetEp = findEpisodeItem(epItems, episodeTarget, type);
            if (!targetEp) continue;

            const audioInfo = classifyServerAudio(server.server_name);
            const cleanEpName = String(targetEp.name || episodeTarget).replace(/^(tập|tap|ep|episode)\s*/i, '').trim();
            const epLabel = type === 'movie' ? (cleanEpName || 'Full') : `Tập ${cleanEpName || episodeTarget}`;
            const rawServerLabel = server.server_name || audioInfo.badge;

            const directNcUrl = targetEp.m3u8 || targetEp.link_m3u8 || '';
            const embedUrl = targetEp.embed || targetEp.link_embed || '';

            if (directNcUrl && directNcUrl.startsWith('http')) {
                directStreams.push({
                    _priority: audioInfo.priority,
                    stream: {
                        name: `⚡ NguonC\n${audioInfo.badge}`,
                        title: `🎬 ${ncMovieTitle} • ${epLabel}\n📺 ${ncQuality} • ${rawServerLabel}`,
                        url: directNcUrl,
                        behaviorHints: {
                            notWebReady: false,
                            bingeGroup: `nguonc-direct-${audioInfo.group}`
                        }
                    }
                });
            } else if (embedUrl && embedUrl.startsWith('http')) {
                webStreams.push({
                    name: `🌐 NguonC Web\n${audioInfo.badge}`,
                    title: `🎬 ${ncMovieTitle} • ${epLabel}\n🔗 ${rawServerLabel} (Mở trình duyệt)`,
                    externalUrl: embedUrl
                });
            }
        }

        // Sắp xếp Direct m3u8 lên đầu (Vietsub -> Thuyết minh -> Lồng tiếng), sau đó mới tới Web dự phòng
        directStreams.sort((a, b) => a._priority - b._priority);
        const allCandidates = [...directStreams.map(d => d.stream), ...webStreams];

        const uniqueStreams = [];
        const seenUrls = new Set();
        for (const s of allCandidates) {
            const key = s.url || s.externalUrl;
            if (key && !seenUrls.has(key)) {
                seenUrls.add(key);
                uniqueStreams.push(s);
            }
        }

        if (uniqueStreams.length > 0) {
            setCache(streamCacheKey, uniqueStreams, 1800);
            return {
                streams: uniqueStreams,
                cacheMaxAge: 1800,
                staleRevalidate: 3600,
                staleError: 86400
            };
        }

        // Không cache lâu khi rỗng để nếu API nguồn vừa cập nhật tập mới sẽ tải lại được ngay
        return {
            streams: [],
            cacheMaxAge: 60
        };
    } catch (e) {
        return { streams: [] };
    }
});

// ============================================================================
// KHỞI TẠO EXPRESS & TỐI ƯU VERCEL EDGE CDN
// ============================================================================
const app = express();

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();

    // Tận dụng Vercel Edge CDN cho manifest; các route catalog/meta/stream tự gắn Cache-Control động
    // qua cacheMaxAge chỉ khi có dữ liệu hợp lệ (tránh cache nhầm kết quả rỗng khi API nguồn chập chờn).
    if (req.path === '/manifest.json') {
        res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=86400');
    }

    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const baseUrl = host ? `${proto}://${host}` : '';
    requestContext.run({ baseUrl }, next);
});

// Route lọc sạch quảng cáo trong file .m3u8 (chỉ xử lý text playlist ~20KB, video phát trực tiếp từ CDN)
app.get('/clean.m3u8', async (req, res) => {
    const rawUrl = req.query?.url ? String(req.query.url).trim() : '';
    if (!rawUrl || !isSafeM3u8Url(rawUrl)) {
        return res.status(400).send('Invalid m3u8 url');
    }

    try {
        const selfBaseUrl = getRequestBaseUrl();
        const cleanedPlaylist = await buildCleanM3u8(rawUrl, selfBaseUrl);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400');
        return res.status(200).send(cleanedPlaylist);
    } catch (err) {
        const reason = String(err?.message || 'error').replace(/[^\x20-\x7E]/g, '').slice(0, 120);
        res.setHeader('X-Clean-Error', reason);
        res.setHeader('Cache-Control', 'no-store');
        return res.redirect(302, rawUrl);
    }
});

app.get('/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
        ok: true,
        version: ADDON_VERSION,
        runtime: process.env.VERCEL ? 'vercel-serverless' : 'node-server',
        cacheSize: cache.size,
        uptime: Math.round(process.uptime())
    });
});

app.get('/health', (req, res) => res.status(200).send('OK'));

const addonRouter = getRouter(builder.getInterface());
app.use('/', addonRouter);

function getLanIps() {
    const ips = [];
    const nets = os.networkInterfaces();
    for (const entries of Object.values(nets)) {
        for (const net of entries || []) {
            if (net.family === 'IPv4' && !net.internal) {
                ips.push(net.address);
            }
        }
    }
    return ips;
}

// Chỉ mở cổng TCP khi chạy trực tiếp bằng `node index.js` ở máy local;
// trên Vercel Serverless chỉ export handler `app` để tránh treo tiến trình nền.
if (!IS_VERCEL && require.main === module) {
    app.listen(PORT, '0.0.0.0', () => {
        console.log('======================================================');
        console.log(`  ${ADDON_NAME} v${ADDON_VERSION}`);
        console.log(`  PC (cai tren may nay):     http://127.0.0.1:${PORT}/manifest.json`);
        for (const ip of getLanIps()) {
            console.log(`  TV / Dien thoai (Wi-Fi):   http://${ip}:${PORT}/manifest.json`);
        }
        console.log('  Giu cua so nay mo khi xem phim (nhan Ctrl+C de tat).');
        console.log('======================================================');
    });
}

module.exports = app;
