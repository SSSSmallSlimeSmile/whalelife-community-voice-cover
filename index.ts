/*! WhaleLife 子插件「翻唱」（id: voice-gsv/hub，装在 plugins/voice-gsv/sub/hub/）。
 *
 * 把 AstrBot 的三合一插件 astrbot_plugin_voice_hub（v0.3.0）搬到 WhaleLife，作为「嗓子 · GSV」的子插件：
 *   1. 嗓子设置面板：参考音/参考文本/语种/语速/采样步数 + 合成参数 + 试听 + 参考音试听；
 *      写回嗓子（父插件）的 data/config.json（写前备份）并同步引擎默认参考音 /change_refer。
 *   2. 运行设备切换：CPU / GPU（Vulkan）→ 改写嗓子配置里 gsv.args 的 --device / --threads → 停旧引擎 →
 *      叫父插件拉起新引擎 → 等 /health ready → /change_refer。
 *   3. 翻唱（cover.ts）：cover_list_songs / cover_voices / cover_song / song_download。
 *      曲库没有这首歌（或只有纯音乐/伴奏）时：先搜哔哩哔哩（yt-dlp 提取音频）→ 再搜 GD 音乐台下载，
 *      统一存到下载目录、过滤纯音乐/伴奏/无人声（标题关键词 + Whisper 歌词检测），确认有人声后直接翻唱。
 *   4. 语音标记清洗与语音规则 2026-12-22 起迁回嗓子本体（voice-gsv 的 voice-clean.ts、/plugins/voice-gsv/api/clean、工具 voice_clean），
 *      这里不再保留。
 *
 * 路由统一挂在 /plugins/voice-gsv/hub/ 下（子插件路由前缀必须带完整 ID）。
 */
import type { Context } from "../../../../core/context.ts";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import {
  COVER_DEFAULTS, HERE, IS_WIN, OWN_DATA, PANEL_DEFAULTS, PARENT_CONFIG_FILE, normBool,
  allowDirs, ensureOwnData, gsvEndpoint, normalizeCover, normalizeDeviceValue, normalizePanelParams,
  readOwn, readParentConfig, saveParentConfig, writeJsonAtomic, writeOwn,
} from "./config.ts";
import type { OwnConfig } from "./config.ts";
import { CoverService, resolveCover } from "./cover.ts";
import { deviceInfo, engineSnapshot, getLastSwitch, isReady, spawnEngineDirect, switchDevice } from "./device.ts";
import type { EngineStart } from "./device.ts";
import { renderSettingsHtml } from "./ui.ts";
import { COVER_GUIDE, COVER_GUIDE_KEY } from "./guide.ts";

const BASE = "/plugins/voice-gsv/hub";
const VERSION = "0.3.23";
const LANGS = new Set(["auto", "zh", "en", "ja", "ko", "yue"]);

type Job = {
  id: string;
  mode: "cover";
  song: string;
  startedAt: number;
  finishedAt: number;
  status: "running" | "done" | "error" | "cancelled" | "interrupted";
  ok: boolean;
  message: string;
  voicePath: string;
  log: string[];
  /** 脚本日志里的阶段标签（prep / separate / convert / mix …），用来显示进度。 */
  stage: string;
  stageText: string;
  percent: number;
  updatedAt: number;
};

function msgOf(error: any): string {
  return String(error?.message ?? error);
}

/** 带 HTTP 状态码的业务错误。 */
function bad(message: string, status = 400): Error {
  const error: any = new Error(message);
  error.status = status;
  return error;
}

function replyJson(res: any, code: number, body: any): void {
  if (res.writableEnded) return;
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** 读 JSON 请求体（上限 2 MB，超了直接拒绝）。 */
function readJsonBody(req: any): Promise<any> {
  return new Promise((done) => {
    const declared = Number(req?.headers?.["content-length"] ?? 0);
    if (declared > 2 * 1024 * 1024) {
      done({});
      return;
    }
    let raw = "";
    let size = 0;
    let finished = false;
    const finish = (value: any) => {
      if (finished) return;
      finished = true;
      done(value);
    };
    req.on("data", (chunk: any) => {
      size += chunk?.length ?? 0;
      if (size > 2 * 1024 * 1024) {
        finish({});
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      try {
        const value = raw ? JSON.parse(raw) : {};
        finish(value && typeof value === "object" ? value : {});
      } catch {
        finish({});
      }
    });
    req.on("error", () => finish({}));
  });
}

function pickLang(value: any, fallback: string): string {
  const v = String(value ?? "").trim();
  return LANGS.has(v) ? v : fallback;
}

export function apply(ctx: Context): void {
  try {
    ensureOwnData();
  } catch {
    /* 数据目录建不了时后面各自会报错 */
  }

  // ── 翻唱服务 + 嗓子引擎钩子 ──────────────────────────────
  const toneService = (): any => {
    try {
      return (ctx as any).get?.("voice.tone", false) || null;
    } catch {
      return null;
    }
  };

  const engineHealthy = async (): Promise<boolean> => {
    try {
      const snap = await engineSnapshot(readParentConfig());
      return Boolean(snap.online);
    } catch {
      return false;
    }
  };

  /** 确保嗓子引擎在跑：先让父插件按需拉起；父插件没拉（例如闲置停用关了）就直接按配置 spawn。 */
  const ensureEngine = async (): Promise<EngineStart> => {
    const tone = toneService();
    if (tone && typeof tone.ensureEngine === "function") {
      try {
        const r = await tone.ensureEngine();
        if (r && r.ok) return { ok: true };
        const parent = readParentConfig();
        const snap = await engineSnapshot(parent);
        if (snap.online) return { ok: true };
        const sp = spawnEngineDirect(parent);
        return sp.ok ? sp : { ok: false, reason: sp.reason || r?.reason || "嗓子引擎没拉起来" };
      } catch (error: any) {
        // 父插件入口抛错时也走兜底
        try {
          const parent = readParentConfig();
          const snap = await engineSnapshot(parent);
          if (snap.online) return { ok: true };
          const sp = spawnEngineDirect(parent);
          return sp.ok ? sp : { ok: false, reason: sp.reason || msgOf(error) };
        } catch (error2: any) {
          return { ok: false, reason: msgOf(error2) };
        }
      }
    }
    try {
      const parent = readParentConfig();
      const snap = await engineSnapshot(parent);
      if (snap.online) return { ok: true };
      const sp = spawnEngineDirect(parent);
      return sp.ok ? sp : { ok: false, reason: sp.reason || "嗓子引擎没拉起来" };
    } catch (error: any) {
      return { ok: false, reason: msgOf(error) };
    }
  };

  let job: Job | null = null;
  let switching = false;
  // 批量队列：页面可以一次填多首歌，按顺序一首一首唱（一次只能跑一首）。
  // 每条记住状态和结果；唱完的进 coverDone（最近 HISTORY_MAX 条，落盘到 cover/job-history.json），失败/取消的可以重试。
  type QueueItem = {
    id: string;
    song: string;
    args: any;
    status: "waiting" | "running" | "done" | "error" | "cancelled";
    message: string;
    voicePath: string;
    addedAt: number;
    startedAt: number;
    finishedAt: number;
  };
  const coverQueue: QueueItem[] = [];
  const queueLimit = 30;
  let stopping = false;
  let coverDone: QueueItem[] = [];
  // 最近任务历史最多留这么多条（页面上「查看全部」看得到完整的这么多条）
  const HISTORY_MAX = 100;
  // 自动清理的上限：成品目录 out 留 40 个成品、不超过 600 MB；干声缓存 cache/dub 留 24 个目录
  const OUT_KEEP_FILES = 40;
  const OUT_KEEP_BYTES = 600 * 1024 * 1024;
  const CACHE_KEEP_DIRS = 24;
  const publicQueue = () => coverQueue.map((x) => ({ id: x.id, song: x.song, status: x.status, addedAt: x.addedAt }));
  const publicDone = () => coverDone.slice(0, HISTORY_MAX).map((x) => ({
    id: x.id, song: x.song, status: x.status, message: x.message, voicePath: x.voicePath, startedAt: x.startedAt, finishedAt: x.finishedAt,
  }));
  const newQueueId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const makeQueueItem = (song: string, args: any): QueueItem => ({
    id: newQueueId(), song, args, status: "waiting", message: "", voicePath: "", addedAt: Date.now(), startedAt: 0, finishedAt: 0,
  });
  const DONE_FILE = join(OWN_DATA, "cover", "job-history.json");
  const saveDone = () => {
    try {
      writeJsonAtomic(DONE_FILE, coverDone.slice(0, HISTORY_MAX).map((x) => ({
        id: x.id, song: x.song, args: x.args, status: x.status, message: x.message, voicePath: x.voicePath,
        addedAt: x.addedAt, startedAt: x.startedAt, finishedAt: x.finishedAt,
      })));
    } catch {
      /* 写盘失败不影响任务本身 */
    }
  };
  const pushDone = (item: QueueItem) => {
    coverDone.unshift({ ...item });
    if (coverDone.length > HISTORY_MAX) coverDone.length = HISTORY_MAX;
    saveDone();
    void pruneCoverData();
  };
  const recordJob = (current: Job, args: any) => {
    pushDone({
      id: current.id, song: current.song, args: args || {},
      status: current.status === "done" ? "done" : current.status === "cancelled" ? "cancelled" : "error",
      message: String(current.message || "").slice(0, 500), voicePath: current.voicePath,
      addedAt: current.startedAt, startedAt: current.startedAt, finishedAt: current.finishedAt || Date.now(),
    });
  };
  // ── 自动清理：成品 out 与干声缓存 cache 不无限涨 ──────────────
  //   out：最多 40 个成品、合计不超过 600 MB；超出时从最旧的删。最近 30 分钟动过的、
  //        最近任务历史里还挂着的（还能点播放）不删；崩溃残留的 *_work 目录超 1 天清掉。
  //   cache/dub：最多留 24 个干声目录，超了删最旧的；翻唱中或 30 分钟内的不动。
  // 任务结束时自动跑一次（pushDone），插件启动时也跑一次。
  let pruning: Promise<void> | null = null;
  async function pruneCoverData(manual = false): Promise<void> {
    if (pruning) {
      if (!manual) return;
      await pruning;
      return pruneCoverData(true);
    }
    pruning = pruneOnce();
    try { await pruning; } finally { pruning = null; spaceCache = null; }
  }
  async function pruneOnce(): Promise<void> {
    try {
      const own = await readOwn(ctx);
      // 上限以配置里的为准（曲库页可改），老配置没有这几项时用常量兜底
      const outKeepFiles = own.cover?.keep_out_files ?? OUT_KEEP_FILES;
      const outKeepBytes = (own.cover?.keep_out_mb ?? Math.round(OUT_KEEP_BYTES / 1048576)) * 1048576;
      const cacheKeepDirs = own.cover?.keep_cache_dirs ?? CACHE_KEEP_DIRS;
      const outDir = own.cover?.out_dir || join(OWN_DATA, "cover", "out");
      const dubDir = join(OWN_DATA, "cover", "cache", "dub");
      const now = Date.now();
      const keep = new Set<string>();
      const pathKey = (p: string) => IS_WIN ? resolve(p).toLowerCase() : resolve(p);
      for (const x of coverDone) if (x.voicePath) keep.add(pathKey(x.voicePath));
      if (job && job.voicePath) keep.add(pathKey(job.voicePath));
      const entries = await readdir(outDir, { withFileTypes: true }).catch(() => []);
      const files: { p: string; m: number; size: number }[] = [];
      for (const d of entries) {
        // 自定义输出目录可能与曲库共用，只清理本插件生成的文件。
        if (own.cover.out_dir && !/_hub-[a-f0-9]{16}(?:_work|(?:_send|\.wav\.norm)?\.(?:wav|mp3))$/i.test(d.name)) continue;
        const p = join(outDir, d.name);
        try {
          const st = await stat(p);
          if (d.isDirectory()) {
            if (job?.status !== "running" && /_work$/.test(d.name) && now - st.mtimeMs > 24 * 3600 * 1000) await rm(p, { recursive: true, force: true });
            continue;
          }
          if (d.isFile() && /\.(wav|mp3)$/i.test(d.name)) files.push({ p, m: st.mtimeMs, size: st.size });
        } catch { /* 刚好被删了就跳过 */ }
      }
      const pinned = (f: typeof files[number]) => keep.has(pathKey(f.p)) || now - f.m < 30 * 60 * 1000;
      files.sort((a, b) => Number(pinned(b)) - Number(pinned(a)) || b.m - a.m);
      let kept = 0, bytes = 0;
      for (const f of files) {
        if (!pinned(f) && (kept >= outKeepFiles || bytes + f.size > outKeepBytes)) {
          try { await rm(f.p, { force: true }); continue; } catch { /* 被占用的文件仍计入空间 */ }
        }
        kept++;
        bytes += f.size;
      }
      const subs = await readdir(dubDir, { withFileTypes: true }).catch(() => []);
      const dirs: { p: string; m: number }[] = [];
      for (const d of subs) {
        if (!d.isDirectory()) continue;
        const p = join(dubDir, d.name);
        try { dirs.push({ p, m: (await stat(p)).mtimeMs }); } catch { /* ignore */ }
      }
      dirs.sort((a, b) => b.m - a.m);
      let keptDirs = 0;
      for (const d of dirs) {
        if (job?.status === "running") break;
        if (keptDirs < cacheKeepDirs || now - d.m < 30 * 60 * 1000) { keptDirs++; continue; }
        await rm(d.p, { recursive: true, force: true }).catch(() => undefined);
      }
    } catch {
      /* 清理失败不影响任务 */
    }
  }
  // 成品 / 缓存的占用（页面显示用；5 秒内读一次就复用）
  let spaceCache: { at: number; v: any } | null = null;
  async function coverSpace(own: any): Promise<any> {
    if (spaceCache && Date.now() - spaceCache.at < 5000) return spaceCache.v;
    const sp: any = {
      out_files: 0, out_mb: 0, cache_dirs: 0, cache_mb: 0,
      keep_out_files: own?.cover?.keep_out_files ?? OUT_KEEP_FILES,
      keep_out_mb: own?.cover?.keep_out_mb ?? Math.round(OUT_KEEP_BYTES / 1048576),
      keep_cache_dirs: own?.cover?.keep_cache_dirs ?? CACHE_KEEP_DIRS,
      history_max: HISTORY_MAX,
    };
    try {
      const outDir = own?.cover?.out_dir || join(OWN_DATA, "cover", "out");
      let ob = 0;
      for (const d of await readdir(outDir, { withFileTypes: true }).catch(() => [])) {
        if (!d.isFile()) continue;
        try { ob += (await stat(join(outDir, d.name))).size; sp.out_files++; } catch { /* ignore */ }
      }
      sp.out_mb = Math.round(ob / 1048576 * 10) / 10;
      const dubDir = join(OWN_DATA, "cover", "cache", "dub");
      let cb = 0;
      for (const d of await readdir(dubDir, { withFileTypes: true }).catch(() => [])) {
        if (!d.isDirectory()) continue;
        sp.cache_dirs++;
        try {
          for (const f of await readdir(join(dubDir, d.name), { withFileTypes: true })) {
            if (f.isFile()) cb += (await stat(join(dubDir, d.name, f.name))).size;
          }
        } catch { /* ignore */ }
      }
      sp.cache_mb = Math.round(cb / 1048576 * 10) / 10;
    } catch { /* ignore */ }
    spaceCache = { at: Date.now(), v: sp };
    return sp;
  }
  try {
    if (existsSync(DONE_FILE)) {
      const arr = JSON.parse(readFileSync(DONE_FILE, "utf8"));
      if (Array.isArray(arr)) {
        coverDone = arr.filter((x: any) => x && typeof x.id === "string" && x.id && typeof x.song === "string" && x.song.trim()).slice(0, HISTORY_MAX).map((x: any) => ({
          id: String(x.id || ""), song: String(x.song || ""),
          args: x.args && typeof x.args === "object" ? x.args : { song: String(x.song || "") },
          status: (x.status === "done" || x.status === "cancelled" || x.status === "error" ? x.status : "error") as QueueItem["status"],
          message: String(x.message || "").slice(0, 500), voicePath: String(x.voicePath || ""),
          addedAt: Number(x.addedAt) || 0, startedAt: Number(x.startedAt) || 0, finishedAt: Number(x.finishedAt) || 0,
        }));
      }
    }
  } catch {
    coverDone = [];
  }
  void pruneCoverData();

  // 任务进度 / 取消 / 中断恢复：翻唱任务（页面和工具两条路）都记在 job 里，并落盘到 cover/job.json，
  // 脚本 stdout 的「[阶段] 消息」用来更新当前阶段和百分比；插件重载后捡回来的 running 任务标成 interrupted。
  const JOB_FILE = join(OWN_DATA, "cover", "job.json");
  const STAGE_TEXT: Record<string, string> = {
    check: "检查人声歌词", cache: "命中缓存", vram: "腾显存", prep: "准备音频", separate: "分离人声与伴奏",
    convert: "换音色", mix: "混音", done: "完成", error: "出错",
  };
  const STAGE_PCT: Record<string, number> = { check: 4, prep: 5, separate: 18, convert: 45, mix: 82, done: 100 };
  const detectStage = (line: string): string => {
    let hit = "";
    for (const m of line.matchAll(/\[([a-z_]+)\]\s+/g)) if (STAGE_TEXT[m[1]]) hit = m[1];
    return hit;
  };

  let jobPersistTimer: NodeJS.Timeout | null = null;
  const saveJobNow = () => {
    try {
      if (job) writeJsonAtomic(JOB_FILE, job);
    } catch {
      /* 写盘失败不影响任务本身 */
    }
  };
  const saveJobSoon = () => {
    if (jobPersistTimer) return;
    jobPersistTimer = setTimeout(() => {
      jobPersistTimer = null;
      saveJobNow();
    }, 1000);
    jobPersistTimer.unref?.();
  };

  try {
    if (existsSync(JOB_FILE)) {
      const saved: any = JSON.parse(readFileSync(JOB_FILE, "utf8"));
      if (saved && typeof saved === "object" && typeof saved.id === "string") {
        const st = String(saved.status || "");
        job = {
          id: saved.id,
          mode: "cover",
          song: String(saved.song || ""),
          startedAt: Number(saved.startedAt) || 0,
          finishedAt: Number(saved.finishedAt) || 0,
          status: st === "running" ? "interrupted"
            : (st === "done" || st === "error" || st === "cancelled" || st === "interrupted" ? st : "error"),
          ok: Boolean(saved.ok),
          message: String(saved.message || ""),
          voicePath: String(saved.voicePath || ""),
          log: Array.isArray(saved.log) ? saved.log.slice(-20).map((x: any) => String(x).slice(0, 300)) : [],
          stage: String(saved.stage || ""),
          stageText: String(saved.stageText || ""),
          percent: Math.max(0, Math.min(100, Number(saved.percent) || 0)),
          updatedAt: Number(saved.updatedAt) || Number(saved.startedAt) || 0,
        };
        if (st === "running") {
          job.finishedAt = job.updatedAt || job.startedAt;
          job.message = "上次翻唱在插件重载或崩溃时中断，没跑完（子进程已经不在）。要的话重新发起一次。";
          saveJobNow();
        }
      }
    }
  } catch {
    job = null;
  }

  const makeJob = (song: string, id = newQueueId()): Job => {
    const current: Job = {
      id,
      mode: "cover",
      song,
      startedAt: Date.now(),
      finishedAt: 0,
      status: "running",
      ok: false,
      message: "",
      voicePath: "",
      log: [],
      stage: "start",
      stageText: "启动脚本（加载模型）",
      percent: 2,
      updatedAt: Date.now(),
    };
    job = current;
    saveJobNow();
    return current;
  };

  const finishJob = (current: Job, out: string) => {
    current.message = out;
    if (current.voicePath) {
      current.ok = true;
      current.status = "done";
      current.percent = 100;
    } else if (out === `翻唱《${current.song}》已取消，没有成品。`) {
      current.status = "cancelled";
    } else {
      current.status = "error";
    }
    current.finishedAt = Date.now();
    current.updatedAt = current.finishedAt;
    saveJobNow();
  };

  let pumping = false;
  const pumpQueue = () => {
    if (stopping || ctx.signal?.aborted || pumping || !coverQueue.length) return;
    if (job && job.status === "running") return;
    if (cover.busy) return;
    const next = coverQueue.shift()!;
    pumping = true;
    const current = makeJob(next.song, next.id);
    next.startedAt = current.startedAt;
    void (async () => {
      try {
        const out = await cover.coverSong(next.args);
        finishJob(current, out);
      } catch (error: any) {
        finishJob(current, `错误：${msgOf(error)}`);
      } finally {
        pumping = false;
        next.status = current.status === "done" ? "done" : current.status === "cancelled" ? "cancelled" : "error";
        next.message = String(current.message || "").slice(0, 500);
        next.voicePath = current.voicePath;
        next.finishedAt = current.finishedAt || Date.now();
        pushDone(next);
        pumpQueue();
      }
    })();
  };

  // ── 翻唱回执（「收到，翻唱《歌名》。」）与翻唱使用设定自动载入 ─────────
  /** 清理歌名：去掉书名号/引号/换行，回执里只留一行短文本。 */
  const ackSongTitle = (song: string): string =>
    String(song ?? "").replace(/[《》「」『』【】"'“”‘’\r\n\t]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);

  /**
   * 发起翻唱前先替模型在当前渠道回一句「收到，翻唱《歌名》。」，然后才开始唱。
   * QQ 群走 qq.sendGroupText，QQ 私聊走 qq.sendText（带 acknowledgement，不动会话绑定）；网页等其他渠道不回。
   * 尽力而为：发不出去只记日志，不挡翻唱。
   */
  const sendCoverAck = async (session: any, song: string): Promise<void> => {
    try {
      const title = ackSongTitle(song);
      if (!title) return;
      const peer = String(session?.peer ?? "").trim();
      if (!peer.startsWith("group:") && !peer.startsWith("direct:")) return;
      let qq: any = null;
      try {
        qq = (ctx as any).get?.("qq", false);
      } catch {
        qq = null;
      }
      if (!qq) return;
      const text = `收到，翻唱《${title}》。`;
      const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000);
      const outcome = (receipt: any) => (receipt?.confirmed || receipt?.status === "sent" ? "已确认" : "未确认：" + (receipt?.status || "unknown"));
      if (peer.startsWith("group:")) {
        const groupId = peer.slice("group:".length);
        if (!/^\d{5,20}$/.test(groupId) || typeof qq.sendGroupText !== "function") return;
        const receipt = await qq.sendGroupText({ groupId, text, actionId: `voice-hub-ack-${nonce}` }, { signal });
        ctx.logger?.info?.(`[voice-hub] 翻唱回执已发群 ${groupId}：${text}（${outcome(receipt)}）`);
        return;
      }
      const userId = peer.slice("direct:".length);
      if (!/^\d{5,20}$/.test(userId) || typeof qq.sendText !== "function") return;
      const receipt = await qq.sendText(
        { userId, text, messageId: `ack:voice-hub-${nonce}` },
        { ...(session?.id ? { sessionId: String(session.id) } : {}), signal, acknowledgement: true }
      );
      ctx.logger?.info?.(`[voice-hub] 翻唱回执已发私聊 ${userId}：${text}（${outcome(receipt)}）`);
    } catch (error: any) {
      ctx.logger?.warn?.(`[voice-hub] 翻唱回执发送失败（不影响翻唱）：${msgOf(error)}`);
    }
  };

  /** 把翻唱使用设定写进当前会话背景：换模型/换人格也自动带着这些约定。尽力而为，失败不挡工具。 */
  const rememberCoverGuide = (session: any): void => {
    try {
      if (!session || session.transientContext === true || session.contextScope) return;
      const sessionId = typeof session.id === "string" ? session.id.trim() : "";
      const persona = typeof session.personaId === "string" ? session.personaId.trim() : "";
      const sessions = (ctx as any).sessions;
      if (!sessionId || !persona || typeof sessions?.appendContext !== "function") return;
      void Promise.resolve(
        sessions.appendContext({ sessionId, persona, key: COVER_GUIDE_KEY, parts: [COVER_GUIDE], author: "plugin" })
      ).catch(() => {
        /* 会话背景写不进去（临时会话等）不影响这次调用 */
      });
    } catch {
      /* ignore */
    }
  };

  /** 工具结果统一附上翻唱使用设定（结果里已经带过就不重复贴）。 */
  const withCoverGuide = (text: string): string => {
    const body = String(text ?? "");
    if (!body || body.includes(COVER_GUIDE)) return body;
    return body + "\n\n" + COVER_GUIDE;
  };

  /** 工具路径（cover_song）也记一条任务，这样页面能看进度、能点中止。 */
  const runToolJob = async (args: any, session?: any): Promise<string> => {
    if (cover.busy || (job && job.status === "running")) return "正在唱上一首，等它唱完再来（一次只能翻唱一首）。";
    const song = String(args?.song ?? "").trim();
    if (!song) return "要唱哪首歌？请告诉歌名（可以先调 cover_list_songs 看看曲库里有什么）。";
    rememberCoverGuide(session);
    await sendCoverAck(session, song);
    const current = makeJob(song);
    args = { ...args, song };
    try {
      const out = await cover.coverSong(args, session?.signal);
      finishJob(current, out);
      recordJob(current, args);
      pumpQueue();
      return out;
    } catch (error: any) {
      finishJob(current, `错误：${msgOf(error)}`);
      recordJob(current, args);
      pumpQueue();
      throw error;
    }
  };

  const pushJobLog = (line: string) => {
    if (!job || job.status !== "running") return;
    const text = String(line).slice(0, 300);
    job.log.push(text);
    if (job.log.length > 60) job.log.splice(0, job.log.length - 60);
    const st = detectStage(text);
    if (st) {
      job.stage = st;
      job.stageText = STAGE_TEXT[st];
      const pct = STAGE_PCT[st] ?? 0;
      if (pct > job.percent) job.percent = pct;
    }
    job.updatedAt = Date.now();
    saveJobSoon();
  };

  const cover = new CoverService(ctx as any, {
    onDownloadEnd: pumpQueue,
    onOutput: (path) => { if (job?.status === "running") job.voicePath = path; },
    log: (message: string) => {
      ctx.logger?.info?.(message);
      pushJobLog(message);
    },
    // 翻唱收尾时如果嗓子引擎离线（闲置自动停 / 翻唱前让出显存停掉），把它唤醒；队列里还有下一首就先不拉，等最后一首唱完再唤醒。
    wakeEngine: async () => {
      try {
        if (stopping || ctx.signal?.aborted) return { ok: true, already: true };
        if (coverQueue.length || (cover as any)?.busy) return { ok: true, already: true };
        if (await engineHealthy()) return { ok: true, already: true };
        ctx.logger?.info?.("[voice-hub] 翻唱结束，嗓子引擎离线，正在唤醒…");
        const r = await ensureEngine();
        return r.ok ? { ok: true } : { ok: false, reason: r.reason || "嗓子引擎没拉起来" };
      } catch (error: any) {
        return { ok: false, reason: msgOf(error) };
      }
    },
  });


  const publicJob = () => {
    if (!job) return null;
    return { ...job, log: job.log.slice(-10) };
  };

  // ── 状态汇总 ──────────────────────────────────────────────
  type RefRow = { path: string; name: string; size: number; mtime: number };

  const scanRefs = (roots: string[], max = 300): RefRow[] => {
    const out: RefRow[] = [];
    const seen = new Set<string>();
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || out.length >= max * 3) return;
      let ents: any[] = [];
      try {
        ents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        const p = join(dir, String(ent.name));
        if (ent.isDirectory()) {
          walk(p, depth + 1);
        } else if (/\.wav$/i.test(String(ent.name))) {
          const key = p.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          try {
            const st = statSync(p);
            out.push({ path: p, name: String(ent.name), size: st.size, mtime: Math.floor(st.mtimeMs / 1000) });
          } catch {
            /* 读不到就跳过 */
          }
        }
      }
    };
    for (const root of roots) if (root) walk(root, 0);
    out.sort((a, b) => b.mtime - a.mtime);
    return out.slice(0, max);
  };

  const buildState = async (): Promise<any> => {
    const own = await readOwn(ctx);
    let parent: any = null;
    let parentError = "";
    try {
      parent = readParentConfig();
    } catch (error: any) {
      parent = null;
      parentError = msgOf(error);
    }
    const pc = parent || {};
    const snap = parent
      ? await engineSnapshot(pc)
      : { url: "", host: "", port: 0, online: false, health: null, sidecarPort: 0, sidecarOnline: false };
    const dev = deviceInfo(own, pc, Boolean(snap.online));
    let refsDir = "";
    try {
      refsDir = resolveCover(own, pc).refsDir;
    } catch {
      refsDir = "";
    }
    const refs = scanRefs([...allowDirs(pc), refsDir]);
    const voices = (Array.isArray(pc.voices) ? pc.voices : [])
      .filter((v: any) => v && typeof v === "object")
      .map((v: any) => ({
        name: String(v.name || ""),
        tone: String(v.tone || ""),
        ref_audio: String(v.ref_audio || ""),
        prompt_text: String(v.prompt_text || ""),
        prompt_lang: String(v.prompt_lang || "zh"),
      }));
    const panel = {
      ref_audio: String(pc.ref_audio || ""),
      prompt_text: String(pc.prompt_text || ""),
      prompt_lang: String(pc.prompt_lang || "zh"),
      text_lang: String(pc.text_lang || "zh"),
      speed: Number.isFinite(Number(pc.speed)) && Number(pc.speed) > 0 ? Number(pc.speed) : 1.1,
      sample_steps: Number.isFinite(Number(pc.sample_steps)) && Number(pc.sample_steps) > 0 ? Math.round(Number(pc.sample_steps)) : 16,
      voice_name: String(pc.voice_name || ""),
      fragment_interval: typeof pc.fragment_interval === "number" && Number.isFinite(pc.fragment_interval) ? Number(pc.fragment_interval) : null,
    };
    const marked = voices.map((v: any) => ({
      ...v,
      active: v.name === panel.voice_name || (!!panel.ref_audio && v.ref_audio === panel.ref_audio && v.prompt_text === panel.prompt_text),
    }));
    let coverInfo: any = null;
    let coverError = "";
    try {
      coverInfo = await cover.panelInfo();
    } catch (error: any) {
      coverError = msgOf(error);
    }
    return {
      version: VERSION,
      api: BASE,
      engine: {
        url: snap.url,
        host: snap.host,
        port: snap.port,
        online: Boolean(snap.online),
        ready: isReady(snap.health),
        health: snap.health,
        sidecar_online: Boolean(snap.sidecarOnline) || (snap.health as any)?.sidecar === true,
        sidecar_port: snap.sidecarPort,
        tone_service: Boolean(toneService()),
      },
      device: { ...dev, last_switch: getLastSwitch() },
      panel,
      params: own.panel_params,
      voices: marked,
      refs,
      refs_dir: refsDir,
      cover: { ...(coverInfo || {}), error: coverError || (coverInfo ? "" : "翻唱状态不可用") },
      job: publicJob(),
      queue: publicQueue(),
      done: publicDone(),
      space: await coverSpace(own),
      switching,
      parent_config: { exists: Boolean(parent), path: PARENT_CONFIG_FILE, error: parentError },
      paths: { own_data: OWN_DATA, parent_config: PARENT_CONFIG_FILE, scripts: join(HERE, "scripts"), views: join(HERE, "views") },
      defaults: { panel: PANEL_DEFAULTS, cover: COVER_DEFAULTS },
    };
  };

  // ── 页面 ──────────────────────────────────────────────────
  const pageHandler = async (_req: any, res: any) => {
    let state: any = null;
    let error = "";
    try {
      state = await buildState();
    } catch (e: any) {
      error = `状态读取失败：${msgOf(e)}`;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderSettingsHtml(state || { version: VERSION, api: BASE }, error));
  };
  ctx.web.page(`${BASE}/settings`, pageHandler, { title: "翻唱", navigation: true });
  ctx.web.page(`${BASE}/`, pageHandler);

  // ── API ──────────────────────────────────────────────────
  ctx.web.api(`${BASE}/api/state`, async (_req: any, res: any) => {
    try {
      return replyJson(res, 200, { ok: true, data: await buildState() });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: `读取状态失败：${msgOf(error)}` });
    }
  });

  // 保存合成参数（只存本子插件）；参考音、语速、步数、句间停顿都归嗓子，在嗓子页面里改。
  ctx.web.api(`${BASE}/api/save`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const own: OwnConfig = await readOwn(ctx);
      const paramsIn = body?.params && typeof body.params === "object" ? body.params : {};
      if (body?.params && typeof body.params !== "object") throw bad("params 格式不对");
      own.panel_params = normalizePanelParams({ ...own.panel_params, ...paramsIn }, own.panel_params);
      await writeOwn(ctx, own);
      ctx.logger?.info?.(`[voice-hub] 合成参数保存：${Object.keys(paramsIn).join(",") || "-"}`);
      return replyJson(res, 200, { ok: true, data: { state: await buildState() } });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 400, { ok: false, error: msgOf(error) });
    }
  });

  // 合成试听：直接打本地引擎 /tts。传 voice 就用那条音色（名或 名@情绪）的参考音/文本/语速/步数；不传就跟随嗓子的当前音色。其余合成参数取本子插件。
  ctx.web.api(`${BASE}/api/test`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const text = String(body?.text ?? "").trim().slice(0, 300);
      if (!text) throw bad("试听文本不能为空");
      if (cover.busy) throw bad("翻唱正在占用嗓子，等它结束再试听", 409);
      const own = await readOwn(ctx);
      const parent = readParentConfig();
      const voiceParam = String(body?.voice ?? "").trim();
      let refAudio = String(parent.ref_audio || "").trim();
      let promptText = String(parent.prompt_text || "").trim();
      let promptLang = pickLang(parent.prompt_lang, "zh");
      let speed = Number(parent.speed) || 1.1;
      let steps = Math.round(Number(parent.sample_steps)) || 16;
      let usedVoice = String(parent.voice_name || "当前音色");
      if (voiceParam) {
        const vs = Array.isArray(parent.voices) ? parent.voices : [];
        const label = (v: any) => `${String(v?.name || "")}${v?.tone ? "@" + String(v.tone) : ""}`;
        let pick = vs.find((v: any) => v && label(v) === voiceParam);
        if (!pick) pick = vs.find((v: any) => v && !v.tone && String(v.name || "") === voiceParam);
        if (!pick) throw bad(`嗓子里没有这个音色：${voiceParam}`);
        usedVoice = label(pick);
        refAudio = String(pick.ref_audio || "").trim();
        promptText = String(pick.prompt_text || "").trim();
        promptLang = pickLang(pick.prompt_lang, "zh");
        const vp = pick.params && typeof pick.params === "object" ? pick.params : {};
        if (Number.isFinite(Number(vp.speed)) && Number(vp.speed) > 0) speed = Number(vp.speed);
        if (Number.isFinite(Number(vp.sample_steps)) && Number(vp.sample_steps) > 0) steps = Math.round(Number(vp.sample_steps));
      }
      if (!refAudio) throw bad("嗓子配置里没填参考音频");
      if (!promptText) throw bad("嗓子配置里没填参考文本");
      const ep = gsvEndpoint(parent);
      const ensured = await ensureEngine();
      if (!ensured.ok) throw bad(`嗓子引擎起不来：${ensured.reason || "未知原因"}`, 503);
      const p = own.panel_params;
      const payload: Record<string, unknown> = {
        text,
        text_lang: pickLang(parent.text_lang, "zh"),
        text_split_method: p.text_split_method,
        media_type: "wav",
        stream: false,
        speed_factor: speed,
        sample_steps: steps,
        seed: p.seed,
        ref_audio_path: refAudio,
        prompt_text: promptText,
        prompt_lang: promptLang,
        temperature: p.temperature,
        top_k: p.top_k,
        top_p: p.top_p,
        cfg_rate: p.cfg_rate,
        repetition_penalty: p.repetition_penalty,
      };
      if (typeof parent.fragment_interval === "number" && Number.isFinite(parent.fragment_interval)) {
        payload.fragment_interval = Number(parent.fragment_interval);
      }
      const started = Date.now();
      let r: Response;
      try {
        r = await fetch(`${ep.base}/tts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(180_000),
        });
      } catch (error: any) {
        throw bad(`连不上嗓子引擎（${ep.base}）：${msgOf(error)}`, 502);
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (!r.ok) {
        return replyJson(res, 502, { ok: false, error: `引擎返回 HTTP ${r.status}：${buf.toString("utf8").slice(0, 300)}` });
      }
      if (buf.length < 500) {
        return replyJson(res, 502, { ok: false, error: `引擎返回的音频太小（${buf.length} 字节），可能没合成出来` });
      }
      return replyJson(res, 200, {
        ok: true,
        data: { audio: "data:audio/wav;base64," + buf.toString("base64"), bytes: buf.length, ms: Date.now() - started, voice: usedVoice, ref_audio: refAudio },
      });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: `试听失败：${msgOf(error)}` });
    }
  });

  // 试听参考音：<audio src> 走 GET，单独挂 page（不传 entry 就不进导航）。只允许 refs 目录内的 wav。
  ctx.web.page(`${BASE}/api/ref-audio`, async (req: any, res: any) => {
    try {
      const url = new URL(req.url || "/", "http://local");
      const raw = String(url.searchParams.get("path") || "").trim();
      if (!raw) return replyJson(res, 400, { ok: false, error: "缺少参考音频路径" });
      const own = await readOwn(ctx);
      let parent: any = {};
      try {
        parent = readParentConfig();
      } catch {
        parent = {};
      }
      const roots: string[] = [];
      for (const d of [...allowDirs(parent), resolveCover(own, parent).refsDir]) {
        if (!d) continue;
        try {
          roots.push(realpathSync(d));
        } catch {
          continue;
        }
      }
      let target: string;
      try {
        target = realpathSync(raw);
      } catch {
        return replyJson(res, 404, { ok: false, error: `文件不存在：${raw}` });
      }
      const low = IS_WIN ? target.toLowerCase() : target;
      const inside = roots.some((root) => {
        if (IS_WIN) root = root.toLowerCase();
        const pre = root.endsWith(sep) ? root : root + sep;
        return low === root || low.startsWith(pre);
      });
      if (!inside || !/\.wav$/i.test(target)) {
        return replyJson(res, 403, { ok: false, error: "只能试听 refs 目录（--allow-path）里的 WAV 参考音" });
      }
      const st = statSync(target);
      if (!st.isFile()) return replyJson(res, 404, { ok: false, error: "参考音不是文件" });
      if (st.size > 25 * 1024 * 1024) return replyJson(res, 413, { ok: false, error: "参考音太大（超过 25 MB），不在页面里试听" });
      const data = await readFile(target);
      res.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": String(data.length),
        "Cache-Control": "no-store",
        "Accept-Ranges": "none",
      });
      res.end(data);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: `参考音试听失败：${msgOf(error)}` });
    }
  });

  // 切换运行设备（CPU / GPU）：写配置 → 停旧引擎 → 拉起新引擎 → 等 ready → /change_refer。
  ctx.web.api(`${BASE}/api/device`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const target = normalizeDeviceValue(body?.device);
      if (!target) throw bad("device 只能是 cpu 或 gpu（或 gpu:0 这样指定 Vulkan 设备号）");
      if (switching) throw bad("正在切换设备，请稍候", 409);
      if (cover.busy) throw bad("翻唱正在占用嗓子，等它结束再切换设备", 409);
      switching = true;
      try {
        const r: any = await switchDevice(target, ctx, {
          ensureEngine,
          log: (message: string) => ctx.logger?.info?.(message),
        });
        // 不把父配置（可能含云 key）透给前端
        const { state: _drop, ...rest } = r;
        const state = await buildState();
        if (r.ok) return replyJson(res, 200, { ok: true, ...rest, data: state });
        return replyJson(res, 502, { ok: false, error: r.error || "切换设备失败", message: r.message || r.error || "切换设备失败", data: state });
      } finally {
        switching = false;
      }
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  // ── 曲库 API ─────────────────────────────────────────────
  const splitSongDirs = (own: OwnConfig): string[] =>
    String(own.cover.song_dirs || "").split(/[;；\r\n]+/).map((x) => x.trim()).filter(Boolean);
  const normDirs = (list: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of list) {
      const p = String(raw ?? "").trim().replace(/^"|"$/g, "").replace(/^'|'$/g, "");
      if (!p) continue;
      let abs = p;
      try { abs = resolve(p); } catch { continue; }
      const k = abs.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(abs);
      if (out.length >= 20) break;
    }
    return out;
  };

  // 曲库文件夹：body { dirs: [...] } 整份替换，或 { add: 路径 } 加一个，或 { remove: 路径 } 删一个
  ctx.web.api(`${BASE}/api/library/dirs`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const own: OwnConfig = await readOwn(ctx);
      let dirs = splitSongDirs(own);
      if (Array.isArray(body?.dirs)) {
        dirs = normDirs(body.dirs.map(String));
      } else if (typeof body?.add === "string" && body.add.trim()) {
        const p = body.add.trim().replace(/^"|"$/g, "");
        if (!(await stat(p).catch(() => null))?.isDirectory()) throw bad(`这个文件夹不存在：${p}`);
        dirs = normDirs([...dirs, p]);
      } else if (typeof body?.remove === "string" && body.remove.trim()) {
        const rm = resolve(body.remove.trim()).toLowerCase();
        dirs = normDirs(dirs.filter((d) => resolve(d).toLowerCase() !== rm));
      } else {
        throw bad("要给 dirs（整份列表）、add（加一个文件夹）或 remove（删一个文件夹）");
      }
      own.cover = normalizeCover({ ...own.cover, song_dirs: dirs.join(";") }, own.cover);
      await writeOwn(ctx, own);
      ctx.logger?.info?.(`[voice-hub] 曲库文件夹保存：${dirs.length} 个`);
      return replyJson(res, 200, { ok: true, data: { dirs, state: await buildState() } });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 400, { ok: false, error: msgOf(error) });
    }
  });

  // 在线找歌与文件夹设置：body { download_source, auto_download, download_dir, out_dir, ... }
  ctx.web.api(`${BASE}/api/library/settings`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const own: OwnConfig = await readOwn(ctx);
      const patch: any = {};
      if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("曲库设置格式不对");
      if (body && "download_source" in body) {
        const v = String(body.download_source || "").toLowerCase();
        if (!["auto", "bili", "gd"].includes(v)) throw bad("在线来源只能是 auto / bili / gd");
        patch.download_source = v;
      }
      if ("auto_download" in body) patch.auto_download = normBool(body.auto_download, own.cover.auto_download);
      if (body && "download_dir" in body) patch.download_dir = String(body.download_dir || "").trim();
      if (body && "out_dir" in body) patch.out_dir = String(body.out_dir || "").trim();
      if ("auto_hq_source" in body) patch.auto_hq_source = normBool(body.auto_hq_source, own.cover.auto_hq_source);
      // 自动清理的上限（曲库页「自动清理」）：成品最多几个、合计多少 MB、干声缓存最多几个
      const numField = (key: string, lo: number, hi: number, label: string) => {
        if (!body || !(key in body)) return undefined;
        const n = typeof body[key] === "string" || typeof body[key] === "number" ? Number(body[key]) : NaN;
        if (!Number.isFinite(n)) throw bad(label + "要是数字");
        if (n < lo || n > hi) throw bad(label + "要在 " + lo + "~" + hi + " 之间");
        return Math.round(n);
      };
      const kof = numField("keep_out_files", 5, 500, "成品最多留几个");
      const kom = numField("keep_out_mb", 50, 5000, "成品合计上限（MB）");
      const kcd = numField("keep_cache_dirs", 2, 500, "干声缓存最多留几个");
      if (kof !== undefined) patch.keep_out_files = kof;
      if (kom !== undefined) patch.keep_out_mb = kom;
      if (kcd !== undefined) patch.keep_cache_dirs = kcd;
      if (!Object.keys(patch).length && body?.prune !== true) throw bad("没有要保存的项（download_source / auto_download / auto_hq_source / download_dir / out_dir / keep_out_files / keep_out_mb / keep_cache_dirs，或 prune）");
      if (Object.keys(patch).length) {
        own.cover = normalizeCover({ ...own.cover, ...patch }, own.cover);
        await writeOwn(ctx, own);
        ctx.logger?.info?.(`[voice-hub] 曲库在线设置保存：${Object.keys(patch).join(",")}`);
      }
      spaceCache = null;
      if (body.prune === true) await pruneCoverData(true);
      return replyJson(res, 200, { ok: true, data: { state: await buildState() } });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 400, { ok: false, error: msgOf(error) });
    }
  });

  // 曲库检索：body { query, online?, force_online? } —— 先搜本地，本地没命中（或 force_online）时列出网上候选
  ctx.web.api(`${BASE}/api/library/search`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const query = String(body?.query ?? "").trim();
      if (!query) throw bad("要搜哪首歌？请填歌名");
      const online = body?.online !== false;
      const forceOnline = body?.force_online === true;
      const data = await cover.librarySearch(query, online, forceOnline);
      return replyJson(res, 200, { ok: true, data });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  // 下载曲库检索里选中的候选：body { candidate, query }
  ctx.web.api(`${BASE}/api/library/fetch`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const cand = body?.candidate;
      if (!cand || typeof cand !== "object") throw bad("要下载哪个候选？请传 candidate");
      const text = await cover.libraryFetch(cand, String(body?.query ?? "").trim());
      return replyJson(res, 200, { ok: true, text });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  // ── 翻唱面板 API ──────────────────────────────────────────
  ctx.web.api(`${BASE}/api/cover/list`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const text = await cover.listSongs(body);
      return replyJson(res, 200, { ok: true, text });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: msgOf(error) });
    }
  });

  ctx.web.api(`${BASE}/api/cover/voices`, async (_req: any, res: any) => {
    try {
      const text = await cover.voicesText();
      return replyJson(res, 200, { ok: true, text });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: msgOf(error) });
    }
  });

  ctx.web.api(`${BASE}/api/cover/download`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      if (!String(body?.song ?? "").trim()) throw bad("要下载哪首歌？请填歌名");
      if (cover.busy) throw bad("有翻唱/下载任务正在进行，等它结束再来", 409);
      const text = await cover.download(body);
      return replyJson(res, 200, { ok: true, text });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  // 开始翻唱：后台跑（不跟随 HTTP 请求的生命周期），前端轮询 /api/cover/job。
  ctx.web.api(`${BASE}/api/cover/sing`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const single = String(body?.song ?? "").trim();
      const rawList: string[] = Array.isArray(body?.songs)
        ? body.songs.map((x: any) => String(x ?? "").trim()).filter(Boolean)
        : [];
      const songs = rawList.length ? rawList : (single ? [single] : []);
      if (!songs.length) throw bad("要唱哪首歌？请填歌名");
      if (switching) throw bad("正在切换设备，稍后再翻唱", 409);
      if (songs.length === 1 && job && job.status === "running") throw bad("上一首还在翻唱，等它结束再来", 409);
      const base: any = { voice: body?.voice, pitch: body?.pitch, steps: body?.steps, start_seconds: body?.start_seconds, preview_seconds: body?.preview_seconds, chorus: body?.chorus, chorus_seconds: body?.chorus_seconds, remix_only: body?.remix_only };
      if (coverQueue.length >= queueLimit) throw bad("翻唱队列已满，请稍后再试", 409);
      for (const song of songs.slice(0, queueLimit - coverQueue.length)) coverQueue.push(makeQueueItem(song, { ...base, song }));
      pumpQueue();
      return replyJson(res, 200, { ok: true, data: { job: publicJob(), queue: publicQueue(), done: publicDone() } });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  // 保存翻唱参数（响度、对齐、f0、去混响、人声相对伴奏响度）——只写本子插件的 cover 段。
  ctx.web.api(`${BASE}/api/cover/config`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const own: OwnConfig = await readOwn(ctx);
      const patch = "cover" in body ? body.cover : body;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw bad("cover 参数格式不对");
      own.cover = normalizeCover({ ...own.cover, ...patch }, own.cover);
      await writeOwn(ctx, own);
      ctx.logger?.info?.(`[voice-hub] 翻唱参数保存：${Object.keys(patch).join(",")}`);
      return replyJson(res, 200, { ok: true, data: { state: await buildState() } });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 400, { ok: false, error: msgOf(error) });
    }
  });

  ctx.web.api(`${BASE}/api/cover/job`, async (_req: any, res: any) => {
    try {
      let info: any = null;
      try {
        info = await cover.panelInfo();
      } catch {
        info = null;
      }
      return replyJson(res, 200, { ok: true, data: { job: publicJob(), cover: info, queue: publicQueue(), done: publicDone() } });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: msgOf(error) });
    }
  });

  // 重试失败/取消的批量任务：body { id } 重试某一条，或 { all: true } 重试所有失败的。沿用当时那次翻唱的参数。
  ctx.web.api(`${BASE}/api/cover/retry`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const id = String(body?.id ?? "").trim();
      const all = body?.all === true;
      const failed = (x: QueueItem) => x.status === "error" || x.status === "cancelled";
      let targets: QueueItem[] = [];
      if (all) targets = coverDone.filter(failed);
      else if (id) targets = coverDone.filter((x) => x.id === id && failed(x));
      else throw bad("要给 id（历史里某条失败的）或者 all:true（重试全部失败的）");
      if (!targets.length) throw bad("没有可重试的失败任务");
      const waiting = new Set(coverQueue.map((x) => x.song));
      const running = job && job.status === "running" ? job.song : "";
      let added = 0;
      if (coverQueue.length >= queueLimit) throw bad("翻唱队列已满，请稍后再试", 409);
      for (const t of targets) {
        if (coverQueue.length >= queueLimit) break;
        if (waiting.has(t.song) || t.song === running) continue;
        coverQueue.push(makeQueueItem(t.song, { ...(t.args || {}), song: t.song }));
        waiting.add(t.song);
        added++;
      }
      if (!added) throw bad("要重试的歌正在排队或正在唱了");
      pumpQueue();
      return replyJson(res, 200, { ok: true, data: { added, job: publicJob(), queue: publicQueue(), done: publicDone() } });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  ctx.web.api(`${BASE}/api/cover/cancel`, async (_req: any, res: any) => {
    try {
      let note = "当前没有在跑的翻唱任务";
      if (coverQueue.length) {
        coverQueue.length = 0;
        note = "已清空排队里的歌；当前正在唱的也一并中止";
      }
      if (cover.busy) {
        if (job && job.status === "running") {
          job.log.push("收到取消请求，正在中止子进程…");
          saveJobSoon();
        }
        cover.killCurrent();
        if (!/清空/.test(note)) note = "已请求中止当前翻唱/下载的子进程，稍等状态更新";
      }
      return replyJson(res, 200, { ok: true, data: { job: publicJob(), note, queue: publicQueue(), done: publicDone() } });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: msgOf(error) });
    }
  });

  // ── 工具 ──────────────────────────────────────────────────
  const safe = <A, S>(fn: (args: A, session: S) => Promise<unknown> | unknown) =>
    async (args: A, session: S) => {
      try {
        return await fn(args, session);
      } catch (error: any) {
        return `错误：${msgOf(error)}`;
      }
    };

  ctx.tools.register({
    name: "cover_list_songs",
    description: "列出「翻唱」曲库里能唱的歌曲（递归扫描 song_dirs 里的音频文件）。用户说想翻唱某首歌但不知道叫什么时先调这个；曲库里没有时也可以用 song_download 上网找。",
    schema: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "可选关键词，按歌名过滤" },
        limit: { type: "integer", description: "最多返回多少条，默认 60" },
      },
    },
    danger: "safe",
    run: safe(async (args: any, session: any) => {
      rememberCoverGuide(session);
      return withCoverGuide(String(await cover.listSongs(args)));
    }),
  });

  ctx.tools.register({
    name: "cover_voices",
    description: "列出「翻唱」可用的音色：嗓子里的音色（基础音色 furina、sandrone 和情绪音色 furina@慵懒 这种）以及 refs 目录里的 WAV。",
    schema: { type: "object", properties: {} },
    danger: "safe",
    run: safe(async (_args: any, session: any) => {
      rememberCoverGuide(session);
      return withCoverGuide(String(await cover.voicesText()));
    }),
  });

  ctx.tools.register({
    name: "cover_song",
    description:
      "翻唱一首歌：用 demucs 分离人声与伴奏，Seed-VC 把嗓音换成指定音色，再混回伴奏，返回成品的 [[voice:路径]] 标记；把那一行标记原样写进回复，页面上就会出现播放器。"
      + "耗时较长（30 秒片段约 40 秒，整首歌 3~5 分钟），一次只能唱一首，调用后耐心等结果、不要重复调用。"
      + "chorus=true 只唱高潮：脚本自动找副歌那一小段，几十秒出结果——用户说「唱高潮」「来一段副歌」「只唱高潮部分」时就带 chorus 和 chorus_seconds（默认 30 秒），不用猜几分几秒。"
      + "曲库里没有这首歌、或只有纯音乐/伴奏/没人声歌词的版本时，会自动先去哔哩哔哩搜索下载、再去 GD 音乐台搜索下载带人声歌词的版本（存到下载目录）然后直接翻唱；"
      + "同一首歌 + 同一音色 + 同类型之前已经唱过时，会直接复用输出目录里的成品（不重新唱）；用户要「重唱一遍」时带 force:true。若结果说没有可唱的版本，就告诉用户这首歌只找到纯音乐/伴奏、唱不了，请用户换一首有歌词的歌。",
    schema: {
      type: "object",
      properties: {
        song: { type: "string", description: "歌名或文件名（可以只写一部分，比如「牵丝戏」「宙船」）" },
        voice: { type: "string", description: "音色名（见 cover_voices 的列表）：嗓子里的基础音色 furina、sandrone，或带情绪的音色 furina@慵懒、sandrone@生气（也能只写情绪名，唯一时自动配上）；也可以填 refs 目录里的 wav 文件名" },
        pitch: { type: "integer", description: "变调半音数，默认 0；男歌女唱可以试 +3~+5，女歌男唱 -3~-5。有伴奏时人声和伴奏（含保留的和声）会一起等量移调，保持时长；关了 f0 时移调无效" },
        steps: { type: "integer", description: "扩散步数，省略沿用翻唱设置（初始 50）；一般 60 够用，遇到发哑可加到 80（10~80）" },
        preview_seconds: { type: "integer", description: "只唱一段试听：取多少秒（上限 600）；省略或 0 = 整首。先试听片段满意再唱整首" },
        start_seconds: { type: "integer", description: "试听片段的起点（秒），默认 0 = 从头" },
        chorus: { type: "boolean", description: "只唱高潮：自动找这首歌的副歌片段（最响、旋律反复出现的那段），不用给起点；用户说「唱高潮/唱副歌/来一段高潮」时用" },
        chorus_seconds: { type: "integer", description: "高潮片段取多少秒，默认 30（15~60）；配合 chorus 使用" },
        remix_only: { type: "boolean", description: "只重混音：复用上次唱好的干声和伴奏，不重新分离/换声/合成，只按当前的混音参数重出成品（改了人声相对伴奏的响度后想快速重混时用）；上一次必须先完整唱过一次" },
        force: { type: "boolean", description: "强制重唱：默认同一首歌 + 同一音色 + 同类型之前唱过会直接复用成品（不再重新唱）；用户明确说「重唱一遍」「重新唱」时带 force:true 才重新跑" },
      },
      required: ["song"],
    },
    danger: "ask",
    run: safe((args: any, session: any) => runToolJob(args, session).then(withCoverGuide)),
  });

  ctx.tools.register({
    name: "song_download",
    description:
      "用户点的歌不在本地曲库里时调用：上网搜索并把歌曲下载到子插件配置的下载目录。"
      + "优先搜哔哩哔哩（B 站视频，用 yt-dlp 提取音频），找不到再去 GD 音乐台（网易云/QQ/酷我/酷狗/咪咕，320k mp3），统一存成 mp3。"
      + "下载成功后返回保存路径；之后可用返回的歌名调 cover_song 翻唱。"
      + "会过滤纯音乐、伴奏、无人声的版本（先看标题，再检测是否真有人声歌词），只下带歌词的版本；耗时 10~90 秒，一次下载一首，调用后等结果不要重复调。",
    schema: {
      type: "object",
      properties: {
        song: { type: "string", description: "歌名，可以带歌手，比如「牵丝戏 银临」「地上之星」" },
        source: { type: "string", description: "可选：auto（默认，B 站优先再 GD 音乐台）、gd、bili" },
      },
      required: ["song"],
    },
    danger: "ask",
    run: safe(async (args: any, session: any) => {
      rememberCoverGuide(session);
      return withCoverGuide(String(await cover.download(args)));
    }),
  });

  // ── 生命周期 ──────────────────────────────────────────────
  ctx.on("whalelife/shutdown", () => {
    stopping = true;
    try {
      cover.killCurrent();
    } catch {
      /* ignore */
    }
  });
  try {
    ctx.signal?.addEventListener("abort", () => {
      try {
        cover.killCurrent();
      } catch {
        /* ignore */
      }
    }, { once: true });
  } catch {
    /* ignore */
  }

  ctx.logger?.info?.(`[voice-hub] 翻唱已就绪（v${VERSION}）：页面 ${BASE}/settings`);
}
