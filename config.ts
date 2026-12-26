/*! 翻唱子插件（voice-gsv/hub）：配置、路径与父插件（嗓子）配置读写。
 *
 * 子插件装在 plugins/voice-gsv/sub/hub/，自己的配置走 ctx.config → plugins/voice-gsv/sub/hub/data/config.json；
 * 嗓子的配置在 plugins/voice-gsv/data/config.json，直接读写文件（父插件每次 reload 都会重新读盘）。
 */
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isIPv6 } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PARENT_DIR = resolve(HERE, "..", "..");
export const WL_ROOT = resolve(PARENT_DIR, "..", "..");
export const OWN_DATA = join(HERE, "data");
export const PARENT_DATA = join(PARENT_DIR, "data");
export const PARENT_CONFIG_FILE = join(PARENT_DATA, "config.json");
export const DEVICE_STATE_FILE = join(OWN_DATA, "device_state.json");
export const BUSY_FILE = join(OWN_DATA, "gsv_busy.json");
export const IS_WIN = process.platform === "win32";

export type PanelParams = {
  temperature: number;
  top_k: number;
  top_p: number;
  cfg_rate: number;
  repetition_penalty: number;
  seed: number;
  text_split_method: string;
};

export type CoverConfig = {
  python_path: string;
  ytdlp_python: string;
  asr_python: string;
  seed_vc_root: string;
  refs_dir: string;
  song_dirs: string;
  download_dir: string;
  out_dir: string;
  vocal_offset_db: number;     // 人声在原曲「人声/伴奏平衡」基础上的微调（LU：0 = 沿用原曲平衡，正数人声更靠前）
  normalize_lufs: number;      // 成品响度归一到多少 LUFS（0 = 不归一，常用 -14）
  auto_align: boolean;         // 换声后对照原唱自动做时间偏移微调
  f0_condition: boolean;       // 跟随原唱音高（默认开）
  cfg_rate: number;            // 换声的音色引导强度（Seed-VC inference cfg，默认 0.5；高了旋律线发机械）
  steps: number;               // 翻唱扩散步数（默认 50；一般 60 够用，遇到发哑可加到 80）
  auto_f0_adjust: boolean;     // 自动微调音高（默认关）
  dereverb: number;            // 换声前去混响强度 0~1（0 = 关）
  keep_backing: boolean;       // 和声保留：拆出和声不换声（audio_separator，默认关闭）
  preprocess: boolean;         // 干声预处理：去和声→去混响→降噪（默认关闭）
  breath_remix: boolean;       // 气口回混：把换声后缺失的句间吸气按原主唱轨局部补回（默认关闭）
  fp16: boolean;               // 低精度换声（默认关 = fp32，音质好一点；开了省显存）
  warmth: boolean;             // 暖化/去尖锐：换声后补回中低频体、压 1kHz 硬感 / 2.8kHz 刺 / 高频毛刺（默认开）
  warmth_strength: number;     // 暖化强度 0~1.5（默认 1.0）
  reverb_mix: number;          // 人声空间感：混响湿声 RMS / 干声 RMS（0 = 关，默认 0.25 ≈ 湿声 -12 dB）
  ack: boolean;                // 翻唱回执：发起翻唱前替模型回一句「收到，翻唱《歌名》。」（QQ 群 / 私聊；默认关）
  reuse_existing: boolean;     // 作品复用：同一首歌 + 同音色 + 同类型之前唱过，直接复用成品（默认开）
  auto_hq_source: boolean;     // 低音质自动复搜：下载到高频缺失的低音质版本时，自动加「修复/高音质/无损」再搜（默认开）
  keep_out_files: number;      // 自动清理：成品目录 out 最多留几个文件
  keep_out_mb: number;         // 自动清理：成品目录合计上限（MB）
  keep_cache_dirs: number;     // 自动清理：干声缓存 cache/dub 最多留几个目录
  wait_ms: number;
  auto_download: boolean;
  download_source: string;     // 本地曲库没有时上网找歌的来源：auto（B站→GD）| bili | gd
  cover_script: string;
  lyric_check_script: string;
  whisper_root: string;
  asr_site: string;
  ffmpeg: string;
  tmp_dir: string;
};

export type OwnConfig = {
  gsv_device: string;
  gsv_threads: number;
  panel_params: PanelParams;
  cover: CoverConfig;
};

export const PANEL_DEFAULTS: PanelParams = {
  temperature: 0.8,
  top_k: 30,
  top_p: 0.8,
  cfg_rate: 0.6,
  repetition_penalty: 1.1,
  seed: -1,
  text_split_method: "cut5",
};

export const COVER_DEFAULTS: CoverConfig = {
  python_path: "",
  ytdlp_python: "",
  asr_python: "",
  seed_vc_root: "",
  refs_dir: "",
  song_dirs: "",
  download_dir: "",
  out_dir: "",
  vocal_offset_db: 0.0,
  normalize_lufs: 0,
  auto_align: false,
  f0_condition: true,
  cfg_rate: 0.5,
  steps: 50,
  auto_f0_adjust: false,
  dereverb: 0,
  keep_backing: false,
  preprocess: false,
  breath_remix: false,
  fp16: false,
  warmth: true,
  warmth_strength: 1.0,
  reverb_mix: 0.25,
  ack: false,
  reuse_existing: true,
  auto_hq_source: true,
  keep_out_files: 40,
  keep_out_mb: 600,
  keep_cache_dirs: 24,
  wait_ms: 900000,
  auto_download: true,
  download_source: "auto",
  cover_script: "",
  lyric_check_script: "",
  whisper_root: "",
  asr_site: "",
  ffmpeg: "",
  tmp_dir: "",
};

export const DEFAULTS: OwnConfig = {
  gsv_device: "cpu",
  gsv_threads: 16,
  panel_params: { ...PANEL_DEFAULTS },
  cover: { ...COVER_DEFAULTS },
};

function num(value: any, lo: number, hi: number, fallback: number, integer = false): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(lo, Math.min(hi, n));
  return integer ? Math.round(clamped) : clamped;
}

export function coverSteps(value: unknown, fallback: number = COVER_DEFAULTS.steps): number {
  return num(value, 10, 80, num(fallback, 10, 80, COVER_DEFAULTS.steps, true), true);
}

export function normBool(value: any, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  const v = typeof value === "string" ? value.trim().toLowerCase() : value;
  if ([1, "1", "true", "yes", "on", "是"].includes(v)) return true;
  if ([0, "0", "false", "no", "off", "否"].includes(v)) return false;
  return fallback;
}

export function normalizePanelParams(raw: any, base: PanelParams = PANEL_DEFAULTS): PanelParams {
  const r = raw && typeof raw === "object" ? raw : {};
  const split = typeof r.text_split_method === "string" && /^cut[0-5]$/.test(r.text_split_method)
    ? r.text_split_method : base.text_split_method;
  return {
    temperature: num(r.temperature, 0.05, 2.0, base.temperature),
    top_k: num(r.top_k, 1, 200, base.top_k, true),
    top_p: num(r.top_p, 0, 1, base.top_p),
    cfg_rate: num(r.cfg_rate, 0, 2, base.cfg_rate),
    repetition_penalty: num(r.repetition_penalty, 0.5, 3.0, base.repetition_penalty),
    seed: num(r.seed, -1, 2147483647, base.seed, true),
    text_split_method: split,
  };
}

function str(value: any, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

export function normalizeCover(raw: any, base: CoverConfig = COVER_DEFAULTS): CoverConfig {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    python_path: str(r.python_path, base.python_path),
    ytdlp_python: str(r.ytdlp_python, base.ytdlp_python),
    asr_python: str(r.asr_python, base.asr_python),
    seed_vc_root: str(r.seed_vc_root, base.seed_vc_root),
    refs_dir: str(r.refs_dir, base.refs_dir),
    song_dirs: str(r.song_dirs, base.song_dirs),
    download_dir: str(r.download_dir, base.download_dir),
    out_dir: str(r.out_dir, base.out_dir),
    vocal_offset_db: num(r.vocal_offset_db, -12, 6, base.vocal_offset_db),
    reverb_mix: num(r.reverb_mix, 0, 1, base.reverb_mix),
    ack: normBool(r.ack, base.ack),
    normalize_lufs: num(r.normalize_lufs, -30, 0, base.normalize_lufs),
    auto_align: normBool(r.auto_align, base.auto_align),
    f0_condition: normBool(r.f0_condition, base.f0_condition),
    cfg_rate: num(r.cfg_rate, 0, 1.5, base.cfg_rate),
    steps: coverSteps(r.steps, base.steps),
    auto_f0_adjust: normBool(r.auto_f0_adjust, base.auto_f0_adjust),
    dereverb: num(r.dereverb, 0, 1, base.dereverb),
    keep_backing: normBool(r.keep_backing, base.keep_backing),
    preprocess: normBool(r.preprocess, base.preprocess),
    breath_remix: normBool(r.breath_remix, base.breath_remix),
    fp16: normBool(r.fp16, base.fp16),
    warmth: normBool(r.warmth, base.warmth),
    warmth_strength: num(r.warmth_strength, 0, 1.5, base.warmth_strength),
    reuse_existing: normBool(r.reuse_existing, base.reuse_existing),
    auto_hq_source: normBool(r.auto_hq_source, base.auto_hq_source),
    keep_out_files: num(r.keep_out_files, 5, 500, base.keep_out_files, true),
    keep_out_mb: num(r.keep_out_mb, 50, 5000, base.keep_out_mb, true),
    keep_cache_dirs: num(r.keep_cache_dirs, 2, 500, base.keep_cache_dirs, true),
    wait_ms: num(r.wait_ms, 60000, 3600000, base.wait_ms, true),
    auto_download: normBool(r.auto_download, base.auto_download),
    download_source: (() => { const v = str(r.download_source, base.download_source).toLowerCase(); return ["auto", "bili", "gd"].includes(v) ? v : "auto"; })(),
    cover_script: str(r.cover_script, base.cover_script),
    lyric_check_script: str(r.lyric_check_script, base.lyric_check_script),
    whisper_root: str(r.whisper_root, base.whisper_root),
    asr_site: str(r.asr_site, base.asr_site),
    ffmpeg: str(r.ffmpeg, base.ffmpeg),
    tmp_dir: str(r.tmp_dir, base.tmp_dir),
  };
}

export function normalizeDeviceValue(value: any): string {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "cpu" || v === "处理器") return "cpu";
  if (["gpu", "vulkan", "cuda", "显卡"].includes(v)) return "gpu";
  let m = /^(?:gpu|vulkan)\s*[:：]\s*(\d{1,2})$/.exec(v);
  if (m) return "gpu:" + m[1];
  return "";
}

export function normalizeOwn(raw: any): OwnConfig {
  const r = raw && typeof raw === "object" ? raw : {};
  const device = normalizeDeviceValue(r.gsv_device) || DEFAULTS.gsv_device;
  return {
    gsv_device: device,
    gsv_threads: num(r.gsv_threads, 1, 64, DEFAULTS.gsv_threads, true),
    panel_params: normalizePanelParams(r.panel_params, DEFAULTS.panel_params),
    cover: normalizeCover(r.cover, DEFAULTS.cover),
  };
}

export async function readOwn(ctx: any): Promise<OwnConfig> {
  let raw: any = {};
  try {
    raw = await ctx.config.read("config.json");
  } catch {
    raw = {};
  }
  return normalizeOwn(raw);
}

export async function writeOwn(ctx: any, cfg: OwnConfig): Promise<void> {
  await ctx.config.save("config.json", cfg);
}

export function ensureOwnData(): void {
  mkdirSync(OWN_DATA, { recursive: true });
}

function stamp(now = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

export function backupFile(file: string, prefix: string): string {
  try {
    if (!existsSync(file)) return "";
    const dir = join(OWN_DATA, "backups");
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, `${prefix}-${stamp()}.json`);
    writeFileSync(dest, readFileSync(file));
    return dest;
  } catch {
    return "";
  }
}

export function writeJsonAtomic(file: string, data: any): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

export function parentConfigExists(): boolean {
  return existsSync(PARENT_CONFIG_FILE);
}

export function readParentConfig(): any {
  if (!parentConfigExists()) throw new Error(`找不到嗓子配置：${PARENT_CONFIG_FILE}`);
  let data: any;
  try {
    data = JSON.parse(readFileSync(PARENT_CONFIG_FILE, "utf8"));
  } catch (error: any) {
    throw new Error(`嗓子配置读不出来（${PARENT_CONFIG_FILE}）：${error?.message ?? error}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("嗓子配置格式不对");
  return data;
}

export function saveParentConfig(data: any): { backup: string; file: string } {
  const backup = backupFile(PARENT_CONFIG_FILE, "voice-gsv-config.before-hub");
  writeJsonAtomic(PARENT_CONFIG_FILE, data);
  return { backup, file: PARENT_CONFIG_FILE };
}

/** 归属文件仅允许普通小文件。仅路径本来就不存在时返回 undefined，其余异常由调用者处理。 */
export function readIdentityFile(file: string): unknown {
  const dir = lstatSync(dirname(file), { throwIfNoEntry: false });
  if (!dir) return undefined;
  if (!dir.isDirectory()) throw new Error("归属记录目录无效");
  const before = lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!before) return undefined;
  if (!before.isFile() || before.nlink !== 1n || before.size > 262144n) throw new Error("归属记录文件无效");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) {
      throw new Error("归属记录已变化");
    }
    // 即使读取中途文件增长，也最多多读一个字节。
    const buf = Buffer.alloc(Number(stat.size) + 1);
    let used = 0;
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== buf.length - 1) throw new Error("归属记录长度已变化");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, used)));
  } finally {
    closeSync(fd);
  }
}

export function readDeviceState(): any {
  try {
    const data = readIdentityFile(DEVICE_STATE_FILE);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function writeDeviceState(device: string, pid = 0, extra: { started?: number; exe?: string; ticks?: string; bootId?: string } = {}): boolean {
  try {
    ensureOwnData();
    const label = normalizeDeviceValue(device).startsWith("gpu") ? "GPU" : "CPU";
    const arg = normalizeDeviceValue(device) === "cpu" ? "cpu"
      : normalizeDeviceValue(device).startsWith("gpu:") ? "vulkan:" + normalizeDeviceValue(device).split(":")[1] : "vulkan";
    writeJsonAtomic(DEVICE_STATE_FILE, {
      device: normalizeDeviceValue(device) || "cpu",
      label,
      arg,
      pid: Number(pid) || 0,
      started: Number.isSafeInteger(extra.started) && (extra.started ?? 0) > 0 ? extra.started : 0,
      ticks: extra.ticks,
      bootId: extra.bootId,
      exe: String(extra.exe || ""),
      at: Date.now(),
    });
    return true;
  } catch {
    return false;
  }
}

export function clearDeviceState(): void {
  try {
    unlinkSync(DEVICE_STATE_FILE);
  } catch {
    /* 本来就没有 */
  }
}

/** 把父插件 gsv.args 里的 --device / --threads 换成目标设备，其它参数原样保留。 */
export function applyDeviceArgs(args: any, device: string, threads: number): string[] {
  const dev = normalizeDeviceValue(device) || "cpu";
  const devArg = dev === "cpu" ? "cpu" : dev.startsWith("gpu:") ? "vulkan:" + dev.split(":")[1] : "vulkan";
  const list = Array.isArray(args) ? args.map((x) => String(x)) : [];
  const out: string[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const low = list[i].toLowerCase();
    if (low === "--device" || low === "--threads") {
      i += 1;
      continue;
    }
    if (low.startsWith("--device=") || low.startsWith("--threads=")) continue;
    out.push(list[i]);
  }
  out.push("--device", devArg);
  if (devArg === "cpu") out.push("--threads", String(Math.max(1, Math.min(64, Math.round(threads || 16)))));
  return out;
}

export function deviceLabel(value: any): string {
  const dev = normalizeDeviceValue(value);
  if (!dev) return "";
  return dev.startsWith("gpu") ? "GPU" : "CPU";
}

export function gsvEndpoint(parentCfg: any): { base: string; host: string; port: number } {
  const g = parentCfg?.gsv && typeof parentCfg.gsv === "object" ? parentCfg.gsv : {};
  const port = Number(g.port) || 9880;
  // 通配绑定用同族回环连接，IPv6 只在 URL 里加方括号。
  let host = String(g.host || "127.0.0.1").trim().replace(/^\[(.*)\]$/, "$1");
  if (host === "0.0.0.0" || host === "*") host = "127.0.0.1";
  if (isIPv6(host) && !host.includes("%")) {
    host = new URL("http://[" + host + "]").hostname.slice(1, -1);
    if (host === "::") host = "::1";
  }
  let base = `http://${isIPv6(host) ? "[" + host + "]" : host}:${port}`;
  const top = String(parentCfg?.url || "").trim();
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(top)) base = top;
  return { base, host, port };
}

export function allowDirs(parentCfg: any): string[] {
  const args = Array.isArray(parentCfg?.gsv?.args) ? parentCfg.gsv.args.map((x: any) => String(x)) : [];
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--allow-path" && args[i + 1]) dirs.push(args[i + 1]);
    else if (a.startsWith("--allow-path=")) dirs.push(a.slice("--allow-path=".length));
  }
  return dirs.filter(Boolean);
}
