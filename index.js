"use strict";

const https = require("https");
const { version } = require("./package.json");

const BLOG_ID = "690973182178026088";
const SUMMARY_FEED = `https://www.blogger.com/feeds/${BLOG_ID}/posts/summary`;
const DEFAULT_FEED = `https://www.blogger.com/feeds/${BLOG_ID}/posts/default`;

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  Accept: "application/json",
};

const NOISE_WORDS = new Set([
  "official", "video", "music", "audio", "lyric", "lyrics", "mv",
  "hd", "4k", "full", "song", "songs", "mizo", "hla", "thu",
  "ft", "feat", "featuring", "cover", "version", "live", "by", "x",
]);

const KHB_NOISE_WORDS = new Set([
  "lyrics", "lyric", "song", "songs", "mizo", "video", "audio",
]);

const CACHE_TTL_MS = 3600 * 1000;
const MAX_POST_CACHE = 200;

let _catalogCache = [];
let _catalogUpdatedAt = 0;
const _postCache = new Map();

function clear_cache() {
  _catalogCache = [];
  _catalogUpdatedAt = 0;
  _postCache.clear();
}

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function _httpGet(url, timeoutMs = 10000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: HEADERS }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        _httpGet(nextUrl, timeoutMs, redirectsLeft - 1).then(resolve, reject);
        return;
      }

      if (status < 200 || status >= 300) {
        res.resume();
        reject(new Error(`HTTP ${status}`));
        return;
      }

      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      res.on("error", reject);
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Request timeout"));
    });
    req.on("error", reject);
  });
}

async function _fetchJson(url, maxRetries = 3, timeoutMs = 10000) {
  const attempts = Math.max(1, maxRetries);
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const raw = await _httpGet(url, timeoutMs);
      return JSON.parse(raw);
    } catch (_) {
      if (attempt < attempts - 1) {
        await _sleep(500 * (attempt + 1));
      }
    }
  }
  return null;
}

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  rsquo: "\u2019",
  lsquo: "\u2018",
  rdquo: "\u201d",
  ldquo: "\u201c",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
};

function _decodeEntities(str) {
  if (!str) return "";
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code) => {
    if (code[0] === "#") {
      const num = code[1] === "x" || code[1] === "X"
        ? parseInt(code.slice(2), 16)
        : parseInt(code.slice(1), 10);
      if (!Number.isNaN(num) && num >= 0 && num <= 0x10ffff) {
        try {
          return String.fromCodePoint(num);
        } catch (_) {
          return match;
        }
      }
      return match;
    }
    const named = NAMED_ENTITIES[code.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

function _normalize(text) {
  if (!text) return "";
  return text
    .toLowerCase()
    .replace(/[ṭţ]/g, "t")
    .replace(/[âäàá]/g, "a")
    .replace(/[êëèé]/g, "e")
    .replace(/[îïìí]/g, "i")
    .replace(/[ôöòó]/g, "o")
    .replace(/[ûüùú]/g, "u")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function _phonetic(text) {
  if (!text) return "";
  return text
    .replace(/aw/g, "o")
    .replace(/ph/g, "f")
    .replace(/kh/g, "k")
    .replace(/th/g, "t")
    .replace(/chh/g, "ch")
    .replace(/ngh/g, "ng")
    .replace(/([aeiou])h\b/g, "$1")
    .replace(/([a-z])\1+/g, "$1");
}

function _extractKhbQuery(query) {
  const stripped = query.replace(/[(\[{].*?[)\]}]/g, " ");
  const norm = _normalize(stripped);
  const tokens = norm.split(" ").filter((w) => w && !KHB_NOISE_WORDS.has(w));
  const cleaned = tokens.join(" ");

  const match = cleaned.match(
    /^(?:khb|kristian\s*hla\s*bu)\s*(?:no|num|number)?\s*0*(\d+)\s*(?:na)?(?:\s*(?:hla\s*)?thu)?$/
  );
  if (match) {
    return `KHB ${parseInt(match[1], 10)}`;
  }
  return null;
}

function _cleanQuery(query) {
  const stripped = query.replace(/[(\[{].*?[)\]}]/g, " ");
  const norm = _normalize(stripped);
  const tokens = norm.split(" ").filter((w) => w && !NOISE_WORDS.has(w));
  if (tokens.length > 0) {
    return [tokens.join(" "), tokens];
  }
  const fallback = _normalize(query);
  const fallbackTokens = fallback ? fallback.split(" ") : [];
  return [fallback, fallbackTokens];
}

function _editDistance(a, b) {
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  if (Math.abs(la - lb) > 2) return 99;

  const dp = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;

  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + cost);
      }
    }
  }
  return dp[la][lb];
}

function _sequenceRatio(a, b) {
  const total = a.length + b.length;
  if (total === 0) return 1.0;

  let matches = 0;
  const stack = [[0, a.length, 0, b.length]];

  while (stack.length > 0) {
    const [aLo, aHi, bLo, bHi] = stack.pop();
    let bestI = aLo;
    let bestJ = bLo;
    let bestLen = 0;

    for (let i = aLo; i < aHi; i++) {
      for (let j = bLo; j < bHi; j++) {
        let k = 0;
        while (i + k < aHi && j + k < bHi && a[i + k] === b[j + k]) {
          k++;
        }
        if (k > bestLen) {
          bestI = i;
          bestJ = j;
          bestLen = k;
        }
      }
    }

    if (bestLen > 0) {
      matches += bestLen;
      if (aLo < bestI && bLo < bestJ) {
        stack.push([aLo, bestI, bLo, bestJ]);
      }
      if (bestI + bestLen < aHi && bestJ + bestLen < bHi) {
        stack.push([bestI + bestLen, aHi, bestJ + bestLen, bHi]);
      }
    }
  }

  return (2 * matches) / total;
}

function _isAbbreviated(shortStr, fullStr) {
  const ls = shortStr.length;
  const lf = fullStr.length;
  if (ls < 3 || lf <= ls || shortStr[0] !== fullStr[0]) return false;
  if (ls === 3 && (lf > 5 || shortStr[ls - 1] !== fullStr[lf - 1])) return false;
  if (ls / lf < 0.52 || lf - ls > 4) return false;

  let pos = 0;
  for (let i = 0; i < ls; i++) {
    const found = fullStr.indexOf(shortStr[i], pos);
    if (found === -1) return false;
    pos = found + 1;
  }
  return true;
}

function _isDigits(str) {
  return /^\d+$/.test(str);
}

function _wordSimilarity(qWord, targetWord) {
  if (qWord === targetWord) return 1.0;
  if (_isDigits(qWord) || _isDigits(targetWord)) return 0.0;

  const qp = _phonetic(qWord);
  const tp = _phonetic(targetWord);
  if (qp && qp === tp && qWord.length >= 2 && targetWord.length >= 2) {
    return 0.90;
  }

  if (qWord.length >= 3 && targetWord.startsWith(qWord)) return 0.88;
  if (qWord.length >= 3 && targetWord.includes(qWord)) return 0.78;

  if (qWord.length >= 3 && targetWord.length >= 3) {
    const maxDist = qWord.length >= 6 ? 2 : 1;
    const dist = _editDistance(qWord, targetWord);
    if (dist <= maxDist) {
      return dist === 1 ? 0.86 : 0.76;
    }

    if (qp.length >= 3 && tp.length >= 3 && _editDistance(qp, tp) <= 1) {
      return 0.80;
    }

    if (_isAbbreviated(qWord, targetWord)) {
      return 0.84;
    }
  }

  return 0.0;
}

function _buildCompounds(words) {
  const compounds = [];
  const n = words.length;
  for (let i = 0; i < n - 1; i++) {
    compounds.push(words[i] + words[i + 1]);
  }
  for (let i = 0; i < n - 2; i++) {
    compounds.push(words[i] + words[i + 1] + words[i + 2]);
  }
  return compounds;
}

function _splitTitle(title) {
  const match = title.trim().match(/^(.+?)\s*[-–—]\s*(.+)$/);
  if (match) {
    return [match[1].trim(), match[2].trim()];
  }
  return ["", title.trim()];
}

function _parseEntryMeta(entry) {
  const title = (entry && entry.title && entry.title.$t ? entry.title.$t : "").trim();
  if (!title) return null;

  const rawId = entry && entry.id && entry.id.$t ? entry.id.$t : "";
  const postId = rawId.includes("post-") ? rawId.split("post-").pop() : "";

  let url = "";
  const links = Array.isArray(entry.link) ? entry.link : [];
  for (const link of links) {
    if (link && link.rel === "alternate") {
      url = link.href || "";
      break;
    }
  }

  const [artist, song] = _splitTitle(title);
  const songNorm = _normalize(song);
  const artistNorm = _normalize(artist);
  const songWords = songNorm ? songNorm.split(" ") : [];
  const rawArtistWords = artistNorm ? artistNorm.split(" ") : [];
  const filteredArtistWords = rawArtistWords.filter((w) => !NOISE_WORDS.has(w));
  const artistWords = filteredArtistWords.length > 0 ? filteredArtistWords : rawArtistWords;

  const songCompact = songWords.join("");
  const artistCompact = artistWords.join("");

  const summaryText = entry && entry.summary && entry.summary.$t ? entry.summary.$t : "";
  const khbMatch = `${title} ${summaryText}`.match(/\bKHB\s*[-#:.]?\s*0*(\d+)\b/i);
  const khb = khbMatch ? `KHB ${parseInt(khbMatch[1], 10)}` : "";

  return {
    id: postId,
    title,
    artist,
    song,
    url,
    khb,
    songNorm,
    artistNorm,
    fullNorm: _normalize(title),
    songWords,
    artistWords,
    songCompounds: _buildCompounds(songWords),
    artistCompounds: _buildCompounds(artistWords),
    songCompact,
    songPhonCompact: _phonetic(songNorm).replace(/\s+/g, ""),
    fullCompact: artistCompact + songCompact,
    revFullCompact: songCompact + artistCompact,
  };
}

async function _getCatalog(maxRetries = 3) {
  if (_catalogCache.length > 0 && Date.now() - _catalogUpdatedAt < CACHE_TTL_MS) {
    return _catalogCache;
  }

  const items = [];
  let startIndex = 1;
  const batchSize = 500;

  while (true) {
    const url = `${SUMMARY_FEED}?alt=json&max-results=${batchSize}&start-index=${startIndex}`;
    const data = await _fetchJson(url, maxRetries);
    if (!data || !data.feed) break;

    const entries = Array.isArray(data.feed.entry) ? data.feed.entry : [];
    if (entries.length === 0) break;

    for (const entry of entries) {
      const meta = _parseEntryMeta(entry);
      if (meta) items.push(meta);
    }

    const total = parseInt(
      (data.feed.openSearch$totalResults && data.feed.openSearch$totalResults.$t) || "0",
      10
    );
    startIndex += entries.length;
    if (startIndex > total) break;
  }

  if (items.length > 0) {
    _catalogCache = items;
    _catalogUpdatedAt = Date.now();
  }
  return _catalogCache;
}

function _compactSimilarity(qNorm, item) {
  const qCompact = qNorm.replace(/\s+/g, "");
  const sCompact = item.songCompact;
  if (qCompact.length < 4 || !sCompact) return [0.0, 0.0];

  if (qCompact === sCompact) return [0.98, 1.0];
  if (qCompact === item.fullCompact || qCompact === item.revFullCompact) return [0.97, 1.0];

  if (qCompact.length >= 5 && sCompact.includes(qCompact)) {
    const ratio = qCompact.length / sCompact.length;
    if (ratio >= 0.45) {
      return [Number(Math.min(0.95, 0.85 + 0.10 * ratio).toFixed(4)), 1.0];
    }
  }

  const qPhonCompact = _phonetic(qNorm).replace(/\s+/g, "");
  const sPhonCompact = item.songPhonCompact;
  if (qPhonCompact.length >= 5 && qPhonCompact === sPhonCompact) {
    return [0.93, 1.0];
  }

  if (qCompact.length >= 6) {
    const maxLenDiff = Math.max(3, Math.floor(Math.max(qCompact.length, sCompact.length) * 0.35));
    if (Math.abs(qCompact.length - sCompact.length) <= maxLenDiff) {
      const seqRatio = _sequenceRatio(qCompact, sCompact);
      if (seqRatio >= 0.80) {
        return [Number(Math.min(0.95, seqRatio).toFixed(4)), 1.0];
      }
    }

    if (sPhonCompact && Math.abs(qPhonCompact.length - sPhonCompact.length) <= maxLenDiff) {
      const phonRatio = _sequenceRatio(qPhonCompact, sPhonCompact);
      if (phonRatio >= 0.84) {
        return [Number(Math.min(0.92, phonRatio * 0.96).toFixed(4)), 1.0];
      }
    }
  }

  return [0.0, 0.0];
}

function _maxWordSim(qWord, words) {
  let best = 0.0;
  for (const w of words) {
    const sim = _wordSimilarity(qWord, w);
    if (sim > best) best = sim;
  }
  return best;
}

function _fuseSplitQueryTokens(qTokens, targetWords) {
  if (qTokens.length < 2 || targetWords.length === 0) return qTokens;

  const fused = [];
  let i = 0;
  while (i < qTokens.length) {
    if (i + 1 < qTokens.length) {
      const pair = qTokens[i] + qTokens[i + 1];
      const pairSim = _maxWordSim(pair, targetWords);
      const singleA = _maxWordSim(qTokens[i], targetWords);
      const singleB = _maxWordSim(qTokens[i + 1], targetWords);
      if (pairSim >= 0.85 && pairSim > Math.max(singleA, singleB)) {
        fused.push(pair);
        i += 2;
        continue;
      }
    }
    fused.push(qTokens[i]);
    i += 1;
  }
  return fused;
}

function _scoreCatalogItem(qNorm, qTokens, item) {
  if (qTokens.length === 0) return [0.0, 0.0];

  if (qNorm === item.songNorm || qNorm === item.fullNorm) {
    return [1.0, 1.0];
  }

  if (` ${item.songNorm} `.includes(` ${qNorm} `)) {
    const ratio = qNorm.length / Math.max(item.songNorm.length, 1);
    return [Math.min(0.98, 0.89 + 0.09 * ratio), 1.0];
  }

  const [compactConf, compactCov] = _compactSimilarity(qNorm, item);

  const effTokens = _fuseSplitQueryTokens(qTokens, item.songWords.concat(item.artistWords));
  let matched = 0;
  let songHits = 0;
  let songWordsCovered = 0;
  let scoreSum = 0.0;

  for (const qt of effTokens) {
    const bestSongWord = _maxWordSim(qt, item.songWords);
    const bestSongComp = _maxWordSim(qt, item.songCompounds) * 0.96;
    const bestSong = Math.max(bestSongWord, bestSongComp);

    const bestArtWord = _maxWordSim(qt, item.artistWords);
    const bestArtComp = _maxWordSim(qt, item.artistCompounds) * 0.96;
    const bestArtist = Math.max(bestArtWord, bestArtComp);

    if (bestSong >= bestArtist && bestSong >= 0.72) {
      matched += 1;
      songHits += 1;
      songWordsCovered += bestSongComp > bestSongWord ? 2 : 1;
      scoreSum += bestSong;
    } else if (bestArtist >= 0.78) {
      matched += 1;
      scoreSum += bestArtist * 0.92;
    }
  }

  let tokenConf = 0.0;
  let tokenCov = 0.0;
  if (matched > 0) {
    tokenCov = matched / effTokens.length;
    const avgSim = scoreSum / effTokens.length;
    const songCov = Math.min(1.0, songWordsCovered / Math.max(item.songWords.length, 1));
    tokenConf = avgSim * 0.82 + songCov * 0.18;

    if (songHits === 0) {
      tokenConf *= 0.65;
    }

    tokenConf = Number(Math.min(tokenConf, 0.99).toFixed(4));
    tokenCov = Number(tokenCov.toFixed(4));
  }

  if (compactConf > tokenConf) {
    return [compactConf, compactCov];
  }
  return [tokenConf, tokenCov];
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img",
  "input", "link", "meta", "param", "source", "track", "wbr",
]);
const SKIP_TAGS = new Set(["script", "style", "iframe", "noscript"]);
const BLOCK_TAGS = new Set([
  "p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "tr",
]);
const SKIP_CLASS_RE = /\b(?:lyrics-credit-box|rsrtag|khb)\b/i;
const HIDDEN_STYLE_RE = /display\s*:\s*none/i;

function _getAttr(attrStr, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = attrStr.match(re);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : "";
}

function _extractLyricsFromHtml(rawHtml) {
  const htmlNoComments = rawHtml.replace(/<!--[\s\S]*?-->/g, "");
  const tokens = [];
  const skipStack = [];

  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let lastIndex = 0;
  let match;

  function pushText(rawText) {
    if (skipStack.length > 0 || !rawText) return;
    const decoded = _decodeEntities(rawText);
    const hasNbsp = decoded.includes("\u00a0");
    const cleaned = decoded.replace(/\u00a0/g, " ").replace(/\s+/g, " ");
    if (cleaned.trim()) {
      tokens.push(["text", cleaned]);
    } else if (hasNbsp) {
      tokens.push(["nbsp", ""]);
    } else if (cleaned) {
      tokens.push(["space", ""]);
    }
  }

  while ((match = tagRe.exec(htmlNoComments)) !== null) {
    if (match.index > lastIndex) {
      pushText(htmlNoComments.slice(lastIndex, match.index));
    }
    lastIndex = tagRe.lastIndex;

    const isClose = match[1] === "/";
    const tag = match[2].toLowerCase();
    const attrStr = match[3] || "";
    const isSelfClosing = match[4] === "/" || VOID_TAGS.has(tag);

    if (isClose) {
      if (skipStack.length > 0) {
        if (skipStack.includes(tag)) {
          while (skipStack.length > 0) {
            if (skipStack.pop() === tag) break;
          }
        }
        continue;
      }
      if (BLOCK_TAGS.has(tag)) {
        tokens.push(["close", tag]);
      }
      continue;
    }

    if (skipStack.length > 0) {
      if (!isSelfClosing) {
        skipStack.push(tag);
      }
      continue;
    }

    if (SKIP_TAGS.has(tag)) {
      if (!isSelfClosing) {
        skipStack.push(tag);
      }
      continue;
    }

    const cls = _getAttr(attrStr, "class");
    const style = _getAttr(attrStr, "style");
    if (!isSelfClosing && (SKIP_CLASS_RE.test(cls) || HIDDEN_STYLE_RE.test(style))) {
      skipStack.push(tag);
      continue;
    }

    if (tag === "br") {
      tokens.push(["br", ""]);
    } else if (BLOCK_TAGS.has(tag)) {
      tokens.push(["open", tag]);
      if (isSelfClosing) {
        tokens.push(["close", tag]);
      }
    }
  }

  if (lastIndex < htmlNoComments.length) {
    pushText(htmlNoComments.slice(lastIndex));
  }

  let pMultiline = 0;
  let pEmptySpacer = 0;
  let sawP = false;
  const pStack = [];

  for (const [kind, val] of tokens) {
    if (kind === "open" && val === "p") {
      sawP = true;
      pStack.push({ hasText: false, sawBrAfterText: false, isMultiline: false });
    } else if (kind === "text" && pStack.length > 0) {
      const st = pStack[pStack.length - 1];
      if (st.sawBrAfterText) st.isMultiline = true;
      st.hasText = true;
    } else if (kind === "br") {
      if (pStack.length > 0) {
        if (pStack[pStack.length - 1].hasText) {
          pStack[pStack.length - 1].sawBrAfterText = true;
        }
      } else if (sawP) {
        pEmptySpacer += 1;
      }
    } else if (kind === "close" && val === "p" && pStack.length > 0) {
      const st = pStack.pop();
      if (st.isMultiline) {
        pMultiline += 1;
      } else if (!st.hasText) {
        pEmptySpacer += 1;
      }
    }
  }

  const pIsParagraph = pMultiline > 0 || pEmptySpacer === 0;

  const lines = [];
  const cur = [];
  let brRun = 0;
  const blockStack = [];

  function flushCur() {
    const line = cur.join("").replace(/\s+/g, " ").trim();
    cur.length = 0;
    if (line) {
      lines.push(line);
      return true;
    }
    return false;
  }

  function addBlank() {
    if (lines.length > 0 && lines[lines.length - 1] !== "") {
      lines.push("");
    }
  }

  for (const [kind, val] of tokens) {
    if (kind === "text") {
      if (brRun >= 2) addBlank();
      brRun = 0;
      cur.push(val);
      for (const frame of blockStack) {
        frame.hasText = true;
      }
    } else if (kind === "space") {
      if (cur.length > 0) cur.push(" ");
    } else if (kind === "nbsp") {
      if (cur.length > 0) cur.push(" ");
      if (blockStack.length > 0) {
        blockStack[blockStack.length - 1].hasNbsp = true;
      }
    } else if (kind === "br") {
      if (flushCur()) {
        brRun = 1;
      } else if (lines.length > 0) {
        brRun += 1;
      }
      if (blockStack.length > 0) {
        blockStack[blockStack.length - 1].hasBr = true;
      }
    } else if (kind === "open") {
      if (blockStack.length > 0) {
        blockStack[blockStack.length - 1].hasChild = true;
      }
      if (flushCur()) {
        brRun = 1;
      }
      blockStack.push({
        tag: val,
        hasText: false,
        hasBr: false,
        hasNbsp: false,
        hasChild: false,
      });
    } else if (kind === "close") {
      let frame = null;
      for (let idx = blockStack.length - 1; idx >= 0; idx--) {
        if (blockStack[idx].tag === val) {
          frame = blockStack.splice(idx, 1)[0];
          break;
        }
      }
      if (flushCur()) {
        brRun = 1;
      }
      if (frame !== null && lines.length > 0) {
        if (val === "p" && pIsParagraph) {
          addBlank();
          brRun = 1;
        } else if (!frame.hasText && !frame.hasChild && (frame.hasBr || frame.hasNbsp)) {
          addBlank();
          brRun = 1;
        } else if (frame.hasText) {
          brRun = Math.max(brRun, 1);
        }
      }
    }
  }

  flushCur();
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  return lines.join("\n");
}

function _parsePostBody(rawHtml) {
  let youtubeUrl = "";
  const ytMatch = rawHtml.match(
    /youtube-src-id=["']([a-zA-Z0-9_-]{11})["']|youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/
  );
  if (ytMatch) {
    const ytId = ytMatch[1] || ytMatch[2];
    youtubeUrl = `https://youtu.be/${ytId}`;
  }

  let khb = "";
  const khbDiv = rawHtml.match(
    /<div[^>]*class=["'][^"']*\bKHB\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
  );
  if (khbDiv) {
    const khbText = _decodeEntities(khbDiv[1].replace(/<[^>]+>/g, " "));
    const numMatch = khbText.match(/\b0*(\d+)\b/);
    khb = numMatch ? `KHB ${parseInt(numMatch[1], 10)}` : khbText.replace(/\s+/g, " ").trim();
  } else {
    const plainRaw = rawHtml.replace(/<[^>]+>/g, " ");
    const fallbackKhb = plainRaw.match(/\bKHB\s*[-#:.]?\s*0*(\d+)\b/i);
    if (fallbackKhb) {
      khb = `KHB ${parseInt(fallbackKhb[1], 10)}`;
    }
  }

  const composers = [];
  const alsoPerformed = [];

  const creditBlock = rawHtml.match(
    /<div[^>]*class=["'][^"']*lyrics-credit-box[^"']*["'][^>]*>([\s\S]*)$/i
  );
  if (creditBlock) {
    const secRe = /<div[^>]*class=["'][^"']*credit-title[^"']*["'][^>]*>([\s\S]*?)<\/div>[\s\S]*?<ul[^>]*class=["'][^"']*credit-list[^"']*["'][^>]*>([\s\S]*?)<\/ul>/gi;
    let secMatch;
    while ((secMatch = secRe.exec(creditBlock[1])) !== null) {
      const label = secMatch[1].replace(/<[^>]+>/g, "").toLowerCase();
      const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
      const names = [];
      let liMatch;
      while ((liMatch = liRe.exec(secMatch[2])) !== null) {
        const name = _decodeEntities(liMatch[1].replace(/<[^>]+>/g, "")).trim();
        if (name) names.push(name);
      }
      if (label.includes("composer") || label.includes("translator")) {
        composers.push(...names);
      } else if (label.includes("performed")) {
        alsoPerformed.push(...names);
      }
    }
  }

  return {
    lyrics: _extractLyricsFromHtml(rawHtml),
    khb,
    composers,
    also_performed_by: alsoPerformed,
    youtube_url: youtubeUrl,
  };
}

function _buildPostResult(entry) {
  const meta = _parseEntryMeta(entry);
  const rawHtml = entry && entry.content && entry.content.$t ? entry.content.$t : "";
  if (!meta || !rawHtml) return null;

  const parsed = _parsePostBody(rawHtml);
  if (!parsed.lyrics) return null;

  return {
    title: meta.title,
    artist: meta.artist,
    song: meta.song,
    khb: parsed.khb || meta.khb,
    lyrics: parsed.lyrics,
    source_url: meta.url,
    composers: parsed.composers,
    also_performed_by: parsed.also_performed_by,
    youtube_url: parsed.youtube_url,
  };
}

function _clonePost(post) {
  return {
    ...post,
    composers: [...post.composers],
    also_performed_by: [...post.also_performed_by],
  };
}

function _cachePut(key, post) {
  if (_postCache.size >= MAX_POST_CACHE) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, entry] of _postCache.entries()) {
      if (entry.ts < oldestTs) {
        oldestTs = entry.ts;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) _postCache.delete(oldestKey);
  }
  _postCache.set(key, { ts: Date.now(), post });
}

async function _getFullPost(postId, maxRetries = 3) {
  if (!postId) return null;

  const cached = _postCache.get(postId);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return _clonePost(cached.post);
  }

  const data = await _fetchJson(`${DEFAULT_FEED}/${postId}?alt=json`, maxRetries);
  if (!data || !data.entry) return null;

  const post = _buildPostResult(data.entry);
  if (!post) return null;

  _cachePut(postId, post);
  return _clonePost(post);
}

async function _searchKhb(targetKhb, maxRetries = 3) {
  const cacheKey = `khb:${targetKhb.toLowerCase()}`;
  const cached = _postCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return _clonePost(cached.post);
  }

  for (const item of _catalogCache) {
    if (item.khb.toLowerCase() === targetKhb.toLowerCase()) {
      const post = await _getFullPost(item.id, maxRetries);
      if (post) {
        _cachePut(cacheKey, post);
        return post;
      }
    }
  }

  const queries = [
    [`"${targetKhb}"`, 10],
    [targetKhb, 15],
  ];

  for (const [rawQ, limit] of queries) {
    const encoded = encodeURIComponent(rawQ).replace(/%20/g, "+");
    const data = await _fetchJson(`${DEFAULT_FEED}?alt=json&q=${encoded}&max-results=${limit}`, maxRetries);
    const entries = (data && data.feed && Array.isArray(data.feed.entry)) ? data.feed.entry : [];

    for (const entry of entries) {
      const post = _buildPostResult(entry);
      if (post && post.khb.toLowerCase() === targetKhb.toLowerCase()) {
        _cachePut(cacheKey, post);
        return _clonePost(post);
      }
    }
  }

  return null;
}

function _scoreFullPost(qNorm, qTokens, post) {
  const metaText = [
    post.title,
    post.khb,
    post.composers.join(" "),
    post.also_performed_by.join(" "),
  ].join(" ");
  const metaNorm = _normalize(metaText);
  const metaWords = metaNorm ? metaNorm.split(" ") : [];
  const metaTargets = metaWords.concat(_buildCompounds(metaWords));

  const lyricsNorm = _normalize(post.lyrics);
  const lyricsWordList = lyricsNorm ? lyricsNorm.split(" ") : [];
  const lyricsWords = new Set(lyricsWordList);
  const lyricsCompact = lyricsNorm.replace(/\s+/g, "");
  const qCompact = qNorm.replace(/\s+/g, "");

  if (qTokens.length >= 3 && ` ${lyricsNorm} `.includes(` ${qNorm} `)) {
    return 0.92;
  }
  if (qCompact.length >= 10 && lyricsCompact.includes(qCompact)) {
    return 0.90;
  }

  const effTokens = _fuseSplitQueryTokens(qTokens, metaWords);
  let metaHits = 0;
  let lyricHits = 0;
  let simSum = 0.0;

  for (const qt of effTokens) {
    const bestMeta = _maxWordSim(qt, metaTargets);
    if (bestMeta >= 0.75) {
      metaHits += 1;
      simSum += bestMeta;
    } else if (
      lyricsWords.has(qt) ||
      (qt.length >= 4 && !_isDigits(qt) && lyricsWordList.some((w) => w.startsWith(qt))) ||
      (qt.length >= 5 && lyricsCompact.includes(qt))
    ) {
      lyricHits += 1;
      simSum += 0.74;
    }
  }

  const coverage = (metaHits + lyricHits) / Math.max(effTokens.length, 1);
  if (coverage < 0.75) return 0.0;
  if (effTokens.length <= 2 && metaHits === 0) return 0.0;

  return Number((simSum / effTokens.length).toFixed(4));
}

async function _searchBloggerFeed(qNorm, qTokens, maxRetries = 3) {
  const encoded = encodeURIComponent(qNorm).replace(/%20/g, "+");
  const data = await _fetchJson(`${DEFAULT_FEED}?alt=json&q=${encoded}&max-results=8`, maxRetries);
  const entries = (data && data.feed && Array.isArray(data.feed.entry)) ? data.feed.entry : [];

  let bestPost = null;
  let bestScore = 0.0;

  for (const entry of entries) {
    const post = _buildPostResult(entry);
    if (!post) continue;
    const score = _scoreFullPost(qNorm, qTokens, post);
    if (score > bestScore) {
      bestScore = score;
      bestPost = post;
    }
  }

  return bestScore >= 0.72 ? bestPost : null;
}

/**
 * Fetch verified Mizo song lyrics from Zo Hla thu, or null if no confident match is found.
 * @param {string} query - Song name, artist, lyric line, or KHB number (e.g. "khb 1")
 * @param {number} [maxRetries=3] - Number of retry attempts for network requests
 * @returns {Promise<Object|null>}
 */
async function get_lyrics(query, maxRetries = 3) {
  if (!query || typeof query !== "string" || !query.trim()) {
    throw new Error("Search query must be a non-empty string.");
  }

  const targetKhb = _extractKhbQuery(query);
  if (targetKhb) {
    return _searchKhb(targetKhb, maxRetries);
  }

  const [qNorm, qTokens] = _cleanQuery(query);
  if (qTokens.length === 0) return null;

  const catalog = await _getCatalog(maxRetries);
  const candidates = [];

  for (const item of catalog) {
    const [conf, cov] = _scoreCatalogItem(qNorm, qTokens, item);
    if (conf >= 0.45) {
      candidates.push([conf, cov, item]);
    }
  }

  candidates.sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]));

  if (candidates.length > 0) {
    const [topConf, topCov, topItem] = candidates[0];
    const requiredCov = qTokens.length === 1 ? 1.0 : 0.75;
    if (topConf >= 0.74 && topCov >= requiredCov) {
      return _getFullPost(topItem.id, maxRetries);
    }
  }

  let bestPost = null;
  let bestScore = 0.0;
  for (const [, , cand] of candidates.slice(0, 3)) {
    const post = await _getFullPost(cand.id, maxRetries);
    if (!post) continue;
    const score = _scoreFullPost(qNorm, qTokens, post);
    if (score > bestScore) {
      bestScore = score;
      bestPost = post;
    }
  }

  if (bestPost && bestScore >= 0.72) {
    return bestPost;
  }

  return _searchBloggerFeed(qNorm, qTokens, maxRetries);
}

module.exports = {
  get_lyrics,
  clear_cache,
  version,
};
