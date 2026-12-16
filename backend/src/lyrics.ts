export type LyricLine = {
  time: number;
  text: string;
};

export type LyricCandidate = {
  title: string;
  artist: string;
  source: "lrclib" | "netease" | "kugou";
  duration: number | null;
  synced: LyricLine[];
  plain: string | null;
};

export type LyricsResult = {
  synced: LyricLine[];
  plain: string | null;
  matched_title: string | null;
  matched_artist: string | null;
  matched_source?: string | null;
  candidates?: LyricCandidate[];
};

const BRACKET_NOISE_RE =
  /(?:ktv|karaoke|伴奏|纯音乐|純音樂|消音|歌词|歌詞|动态|動態|拼音|pinyin|live|mv|official|video|audio|hd|4k|1080p|hq|cover|翻唱|消聲|卡拉ok|vietsub|engsub|ai版|无损|完整版|高清|hi-?res|纯享|纯享版|演出背景|表演背景|背景板|高品质|高音质|和声|新说唱|说唱新世代|有嘻哈|唱作人)/i;

const STANDALONE_NOISE_PATTERNS = [
  /(?:卡拉OK|KTV伴奏版|KTV伴奏|伴奏版|纯音乐|純音樂|消音版|拼音歌词|拼音歌詞|动态歌词|動態歌詞|歌词纯享版|歌詞純享版|歌词版|歌詞版|纯享版|純享版|附歌词表演背景板|表演背景板|演出背景|高品质伴奏|高品质|高音质|和声伴奏|和声|官方完整版MV|完整版MV|高清|伴奏|ktv|karaoke|中國新說唱\d*|中国新说唱\d*|中国有嘻哈|說唱新世代|说唱新世代|我是唱作人|综艺原声版)/gi,
  /\b(?:instrumental|pinyin|lyrics?|official|music video|mv|4k|hd|1080p|hq|hi-?res|ver\.?|version|live)\b/gi,
];

// Compact Traditional -> Simplified map covering common Mandopop/Cantopop characters.
const TRAD_TO_SIMP_PAIRS: Array<[string, string]> = [
  ["愛", "爱"], ["紅", "红"], ["後", "后"], ["來", "来"], ["熱", "热"], ["帶", "带"],
  ["寫", "写"], ["詩", "诗"], ["說", "说"], ["聽", "听"], ["淚", "泪"], ["橋", "桥"],
  ["風", "风"], ["雲", "云"], ["夢", "梦"], ["畫", "画"], ["時", "时"], ["節", "节"],
  ["會", "会"], ["這", "这"], ["為", "为"], ["裡", "里"], ["葉", "叶"], ["開", "开"],
  ["門", "门"], ["問", "问"], ["誰", "谁"], ["飛", "飞"], ["離", "离"], ["別", "别"],
  ["見", "见"], ["親", "亲"], ["戀", "恋"], ["傷", "伤"], ["忘", "忘"], ["記", "记"],
  ["憶", "忆"], ["歲", "岁"], ["華", "华"], ["語", "语"], ["國", "国"], ["粵", "粤"],
  ["詞", "词"], ["聲", "声"], ["樂", "乐"], ["純", "纯"], ["鋼", "钢"], ["藍", "蓝"],
  ["綠", "绿"], ["黃", "黄"], ["銀", "银"], ["點", "点"], ["運", "运"], ["錯", "错"],
  ["對", "对"], ["過", "过"], ["還", "还"], ["沒", "没"], ["麼", "么"], ["嗎", "吗"],
  ["個", "个"], ["們", "们"], ["妳", "你"], ["邊", "边"], ["頭", "头"], ["臉", "脸"],
  ["給", "给"], ["讓", "让"], ["從", "从"], ["無", "无"], ["麗", "丽"], ["壞", "坏"],
  ["長", "长"], ["遠", "远"], ["舊", "旧"], ["輕", "轻"], ["難", "难"], ["陰", "阴"],
  ["晝", "昼"], ["東", "东"], ["萬", "万"], ["億", "亿"], ["雙", "双"], ["兩", "两"],
  ["單", "单"], ["獨", "独"], ["總", "总"], ["經", "经"], ["歷", "历"], ["將", "将"],
  ["實", "实"], ["際", "际"], ["島", "岛"], ["園", "园"], ["樹", "树"], ["鳥", "鸟"],
  ["魚", "鱼"], ["龍", "龙"], ["鳳", "凤"], ["馬", "马"], ["煙", "烟"], ["燈", "灯"],
  ["鐘", "钟"], ["錶", "表"], ["書", "书"], ["紙", "纸"], ["筆", "笔"], ["鏡", "镜"],
  ["車", "车"], ["機", "机"], ["號", "号"], ["話", "话"], ["謝", "谢"], ["請", "请"],
  ["許", "许"], ["願", "愿"], ["該", "该"], ["應", "应"], ["當", "当"], ["稱", "称"],
  ["變", "变"], ["讀", "读"], ["學", "学"], ["習", "习"], ["練", "练"], ["試", "试"],
  ["選", "选"], ["擇", "择"], ["決", "决"], ["結", "结"], ["始", "始"], ["終", "终"],
  ["歸", "归"], ["轉", "转"], ["動", "动"], ["靜", "静"], ["醒", "醒"], ["瘋", "疯"],
  ["癡", "痴"], ["聰", "聪"], ["濃", "浓"], ["鹹", "咸"], ["滿", "满"], ["斷", "断"],
  ["續", "续"], ["連", "连"], ["棄", "弃"], ["捨", "舍"], ["贏", "赢"], ["輸", "输"],
  ["勝", "胜"], ["敗", "败"], ["戰", "战"], ["鬥", "斗"], ["爭", "争"], ["搶", "抢"],
  ["奪", "夺"], ["護", "护"], ["幫", "帮"], ["隨", "随"], ["趕", "赶"], ["尋", "寻"],
  ["認", "认"], ["曉", "晓"], ["覺", "觉"], ["擁", "拥"], ["牽", "牵"], ["舉", "举"],
  ["買", "买"], ["賣", "卖"], ["欠", "欠"], ["賠", "赔"], ["換", "换"], ["補", "补"],
  ["醫", "医"], ["靈", "灵"], ["聖", "圣"], ["俠", "侠"], ["兒", "儿"], ["寶", "宝"],
  ["貝", "贝"], ["簡", "简"], ["雜", "杂"], ["潔", "洁"], ["溫", "温"], ["強", "强"],
  ["堅", "坚"], ["軟", "软"], ["鐵", "铁"], ["銅", "铜"], ["錫", "锡"], ["鑽", "钻"],
  ["網", "网"], ["線", "线"], ["針", "针"], ["繩", "绳"], ["鎖", "锁"], ["鑰", "钥"],
  ["鈴", "铃"], ["簫", "箫"], ["箏", "筝"], ["劍", "剑"], ["槍", "枪"], ["軍", "军"],
  ["帥", "帅"], ["營", "营"], ["陣", "阵"], ["關", "关"], ["塵", "尘"], ["霧", "雾"],
  ["凍", "冻"], ["濤", "涛"], ["淵", "渊"], ["樓", "楼"], ["閣", "阁"], ["臺", "台"],
  ["廟", "庙"], ["牆", "墙"], ["階", "阶"], ["樑", "梁"], ["磚", "砖"], ["戶", "户"],
  ["廳", "厅"], ["廚", "厨"], ["衛", "卫"], ["襪", "袜"], ["傘", "伞"], ["燭", "烛"],
  ["燼", "烬"], ["蘭", "兰"], ["序", "序"], ["蘇", "苏"], ["瀧", "泷"], ["倫", "伦"],
  ["劉", "刘"], ["陳", "陈"], ["張", "张"], ["楊", "杨"], ["趙", "赵"], ["吳", "吴"],
  ["鄧", "邓"], ["鄭", "郑"], ["羅", "罗"], ["蕭", "萧"], ["盧", "卢"], ["譚", "谭"],
  ["韋", "韦"], ["馮", "冯"], ["蔣", "蒋"],
];

const TRAD_MAP = new Map<string, string>(TRAD_TO_SIMP_PAIRS);

export function toSimplified(input: string): string {
  let out = "";
  for (const ch of input) {
    out += TRAD_MAP.get(ch) ?? ch;
  }
  return out;
}

function normalizeForMatch(s: string): string {
  return toSimplified(s)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function extractCjkOnly(s: string): string {
  return (s.match(/[\u4e00-\u9fff]+/g) ?? []).join(" ").trim();
}

function stripBracketNoise(raw: string): string {
  const replacer = (_full: string, inner: string): string => {
    const trimmed = inner.trim();
    if (!trimmed) return " ";
    // Long lyric snippets (>10 CJK chars or >22 chars) or explicit noise tags are removed.
    const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
    if (cjkCount > 10 || trimmed.length > 22 || BRACKET_NOISE_RE.test(trimmed)) {
      return " ";
    }
    // Keep short bracketed song names like 【蘭亭序 Lan-Ting-Xu】 or 【有點甜】 or 《珠玉》.
    return ` ${trimmed} `;
  };
  return raw
    .replace(/\[([^\]]*)\]/g, replacer)
    .replace(/【([^】]*)】/g, replacer)
    .replace(/『([^』]*)』/g, replacer)
    .replace(/「([^」]*)」/g, replacer)
    .replace(/《([^》]*)》/g, replacer)
    .replace(/\(([^)]*)\)/g, replacer)
    .replace(/（([^）]*)）/g, replacer)
    .replace(/[（(][^）)]*$/g, " ");
}

function isArtistMatch(reqArtist: string, candArtist: string): boolean {
  const a1 = normalizeForMatch(reqArtist);
  const a2 = normalizeForMatch(candArtist);
  if (!a1 || !a2) return false;
  if (a1.includes(a2) || a2.includes(a1)) return true;
  const cjk1 = normalizeForMatch(extractCjkOnly(reqArtist));
  const cjk2 = normalizeForMatch(extractCjkOnly(candArtist));
  return Boolean(cjk1 && cjk2 && (cjk1.includes(cjk2) || cjk2.includes(cjk1)));
}

/** Check that candidate trackName actually matches the requested song title. */
export function isTitleMatch(requestedTitle: string, candidateTrack: string): boolean {
  const req = normalizeForMatch(requestedTitle);
  const cand = normalizeForMatch(candidateTrack);
  if (!req || !cand) return false;
  if (cand === req || cand.includes(req) || (cand.length >= 2 && req.includes(cand))) {
    return true;
  }

  // Also check CJK-only portion (handles "紅豆 Red Bean" vs "红豆")
  const reqCjk = normalizeForMatch(extractCjkOnly(requestedTitle));
  const candCjk = normalizeForMatch(extractCjkOnly(candidateTrack));
  if (reqCjk && candCjk && (candCjk === reqCjk || candCjk.includes(reqCjk) || (candCjk.length >= 2 && reqCjk.includes(candCjk)))) {
    return true;
  }

  const baseReq = reqCjk.length >= 2 ? reqCjk : req;
  const baseCand = candCjk.length >= 2 ? candCjk : cand;
  let shared = 0;
  for (const ch of baseReq) {
    if (baseCand.includes(ch)) shared++;
  }
  return shared >= Math.max(2, Math.ceil(baseReq.length * 0.6));
}

function stripNoiseWords(s: string): string {
  let out = s;
  for (const pat of STANDALONE_NOISE_PATTERNS) {
    out = out.replace(pat, " ");
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Strip YouTube/Bilibili KTV suffixes & extract clean (title, artist) for lyric lookup.
 */
export function cleanSongForLyrics(
  rawTitle: string,
  rawArtist = "",
): { title: string; artist: string } {
  // Normalize NFKC so mathematical bold/full-width ASCII (e.g. "𝐇𝐢-𝐑𝐞𝐬") matches cleanly
  const normalizedTitle = rawTitle.normalize("NFKC");
  const innerDash = normalizedTitle.match(/\(([^()]*[-–—][^()]*)\)/);
  let text = innerDash && /[\u4e00-\u9fff]/.test(innerDash[1])
    ? innerDash[1]
    : normalizedTitle;

  // Drop quoted lyric snippets like `- "骑上我的坐骑..."` or `『当年一起...』`
  text = text
    .replace(/\s*[-–—]\s*[“"『「][^”"』」]{6,}[”"』」]?\s*$/u, " ")
    .replace(/[“"”][^“"”]{10,}[”"]/gu, " ");

  // Drop purely-noise pipe segments (e.g. "演出背景｜...", "｜中国新说唱2020")
  if (/[|｜]/.test(text)) {
    const segs = text
      .split(/[|｜]+/)
      .map((s) => s.trim())
      .filter((s) => {
        if (!s) return false;
        const withoutNoise = stripNoiseWords(stripBracketNoise(s));
        return withoutNoise.length > 0;
      });
    if (segs.length > 0) text = segs.join(" ");
  }

  // Handle "Artist《Song》..." or "《Song》Artist" (even after a leading tag like 【无损】)
  const preBracketStripped = stripNoiseWords(
    text
      .replace(/\[([^\]]*)\]/g, (f, inner) => (BRACKET_NOISE_RE.test(inner) ? " " : f))
      .replace(/【([^】]*)】/g, (f, inner) => (BRACKET_NOISE_RE.test(inner) ? " " : f)),
  );
  const guillemetMatch = preBracketStripped.match(/^(.*?)\s*《([^》]{1,30})》\s*[-–—]?\s*(.*)$/);
  if (guillemetMatch) {
    const before = stripNoiseWords(stripBracketNoise(guillemetMatch[1]));
    const gTitle = guillemetMatch[2].trim();
    const after = stripNoiseWords(stripBracketNoise(guillemetMatch[3]));
    const rawCandidateArtist = before || after;
    if (gTitle && rawCandidateArtist && rawCandidateArtist.length <= 24) {
      const cjkArtist = extractCjkOnly(rawCandidateArtist);
      return {
        title: gTitle,
        artist: cjkArtist || rawCandidateArtist,
      };
    }
  }

  text = stripNoiseWords(stripBracketNoise(text)).replace(/\s+/g, " ").trim();

  let title = text;
  let artist =
    rawArtist && !["online", "unknown", "yt-cache"].includes(rawArtist.toLowerCase())
      ? rawArtist.normalize("NFKC").trim()
      : "";

  const parts = text.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    const p0 = parts[0].trim();
    const p1 = parts[1].trim();
    if (!artist || artist === rawArtist.normalize("NFKC").trim()) {
      artist = p0;
      title = p1;
    } else if (normalizeForMatch(p0) === normalizeForMatch(artist)) {
      title = p1;
    } else {
      title = p0;
    }
  }

  return {
    title: title.trim() || rawTitle.trim(),
    artist: artist.trim(),
  };
}

/** Parse LRC text ("[mm:ss.xx] line") into sorted time-synced lines. */
export function parseLrc(lrc: string): LyricLine[] {
  const lines: LyricLine[] = [];
  const timeRe = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const raw of lrc.split(/\r?\n/)) {
    const matches = [...raw.matchAll(timeRe)];
    if (matches.length === 0) continue;
    const text = raw.replace(timeRe, "").trim();
    if (!text) continue;
    for (const m of matches) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const fracRaw = m[3] ?? "0";
      const frac =
        fracRaw.length === 3 ? Number(fracRaw) / 1000 : Number(fracRaw) / 100;
      const time = min * 60 + sec + frac;
      if (Number.isFinite(time)) {
        lines.push({ time, text });
      }
    }
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

function buildSearchQueries(
  rawTitle: string,
  rawArtist: string,
  manualQuery?: string,
): { title: string; artist: string; queries: string[] } {
  if (manualQuery && manualQuery.trim()) {
    const q = manualQuery.trim();
    const simp = toSimplified(q);
    return {
      title: q,
      artist: "",
      queries: [...new Set([q, simp].filter(Boolean))],
    };
  }

  const { title, artist } = cleanSongForLyrics(rawTitle, rawArtist);
  const titleCjk = extractCjkOnly(title);
  const artistCjk = extractCjkOnly(artist);
  const simpTitle = toSimplified(title);
  const simpArtist = toSimplified(artist);
  const simpTitleCjk = toSimplified(titleCjk);
  const simpArtistCjk = toSimplified(artistCjk);
  const latinTitleTokens = (title.match(/[A-Za-z0-9][A-Za-z0-9.%'&+-]*/g) ?? []).join(" ").trim();

  const cjkSpaced = title.replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, "$1 $2").replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, "$1 $2").replace(/\s+/g, " ").trim();
  const cjkFirstToken = (title.match(/^[\u4e00-\u9fff]{2,6}/)?.[0] ?? "").trim();

  // Keep full cleaned title (preserving English/numeric rap titles like "70%" or "Colt.45")
  // first, then try extracted Latin/CJK subsets as fallbacks.
  const list = [
    artist && title ? `${title} ${artist}` : "",
    simpArtist && simpTitle ? `${simpTitle} ${simpArtist}` : "",
    cjkFirstToken && latinTitleTokens ? `${cjkFirstToken} ${latinTitleTokens}` : "",
    latinTitleTokens && artist ? `${latinTitleTokens} ${artist}` : "",
    cjkSpaced,
    title,
    simpTitle,
    artistCjk && titleCjk ? `${titleCjk} ${artistCjk}` : "",
    simpArtistCjk && simpTitleCjk ? `${simpTitleCjk} ${simpArtistCjk}` : "",
    latinTitleTokens,
    titleCjk,
    simpTitleCjk,
  ]
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 2);

  return {
    title,
    artist: artist || artistCjk,
    queries: [...new Set(list)],
  };
}

function scoreCandidate(
  cand: LyricCandidate,
  reqTitle: string,
  reqArtist: string,
  rawTitle: string,
  durationSec?: number | null,
): number {
  let score = 0;
  if (cand.synced.length > 0) score += 45;
  else if (cand.plain) score += 10;

  if (isTitleMatch(reqTitle, cand.title)) score += 35;
  if (normalizeForMatch(cand.title) === normalizeForMatch(reqTitle)) score += 15;

  if (cand.artist) {
    const normCandArtist = normalizeForMatch(cand.artist);
    const normRawTitle = normalizeForMatch(rawTitle);
    const artistInTitle = Boolean(
      normCandArtist.length >= 2 && normRawTitle.includes(normCandArtist),
    );
    if (reqArtist && isArtistMatch(reqArtist, cand.artist)) score += 30;
    else if (artistInTitle) score += 28;
    else if (reqArtist) score -= 25;
  }

  if (
    durationSec &&
    durationSec > 0 &&
    cand.duration &&
    cand.duration > 0
  ) {
    const diff = Math.abs(cand.duration - durationSec);
    if (diff <= 6) score += 25;
    else if (diff <= 15) score += 10;
    else if (diff > 35) score -= 18;
  }
  return score;
}

async function searchLrclib(
  query: string,
  reqTitle: string,
  strictMatch: boolean,
): Promise<LyricCandidate[]> {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    const res = await fetch(
      `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
      { signal: ac.signal, headers: { "User-Agent": "HomeKTV/1.0" } },
    );
    clearTimeout(timer);
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{
      trackName?: string;
      artistName?: string;
      duration?: number;
      syncedLyrics?: string | null;
      plainLyrics?: string | null;
    }>;
    if (!Array.isArray(rows)) return [];
    const out: LyricCandidate[] = [];
    for (const r of rows) {
      const t = r.trackName ?? "";
      if (strictMatch && !isTitleMatch(reqTitle, t)) continue;
      const synced = r.syncedLyrics ? parseLrc(r.syncedLyrics) : [];
      if (synced.length === 0 && !r.plainLyrics) continue;
      out.push({
        title: t,
        artist: r.artistName ?? "",
        source: "lrclib",
        duration: typeof r.duration === "number" ? r.duration : null,
        synced,
        plain: r.plainLyrics ?? null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function searchNetease(
  query: string,
  reqTitle: string,
  strictMatch: boolean,
): Promise<LyricCandidate[]> {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4500);
    const searchUrl = `https://music.163.com/api/search/get/web?s=${encodeURIComponent(query)}&type=1&limit=4`;
    const res = await fetch(searchUrl, {
      signal: ac.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        Referer: "https://music.163.com/",
      },
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      result?: {
        songs?: Array<{
          id?: number;
          name?: string;
          duration?: number;
          artists?: Array<{ name?: string }>;
        }>;
      };
    };
    const songs = data.result?.songs ?? [];
    const out: LyricCandidate[] = [];
    for (const s of songs.slice(0, 5)) {
      if (!s.id || !s.name) continue;
      if (strictMatch && !isTitleMatch(reqTitle, s.name)) continue;
      const ac2 = new AbortController();
      const t2 = setTimeout(() => ac2.abort(), 4000);
      try {
        const lRes = await fetch(
          `https://music.163.com/api/song/lyric?id=${s.id}&lv=1`,
          {
            signal: ac2.signal,
            headers: {
              "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
              Referer: "https://music.163.com/",
            },
          },
        );
        clearTimeout(t2);
        if (!lRes.ok) continue;
        const lJson = (await lRes.json()) as { lrc?: { lyric?: string } };
        const rawLrc = lJson.lrc?.lyric ?? "";
        const synced = rawLrc ? parseLrc(rawLrc) : [];
        if (synced.length === 0) continue;
        out.push({
          title: s.name,
          artist: (s.artists ?? []).map((a) => a.name).filter(Boolean).join(" / "),
          source: "netease",
          duration: typeof s.duration === "number" ? Math.round(s.duration / 1000) : null,
          synced,
          plain: null,
        });
      } catch {
        clearTimeout(t2);
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function searchKugou(
  query: string,
  reqTitle: string,
  strictMatch: boolean,
): Promise<LyricCandidate[]> {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4500);
    const searchUrl = `http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(query)}&page=1&pagesize=4`;
    const res = await fetch(searchUrl, { signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      data?: {
        info?: Array<{
          songname?: string;
          singername?: string;
          hash?: string;
          duration?: number;
        }>;
      };
    };
    const items = data.data?.info ?? [];
    const out: LyricCandidate[] = [];
    for (const item of items.slice(0, 5)) {
      if (!item.hash || !item.songname) continue;
      if (strictMatch && !isTitleMatch(reqTitle, item.songname)) continue;
      const ac2 = new AbortController();
      const t2 = setTimeout(() => ac2.abort(), 4000);
      try {
        const ms = (item.duration ?? 200) * 1000;
        const lUrl = `http://m.kugou.com/app/i/krc.php?cmd=100&keyword=${encodeURIComponent(item.songname)}&hash=${item.hash}&timelength=${ms}&d=0.1`;
        const lRes = await fetch(lUrl, { signal: ac2.signal });
        clearTimeout(t2);
        if (!lRes.ok) continue;
        const lrcText = await lRes.text();
        const synced = lrcText ? parseLrc(lrcText) : [];
        if (synced.length === 0) continue;
        out.push({
          title: item.songname,
          artist: item.singername ?? "",
          source: "kugou",
          duration: typeof item.duration === "number" ? item.duration : null,
          synced,
          plain: null,
        });
      } catch {
        clearTimeout(t2);
      }
    }
    return out;
  } catch {
    return [];
  }
}

const lyricsCache = new Map<string, { expiresAt: number; data: LyricsResult }>();

export async function fetchSyncedLyrics(
  rawTitle: string,
  rawArtist = "",
  opts?: { durationSec?: number | null; manualQuery?: string },
): Promise<LyricsResult> {
  const { title, artist, queries } = buildSearchQueries(
    rawTitle,
    rawArtist,
    opts?.manualQuery,
  );
  const cacheKey = opts?.manualQuery
    ? `q::${opts.manualQuery.trim().toLowerCase()}`
    : `${title.toLowerCase()}::${artist.toLowerCase()}::${opts?.durationSec ?? ""}`;
  const hit = lyricsCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt) return hit.data;

  const strictMatch = !opts?.manualQuery;
  const collected: LyricCandidate[] = [];
  const seen = new Set<string>();
  const addCands = (list: LyricCandidate[]) => {
    for (const c of list) {
      const k = `${c.source}:${normalizeForMatch(c.title)}:${normalizeForMatch(c.artist)}:${c.synced.length}`;
      if (seen.has(k)) continue;
      seen.add(k);
      collected.push(c);
    }
  };

  const hasCjk = /[\u4e00-\u9fff]/.test(`${rawTitle} ${rawArtist}`);
  const isConfirmedSynced = (c: LyricCandidate) => {
    if (c.synced.length === 0) return false;
    if (!strictMatch) return true;
    if (!isTitleMatch(title, c.title)) return false;
    if (!artist && !hasCjk) return true;
    const normRaw = normalizeForMatch(rawTitle);
    const normCandA = normalizeForMatch(c.artist);
    return Boolean(
      (artist && isArtistMatch(artist, c.artist)) ||
        (normCandA.length >= 2 && normRaw.includes(normCandA)),
    );
  };

  if (!strictMatch) {
    for (const q of queries.slice(0, 2)) {
      const [lr, ne, kg] = await Promise.all([
        searchLrclib(q, title, false),
        searchNetease(q, title, false),
        searchKugou(q, title, false),
      ]);
      addCands([...lr, ...ne, ...kg]);
      if (collected.length >= 10) break;
    }
  } else {
    for (const q of queries.slice(0, 4)) {
      const lr = await searchLrclib(q, title, strictMatch);
      addCands(lr);
      if (collected.some(isConfirmedSynced)) break;
    }

    // Always check Netease + Kugou for Chinese tracks or when LRCLIB had no artist-confirmed synced match
    if (hasCjk || !collected.some(isConfirmedSynced)) {
      const topQueries = queries.slice(0, 4);
      for (const q of topQueries) {
        const [ne, kg] = await Promise.all([
          searchNetease(q, title, strictMatch),
          searchKugou(q, title, strictMatch),
        ]);
        addCands([...ne, ...kg]);
        if (collected.some(isConfirmedSynced)) break;
      }
    }
  }

  collected.sort(
    (a, b) =>
      scoreCandidate(b, title, artist, rawTitle, opts?.durationSec) -
      scoreCandidate(a, title, artist, rawTitle, opts?.durationSec),
  );

  const pick = collected[0];
  const result: LyricsResult = pick
    ? {
        synced: pick.synced,
        plain: pick.plain,
        matched_title: pick.title,
        matched_artist: pick.artist,
        matched_source: pick.source,
        candidates: collected.slice(0, 10),
      }
    : {
        synced: [],
        plain: null,
        matched_title: null,
        matched_artist: null,
        matched_source: null,
        candidates: [],
      };

  if (lyricsCache.size > 300) {
    const first = lyricsCache.keys().next().value;
    if (first) lyricsCache.delete(first);
  }
  // Cache empty results briefly (5m) and valid matches for 24h.
  const ttl = result.synced.length > 0 || result.plain ? 24 * 60 * 60_000 : 5 * 60_000;
  lyricsCache.set(cacheKey, { expiresAt: Date.now() + ttl, data: result });
  return result;
}
