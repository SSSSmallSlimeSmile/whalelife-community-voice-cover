/*! 运行设备（CPU / GPU）切换：改写嗓子配置里的 gsv.args，停掉旧引擎，再叫父插件把新参数的引擎拉起来。 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { createConnection, isIPv4, isIPv6 } from "node:net";
import { join } from "node:path";
import {
  IS_WIN, PARENT_DATA, applyDeviceArgs, clearDeviceState, deviceLabel, gsvEndpoint, normalizeDeviceValue, readDeviceState,
  readIdentityFile, readOwn, readParentConfig, saveParentConfig, writeDeviceState, writeOwn,
} from "./config.ts";
import type { OwnConfig } from "./config.ts";

export type EngineStart = { ok: boolean; reason?: string; pid?: number; child?: ChildProcess };
export type EnsureEngine = () => Promise<EngineStart | boolean>;

let lastSwitch: Record<string, any> = {};

export function getLastSwitch(): Record<string, any> {
  return lastSwitch;
}

export function isReady(health: any): boolean {
  return Boolean(health && (health.ready === true || health.engine === "ready"));
}

export async function tcpOpen(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function fetchHealth(base: string, timeoutMs = 2500): Promise<any | null> {
  try {
    const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const data = await r.json();
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

export function sidecarPort(parentCfg: any): number {
  const args = Array.isArray(parentCfg?.gsv?.args) ? parentCfg.gsv.args.map((x: any) => String(x)) : [];
  for (let i = 0; i < args.length; i += 1) {
    let v = "";
    if (args[i] === "--sidecar") v = args[i + 1] || "";
    else if (args[i].startsWith("--sidecar=")) v = args[i].slice("--sidecar=".length);
    const m = /:(\d{2,5})\s*$/.exec(v);
    if (m) return Number(m[1]);
  }
  return 0;
}

export async function engineSnapshot(parentCfg: any): Promise<any> {
  const ep = gsvEndpoint(parentCfg);
  const health = await fetchHealth(ep.base);
  const sp = sidecarPort(parentCfg);
  const sidecarOnline = sp ? await tcpOpen("127.0.0.1", sp, 500) : false;
  return { url: ep.base, host: ep.host, port: ep.port, online: Boolean(health) && isReady(health), health, sidecarPort: sp, sidecarOnline };
}

function runCmd(cmd: string, args: string[], timeoutMs = 20_000): Promise<{ code: number | null; out: string }> {
  return new Promise((done) => {
    let out = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error: any) {
      done({ code: -1, out: String(error?.message ?? error) });
      return;
    }
    const timer = setTimeout(() => {
      done({ code: -1, out: "" });
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    child.on("error", () => { clearTimeout(timer); done({ code: -1, out: "" }); });
    child.on("close", (code: number | null) => { clearTimeout(timer); done({ code, out }); });
  });
}

function splitHostPort(token: string): { host: string; port: number } | null {
  const t = String(token || "").trim();
  if (!t) return null;
  const m = /^\[([^\]]*)\]:(\d+)$/.exec(t);
  if (m) return { host: m[1], port: Number(m[2]) };
  const i = t.lastIndexOf(":");
  if (i <= 0 || !/^\d+$/.test(t.slice(i + 1))) return null;
  const port = Number(t.slice(i + 1));
  if (!Number.isFinite(port)) return null;
  return { host: t.slice(0, i), port };
}

function hostKey(host: string): string {
  let s = String(host || "").trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (isIPv6(s) && !s.includes("%")) return new URL(`http://[${s}]`).hostname.slice(1, -1);
  return s;
}

/** 监听地址能不能接住我们配置的地址：同一地址，或监听在通配地址 0.0.0.0 / :: 上。 */
export function addrCovers(bindHost: string, wantHost: string): boolean {
  const b = hostKey(bindHost);
  const w = hostKey(wantHost);
  if (!b || !w) return false;
  // ::1 和 127.0.0.1 能同时被不同进程监听；:: 也可能是仅 IPv6 的套接字。
  if (b === w) return true;
  if (b === "localhost") return w === "127.0.0.1" || w === "::1";
  if (w === "localhost") return ["127.0.0.1", "::1", "0.0.0.0", "::", "*"].includes(b);
  if (isIPv4(w)) return b === "0.0.0.0" || b === "*";
  if (isIPv6(w)) return b === "::" || b === "*";
  return false;
}

/** 监听在指定 host:port 上的 PID（只认能接住这个 host 的监听地址，别的地址同端口不算）。 */
export async function listeningPids(host: string, port: number): Promise<number[]> {
  const pids: number[] = [];
  const want = hostKey(host || "127.0.0.1");
  const cmd = IS_WIN ? "netstat" : "ss";
  const r = await runCmd(cmd, IS_WIN ? ["-ano"] : ["-ltnp", "-n"], 15_000);
  if (r.code !== 0 || !r.out.trim()) throw new Error(`${cmd} 查询监听进程失败、超时或输出为空`);
  if (IS_WIN) {
    for (const line of r.out.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      // TCP <本地地址> <外部地址> LISTENING <PID>
      if (!/^TCP$/i.test(cols[0])) continue;
      const local = splitHostPort(cols[1]);
      if (!local || local.port !== port) continue;
      if (!addrCovers(local.host, want)) continue;
      if (!/^LISTENING$/i.test(cols[3])) {
        if (splitHostPort(cols[2])?.port === 0) throw new Error(`netstat 无法识别端口 ${port} 的监听状态`);
        continue;
      }
      if (cols.length !== 5 || !/^\d+$/.test(cols[4])) throw new Error(`netstat 无法识别端口 ${port} 的 PID`);
      const pid = Number(cols[4]);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`netstat 未提供端口 ${port} 的有效 PID`);
      pids.push(pid);
    }
  } else {
    for (const line of r.out.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      // State Recv-Q Send-Q Local:Port Peer:Port Process
      if (cols.length < 5 || cols[0] !== "LISTEN") continue;
      const local = splitHostPort(cols[3]);
      if (!local || local.port !== port) continue;
      if (!addrCovers(local.host, want)) continue;
      const matches = [...line.matchAll(/,pid=(\d+),fd=/g)];
      if (!matches.length) throw new Error(`ss 看不到端口 ${port} 的 PID，请检查进程查看权限`);
      for (const m of matches) {
        const pid = Number(m[1]);
        if (!positiveInt(pid)) throw new Error(`ss 未提供端口 ${port} 的有效 PID`);
        pids.push(pid);
      }
    }
  }
  return [...new Set(pids)];
}

type ProcessIdentity = { exe: string; started: number; ticks?: string; bootId?: string };
type ProcInfo = ProcessIdentity & { cmd: string; bootMs?: number };
type EngineState = Partial<ProcessIdentity> & { pid?: number };
type StartRecord = { pid: number; port: number; exe: string; started?: string; at?: string };

function positiveInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

function validPort(port: unknown): port is number {
  return positiveInt(port) && port <= 65535;
}

function validStart(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value)
    && (IS_WIN ? BigInt(value) > 621355968000000000n && BigInt(value) <= 3155378975999999999n
      : Number.isSafeInteger(Number(value)));
}

function unixMs(ticks: string): number {
  return Number((BigInt(ticks) - 621355968000000000n) / 10000n);
}

/** Windows 与父插件同取 UTC Ticks，不给快速复用的 PID 留秒级容差。Linux 比第 22 字段原值。 */
export function sameStarted(infoStarted: unknown, recStarted: unknown, ticks?: string): boolean {
  if (!positiveInt(infoStarted) || !validStart(recStarted)) return false;
  return IS_WIN ? unixMs(recStarted) === infoStarted && (ticks === undefined || ticks === recStarted)
    : String(infoStarted) === recStarted;
}

async function procInfo(pid: number): Promise<ProcInfo | null> {
  if (!positiveInt(pid)) return null;
  if (IS_WIN) {
    const script = [
      "$ErrorActionPreference='Stop'",
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
      "$p = Get-Process -Id " + pid,
      "$handle = $p.Handle",
      '$c = Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '"',
      "if ($c -and !$p.HasExited) { [pscustomobject]@{ exe = $p.Path; cmd = [string]$c.CommandLine; ticks = $p.StartTime.ToUniversalTime().Ticks.ToString() } | ConvertTo-Json -Compress }",
    ].join("; ");
    const r = await runCmd("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 15_000);
    if (r.code !== 0) return null;
    try {
      const j = JSON.parse(r.out.trim());
      if (typeof j?.exe !== "string" || typeof j.cmd !== "string" || !validStart(j.ticks)) return null;
      return { exe: j.exe, cmd: j.cmd, started: unixMs(j.ticks), ticks: j.ticks };
    } catch {
      return null;
    }
  }
  try {
    const dir = "/proc/" + pid;
    const start = () => {
      const stat = readFileSync(dir + "/stat", "utf8");
      const close = stat.lastIndexOf(")");
      return close < 0 ? "" : stat.slice(close + 2).split(" ")[19];
    };
    const raw = start();
    if (!validStart(raw)) return null;
    const exe = readlinkSync(dir + "/exe");
    const cmd = readFileSync(dir + "/cmdline", "utf8");
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const bootMs = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]) * 1000;
    if (!bootId || !positiveInt(bootMs) || start() !== raw) return null;
    return { exe, cmd, started: Number(raw), bootId, bootMs };
  } catch {
    return null;
  }
}

function enginePath(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0")) return "";
  const path = IS_WIN ? value.replace(/\\/g, "/").toLowerCase() : value;
  if (IS_WIN ? !/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/)/.test(path) : !path.startsWith("/")) return "";
  return path;
}

/** 路径、程序名和显式参数只用于排除冲突。归属还须匹配本实例设备状态或嗓子登记的进程身份。 */
export function isOwnEngineProcess(
  info: Partial<ProcInfo> | null,
  parentCfg: any,
  port: number,
  state: number | EngineState = 0,
  pid = 0,
): boolean {
  if (!info || !positiveInt(pid) || !positiveInt(info.started) || !validPort(port)) return false;
  const exe = enginePath(info.exe);
  if (!exe || enginePath(parentCfg?.gsv?.exe) !== exe || !/\/gsv_server(?:\.exe)?$/.test(exe)) return false;
  if (IS_WIN ? !sameStarted(info.started, info.ticks) : !info.bootId) return false;
  const cmd = info.cmd ?? "";
  if (typeof cmd !== "string") return false;
  // /proc 保留参数边界；Windows 允许整个参数或等号后的值带引号。
  const args = cmd.includes("\0") ? cmd.split("\0")
    : (cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || []).map(a => a.replace(/["']/g, ""));
  for (let i = 0; i < args.length; i++) {
    const option = /^(--host|--port|-p)(?:=(.*))?$/is.exec(args[i]);
    if (!option) continue;
    const value = option[2] ?? args[++i];
    if (!value) return false;
    if (option[1].toLowerCase() === "--host") {
      if (!addrCovers(value, parentCfg?.gsv?.host || "127.0.0.1")) return false;
    } else if (!/^\d+$/.test(value) || Number(value) !== port) return false;
  }

  const rec = readParentStartRecords();
  if (!rec.ok) return false;
  // 旧版可能仅凭路径写入过别人的 PID。实查进程带精确 Ticks 或 bootId，旧状态不能单独授权。
  if (state && typeof state === "object" && pid === state.pid && enginePath(state.exe) === exe
    && state.started === info.started && state.ticks === info.ticks && state.bootId === info.bootId) return true;

  return rec.list.some(one => one.pid === pid && one.port === port && enginePath(one.exe) === exe
    && sameStarted(info.started, one.started, info.ticks)
    // Linux 滴答在重启后归零，父插件没有 bootId，用登记日期排除上次开机的记录。
    && (IS_WIN || (positiveInt(info.bootMs) && !!one.at && Date.parse(one.at) >= info.bootMs + 1000
      && Date.parse(one.at) <= Date.now())));
}

/** 只读嗓子的启动和手动登记记录。任一项损坏都拒绝整份文件，旧版缺 started 的项不授予归属。 */
export function readParentStartRecords(): { ok: boolean; list: StartRecord[] } {
  try {
    const raw = readIdentityFile(join(PARENT_DATA, "started.json"));
    if (raw === undefined) return { ok: true, list: [] };
    if (!Array.isArray(raw) || raw.length > 20 || new Set(raw.map(one => one?.pid)).size !== raw.length
      || raw.some(one => !positiveInt(one?.pid) || !validPort(one.port)
        || typeof one.exe !== "string" || !one.exe.trim() || one.exe.includes("\0")
        || (one.started !== undefined && !validStart(one.started))
        || (one.at !== undefined && (typeof one.at !== "string" || new Date(one.at).toISOString() !== one.at)))) {
      return { ok: false, list: [] };
    }
    return { ok: true, list: raw };
  } catch {
    return { ok: false, list: [] };
  }
}

async function pidAlive(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!IS_WIN) {
    try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== "ESRCH"; }
  }
  const r = await runCmd("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], 10_000);
  if (r.code !== 0 || !r.out.trim()) throw new Error(`tasklist 无法确认 PID ${pid} 是否退出`);
  return new RegExp(`^"[^"]*","${pid}",`, "m").test(r.out);
}

async function killPidTree(pid: number, info: ProcInfo, recheck: () => Promise<void>): Promise<void> {
  if (IS_WIN) {
    await recheck();
    if (!validStart(info.ticks)) throw new Error("缺少进程启动时间，取消停止");
    // 保留 /T 的进程树语义。启动 PowerShell 期间 PID 也可能更换，持有句柄再比一次精确时间。
    const script = [
      "$ErrorActionPreference='Stop'",
      "$p = Get-Process -Id " + pid,
      "$handle = $p.Handle",
      "if ($p.HasExited -or $p.StartTime.ToUniversalTime().Ticks.ToString() -cne '" + info.ticks + "') { exit 1 }",
      "taskkill.exe /PID " + pid + " /T /F",
      "[GC]::KeepAlive($p)",
      "exit $LASTEXITCODE",
    ].join("; ");
    const r = await runCmd("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 20_000);
    if (r.code !== 0) throw new Error(`PID ${pid} 身份校验或停止失败，请检查进程和权限`);
    return;
  }
  // Linux：先收子进程，再杀自己
  const r = await runCmd("ps", ["-eo", "pid=,ppid="], 10_000);
  if (r.code !== 0 || !r.out.trim()) throw new Error("ps 查询进程树失败");
  const kids = new Map<number, number[]>();
  for (const line of r.out.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const p = Number(m[1]);
    const pp = Number(m[2]);
    if (!positiveInt(p) || !positiveInt(pp) || p === pp) continue;
    const arr = kids.get(pp) || [];
    arr.push(p);
    kids.set(pp, arr);
  }
  await recheck();
  // 遍历子树期间 PID 也可能被复用。递归前查父子关系，发信号前再核对启动滴答。
  const statOf = (p: number) => {
    const stat = readFileSync(`/proc/${p}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  };
  const stop = (p: number, started: string, parent?: number) => {
    for (const c of kids.get(p) || []) {
      let child: string[];
      try { child = statOf(c); } catch { continue; }
      if (Number(child[1]) === p && validStart(child[19])) stop(c, child[19], p);
    }
    let now: string[];
    try { now = statOf(p); } catch (error: any) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (now[19] !== started || (parent !== undefined && Number(now[1]) !== parent)) {
      throw new Error(`PID ${p} 身份或父进程已变化，取消停止`);
    }
    try { process.kill(p, "SIGKILL"); } catch (error: any) { if (error?.code !== "ESRCH") throw error; }
  };
  stop(pid, String(info.started));
}

/** 翻唱前请嗓子让出显存之前用：确认监听在嗓子端口上的进程确实属于本实例（与切设备同一套归属证据）。
 *  确认不了（端口上没有/有多个监听者、读不到进程信息、不匹配本实例的启动记录或设备状态）返回 ok:false，调用方不应再请它退出。 */
export async function confirmOwnEngine(parentCfg: any): Promise<{ ok: boolean; pid?: number; message: string }> {
  const ep = gsvEndpoint(parentCfg);
  const bindHost = parentCfg?.gsv?.host || ep.host;
  try {
    const pids = await listeningPids(bindHost, ep.port);
    if (pids.length !== 1)
      return { ok: false, message: pids.length ? `端口 ${ep.port} 有多个监听进程（PID ${pids.join("、")}），无法确认归属` : `端口 ${ep.port} 查不到监听进程，无法确认归属` };
    const pid = pids[0];
    const info = await procInfo(pid);
    if (!info) return { ok: false, message: `读不到 PID ${pid} 的进程信息或启动时间，无法确认归属` };
    if (!isOwnEngineProcess(info, parentCfg, ep.port, readDeviceState(), pid))
      return { ok: false, message: `无法确认 PID ${pid} 属于本实例（没有本实例的启动记录或设备状态）` };
    const again = await listeningPids(bindHost, ep.port);
    if (again.length !== 1 || again[0] !== pid) return { ok: false, message: `端口 ${ep.port} 的监听进程在核对期间变化了` };
    return { ok: true, pid, message: `已确认 PID ${pid} 是本实例的嗓子引擎` };
  } catch (error: any) {
    return { ok: false, message: `核对引擎归属失败：${error?.message ?? error}` };
  }
}

/** 只停能够确认属于本实例的引擎：端口上查到的 PID 必须先确认归属；确认不了就保留进程并提示。 */
async function killEngine(host: string, port: number, parentCfg: any): Promise<{ ok: boolean; message: string }> {
  const up = await tcpOpen(host, port, 600);
  const bindHost = parentCfg?.gsv?.host || host;
  const pids = await listeningPids(bindHost, port);
  if (!up && !pids.length) {
    clearDeviceState();
    return { ok: true, message: "本端口没有引擎在跑" };
  }
  if (!pids.length) {
    return { ok: false, message: `端口 ${port} 有监听，但查不到是哪个进程，没法确认归属，没动它` };
  }
  if (pids.length > 1) return { ok: false, message: `${host}:${port} 有多个监听进程（PID ${pids.join("、")}），无法确定归属，没动它们` };
  const pid = pids[0];
  const info = await procInfo(pid);
  if (!info) return { ok: false, message: `读不到 PID ${pid} 的进程信息或启动时间，可能已退出或权限不足，未停止` };
  if (!isOwnEngineProcess(info, parentCfg, port, readDeviceState(), pid)) {
    return { ok: false, message: `无法确认 PID ${pid} 属于本实例（路径、地址和端口相同也不够，需本实例的启动记录），没动它；确认是的话请先在嗓子页停掉引擎再切` };
  }
  await killPidTree(pid, info, async () => {
    const current = await listeningPids(bindHost, port);
    if (current.length !== 1 || current[0] !== pid) throw new Error(`端口 ${port} 的监听进程已变化，取消停止`);
    const fresh = await procInfo(pid);
    if (!fresh || fresh.started !== info.started || fresh.ticks !== info.ticks || fresh.exe !== info.exe
      || !isOwnEngineProcess(fresh, parentCfg, port, readDeviceState(), pid)) {
      throw new Error(`PID ${pid} 已退出、身份变化或无法复核，取消停止`);
    }
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const stillUp = await tcpOpen(host, port, 400);
    if (!stillUp && !await pidAlive(pid)) {
      clearDeviceState();
      return { ok: true, message: "旧引擎已停止" };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false, message: `20 秒内 PID ${pid} 未退出或端口 ${port} 仍被占用` };
}

async function changeRefer(base: string, parentCfg: any): Promise<{ ok: boolean; message: string }> {
  const ref = String(parentCfg?.ref_audio || "").trim();
  const prompt = String(parentCfg?.prompt_text || "");
  if (!ref || !prompt.trim()) return { ok: false, message: "配置里没有参考音或参考文本" };
  try {
    const r = await fetch(`${base}/change_refer`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        refer_wav_path: ref,
        prompt_text: prompt,
        prompt_lang: String(parentCfg?.prompt_lang || "zh") || "zh",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return { ok: false, message: `引擎返回 ${r.status}` };
    return { ok: true, message: "引擎默认参考音已同步" };
  } catch (error: any) {
    return { ok: false, message: `连不上引擎：${error?.message ?? error}` };
  }
}

/** 兜底拉起：直接按嗓子配置里的 gsv.exe + gsv.args 起进程（父插件入口不可用或没开闲置拉起时用）。 */
export function spawnEngineDirect(parentCfg: any): EngineStart {
  const g = parentCfg?.gsv || {};
  const exe = String(g.exe || "");
  const args = Array.isArray(g.args) ? g.args.map((x: any) => String(x)) : [];
  if (!exe) return { ok: false, reason: "嗓子配置里没有引擎程序路径（gsv.exe）" };
  try {
    const child = spawn(exe, args, {
      cwd: String(g.cwd || "") || undefined,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, GGML_VK_DISABLE_COOPMAT2: "1" },
    });
    // ENOENT 等错误通过异步 error 送达，不能让它变成未处理事件。
    child.once("error", () => {});
    if (!child.pid) return { ok: false, reason: "引擎进程创建失败，请检查 gsv.exe、工作目录和权限" };
    child.unref();
    return { ok: true, pid: child.pid, child };
  } catch (error: any) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

function deviceArg(dev: string): string {
  if (dev === "cpu") return "cpu";
  return dev.startsWith("gpu:") ? "vulkan:" + dev.split(":")[1] : "vulkan";
}

function threadsFromArgs(parentCfg: any): number {
  const args = Array.isArray(parentCfg?.gsv?.args) ? parentCfg.gsv.args.map((x: any) => String(x)) : [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--threads" && args[i + 1]) return Number(args[i + 1]) || 0;
    if (args[i].startsWith("--threads=")) return Number(args[i].slice("--threads=".length)) || 0;
  }
  return 0;
}

function deviceFromArgs(parentCfg: any): string {
  const args = Array.isArray(parentCfg?.gsv?.args) ? parentCfg.gsv.args.map((x: any) => String(x)) : [];
  for (let i = 0; i < args.length; i += 1) {
    let v = "";
    if (args[i] === "--device") v = args[i + 1] || "";
    else if (args[i].startsWith("--device=")) v = args[i].slice("--device=".length);
    if (v) return normalizeDeviceValue(v);
  }
  return "";
}

/** 面板状态里的 device 段。 */
export function deviceInfo(own: OwnConfig, parentCfg: any, online: boolean): any {
  const configured = deviceFromArgs(parentCfg) || normalizeDeviceValue(own.gsv_device) || "cpu";
  const state = readDeviceState();
  // 运行设备：切换过就看设备状态文件；没切过（或文件丢了）就看嗓子启动参数里最后那个 --device。
  const runningDev = online ? (normalizeDeviceValue(state?.device) || (lastSwitch.failed ? "" : deviceFromArgs(parentCfg))) : "";
  const runningArg = runningDev === "cpu" ? "cpu" : runningDev.startsWith("gpu:") ? "vulkan:" + runningDev.split(":")[1] : runningDev ? "vulkan" : "";
  return {
    configured,
    configured_label: deviceLabel(configured),
    running: runningDev ? deviceLabel(runningDev) : "",
    running_arg: runningArg,
    running_state: runningDev,
    threads: threadsFromArgs(parentCfg) || own.gsv_threads,
    last_switch: lastSwitch,
  };
}

type DirectStart = { child: ChildProcess; state: EngineState };

/** 查进程可能比查端口慢。返回成功或发送参考音前，确认监听者仍然唯一且未换主。 */
async function confirmedListener(parentCfg: any, port: number, evidence: () => EngineState | number) {
  const host = parentCfg.gsv.host || "127.0.0.1";
  const pids = await listeningPids(host, port);
  if (pids.length !== 1) throw new Error(`端口 ${port} 没有唯一可识别的监听进程`);
  const pid = pids[0];
  const info = await procInfo(pid);
  const current = await listeningPids(host, port);
  if (current.length !== 1 || current[0] !== pid) throw new Error(`端口 ${port} 的监听进程已变化`);
  if (!info || !isOwnEngineProcess(info, parentCfg, port, evidence(), pid)) {
    throw new Error(`无法确认监听进程 PID ${pid} 属于本实例（请检查启动记录或先在嗓子页停掉引擎再切）`);
  }
  return { pid, info };
}

/** 切换运行设备：先写配置，再视情况停旧引擎、拉起新引擎并等 /health ready。 */
export async function switchDevice(targetRaw: any, ctx: any, hooks: { ensureEngine?: EnsureEngine; log?: (msg: string) => void } = {}): Promise<any> {
  const log = (m: string) => hooks.log?.(m);
  const target = normalizeDeviceValue(targetRaw);
  if (!target) return { ok: false, error: "device 只能是 cpu 或 gpu（或 gpu:0 这样指定 Vulkan 设备号）" };
  const oldOwn = await readOwn(ctx);
  const oldDev = normalizeDeviceValue(oldOwn.gsv_device) || "cpu";
  const label = deviceLabel(target);
  const started = Date.now();

  // 1) 保存自己的选择 + 同步改写嗓子配置里的设备参数
  const own: OwnConfig = { ...oldOwn, gsv_device: target };
  await writeOwn(ctx, own);
  let parentCfg: any;
  try {
    parentCfg = readParentConfig();
  } catch (error: any) {
    return { ok: false, error: String(error?.message ?? error) };
  }
  const gsv = parentCfg.gsv && typeof parentCfg.gsv === "object" ? parentCfg.gsv : (parentCfg.gsv = {});
  const oldArgs = Array.isArray(gsv.args) ? gsv.args.map((x: any) => String(x)) : [];
  const newArgs = applyDeviceArgs(oldArgs, target, own.gsv_threads);
  const changed = JSON.stringify(oldArgs) !== JSON.stringify(newArgs);
  gsv.args = newArgs;
  if (changed) {
    try {
      saveParentConfig(parentCfg);
    } catch (error: any) {
      return { ok: false, error: `写嗓子配置失败：${error?.message ?? error}` };
    }
  }
  // 切换只管理 gsv 启动地址，避免顶层 url 把健康检查和参考音送往另一实例。
  const ep = gsvEndpoint({ gsv });
  const logPath = String(gsv.log || "");

  // 2) 引擎在线且运行的就是目标设备 → 不用重启
  const health = await fetchHealth(ep.base);
  const online = isReady(health);
  const state = readDeviceState();
  // 上次停止失败时配置已经保存，不能再把这个选择当成运行设备。
  const runningDev = online && !lastSwitch.failed ? (normalizeDeviceValue(state?.device) || oldDev) : "";
  if (online && runningDev === target && !changed) {
    try {
      await confirmedListener(parentCfg, ep.port, readDeviceState);
    } catch (error: any) {
      const message = String(error?.message ?? error);
      lastSwitch = { device: target, at: Date.now(), restarted: false, failed: true, message };
      return { ok: false, error: message };
    }
    const message = `引擎已经在 ${label} 上运行，无需重启`;
    lastSwitch = { device: target, at: Date.now(), restarted: false, message };
    return { ok: true, switched: false, device: target, label, message, ms: 0, state: { parent: parentCfg } };
  }

  // 3) 停旧引擎
  const killed = await killEngine(ep.host, ep.port, parentCfg).catch((error) => ({ ok: false, message: String(error?.message ?? error) }));
  if (!killed.ok) {
    const message = `已保存为 ${label}，但旧引擎没停下来（${killed.message}）`;
    lastSwitch = { device: target, at: Date.now(), restarted: false, failed: true, message };
    return { ok: false, error: message };
  }

  // 4) 叫父插件用新参数拉起引擎（父插件没提供入口时自己 spawn）
  let ensuredOk = false;
  let ensuredReason = "";
  let direct: DirectStart | undefined;
  try {
    const r = hooks.ensureEngine ? await hooks.ensureEngine() : spawnEngineDirect(parentCfg);
    ensuredOk = typeof r === "boolean" ? r : r.ok;
    if (typeof r === "object") {
      ensuredReason = r.reason || "";
      // 在等待 ready 前取一次身份。子进程退出后，即使监听者拿到相同 PID 也不能继承这份证据。
      const child = r.child;
      if (r.ok && child?.pid) {
        const info = await procInfo(child.pid);
        if (info && child.exitCode === null && child.signalCode === null) {
          direct = { child, state: { pid: child.pid, ...info } };
        }
      }
    }
  } catch (error: any) {
    ensuredReason = String(error?.message ?? error);
  }
  log(`设备切换 → ${label}：拉起请求 ${ensuredOk ? "已受理" : "未受理"}${ensuredReason ? "（" + ensuredReason + "）" : ""}`);

  // 5) 等 /health ready
  const waitMs = Math.max(30_000, Math.min(600_000, Number(gsv.start_wait_ms) || 180_000));
  const deadline = Date.now() + waitMs;
  let nowHealth: any = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500));
    nowHealth = await fetchHealth(ep.base, 2000);
    if (isReady(nowHealth)) break;
    nowHealth = null;
  }
  if (!nowHealth) {
    const message = `已保存为 ${label}，但引擎 ${Math.round(waitMs / 1000)} 秒内没就绪${ensuredReason ? "（" + ensuredReason + "）" : ""}`
      + (logPath ? `；可切回 CPU，或看 ${logPath}` : "");
    lastSwitch = { device: target, at: Date.now(), restarted: false, failed: true, message };
    log(message);
    return { ok: false, error: message };
  }

  // 6) ready 也可能来自抢占端口的其他实例。确认归属后才能发参考音、记状态。
  let saved: boolean;
  try {
    const { pid, info } = await confirmedListener(parentCfg, ep.port, () =>
      direct && direct.child.exitCode === null && direct.child.signalCode === null ? direct.state : 0);
    saved = writeDeviceState(target, pid, info);
  } catch (error: any) {
    const message = `已保存为 ${label}，但无法确认切换成功（${error?.message ?? error}），未同步参考音`;
    lastSwitch = { device: target, at: Date.now(), restarted: false, failed: true, message };
    log(message);
    return { ok: false, error: message };
  }
  const refer = await changeRefer(ep.base, parentCfg);
  const ms = Date.now() - started;
  const message = `已切换到 ${label} 运行（${(ms / 1000).toFixed(1)} 秒就绪）`
    + (saved ? "" : "，但设备状态写入失败，面板显示和下次归属判断可能受影响");
  lastSwitch = { device: target, at: Date.now(), restarted: true, message };
  log(`${message}${refer.ok ? "，默认参考音已同步" : "，参考音未同步：" + refer.message}`);
  return { ok: true, switched: true, device: target, label, message, ms, refer, state: { parent: parentCfg } };
}
