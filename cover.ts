/*! 翻唱模块：曲库扫描、上网找歌/下载（B 站优先，GD 音乐台兜底）、歌词检测、
 * 普通翻唱（Seed-VC 换音色）：分离人声/伴奏 → 换音色 → 混回伴奏。
 *
 * 逻辑从 AstrBot 的 song_cover 插件移植；实际干活的是随包附带的 Python 脚本（scripts/）。
 * 曲库里没有歌、或者只有纯音乐/伴奏时，自动联网找带人声歌词的版本（B 站 → GD 音乐台）。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import {
  BUSY_FILE, HERE, IS_WIN, OWN_DATA, WL_ROOT, ensureOwnData, gsvEndpoint, normalizeDeviceValue, readOwn,
  readParentConfig, coverSteps, normBool,
} from "./config.ts";
import type { CoverConfig, OwnConfig } from "./config.ts";

const AUDIO_EXTS = new Set([".mp3", ".wav", ".flac", ".m4a", ".ogg", ".wma", ".aac", ".opus", ".ape"]);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const GD_API = "https://music-api.gdstudio.xyz/api.php";
const GD_SOURCES = ["netease", "tencent", "kuwo", "kugou", "migu"];
const BILI_SEARCH = "https://api.bilibili.com/x/web-interface/search/type";

const VOICE_LABELS: Record<string, string> = {
  "anke.wav": "安可", "futiya_22s.wav": "芙提雅（22秒版，默认）", "futiya.wav": "芙提雅（8秒版）", "yinse_15s.wav": "音色（早期）",
};

const BAD_WORDS = [
  "伴奏", "纯音乐", "纯音", "instrumental", "karaoke", "卡拉ok", "消音", "铃声", "彩铃",
  "dj版", "remix", "变速", "0.8x", "1.2x", "片段", "试听", "翻自", "吉他版", "吉他曲",
  "钢琴版", "钢琴曲", "鼓谱", "教学", "教程", "mmd", "配布", "模型", "翻跳", "舞蹈",
  "演奏", "翻奏", "弹奏", "手书", "ai翻唱", "ai cover", "utau", "鬼畜",
  "纯享版", "无人声", "消原唱", "off vocal", "off-vocal", "backing track", "bgm",
  "背景音乐", "轻音乐", "八音盒", "music box", "陶笛", "古筝", "二胡", "指弹", "fingerstyle",
  "piano", "助眠", "白噪音", "lofi", "lo-fi", "配乐",
];
const INSTR_WORDS = [
  "纯音乐", "纯音", "纯享", "伴奏", "无人声", "消原唱", "消音", "卡拉ok", "karaoke",
  "instrumental", "inst.", "inst版", "off vocal", "off-vocal", "offvocals", "backing track",
  "bgm", "背景音乐", "轻音乐", "钢琴", "piano", "八音盒", "music box", "陶笛", "古筝", "二胡",
  "笛子", "箫", "指弹", "fingerstyle", "演奏", "翻奏", "弹奏", "助眠", "白噪音", "lofi", "lo-fi",
  "吉他曲", "小提琴", "大提琴", "管弦", "交响", "铃声", "彩铃", "试听", "鼓谱", "伴奏带",
];
const GOOD_WORDS = ["无损", "hi-res", "hires", "hi res", "音质", "vocal", "原曲", "完整版", "演唱"];
// 音源高频（6.5kHz 以上）相对全频段的平均能量差低于它就当成「被低通 / 翻录糊掉」的版本
const HF_RATIO_MIN_DB = -27.0;
const HQ_QUERY_SUFFIXES = ["修复", "高音质", "无损"];
const HQ_MAX_TRIES = 8;
const LOW_QUALITY_DIR = "_low_quality";

// ── 小工具 ──────────────────────────────────────────────

export function cleanLabel(name: string): string {
  return String(name ?? "").replace(/[\[\]【】]/g, "").trim();
}

export function safeName(s: string): string {
  const out = String(s ?? "").replace(/[\\/:*?"<>|\r\n\t]+/g, "_").replace(/^[ .]+|[ .]+$/g, "");
  return out.slice(0, 80) || "song";
}

export function htmlDecode(s: string): string {
  return String(s ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function normTitle(s: string): string {
  let x = htmlDecode(String(s ?? ""));
  x = x.replace(/<[^>]+>/g, "").toLowerCase();
  return x.replace(/[\s\-_·•・.,，。!！?？'"“”‘’()（）\[\]【】《》]/g, "");
}

export function isInstrumental(name: string, artist = ""): boolean {
  const low = `${name ?? ""} ${artist ?? ""}`.toLowerCase();
  return INSTR_WORDS.some((w) => low.includes(w));
}

export function playBonus(play: any): number {
  const p = Number(play);
  if (!Number.isFinite(p) || p < 1) return 0;
  return Math.max(0, Math.min(60, (Math.log10(p) - 1.5) * 20));
}

export function scoreSong(name: string, artist: string, query: string, play: number | string = 0): number {
  const qn = normTitle(query);
  const tn = normTitle(name);
  if (!tn) return -1e9;
  let score = 0;
  const tokens = String(query ?? "").toLowerCase().split(/[\s,，、/]+/).filter(Boolean);
  if (tn === qn) score += 100;
  else if (qn && tn.includes(qn)) score += 60;
  else {
    const titleLow = String(name ?? "").toLowerCase();
    const artistLow = String(artist ?? "").toLowerCase();
    const hit = tokens.filter((t) => titleLow.includes(t) || artistLow.includes(t)).length;
    if (hit) {
      score += hit * 15;
      const uniq = [...new Set(tokens)];
      if (uniq.length && uniq.every((t) => titleLow.includes(t))) score += 30;
    } else if (qn.length >= 2) {
      const big: string[] = [];
      for (let i = 0; i < qn.length - 1; i += 1) big.push(qn.slice(i, i + 2));
      const frac = big.filter((b) => tn.includes(b)).length / Math.max(1, big.length);
      score += frac >= 0.3 ? frac * 30 : -40;
    } else score -= 40;
  }
  for (const t of tokens) if (t && String(artist ?? "").toLowerCase().includes(t)) score += 20;
  const low = `${name ?? ""} ${artist ?? ""}`.toLowerCase();
  if (BAD_WORDS.some((w) => low.includes(w))) score -= 200;
  score += Math.min(24, 8 * GOOD_WORDS.filter((w) => low.includes(w)).length);
  score += playBonus(play);
  return score;
}

export function parseDuration(v: any): number {
  if (typeof v === "number") return Math.trunc(v);
  const s = String(v ?? "").trim();
  if (!s) return 0;
  if (s.includes(":")) {
    let sec = 0;
    for (const n of (s.match(/\d+/g) ?? []).map(Number)) sec = sec * 60 + n;
    return sec;
  }
  return Number(s.replace(/\D/g, "") || 0);
}

function clampInt(v: any, lo: number, hi: number, fallback: number): number {
  const n = typeof v === "number" || (typeof v === "string" && v.trim()) ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

/** 片段试听：start_seconds 起点（秒，默认 0 = 从头）；preview_seconds 只取多少秒（0/省略 = 整首，上限 600）。 */
function clipParams(args: any): { start: number; preview: number } {
  const start = clampInt(args?.start_seconds, 0, 36000, 0);
  const preview = clampInt(args?.preview_seconds ?? args?.preview_sec, 0, 600, 0);
  return { start, preview };
}

/** 高潮片段：chorus=true 时由脚本自动找副歌（不用给起点）；chorus_seconds 取多少秒，默认 30（15–60）。 */
function chorusParams(args: any): { chorus: boolean; seconds: number } {
  const raw = args?.chorus;
  const chorus = raw === true || raw === "true" || raw === 1;
  const seconds = clampInt(args?.chorus_seconds ?? args?.chorus_sec, 15, 60, 30);
  return { chorus, seconds };
}

// ── 设置解析 ────────────────────────────────────────────

export type ResolvedCover = {
  signal?: AbortSignal;
  python: string;
  ytdlpPython: string;
  asrPython: string;
  seedVcRoot: string;
  refsDir: string;
  songDirs: string[];
  downloadDir: string;
  outDir: string;
  coverScript: string;
  lyricScript: string;
  waitMs: number;
  vocalOffsetDb: number;
  normalizeLufs: number;
  autoAlign: boolean;
  f0Condition: boolean;
  cfgRate: number;
  steps: number;
  autoF0Adjust: boolean;
  dereverb: number;
  keepBacking: boolean;
  preprocess: boolean;
  breathRemix: boolean;
  fp16: boolean;
  warmth: boolean;
  warmthStrength: number;
  reverbMix: number;
  reuseExisting: boolean;
  autoHqSource: boolean;
  autoDownload: boolean;
  downloadSource: string;
  ffmpeg: string;
  tmpDir: string;
  gsvUrl: string;
  whisperRoot: string;
  asrSite: string;
};

function firstExisting(list: string[]): string {
  for (const p of list) if (p && existsSync(p)) return p;
  return "";
}

/** 本机 AstrBot 的 Python：带 yt_dlp（B 站下载要用）；faster_whisper 在 AstrBot 的 site-packages 里，脚本自己会加进 sys.path。 */
const ASTRBOT_PY = firstExisting([
  process.env.WHALELIFE_ASTRBOT_PY || "",
  "D:/AstrBot/backend/python/python.exe",
  "D:/AI/AstrBot/backend/python/python.exe",
]);

let ytdlpCache: { key: string; bin: string } | null = null;

/** 翻唱用的 Python 环境里有没有 audio_separator（和声保留要用）：直接看 site-packages 目录，不跑进程。 */
function audioSeparatorAvailable(bin: string): boolean {
  if (!bin) return false;
  const root = dirname(bin);
  const cands = [
    join(root, "..", "Lib", "site-packages", "audio_separator"),
    join(root, "..", "lib", "python3.12", "site-packages", "audio_separator"),
    join(root, "..", "lib", "python3.11", "site-packages", "audio_separator"),
  ];
  return cands.some((p) => existsSync(p));
}

function pythonHasModule(bin: string, moduleName: string): boolean {
  if (!bin || !existsSync(bin)) return false;
  try {
    const r = spawnSync(bin, ["-c", `import ${moduleName}`], { timeout: 20_000, windowsHide: true, stdio: "ignore" });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** 挑一个真的能 `import yt_dlp` 的 Python 去跑 B 站下载（seed-vc 的 venv 里没有 yt_dlp）。 */
function resolveYtdlpPython(c: CoverConfig, asrPython: string, python: string): string {
  const explicit = c.ytdlp_python || process.env.WHALELIFE_YTDLP_PYTHON || "";
  const key = [explicit, asrPython, python].join("|");
  if (ytdlpCache && ytdlpCache.key === key) return ytdlpCache.bin;
  const cands = [explicit, asrPython, ASTRBOT_PY, python].filter(Boolean);
  let bin = "";
  for (const cand of cands) {
    if (pythonHasModule(cand, "yt_dlp")) {
      bin = cand;
      break;
    }
  }
  if (!bin) bin = explicit || asrPython || python;
  ytdlpCache = { key, bin };
  return bin;
}

export function resolveCover(own: OwnConfig, parentCfg: any): ResolvedCover {
  const c: CoverConfig = own.cover;
  const seedVcRoot = c.seed_vc_root || process.env.WHALELIFE_SING_ROOT || join(WL_ROOT, "plugins", "voice", "data", "seed-vc");
  const python = c.python_path || process.env.WHALELIFE_SING_PYTHON
    || join(seedVcRoot, ".venv", IS_WIN ? "Scripts/python.exe" : "bin/python");
  // 歌词检测（Whisper）优先用带 faster_whisper 的 AstrBot Python；脚本会自己把 AstrBot site-packages 加进 sys.path。
  const asrPython = c.asr_python || process.env.WHALELIFE_ASTRBOT_PY
    || (existsSync(ASTRBOT_PY) ? ASTRBOT_PY : "")
    || firstExisting([python])
    || python;
  const ytdlpPython = resolveYtdlpPython(c, asrPython, python);
  const refsDir = c.refs_dir || join(seedVcRoot, "refs");
  const songsRaw = c.song_dirs || process.env.WHALELIFE_SONG_DIRS || join(WL_ROOT, "plugins", "voice", "data", "songs");
  const songDirs = songsRaw.split(/[;；\r\n]+/).map((x) => x.trim()).filter(Boolean);
  const endpoint = gsvEndpoint(parentCfg);
  return {
    python,
    ytdlpPython,
    asrPython,
    seedVcRoot,
    refsDir,
    songDirs,
    downloadDir: c.download_dir || process.env.WHALELIFE_DOWNLOAD_DIR || (songDirs[0] ? join(songDirs[0], "新增") : join(OWN_DATA, "cover", "download")),
    outDir: c.out_dir || join(OWN_DATA, "cover", "out"),
    coverScript: c.cover_script || join(HERE, "scripts", "cover.py"),
    lyricScript: c.lyric_check_script || join(HERE, "scripts", "lyric_check.py"),
    waitMs: c.wait_ms,
    vocalOffsetDb: c.vocal_offset_db,
    normalizeLufs: c.normalize_lufs,
    autoAlign: c.auto_align,
    f0Condition: c.f0_condition,
    cfgRate: c.cfg_rate,
    steps: coverSteps(c.steps),
    autoF0Adjust: c.auto_f0_adjust,
    dereverb: c.dereverb,
    keepBacking: c.keep_backing === true,
    preprocess: c.preprocess === true,
    breathRemix: c.breath_remix === true,
    fp16: c.fp16 === true,
    warmth: c.warmth !== false,
    warmthStrength: typeof c.warmth_strength === "number" ? Math.max(0, Math.min(1.5, c.warmth_strength)) : 1,
    reverbMix: typeof c.reverb_mix === "number" && Number.isFinite(c.reverb_mix) ? Math.max(0, Math.min(1, c.reverb_mix)) : 0.25,
    reuseExisting: c.reuse_existing !== false,
    autoHqSource: c.auto_hq_source !== false,
    autoDownload: c.auto_download !== false,
    downloadSource: ["auto", "bili", "gd"].includes(String(c.download_source || "").toLowerCase()) ? String(c.download_source).toLowerCase() : "auto",
    ffmpeg: c.ffmpeg || process.env.WHALELIFE_FFMPEG || "ffmpeg",
    tmpDir: c.tmp_dir || join(OWN_DATA, "tmp"),
    gsvUrl: endpoint.base,
    whisperRoot: c.whisper_root || process.env.WHALELIFE_WHISPER_ROOT || firstExisting([
      join(process.env.USERPROFILE || process.env.HOME || "", ".cache", "huggingface", "hub"),
      ...(process.env.HF_HOME ? [join(process.env.HF_HOME, "hub")] : []),
      ...(process.env.HF_HUB_CACHE ? [process.env.HF_HUB_CACHE] : []),
    ]),
    asrSite: c.asr_site || process.env.WHALELIFE_ASR_SITE
      || firstExisting([join(process.env.USERPROFILE || process.env.HOME || "", ".astrbot", "data", "site-packages")]),
  };
}

/** 嗓子配置里的音色（基础 + 情绪），key = furina / furina@慵懒；ref 是嗓子那条的参考音路径。 */
export function voicesFromParent(parentCfg: any): { key: string; ref: string; prompt: string }[] {
  const out: { key: string; ref: string; prompt: string }[] = [];
  const seen = new Set<string>();
  const voices: any[] = Array.isArray(parentCfg?.voices) ? parentCfg.voices : [];
  for (const v of voices) {
    if (!v || typeof v !== "object") continue;
    const nm = String(v.name || "").trim();
    const ref = String(v.ref_audio || "").trim().replace(/\\/g, "/");
    if (!nm || !ref) continue;
    const tone = String(v.tone || "").trim();
    const key = tone ? `${nm}@${tone}` : nm;
    const low = key.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push({ key, ref, prompt: String(v.prompt_text || "") });
  }
  if (!out.length && parentCfg?.ref_audio) {
    const nm = String(parentCfg?.voice_name || "default").replace(/@.*$/, "") || "default";
    out.push({ key: nm, ref: String(parentCfg.ref_audio).replace(/\\/g, "/"), prompt: String(parentCfg.prompt_text || "") });
  }
  return out;
}

export type CoverVoice = { label: string; ref: string };

/** 普通翻唱挑音色：嗓子里的音色（含情绪，furina@慵懒；只写情绪名唯一命中时也认）优先，其次 refs 目录里的 wav 文件名。 */
export function findCoverVoice(s: ResolvedCover, refNames: string[], parentCfg: any, query: any): CoverVoice | null {
  const q = String(query ?? "").trim().replace(/^[《"'“]+|[》"'”]+$/g, "").toLowerCase();
  const souls = voicesFromParent(parentCfg);
  const wavs = refNames;
  if (!q) {
    const base = souls.find((v) => !v.key.includes("@"));
    if (base) return { label: base.key, ref: base.ref };
    const def = wavs.find((n) => /^futiya/i.test(n)) || wavs[0];
    return def ? { label: def, ref: join(s.refsDir, def) } : null;
  }
  const exact = souls.find((v) => v.key.toLowerCase() === q);
  if (exact) return { label: exact.key, ref: exact.ref };
  const toneHits = souls.filter((v) => v.key.includes("@") && v.key.split("@")[1].toLowerCase() === q);
  if (toneHits.length === 1) return { label: toneHits[0].key, ref: toneHits[0].ref };
  if (q.includes("@")) {
    const soft = souls.find((v) => v.key.toLowerCase().startsWith(q))
      || souls.find((v) => {
        const [a, b] = v.key.toLowerCase().split("@");
        const [qa, qb] = q.split("@");
        return a === qa && !!b && !!qb && b.includes(qb);
      });
    if (soft) return { label: soft.key, ref: soft.ref };
  }
  const file = wavs.find((n) => n.toLowerCase() === q + ".wav") || wavs.find((n) => n.toLowerCase() === q)
    || wavs.find((n) => n.toLowerCase().includes(q));
  if (file) return { label: file, ref: join(s.refsDir, file) };
  const loose = souls.find((v) => !v.key.includes("@") && v.key.toLowerCase().includes(q));
  if (loose) return { label: loose.key, ref: loose.ref };
  return null;
}

export function childEnv(s: ResolvedCover, _parentCfg: any, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    WHALELIFE_TMP: s.tmpDir,
    TMP: s.tmpDir,
    TEMP: s.tmpDir,
    TMPDIR: s.tmpDir,
    WHALELIFE_SING_ROOT: s.seedVcRoot,
    WHALELIFE_SING_PYTHON: s.python,
    WHALELIFE_ASTRBOT_PY: s.asrPython,
    WHALELIFE_FFMPEG: s.ffmpeg,
    WHALELIFE_GSV_URL: s.gsvUrl,
    WHALELIFE_GSV_BUSY_FILE: BUSY_FILE,
    WHALELIFE_COVER_CACHE: join(OWN_DATA, "cover", "cache"),
    WHALELIFE_COVER_WAIT_MS: String(s.waitMs),
    WHALELIFE_WHISPER_ROOT: s.whisperRoot,
    ...(s.asrSite ? { WHALELIFE_ASR_SITE: s.asrSite } : {}),
    ...extra,
  };
}

/** 翻唱前请嗓子引擎先让出显存。
 *  8 GB 卡上 Seed-VC 用 fp32 换整首要大块显存，嗓子引擎常驻要占 4 GB 左右；不停掉它，换声会在
 *  分配显存时报 CUDA out of memory（或系统页面文件撑爆）。停掉后嗓子下次合成会按需自己把引擎拉起。
 *  只发 gsv_server 自己的 /control?command=exit（先 /health 确认对面是 gsv），不动别的进程；失败不影响翻唱。 */
export async function pauseSoulEngine(parentCfg: any, log?: (msg: string) => void): Promise<boolean> {
  try {
    const ep = gsvEndpoint(parentCfg);
    const h: any = await fetch(`${ep.base}/health`, { signal: AbortSignal.timeout(1500) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!h || typeof h !== "object" || (h.engine === undefined && h.ok === undefined)) return false;
    log?.("[vram] 翻唱前先请嗓子引擎让出显存（gsv 常驻约占 4 GB，Seed-VC 换整首要大块显存）…");
    const ctlOk = await fetch(`${ep.base}/control?command=exit`, { signal: AbortSignal.timeout(3000) })
      .then((r) => r.ok).catch(() => false);
    if (!ctlOk) {
      log?.("[vram] 请嗓子让出显存的 /control?command=exit 没成功（引擎可能还会占着显存），不阻塞翻唱，继续");
      return false;
    }
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const up = await fetch(`${ep.base}/health`, { signal: AbortSignal.timeout(800) }).then(() => true).catch(() => false);
      if (!up) {
        log?.("[vram] 嗓子引擎已让出显存（翻唱完按需再起）");
        return true;
      }
    }
    log?.("[vram] 嗓子引擎 9 秒内没退出，不阻塞翻唱，继续");
    return false;
  } catch {
    return false;
  }
}


export async function ensureCoverDirs(s: ResolvedCover): Promise<void> {
  ensureOwnData();
  for (const dir of [s.outDir, s.downloadDir, s.tmpDir, dirname(s.outDir)]) {
    try {
      await mkdir(dir, { recursive: true });
    } catch {
      /* 目录建不了的话后面跑脚本会给出更具体的报错 */
    }
  }
}

// ── 子进程 ──────────────────────────────────────────────

export type RunResult = { code: number | null; output: string; timedOut: boolean };

const liveChildren = new Set<ChildProcess>();

function killTree(child: ChildProcess): void {
  try {
    if (IS_WIN && child.pid) {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      const fallback = () => { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } };
      killer.on("error", fallback);
      killer.on("exit", (code) => { if (code) fallback(); });
      return;
    }
    child.kill("SIGKILL");
  } catch {
    /* 已经退出了 */
  }
}

export function killAllCoverChildren(): void {
  for (const c of [...liveChildren]) killTree(c);
  liveChildren.clear();
}

export function runProcess(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal; onLine?: (line: string) => void } = {},
): Promise<RunResult> {
  return new Promise((resolveDone) => {
    if (opts.signal?.aborted) return resolveDone({ code: null, output: "已取消", timedOut: false });
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error: any) {
      resolveDone({ code: -1, output: `spawn 失败：${error?.message ?? error}`, timedOut: false });
      return;
    }
    liveChildren.add(child);
    let output = "";
    let pendingLine = "";
    let timedOut = false;
    let settled = false;
    const feed = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output += text;
      if (output.length > 200_000) output = output.slice(-120_000);
      if (opts.onLine) {
        pendingLine += text;
        const parts = pendingLine.split(/\r?\n/);
        pendingLine = parts.pop() ?? "";
        for (const line of parts) if (line.trim()) opts.onLine(line.slice(0, 300));
      }
    };
    child.stdout?.on("data", feed);
    child.stderr?.on("data", feed);
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      liveChildren.delete(child);
      resolveDone({ code, output, timedOut });
    };
    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) killTree(child);
    };
    const onAbort = () => stop();
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, opts.timeoutMs);
      timer.unref?.();
    }
    if (opts.signal) {
      if (opts.signal.aborted) stop();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (error) => {
      output += `\n${error?.message ?? error}`;
      finish(-1);
    });
    child.on("close", (code) => finish(code));
  });
}

// ── 曲库扫描 / 找歌 ─────────────────────────────────────

export type SongRow = { path: string; name: string; stem: string; dir: string; size: number };

let songsCache: { key: string; at: number; rows: SongRow[] } | null = null;

export async function scanSongs(s: ResolvedCover, force = false): Promise<SongRow[]> {
  const dirs = [...s.songDirs, s.downloadDir].filter(Boolean);
  const key = JSON.stringify(dirs);
  if (!force && songsCache?.key === key && Date.now() - songsCache.at < 60_000) return songsCache.rows;
  const rows: SongRow[] = [];
  const seen = new Set<string>();
  const walk = async (dir: string, root: string) => {
    if (s.signal?.aborted) return;
    const dirKey = resolve(dir).toLowerCase();
    if (seen.has(dirKey)) return;
    seen.add(dirKey);
    let entries: any[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (s.signal?.aborted) return;
      const full = join(dir, String(ent.name));
      // 跳过临时目录 _bili_tmp* 和低音质备份目录 _low_quality（auto_hq_source 挪进去的旧文件不能当歌扫进曲库）
      if (ent.isDirectory() && !ent.name.startsWith("_bili_tmp") && ent.name !== LOW_QUALITY_DIR) {
        await walk(full, root);
      } else if (ent.isFile() && !ent.name.startsWith("_hq_") && AUDIO_EXTS.has(extname(full).toLowerCase())) {
        // _hq_*.mp3 是低音质复搜的临时文件，崩了留下的残留也不算曲库
        try {
          const info = await stat(full);
          if (!info.size) continue;
          const key = resolve(full).toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          rows.push({
            path: full,
            name: basename(full),
            stem: cleanLabel(basename(full, extname(full))),
            dir: root,
            size: info.size,
          });
        } catch {
          /* 读不到就跳过 */
        }
      }
    }
  };
  for (const d of dirs) await walk(d, d);
  rows.sort((a, b) => a.stem.localeCompare(b.stem, "zh-CN"));
  if (!s.signal?.aborted) songsCache = { key, at: Date.now(), rows };
  return rows;
}

export type DirPreset = { key: string; label: string; path: string; exists: boolean };

/** 本机常见音乐软件的默认歌曲文件夹（QQ音乐 / 网易云音乐 / 本地音乐库）；只列候选，exists 表示在不在。 */
export function songDirPresets(): DirPreset[] {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (!home) return [];
  const cands: { key: string; label: string; path: string }[] = [
    { key: "music", label: "本地音乐（音乐库）", path: join(home, "Music") },
    { key: "music-cn", label: "本地音乐（音乐）", path: join(home, "音乐") },
    { key: "netease", label: "网易云音乐（CloudMusic）", path: join(home, "Music", "CloudMusic") },
    { key: "netease-alt", label: "网易云音乐", path: join(home, "CloudMusic") },
    { key: "qq", label: "QQ音乐（VipSongsDownload）", path: join(home, "Music", "VipSongsDownload") },
    { key: "qqmusic", label: "QQ音乐（QQMusic）", path: join(home, "Music", "QQMusic") },
    { key: "qq-docs", label: "QQ音乐（文档目录）", path: join(home, "Documents", "QQMusic") },
  ];
  const out: DirPreset[] = [];
  const seen = new Set<string>();
  for (const c of cands) {
    let p = "";
    try { p = resolve(c.path); } catch { continue; }
    const k = p.toLowerCase();
    if (!p || seen.has(k)) continue;
    seen.add(k);
    out.push({ key: c.key, label: c.label, path: p, exists: existsSync(p) });
  }
  return out;
}

export function findSong(query: string, rows: SongRow[]): { song: SongRow | null; cands: SongRow[] } {
  const q = String(query ?? "").trim().replace(/^[《"'“]+|[》"'”]+$/g, "");
  if (!q) return { song: null, cands: rows };
  const ql = q.toLowerCase();
  const exact = rows.filter((r) => r.name.toLowerCase() === ql || r.stem.toLowerCase() === ql || r.path.toLowerCase() === ql);
  if (exact.length) {
    // 精准命中的版本没歌词时，还要能继续找同名带后缀的版本（例如之前下载的「歌名_ab12cd34.mp3」）。
    const loose = rows.filter((r) => !exact.includes(r) && (r.stem.toLowerCase().includes(ql) || r.name.toLowerCase().includes(ql)));
    return { song: pickBestVersion(exact), cands: [...exact, ...loose].slice(0, 15) };
  }
  const part = rows.filter((r) => r.stem.toLowerCase().includes(ql) || r.name.toLowerCase().includes(ql));
  if (part.length === 1) return { song: part[0], cands: part };
  if (part.length) return { song: null, cands: part.slice(0, 15) };
  const squash = (x: string) => x.replace(/[\s\-_（）()\[\]【】]/g, "");
  const q2 = squash(ql);
  const part2 = q2 ? rows.filter((r) => squash(r.stem.toLowerCase()).includes(q2)) : [];
  if (part2.length === 1) return { song: part2[0], cands: part2 };
  return { song: null, cands: part2.slice(0, 15) };
}

/** 同一首歌在曲库里有多个版本（不同目录/格式）时挑一条：无损优先，其次文件更大（码率更高）。 */
function pickBestVersion(cands: SongRow[]): SongRow {
  const rank = (p: string) => {
    const e = extname(p).toLowerCase();
    if (e === ".flac" || e === ".wav" || e === ".ape" || e === ".aiff") return 3;
    if (e === ".mp3") return 2;
    if (e === ".m4a" || e === ".aac" || e === ".ogg") return 1;
    return 0;
  };
  return [...cands].sort((a, b) => rank(b.path) - rank(a.path) || b.size - a.size || a.stem.localeCompare(b.stem, "zh-CN"))[0];
}

/** 多版本命中时给调用方一句说明：一共几个版本、自动选了哪一个、想换怎么说。 */
function dupNote(songQ: string, picked: SongRow, all: SongRow[]): string {
  const fmt = (c: SongRow) => "《" + c.stem + "》" + (c.size ? "（" + (c.size / 1048576).toFixed(1) + " MB）" : "");
  return "「" + songQ + "」在曲库里匹配到 " + all.length + " 个版本：" + all.slice(0, 6).map(fmt).join("、") + (all.length > 6 ? " 等" : "") + "；"
    + "已按「无损优先、文件更大（码率更高）优先」自动选了 " + picked.path + "。"
    + "可以顺口告诉用户用的是哪一个版本；用户要指定别的版本，请把歌名说完整些再唱。";
}

function asSong(fetched: { path: string; size?: number }, query: string): SongRow {
  const p = fetched.path;
  const file = basename(p);
  const stem = existsSync(p) ? cleanLabel(basename(p, extname(p))) : safeName(query);
  return { path: p, name: file, stem, dir: dirname(p), size: Number(fetched.size) || 0 };
}

// ── 歌词检测 ────────────────────────────────────────────

const lyricCache = new Map<string, boolean | null>();
const LYRIC_CACHE_FILE = join(OWN_DATA, "cover", "lyric-cache.json");
let lyricCacheLoaded = false;

/** 歌词检测结果存盘（path|mtime → 有没有人声），插件重载后不用每首歌再跑一遍 demucs + whisper。 */
async function loadLyricCache(): Promise<void> {
  if (lyricCacheLoaded) return;
  lyricCacheLoaded = true;
  try {
    const raw = JSON.parse(await readFile(LYRIC_CACHE_FILE, "utf8"));
    for (const [k, v] of Object.entries(raw || {})) {
      if (v === true || v === false) lyricCache.set(k, v);
    }
  } catch {
    /* 第一次还没有这个文件，或者坏了：当空缓存 */
  }
}

async function saveLyricCache(): Promise<void> {
  try {
    await ensureOwnData();
    await mkdir(dirname(LYRIC_CACHE_FILE), { recursive: true });
    const obj: Record<string, boolean> = {};
    for (const [k, v] of lyricCache) if (v === true || v === false) obj[k] = v;
    await writeFile(LYRIC_CACHE_FILE, JSON.stringify(obj), "utf8");
  } catch {
    /* 缓存写失败不影响检测本身 */
  }
}

export async function checkHasLyrics(
  s: ResolvedCover, parentCfg: any, path: string, log?: (msg: string) => void,
): Promise<boolean | null> {
  let key: string;
  try {
    const info = await stat(path);
    if (!info.isFile() || !info.size) return false;
    key = `${resolve(path)}|${Math.trunc(info.mtimeMs)}`;
  } catch {
    return false;
  }
  await loadLyricCache();
  if (lyricCache.has(key)) return lyricCache.get(key) ?? null;
  let res: boolean | null = null;
  if (existsSync(s.lyricScript) && existsSync(s.asrPython)) {
    const t0 = Date.now();
    log?.(`[check] 检查《${basename(path)}》有没有人声歌词（demucs + whisper，约半分钟）…`);
    const run = await runProcess(s.asrPython, ["-u", s.lyricScript, path, "--max-sec", "45"], {
      env: childEnv(s, parentCfg),
      timeoutMs: 240_000,
      signal: s.signal,
    });
    let why = "";
    const lines = run.output.split(/\r?\n/).map((x) => x.trim()).reverse();
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      try {
        const j = JSON.parse(line);
        if (j.has_lyrics !== null && j.has_lyrics !== undefined) res = Boolean(j.has_lyrics);
        if (j.reason) why = String(j.reason);
        if (j.error) {
          why = String(j.error);
          if (why.includes("原曲解码失败")) {
            log?.("[check] " + why);
            return false; // 临时读取失败不能永久记为无人声。
          }
        }
      } catch {
        /* 不是 JSON 行 */
      }
      break;
    }
    log?.(`[check] 《${basename(path)}》人声歌词检测：${res === null ? "没跑成（按有人声继续）" : res ? "有人声" : "没检出歌词"}${why ? `（${why}）` : ""}，用时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
  }
  if (res !== null && !s.signal?.aborted) {
    lyricCache.set(key, res);
    void saveLyricCache();
  }
  return res;
}

// ── 上网找歌 / 下载 ─────────────────────────────────────

let biliCookie = "";
let biliCookieAt = 0;

function deadline(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function biliHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
  if (!biliCookie || Date.now() - biliCookieAt > 30 * 60_000) {
    try {
      const r = await fetch("https://www.bilibili.com/", { headers: { "User-Agent": UA }, signal: deadline(15_000, signal) });
      const getSetCookie = (r.headers as any).getSetCookie;
      const cs: string[] = typeof getSetCookie === "function" ? getSetCookie.call(r.headers) : [];
      biliCookie = cs.map((c) => c.split(";")[0]).join("; ");
      biliCookieAt = Date.now();
    } catch {
      /* 拿不到 cookie 也试着直接搜 */
    }
  }
  return {
    "User-Agent": UA,
    "Referer": "https://www.bilibili.com/",
    "Accept-Language": "zh-CN,zh;q=0.9",
    ...(biliCookie ? { Cookie: biliCookie } : {}),
  };
}

export async function biliSearch(query: string, signal?: AbortSignal): Promise<any[]> {
  const url = `${BILI_SEARCH}?search_type=video&keyword=${encodeURIComponent(query)}`;
  let data: any;
  try {
    const r = await fetch(url, { headers: await biliHeaders(signal), signal: deadline(20_000, signal) });
    data = await r.json();
  } catch {
    return [];
  }
  if (Number(data?.code) !== 0) return [];
  const out: any[] = [];
  for (const it of data?.data?.result ?? []) {
    if (!it?.bvid) continue;
    const title = htmlDecode(String(it.title ?? "").replace(/<[^>]+>/g, "")).trim();
    out.push({
      bvid: String(it.bvid),
      title,
      author: String(it.author ?? ""),
      duration: parseDuration(it.duration),
      play: Number(it.play) || 0,
    });
  }
  return out;
}

async function biliDownload(s: ResolvedCover, parentCfg: any, bvid: string, dest: string): Promise<boolean> {
  if (s.signal?.aborted) return false;
  const tmpdir = join(dirname(dest), "_bili_tmp_" + randomBytes(8).toString("hex"));
  await mkdir(tmpdir, { recursive: true });
  const tpl = join(tmpdir, "audio.%(ext)s");
  const url = `https://www.bilibili.com/video/${bvid}`;
  const run = await runProcess(
    s.ytdlpPython,
    ["-m", "yt_dlp", "-f", "bestaudio/best", "--no-playlist", "--no-warnings", "-o", tpl, url],
    { env: childEnv(s, parentCfg), timeoutMs: 300_000, signal: s.signal },
  );
  let ok = false;
  if (run.code === 0 && !run.timedOut && !s.signal?.aborted) {
    try {
      const names = await readdir(tmpdir);
      const srcs = names.filter((n) => [".m4a", ".webm", ".mp3", ".aac", ".ogg", ".flac", ".wav"].includes(extname(n).toLowerCase()));
      if (srcs.length) {
        const ranked: { p: string; size: number }[] = [];
        for (const n of srcs) {
          try {
            ranked.push({ p: join(tmpdir, n), size: (await stat(join(tmpdir, n))).size });
          } catch {
            /* ignore */
          }
        }
        ranked.sort((a, b) => b.size - a.size);
        const src = ranked[0]?.p;
        if (src) {
          const mp3 = extname(src).toLowerCase() === ".mp3";
          const ready = mp3 ? src : join(tmpdir, "converted.mp3");
          if (!mp3) {
            const ff = await runProcess(
              s.ffmpeg,
              ["-y", "-hide_banner", "-loglevel", "error", "-i", src, "-vn", "-ac", "2", "-ar", "44100",
                "-codec:a", "libmp3lame", "-b:a", "192k", ready],
              { timeoutMs: 240_000, signal: s.signal },
            );
            if (ff.code !== 0 || ff.timedOut) throw new Error("转码失败");
          }
          if (!s.signal?.aborted && (await stat(ready)).size > 50 * 1024) {
            await rename(ready, dest);
            songsCache = null;
            ok = true;
          }
        }
      }
    } catch {
      ok = false;
    }
  }
  try {
    for (const n of await readdir(tmpdir)) await unlink(join(tmpdir, n)).catch(() => undefined);
  } catch {
    /* ignore */
  }
  try {
    await rmdir(tmpdir);
  } catch {
    /* 非空或被占用就算了，下次再用 */
  }
  return ok;
}

function destPath(s: ResolvedCover, query: string): string {
  const base = join(s.downloadDir, safeName(query));
  return existsSync(base + ".mp3") ? base + "_" + randomBytes(4).toString("hex") + ".mp3" : base + ".mp3";
}

async function findExistingDownloads(s: ResolvedCover, query: string): Promise<string[]> {
  const base = safeName(query);
  const exts = [".mp3", ".m4a", ".wav", ".flac", ".ogg"];
  const out: string[] = [];
  const add = async (p: string) => {
    try {
      if ((await stat(p)).size > 50 * 1024 && !out.includes(p)) out.push(p);
    } catch {
      /* 不存在或读不到 */
    }
  };
  for (const ext of exts) await add(join(s.downloadDir, base + ext));
  try {
    // 之前下载时同名文件已存在会存成「歌名_<8位hex>.mp3」，这些也是下载缓存，不能每次重新下载。
    const lowPrefix = (base + "_").toLowerCase();
    const found: { p: string; m: number }[] = [];
    for (const n of await readdir(s.downloadDir)) {
      if (!n.toLowerCase().startsWith(lowPrefix) || !exts.includes(extname(n).toLowerCase())) continue;
      if (!/_[0-9a-f]{8}\.[a-z0-9]+$/i.test(n)) continue;
      try {
        const st = await stat(join(s.downloadDir, n));
        found.push({ p: join(s.downloadDir, n), m: st.mtimeMs });
      } catch {
        /* ignore */
      }
    }
    found.sort((a, b) => b.m - a.m);
    for (const it of found) await add(it.p);
  } catch {
    /* 目录读不到就当没有 */
  }
  return out;
}

async function downloadUrl(url: string, dest: string, signal?: AbortSignal): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, "Referer": "https://music.gdstudio.xyz/" },
      signal: deadline(120_000, signal),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 50 * 1024) throw new Error(`文件过小（${buf.length} 字节）`);
    await writeFile(tmp, buf);
    signal?.throwIfAborted();
    await rename(tmp, dest);
    songsCache = null;
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

async function gdJson(url: string, signal?: AbortSignal): Promise<any> {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, "Referer": "https://music.gdstudio.xyz/", "Accept": "application/json,text/plain,*/*" },
    signal: deadline(15_000, signal),
  });
  if (!r.ok) {
    const err: any = new Error(`GD HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

async function gdSearch(query: string, signal?: AbortSignal): Promise<any[]> {
  const q = encodeURIComponent(query);
  const rows: any[] = [];
  for (const source of GD_SOURCES) {
    if (signal?.aborted) break;
    let data: any = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        data = await gdJson(`${GD_API}?types=search&source=${source}&name=${q}&count=6&pages=1`, signal);
        break;
      } catch (error: any) {
        if (signal?.aborted || error?.status === 400) break;
        if (error?.status === 429) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        break;
      }
    }
    if (!Array.isArray(data)) continue;
    const got: any[] = [];
    for (const it of data) {
      if (!it || typeof it !== "object" || !it.id) continue;
      let artist = it.artist;
      if (Array.isArray(artist)) artist = artist.join(" / ");
      if (isInstrumental(String(it.name ?? ""), String(artist ?? ""))) continue;
      got.push({
        id: String(it.id),
        name: String(it.name ?? ""),
        artist: String(artist ?? ""),
        album: String(it.album ?? ""),
        source: String(it.source || source),
      });
    }
    if (got.length) {
      rows.push(...got);
      if (got.some((r) => scoreSong(r.name, r.artist, query) > 0)) break;
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  return rows;
}

async function gdDownload(s: ResolvedCover, parentCfg: any, query: string): Promise<any | null> {
  const rows = await gdSearch(query, s.signal);
  if (!rows.length) return null;
  rows.sort((a, b) => scoreSong(b.name, b.artist, query) - scoreSong(a.name, a.artist, query));
  const dest = destPath(s, query);
  let tried = 0;
  for (const cand of rows) {
    if (scoreSong(cand.name, cand.artist, query) < 0) continue;
    if (isInstrumental(cand.name, cand.artist)) continue;
    tried += 1;
    if (tried > 3) break;
    for (const br of [320, 128]) {
      if (s.signal?.aborted) return null;
      let j: any;
      try {
        j = await gdJson(`${GD_API}?types=url&source=${encodeURIComponent(cand.source)}&id=${encodeURIComponent(cand.id)}&br=${br}`, s.signal);
      } catch {
        continue;
      }
      const u = String(j?.url ?? "").trim();
      if (!u) continue;
      try {
        await downloadUrl(u, dest, s.signal);
      } catch {
        continue;
      }
      if ((await checkHasLyrics(s, parentCfg, dest)) === false) {
        await unlink(dest).catch(() => undefined);
        break;
      }
      return {
        ok: true, path: dest, title: cand.name, artist: cand.artist,
        source: `gd/${cand.source}`, br, size: (await stat(dest)).size,
      };
    }
  }
  return null;
}

// ── 音源音质（高频占比）──

const hfCache = new Map<string, { mtime: number; size: number; ratio: number | null }>();
const MEAN_VOL_RE = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/g;

function parseMeanVolume(text: string): number | null {
  const hits = [...String(text ?? "").matchAll(MEAN_VOL_RE)].map((m) => Number(m[1]));
  return hits.length ? hits[hits.length - 1] : null;
}

/** 粗测一首歌的高频保留：6.5kHz 以上相对全频段的平均能量差（dB），正常 192k+ 音源约 -15~-22，被糊过的常低于 -30。 */
async function measureHfRatio(s: ResolvedCover, path: string): Promise<number | null> {
  if (!existsSync(s.ffmpeg) && s.ffmpeg !== "ffmpeg") return null;
  const vals: (number | null)[] = [];
  for (const af of ["volumedetect", "highpass=f=6500,volumedetect"]) {
    const run = await runProcess(s.ffmpeg, ["-hide_banner", "-nostats", "-t", "90", "-i", path, "-af", af, "-f", "null", "-"], {
      timeoutMs: 90_000,
      env: childEnv(s, {}),
      signal: s.signal,
    });
    if (run.timedOut) return null;
    vals.push(parseMeanVolume(run.output));
  }
  const [full, hf] = vals;
  if (full === null || hf === null || full <= -70) return null;
  return Math.round((hf - full) * 10) / 10;
}

function hqTmpPath(s: ResolvedCover): string {
  return join(s.downloadDir, `_hq_${Date.now().toString(36)}${randomBytes(4).toString("hex")}.mp3`);
}

/** 再上网找一遍高音质（高频完整）的版本：B 站按原歌名 +「修复/高音质/无损」多搜几轮，GD 兜底。 */
async function searchHqSource(
  s: ResolvedCover, parentCfg: any, q: string, skipBvids: Set<string> = new Set(), includeGd = true,
): Promise<any | null> {
  const seen = new Set<string>([...skipBvids].map((x) => x.toLowerCase()));
  const cands: any[] = [];
  const queries = [q, ...HQ_QUERY_SUFFIXES.map((suf) => `${q} ${suf}`)];
  for (const query of queries) {
    let rows: any[] = [];
    try {
      rows = await biliSearch(query, s.signal);
    } catch {
      rows = [];
    }
    for (const r of rows) {
      const bvid = String(r.bvid || "");
      if (!bvid || seen.has(bvid.toLowerCase())) continue;
      if (!(r.duration >= 20 && r.duration <= 900)) continue;
      if (isInstrumental(r.title, r.author)) continue;
      const score = scoreSong(r.title, r.author, q, r.play);
      if (score < 0) continue;
      seen.add(bvid.toLowerCase());
      cands.push({ ...r, score });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  let tried = 0;
  for (const cand of cands) {
    if (tried >= HQ_MAX_TRIES) break;
    tried += 1;
    const tmp = hqTmpPath(s);
    if (!(await biliDownload(s, parentCfg, cand.bvid, tmp))) {
      await unlink(tmp).catch(() => undefined);
      continue;
    }
    const ratio = await measureHfRatio(s, tmp);
    if (ratio !== null && ratio < HF_RATIO_MIN_DB) {
      await unlink(tmp).catch(() => undefined);
      continue;
    }
    return { ok: true, path: tmp, title: cand.title, artist: cand.author, source: `bili/${cand.bvid}`, size: (await stat(tmp)).size, hfDb: ratio };
  }
  if (includeGd) {
    try {
      const gd = await gdDownload(s, parentCfg, q);
      if (gd?.ok && gd.path) {
        const ratio = await measureHfRatio(s, gd.path);
        if (ratio !== null && ratio < HF_RATIO_MIN_DB) await unlink(gd.path).catch(() => undefined);
        else return { ...gd, hfDb: ratio };
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** 下载结果音质检查：低音质（高频缺失）且开了 auto_hq_source → 备份到 _low_quality 再复搜高音质替换。 */
async function upgradeIfLowQuality(s: ResolvedCover, parentCfg: any, query: string, res: any): Promise<any> {
  if (!res?.ok || !s.autoHqSource) return res;
  const path = String(res.path || "");
  if (!path || !existsSync(path)) return res;
  const st = await stat(path).catch(() => null);
  if (!st) return res;
  const key = `${path.toLowerCase()}|${st.mtimeMs}`;
  const cached = hfCache.get(key);
  const ratio = cached ? cached.ratio : await measureHfRatio(s, path);
  if (!cached && ratio !== null) hfCache.set(key, { mtime: st.mtimeMs, size: st.size, ratio });
  if (ratio === null || ratio >= HF_RATIO_MIN_DB) return { ...res, hfDb: ratio ?? undefined };
  const lowDir = join(s.downloadDir, LOW_QUALITY_DIR);
  await mkdir(lowDir, { recursive: true }).catch(() => undefined);
  const backup = join(lowDir, `${basename(path, extname(path))}_${Date.now().toString(36)}${extname(path)}`);
  try {
    await rename(path, backup);
  } catch {
    return { ...res, lowQuality: true, hfDb: ratio };
  }
  const skip = new Set<string>();
  if (String(res.source || "").startsWith("bili/")) skip.add(String(res.source).slice(5));
  let hq: any = null;
  try {
    hq = await searchHqSource(s, parentCfg, query, skip, true);
  } catch {
    hq = null; // 被取消/网络异常等：下面会把备份的旧文件改回原位，别让 res.path 指向一个不存在的文件
  }
  if (hq?.ok) {
    try {
      if (resolve(String(hq.path)) !== resolve(path)) {
        await writeFile(path, await readFile(hq.path));
        await unlink(hq.path).catch(() => undefined);
      }
      const size = (await stat(path)).size;
      return { ...hq, path, size, replaced: true, oldBackup: backup, lowQuality: false };
    } catch {
      /* 恢复旧文件 */
    }
  }
  try {
    await rename(backup, path);
  } catch {
    /* ignore */
  }
  return { ...res, lowQuality: true, hfDb: ratio };
}

/** B 站优先，GD 音乐台兜底；返回第一个确认有人声歌词的版本（低音质自动复搜高音质）。 */
export async function onlineFetch(s: ResolvedCover, parentCfg: any, query: string, source = ""): Promise<any> {
  const res = await onlineFetchCore(s, parentCfg, query, source);
  if (!res?.ok || !s.autoHqSource) return res;
  try {
    return await upgradeIfLowQuality(s, parentCfg, String(query ?? "").trim().replace(/^[《"'“]+|[》"'”]+$/g, ""), res);
  } catch {
    return res;
  }
}

/** B 站优先，GD 音乐台兜底；返回第一个确认有人声歌词的版本。 */
async function onlineFetchCore(s: ResolvedCover, parentCfg: any, query: string, source = ""): Promise<any> {
  const q = String(query ?? "").trim().replace(/^[《"'“]+|[》"'”]+$/g, "");
  if (!q) return { ok: false, reason: "没给歌名" };
  const src = String(source || s.downloadSource || "auto").toLowerCase();
  for (const existing of await findExistingDownloads(s, q)) {
    if ((await checkHasLyrics(s, parentCfg, existing)) !== false) {
      return {
        ok: true, path: existing, title: q, artist: "", source: "已存在",
        size: (await stat(existing)).size, cached: true,
      };
    }
  }
  if (["auto", "bili", "bilibili", "b站"].includes(src)) {
    try {
      let rows = await biliSearch(q, s.signal);
      rows = rows.filter((r) => r.duration >= 20 && r.duration <= 900 && !isInstrumental(r.title, r.author));
      rows.sort((a, b) => scoreSong(b.title, b.author, q, b.play) - scoreSong(a.title, a.author, q, a.play));
      const dest = destPath(s, q);
      let tried = 0;
      for (const cand of rows) {
        if (scoreSong(cand.title, cand.author, q, cand.play) < 0) continue;
        tried += 1;
        if (tried > 3) break;
        if (await biliDownload(s, parentCfg, cand.bvid, dest)) {
          if ((await checkHasLyrics(s, parentCfg, dest)) === false) {
            await unlink(dest).catch(() => undefined);
            continue;
          }
          return {
            ok: true, path: dest, title: cand.title, artist: cand.author,
            source: `bili/${cand.bvid}`, size: (await stat(dest)).size,
          };
        }
      }
    } catch {
      /* B 站失败就继续试 GD */
    }
  }
  if (["auto", "gd", "gdstudio", "music"].includes(src)) {
    try {
      const res = await gdDownload(s, parentCfg, q);
      if (res) return res;
    } catch {
      /* ignore */
    }
  }
  return { ok: false, reason: "来源 " + src + " 搜索或下载失败，或没有可唱版本" };
}

/** 只搜不下载：按来源列出网上的候选（曲库检索用）。 */
export async function onlineSearch(query: string, source = "auto"): Promise<any[]> {
  const q = String(query ?? "").trim().replace(/^[《"'“]+|[》"'”]+$/g, "");
  if (!q) return [];
  const src = String(source || "auto").toLowerCase();
  const out: any[] = [];
  if (["auto", "bili", "bilibili", "b站"].includes(src)) {
    try {
      let rows = await biliSearch(q);
      rows = rows.filter((r) => r.duration >= 20 && r.duration <= 900 && !isInstrumental(r.title, r.author));
      rows.sort((a, b) => scoreSong(b.title, b.author, q, b.play) - scoreSong(a.title, a.author, q, a.play));
      for (const r of rows.slice(0, 8)) {
        if (scoreSong(r.title, r.author, q, r.play) < -20) continue;
        out.push({ kind: "bili", bvid: r.bvid, title: r.title, artist: r.author, duration: r.duration, play: r.play });
      }
    } catch {
      /* 搜索失败就当没结果 */
    }
  }
  if (["auto", "gd", "gdstudio", "music"].includes(src)) {
    try {
      const rows = await gdSearch(q);
      rows.sort((a, b) => scoreSong(b.name, b.artist, q) - scoreSong(a.name, a.artist, q));
      for (const r of rows.slice(0, 8)) {
        if (scoreSong(r.name, r.artist, q) < -20) continue;
        out.push({ kind: "gd", id: r.id, source: r.source, name: r.name, artist: r.artist, album: r.album });
      }
    } catch {
      /* 搜索失败就当没结果 */
    }
  }
  return out;
}

/** 下载曲库检索里选中的那个候选（B 站 bvid / GD source+id），并确认有人声歌词。 */
export async function downloadCandidate(s: ResolvedCover, parentCfg: any, cand: any, query: string): Promise<any> {
  const q = String(query || cand?.title || cand?.name || "").trim();
  const dest = destPath(s, q || String(cand?.bvid || "song"));
  if (cand?.kind === "bili" && cand.bvid) {
    const ok = await biliDownload(s, parentCfg, String(cand.bvid), dest);
    if (!ok) return { ok: false, reason: "B 站下载失败（yt-dlp 没拿到音频）" };
    if ((await checkHasLyrics(s, parentCfg, dest)) === false) {
      await unlink(dest).catch(() => undefined);
      return { ok: false, reason: "下载到的版本没有人声歌词（纯音乐/伴奏）" };
    }
    return { ok: true, path: dest, title: cand.title || q, artist: cand.artist || "", source: `bili/${cand.bvid}`, size: (await stat(dest)).size };
  }
  if (cand?.kind === "gd" && cand.id && cand.source) {
    for (const br of [320, 128]) {
      try {
        const j = await gdJson(`${GD_API}?types=url&source=${encodeURIComponent(String(cand.source))}&id=${encodeURIComponent(String(cand.id))}&br=${br}`, s.signal);
        const u = String(j?.url ?? "").trim();
        if (!u) continue;
        await downloadUrl(u, dest, s.signal);
        if ((await checkHasLyrics(s, parentCfg, dest)) === false) {
          await unlink(dest).catch(() => undefined);
          return { ok: false, reason: "下载到的版本没有人声歌词（纯音乐/伴奏）" };
        }
        return { ok: true, path: dest, title: cand.name || q, artist: cand.artist || "", source: `gd/${cand.source}`, br, size: (await stat(dest)).size };
      } catch {
        /* 换下一档码率 */
      }
    }
    return { ok: false, reason: "GD 音乐台拿不到可下载的链接" };
  }
  return { ok: false, reason: "候选里没有可用的下载信息" };
}

// ── 音色 ────────────────────────────────────────────────

/** 作品复用：输出目录里找文件名以 prefix 开头（同一首歌 + 同音色 + 同类型）的最近一个成品 WAV。
 *  minMtimeMs：源音频文件的修改时间；早于它生成的成品是拿旧源唱的（例如换掉的没歌词版本），不复用。 */
async function findReusableCover(s: ResolvedCover, prefix: string, minMtimeMs = 0): Promise<string | null> {
  try {
    const low = prefix.toLowerCase();
    const rows: { p: string; m: number; size: number }[] = [];
    for (const d of await readdir(s.outDir, { withFileTypes: true })) {
      if (!d.isFile()) continue;
      const nm = d.name.toLowerCase();
      if (!nm.startsWith(low) || !nm.endsWith(".wav")) continue;
      const p = join(s.outDir, d.name);
      const st = await stat(p).catch(() => null);
      if (!st || st.size < 1024) continue;
      if (minMtimeMs && st.mtimeMs + 2000 < minMtimeMs) continue;
      rows.push({ p, m: st.mtimeMs, size: st.size });
    }
    if (!rows.length) return null;
    rows.sort((a, b) => b.m - a.m);
    const hit = rows[0].p;
    // 复用即续命：刷一下 mtime，自动清理（30 分钟内动过的不删）就不会马上把它扫掉。
    const now = new Date();
    await utimes(hit, now, now).catch(() => undefined);
    return hit;
  } catch {
    return null;
  }
}

export async function refNames(s: ResolvedCover): Promise<string[]> {
  try {
    return (await readdir(s.refsDir)).filter((n) => /\.wav$/i.test(n)).sort();
  } catch {
    return [];
  }
}

// ── 工具结果文案 ────────────────────────────────────────

function labelVoice(name: string): string {
  return { "anke.wav": "安可", "futiya_22s.wav": "芙提雅", "futiya.wav": "芙提雅", "yinse_15s.wav": "音色" }[name]
    ?? basename(name, extname(name));
}

// ── 翻唱服务 ────────────────────────────────────────────

export type CoverHooks = {
  onOutput?: (path: string) => void;
  onDownloadEnd?: () => void;
  log?: (message: string, extra?: unknown) => void;
  /** 翻唱收尾（成功/失败/取消）时叫嗓子引擎：若此时引擎离线（闲置自动停过，或被翻唱前让出显存停掉）就把它唤醒。 */
  wakeEngine?: () => Promise<{ ok?: boolean; reason?: string; already?: boolean } | boolean | void>;
};

type Ctx = { get?: (name: string, strict?: boolean) => any; config: any; logger?: any };

export class CoverService {
  ctx: Ctx;
  hooks: CoverHooks;
  busy = "";
  private controller = new AbortController();

  constructor(ctx: Ctx, hooks: CoverHooks = {}) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  private log(msg: string, extra?: unknown) {
    if (this.hooks.log) this.hooks.log(msg, extra);
    else this.ctx.logger?.info?.(msg, extra);
  }

  async context(): Promise<{ own: OwnConfig; parent: any; s: ResolvedCover }> {
    const own = await readOwn(this.ctx);
    let parent: any = {};
    try {
      parent = readParentConfig();
    } catch {
      parent = {};
    }
    const s = resolveCover(own, parent);
    return { own, parent, s };
  }

  /** 曲库检索：先搜本地；本地没有直接命中且 online 为真时，列出网上的候选（forceOnline 直接列网上）。 */
  async librarySearch(query: string, online = true, forceOnline = false): Promise<any> {
    const { s } = await this.context();
    const q = String(query ?? "").trim();
    const rows = await scanSongs(s, true);
    const local: { stem: string; path: string; dir: string; size: number }[] = [];
    const seen = new Set<string>();
    const push = (r: SongRow) => {
      if (seen.has(r.path)) return;
      seen.add(r.path);
      local.push({ stem: r.stem, path: r.path, dir: r.dir, size: r.size });
    };
    let hit = false;
    if (q) {
      const { song, cands } = findSong(q, rows);
      if (song) hit = true;
      if (song) push(song);
      for (const c of cands) push(c);
      const ql = q.toLowerCase();
      for (const r of rows) if (r.stem.toLowerCase().includes(ql)) push(r);
    } else {
      for (const r of rows) push(r);
    }
    const wantOnline = forceOnline || (online && !hit);
    let onlineRows: any[] = [];
    if (wantOnline && q) {
      try {
        onlineRows = await onlineSearch(q, s.downloadSource || "auto");
      } catch {
        onlineRows = [];
      }
    }
    return { query: q, total: rows.length, hit, local: local.slice(0, 30), online: onlineRows, source: s.downloadSource || "auto", downloadDir: s.downloadDir };
  }

  async libraryFetch(cand: any, query: string): Promise<string> {
    if (this.busy) return "正在处理上一首，等它结束再来（一次只能处理一首）。";
    this.busy = "download";
    this.controller = new AbortController();
    try {
      const { s, parent } = await this.context();
      s.signal = this.controller.signal;
      await ensureCoverDirs(s);
      const res = await downloadCandidate(s, parent, cand, query);
      if (s.signal.aborted) return "下载已取消。";
      if (!res.ok) return `没下成：${res.reason}`;
      const mb = ((Number(res.size) || 0) / 1048576).toFixed(1);
      const who = res.artist ? `（${res.artist}）` : "";
      return `已从 ${res.source} 下载《${res.title || query}》${who}，保存到 ${res.path}（${mb} MB）。现在可以在「翻唱」页填这首歌直接唱。`;
    } finally {
      this.busy = "";
      this.hooks.onDownloadEnd?.();
    }
  }

  async panelInfo(): Promise<any> {
    const { own, parent, s } = await this.context();
    let songs = 0;
    try {
      songs = (await scanSongs(s)).length;
    } catch {
      songs = 0;
    }
    const names = await refNames(s);
    return {
      busy: this.busy,
      songs,
      songDirs: s.songDirs,
      refsDir: s.refsDir,
      voices: names,
      soulVoices: voicesFromParent(parent).map((v) => v.key),
      downloadDir: s.downloadDir,
      outDir: s.outDir,
      python: s.python,
      pythonOk: existsSync(s.python),
      asrPython: s.asrPython,
      asrPythonOk: existsSync(s.asrPython),
      ytdlpPython: s.ytdlpPython,
      coverScriptOk: existsSync(s.coverScript),
      lyricScriptOk: existsSync(s.lyricScript),
      autoDownload: s.autoDownload,
      downloadSource: s.downloadSource,
      songDirInfo: s.songDirs.map((p) => ({ path: p, exists: existsSync(p) })),
      dirPresets: songDirPresets(),
      coverParams: {
        vocalOffsetDb: s.vocalOffsetDb,
        normalizeLufs: s.normalizeLufs,
        autoAlign: s.autoAlign,
        f0Condition: s.f0Condition,
        cfgRate: s.cfgRate,
        steps: s.steps,
        autoF0Adjust: s.autoF0Adjust,
        dereverb: s.dereverb,
        keepBacking: s.keepBacking,
        preprocess: s.preprocess,
        breathRemix: s.breathRemix,
        fp16: s.fp16,
        warmth: s.warmth,
        warmthStrength: s.warmthStrength,
        reverbMix: s.reverbMix,
        reuseExisting: s.reuseExisting,
        autoHqSource: s.autoHqSource,
        audioSeparatorOk: audioSeparatorAvailable(s.python),
      },
      gsvUrl: s.gsvUrl,
      device: normalizeDeviceValue(own.gsv_device) || "cpu",
    };
  }

  async listSongs(args: any): Promise<string> {
    const { s } = await this.context();
    const kw = String(args?.keyword ?? "").trim().toLowerCase();
    const limit = clampInt(args?.limit, 1, 200, 60);
    let rows = await scanSongs(s);
    if (kw) rows = rows.filter((r) => r.stem.toLowerCase().includes(kw) || r.name.toLowerCase().includes(kw));
    if (!rows.length) return "曲库里没有找到歌曲（扫描目录：" + s.songDirs.join("、") + "）。";
    const shown = rows.slice(0, limit);
    const lines = shown.map((r, i) => `${i + 1}. ${r.stem}`);
    const more = rows.length > shown.length ? `\n……还有 ${rows.length - shown.length} 首没列出，可以用关键词过滤。` : "";
    return `曲库里共 ${rows.length} 首歌：\n` + lines.join("\n") + more;
  }

  async voicesText(): Promise<string> {
    const { s, parent } = await this.context();
    const names = await refNames(s);
    const souls = voicesFromParent(parent);
    const parts: string[] = [];
    if (souls.length) {
      const base = souls.filter((v) => !v.key.includes("@"));
      const emo = souls.filter((v) => v.key.includes("@"));
      const lines: string[] = [];
      if (base.length) lines.push("基础音色：" + base.map((v) => v.key).join("、"));
      if (emo.length) lines.push("带情绪的音色（音色@情绪，普通翻唱 cover_song 的 voice 直接填这个）：\n" + emo.map((v) => "- " + v.key).join("\n"));
      parts.push("嗓子里的音色：\n" + lines.join("\n"));
    }
    if (names.length) {
      parts.push("refs 目录的 wav（cover_song 的 voice 填文件名）：\n" + names.map((n) => `- ${n}：${VOICE_LABELS[n] ?? n}`).join("\n"));
    }
    if (!parts.length) return `没有可用的音色：嗓子配置里没有 voices，refs 目录里也没有 WAV（${s.refsDir}）`;
    return parts.join("\n\n");
  }

  async download(args: any): Promise<string> {
    const q = String(args?.song ?? "").trim();
    if (!q) return "要下载哪首歌？请把歌名说清楚。";
    if (this.busy) return `正在${this.busy === "cover" ? "翻唱" : "下载"}上一首，等它结束再来（一次只能处理一首）。`;
    this.busy = "download";
    this.controller = new AbortController();
    try {
      const { s, parent } = await this.context();
      s.signal = this.controller.signal;
      await ensureCoverDirs(s);
      const res = await onlineFetch(s, parent, q, String(args?.source || ""));
      if (s.signal.aborted) return "下载已取消。";
      if (!res.ok) {
        return `《${q}》没下成：${res.reason}。可以稍后再试，或加上歌手名。`;
      }
      const title = res.title || q;
      const who = res.artist || "";
      const mb = (Number(res.size) || 0) / 1048576;
      const extra = res.cached ? "（之前下过，直接复用）" : "";
      return `已从 ${res.source} 下载《${title}》${who ? `（${who}）` : ""}，保存到 ${res.path}（${mb.toFixed(1)} MB）${extra}。`
        + `现在可以调 cover_song，song 参数填「${q}」来翻唱。`;
    } finally {
      this.busy = "";
      this.hooks.onDownloadEnd?.();
    }
  }

  /** 本地优先；本地只有纯音乐/伴奏或没有时，联网找带人声歌词的版本。
   *  返回的 switched=true 表示原本匹配到的本地文件没歌词、已换用别的版本（见 note）。 */
  async resolveCoverSong(s: ResolvedCover, parent: any, songQ: string): Promise<{ song: SongRow | null; err: string; note?: string; switched?: boolean }> {
    const rows = await scanSongs(s);
    const { song, cands } = findSong(songQ, rows);
    const okLocal = async (c: SongRow): Promise<boolean> => {
      s.signal?.throwIfAborted();
      if (isInstrumental(c.stem)) return false;
      return (await checkHasLyrics(s, parent, c.path, (m) => this.log(m))) !== false;
    };
    if (song && await okLocal(song)) {
      const dupes = rows.filter((r) => r.stem.toLowerCase() === song.stem.toLowerCase());
      return dupes.length > 1 ? { song, err: "", note: dupNote(songQ, song, dupes) } : { song, err: "" };
    }
    if (song) {
      for (const c of cands) {
        if (c === song) continue;
        if (await okLocal(c)) {
          return {
            song: c, err: "", switched: true,
            note: "《" + song.stem + "》没有可唱的人声歌词，继续找了有歌词的版本，改用了曲库里的另一个版本《" + c.stem + "》（" + c.path + "）。",
          };
        }
      }
    }
    const good: SongRow[] = [];
    if (!song) for (const c of cands) if (await okLocal(c)) good.push(c);
    if (good.length === 1) return { song: good[0], err: "" };
    if (good.length > 1) {
      const picked = pickBestVersion(good);
      return { song: picked, err: "", note: dupNote(songQ, picked, good) };
    }
    s.signal?.throwIfAborted();
    let reason = "未开启自动下载";
    if (s.autoDownload) {
      const online = await onlineFetch(s, parent, songQ);
      if (online.ok) {
        const switched = Boolean(song);
        const note = switched
          ? `《${song!.stem}》本地版本没检出人声歌词，继续从网上找了有歌词的版本《${online.title || songQ}》（${online.source || "在线"}）。`
          : undefined;
        return { song: asSong(online, songQ), err: "", switched, note };
      }
      reason = online.reason;
    }
    if (cands.length) {
      const names = cands.slice(0, 6).map((c) => `《${c.stem}》`).join("、");
      return {
        song: null,
        err: `「${songQ}」的本地版本（${names}）无人声歌词或无法读取。${reason}。`,
      };
    }
    return {
      song: null,
      err: `曲库里没有「${songQ}」这首歌。${reason}。`
        + "可以调 cover_list_songs 看看有哪些，或请用户换个歌名。",
    };
  }

  /** 发送用压缩：WAV 超过 6 MiB 才转 MP3。码率优先 192k（96k 会把气口、齿音抹平），
   *  还太大再退 160k / 128k。成品 WAV 原地留着，给用户对照听。 */
  private async compressForSend(s: ResolvedCover, parent: any, final: string): Promise<string> {
    let size = 0;
    try {
      size = (await stat(final)).size;
    } catch {
      return final;
    }
    if (size <= 6 * 1024 * 1024) return final;
    const mp3 = final.replace(/\.[^./\\]+$/, "") + "_send.mp3";
    let best = "";
    for (const br of ["192k", "160k", "128k"]) {
      const run = await runProcess(s.ffmpeg, [
        "-y", "-hide_banner", "-loglevel", "error", "-i", final, "-vn", "-ac", "2",
        "-ar", "44100", "-codec:a", "libmp3lame", "-b:a", br, mp3,
      ], { timeoutMs: 300_000, env: childEnv(s, parent), signal: s.signal });
      if (run.code !== 0 || run.timedOut) continue;
      const info = await lstat(mp3).catch(() => null);
      if (!info?.isFile() || info.size <= 1024) continue;
      best = mp3;
      if (info.size <= 12 * 1024 * 1024) break;
    }
    return best || final;
  }

  async coverSong(args: any, signal?: AbortSignal): Promise<string> {
    const songQ = String(args?.song ?? "").trim();
    if (!songQ) return "要唱哪首歌？请告诉歌名（可以先调 cover_list_songs 看看曲库里有什么）。";
    if (this.busy) return "正在唱上一首，等它唱完再来（一次只能翻唱一首）。";
    this.busy = "cover";
    this.controller = new AbortController();
    const active = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    const cancelled = `翻唱《${songQ}》已取消，没有成品。`;
    try {
      const { s, parent } = await this.context();
      s.signal = active;
      const steps = coverSteps(args?.steps, s.steps);
      args.steps = steps; // 队列与工具均传入任务私有副本，历史保留本次实际步数。
      if (active.aborted) return cancelled;
      if (!existsSync(s.coverScript)) return `找不到翻唱脚本：${s.coverScript}`;
      await ensureCoverDirs(s);
      if (active.aborted) return cancelled;
      const { song, err, note } = await this.resolveCoverSong(s, parent, songQ);
      if (active.aborted) return cancelled;
      if (!song) return err;
      if (note) this.log("[voice-hub] " + note);
      const names = await refNames(s);
      const voice = findCoverVoice(s, names, parent, args?.voice);
      if (!voice) {
        const avail = [...voicesFromParent(parent).map((v) => v.key), ...names];
        return `没有叫「${args?.voice}」的音色。可用：${avail.join("、")}`;
      }
      const pitch = clampInt(args?.pitch, -12, 12, 0);
      const { start: clipStart, preview: clipSec } = clipParams(args);
      const { chorus, seconds: chorusSec } = chorusParams(args);
      const remixOnly = normBool(args?.remix_only, false);
      const voiceStem = voice.label.replace(/[\\/:*?"<>|]+/g, "_");
      const safeSong = song.stem.replace(/[^\w\u4e00-\u9fff.-]+/g, "_").slice(0, 60);
      // 复用前缀与文件名都带上片段范围 / 高潮秒数 / 移调：同歌同音色不同片段不能再串用（旧的 _片段 无范围标签，匹配不到会重唱）。
      const rangeTag = chorus ? `_高潮${chorusSec}` : clipSec ? `_片段${clipStart}-${clipSec}` : "";
      const pitchTag = pitch ? (pitch > 0 ? `_升${pitch}` : `_降${Math.abs(pitch)}`) : "";
      const kindTag = `${rangeTag}${remixOnly ? "_重混" : ""}${pitchTag}`;
      // 作品复用：同一首歌 + 同一音色 + 同类型（整首 / 片段 / 高潮 / 重混）之前唱过 → 直接复用输出目录里的成品。
      // 若复用到的成品比源音频还旧，说明它是拿换掉前的旧源唱的（例如本地没歌词版本），不能复用。
      if (s.reuseExisting && !remixOnly && !normBool(args?.force, false)) {
        const srcM = (await stat(song.path).catch(() => null))?.mtimeMs || 0;
        const reused = await findReusableCover(s, `${safeSong}_${voiceStem}${kindTag}_hub-`, srcM);
        if (reused) {
          this.log(`[voice-hub] 《${song.stem}》之前用 ${voice.label} 唱过，复用成品：${reused}`);
          const sendPath = await this.compressForSend(s, parent, reused);
          if (active.aborted) return cancelled;
          this.hooks.onOutput?.(sendPath);
          return `《${song.stem}》之前已经用 ${voice.label} 翻唱过（成品还在输出目录里），这次不重新唱。\n`
            + "把下面这一行原样放进回复里，页面上会出现播放器：\n"
            + `[[voice:${sendPath}]]\n`
            + "回复用户时自然说一句这首之前唱过、把成品发过去就行；不要播报文件名、路径、大小、音色或用时，也不要再调用 cover_song 重唱。"
            + "（用户明确说「重唱一遍」时，再调用 cover_song 并带 force:true。）";
        }
      }
      const suffix = randomBytes(8).toString("hex");
      const outPath = join(s.outDir, `${safeSong}_${voiceStem}${kindTag}_hub-${suffix}.wav`);
      this.log(`[voice-hub] 开始翻唱 ${song.path} -> ${outPath} (${voice.label})`);
      await pauseSoulEngine(parent, (m) => this.log(m));
      const started = Date.now();
      const run = await runProcess(s.python, [
        "-u", s.coverScript,
        "--input", song.path,
        "--ref", voice.ref,
        "--out", outPath,
        "--steps", String(steps),
        "--cfg-rate", String(s.cfgRate),
        "--pitch", String(pitch),
        "--vocal-offset-db", String(s.vocalOffsetDb),
        "--f0-condition", s.f0Condition ? "True" : "False",
        "--auto-f0-adjust", s.autoF0Adjust ? "True" : "False",
        "--dereverb", String(s.dereverb),
        "--normalize-lufs", String(s.normalizeLufs),
        ...(s.autoAlign ? ["--auto-align"] : []),
        ...(chorus ? ["--chorus", "--chorus-seconds", String(chorusSec)] : clipSec || clipStart ? ["--start", String(clipStart), "--duration", String(clipSec)] : []),
        ...(remixOnly ? ["--remix-only"] : []),
        ...(s.keepBacking ? ["--keep-backing"] : []),
        ...(s.preprocess ? ["--preprocess"] : []),
        ...(s.breathRemix ? ["--breath-remix"] : []),
        ...(s.fp16 ? ["--fp16", "true"] : []),
        ...(s.warmth ? ["--warmth", String(s.warmthStrength)] : []),
        "--reverb-mix", String(s.reverbMix),
      ], {
        env: childEnv(s, parent),
        timeoutMs: s.waitMs,
        signal: active,
        onLine: (line) => this.log(`[cover] ${line}`),
      });
      const elapsed = (Date.now() - started) / 1000;
      if (active.aborted) return cancelled;
      if (run.timedOut) return `翻唱《${song.stem}》超时（超过 ${Math.floor(s.waitMs / 1000)} 秒），已中止。`;
      if (run.code !== 0) {
        const tail = run.output.trim().split(/\r?\n/).slice(-4).join("\n");
        return `翻唱《${song.stem}》失败（退出码 ${run.code}）：${tail.slice(-400)}`;
      }
      const m = /^OUTPUT:\s*(.+\.wav)\s*$/m.exec(run.output);
      const final = resolve(outPath);
      if (m && relative(final, m[1].trim())) return "翻唱脚本报告的成品路径与指定路径不一致。";
      const info = await lstat(final).catch(() => null);
      if (!info?.isFile() || info.size < 1024) return `翻唱跑完了但没有产出有效音频：${final}`;
      const sendPath = await this.compressForSend(s, parent, final);
      if (active.aborted) return cancelled;
      const sizeMb = info.size / 1048576;
      const noAcc = run.output.includes("NO_ACCOMPANIMENT");
      this.log(`[voice-hub] 翻唱完成 ${final} (${sizeMb.toFixed(1)}MB, ${elapsed.toFixed(0)}s)`);
      const chM = chorus ? /^CHORUS:\s*([\d.]+)\s+([\d.]+)\s*$/m.exec(run.output) : null;
      const mmss = (x: number) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, "0")}`;
      const chInfo = chM ? `（高潮片段：从 ${mmss(Number(chM[1]))} 起，共 ${Math.round(Number(chM[2]) - Number(chM[1]))} 秒）` : "";
      this.hooks.onOutput?.(sendPath);
      return `翻唱《${song.stem}》${chorus ? "高潮片段" : clipSec ? "试听片段" : ""}已完成（成品 ${sizeMb.toFixed(1)} MB，用时 ${elapsed.toFixed(0)} 秒）${chorus ? chInfo : clipSec ? `（片段：${clipStart} 秒起，取 ${clipSec} 秒）` : ""}。`
        + (chorus ? "只唱了自动找的高潮片段；用户想要整首时去掉 chorus 再唱即可。\n" : clipSec ? "这是试听片段，用户满意后可以去掉 preview_seconds 再唱整首。\n" : "")
        + (note ? "（" + note + "）\n" : "")
        + "把下面这一行原样放进回复里，页面上会出现播放器：\n"
        + `[[voice:${sendPath}]]\n`
        + (sendPath !== final ? `（上面这条是压缩过的发送版 MP3；无损 WAV 在本机：${final}——要对比气口、齿音等细节就听这个 WAV）\n` : "")
        + (noAcc ? "（注意：这首歌是清唱素材，本身没有伴奏，成品只有人声；可以换一首带伴奏的歌，或把同名伴奏文件放在歌曲旁边再唱。）\n" : "")
        + "回复用户时不要播报歌名、音色、用时，也不要说「唱完了，××，××的嗓子」，贴完播放器标记后说一两句自然的话或点评；事后不要重复调用。";
    } catch (error) {
      if (active.aborted) return cancelled;
      throw error;
    } finally {
      this.busy = "";
      // 翻唱前为了给 Seed-VC 让显存会把嗓子引擎停掉（或者它本来就闲置停了）；唱完在后台把它唤醒，不留离线状态。
      // 不阻塞成品返回；新一轮翻唱马上要开始时由 hub 侧跳过（免得拉了又停）。
      if (this.hooks.wakeEngine) {
        const wake = this.hooks.wakeEngine;
        setTimeout(() => {
          Promise.resolve(wake())
            .then((r: any) => {
              if (r && typeof r === "object" && r.ok === false) {
                this.log(`[voice-hub] 翻唱结束，嗓子引擎离线且唤醒失败：${r.reason || "未知原因"}`);
              } else if (r && typeof r === "object" && r.already) {
                // 引擎本来就在线，不用记
              } else {
                this.log("[voice-hub] 翻唱结束，嗓子引擎离线，已唤醒");
              }
            })
            .catch((error: any) => this.log(`[voice-hub] 翻唱结束，唤醒嗓子引擎失败：${String(error?.message ?? error)}`));
        }, 800).unref?.();
      }
    }
  }

  killCurrent(): void {
    this.controller.abort();
  }
}
