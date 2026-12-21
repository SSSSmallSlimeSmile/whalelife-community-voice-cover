/*! 运行设备（CPU / GPU）切换：改写嗓子配置里的 gsv.args，停掉旧引擎，再叫父插件把新参数的引擎拉起来。 */
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import {
  IS_WIN, applyDeviceArgs, clearDeviceState, deviceLabel, gsvEndpoint, normalizeDeviceValue, readDeviceState,
  readOwn, readParentConfig, saveParentConfig, writeDeviceState, writeOwn,
} from "./config.ts";
import type { OwnConfig } from "./config.ts";

export type EnsureEngine = () => Promise<{ ok?: boolean; reason?: string } | boolean>;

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
      child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error: any) {
      done({ code: -1, out: String(error?.message ?? error) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();
    const onData = (chunk: Buffer) => { out += chunk.toString("utf8"); };
    (child as any).stdout?.on("data", onData);
    (child as any).stderr?.on("data", onData);
    child.on("error", (error: Error) => { clearTimeout(timer); done({ code: -1, out: out + String(error?.message ?? error) }); });
    child.on("close", (code: number | null) => { clearTimeout(timer); done({ code, out }); });
  });
}

async function listeningPids(port: number): Promise<number[]> {
  const pids: number[] = [];
  if (IS_WIN) {
    const r = await runCmd("netstat", ["-ano"], 15_000);
    for (const line of r.out.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      if (!new RegExp(`[:.]${port}\\s`).test(line)) continue;
      const m = /\s(\d+)\s*$/.exec(line.trim());
      if (m) pids.push(Number(m[1]));
    }
  } else {
    const r = await runCmd("ss", ["-ltnp"], 15_000);
    for (const line of r.out.split(/\r?\n/)) {
      if (!new RegExp(`:${port}\\s`).test(line)) continue;
      for (const m of line.matchAll(/pid=(\d+)/g)) pids.push(Number(m[1]));
    }
  }
  return [...new Set(pids.filter((p) => Number.isSafeInteger(p) && p > 0))];
}

async function gsvProcessRunning(): Promise<boolean> {
  if (!IS_WIN) {
    const r = await runCmd("pgrep", ["-f", "gsv_server"], 10_000);
    return r.code === 0 && r.out.trim().length > 0;
  }
  const r = await runCmd("tasklist", ["/FI", "IMAGENAME eq gsv_server.exe", "/NH", "/FO", "CSV"], 10_000);
  return /gsv_server\.exe/i.test(r.out);
}

async function killEngine(host: string, port: number): Promise<{ ok: boolean; message: string }> {
  const up = await tcpOpen(host, port, 600);
  const running = up || await gsvProcessRunning();
  if (!running) {
    clearDeviceState();
    return { ok: true, message: "引擎本来就没在跑" };
  }
  const pids = await listeningPids(port);
  for (const pid of pids) {
    if (IS_WIN) await runCmd("taskkill", ["/PID", String(pid), "/T", "/F"], 20_000);
    else await runCmd("kill", ["-9", String(pid)], 10_000);
  }
  if (!pids.length && IS_WIN) await runCmd("taskkill", ["/IM", "gsv_server.exe", "/F", "/T"], 20_000);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (!(await tcpOpen(host, port, 400)) && !(await gsvProcessRunning())) {
      clearDeviceState();
      return { ok: true, message: "旧引擎已停止" };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false, message: "旧引擎 20 秒内没停下来" };
}

async function changeRefer(base: string, parentCfg: any): Promise<{ ok: boolean; message: string }> {
  const ref = String(parentCfg?.ref_audio || "").trim();
  const prompt = String(parentCfg?.prompt_text || "");
  if (!ref || !prompt.trim()) return { ok: false, message: "配置里没有参考音或参考文本" };
  try {
    const r = await fetch(`${base}/change_refer`, {
      method: "POST",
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
export function spawnEngineDirect(parentCfg: any): { ok: boolean; reason?: string; pid?: number } {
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
    child.unref();
    return { ok: true, pid: child.pid };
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
  const runningDev = online ? ((state?.device ? normalizeDeviceValue(state.device) : "") || deviceFromArgs(parentCfg) || "") : "";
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
  const ep = gsvEndpoint(parentCfg);
  const logPath = String(gsv.log || "");

  // 2) 引擎在线且运行的就是目标设备 → 不用重启
  const health = await fetchHealth(ep.base);
  const online = isReady(health);
  const state = readDeviceState();
  const runningDev = online ? (normalizeDeviceValue(state?.device) || oldDev) : "";
  if (online && runningDev === target && !changed) {
    const message = `引擎已经在 ${label} 上运行，无需重启`;
    lastSwitch = { device: target, at: Date.now(), restarted: false, message };
    return { ok: true, switched: false, device: target, label, message, ms: 0, state: { parent: parentCfg } };
  }

  // 3) 停旧引擎
  const killed = await killEngine(ep.host, ep.port);
  if (!killed.ok) {
    const message = `已保存为 ${label}，但旧引擎没停下来（${killed.message}）`;
    lastSwitch = { device: target, at: Date.now(), restarted: false, message };
    return { ok: false, error: message };
  }

  // 4) 叫父插件用新参数拉起引擎（父插件没提供入口时自己 spawn）
  let ensuredOk = false;
  let ensuredReason = "";
  if (hooks.ensureEngine) {
    try {
      const r = await hooks.ensureEngine();
      ensuredOk = typeof r === "boolean" ? r : r?.ok !== false;
      ensuredReason = typeof r === "object" && r?.reason ? String(r.reason) : "";
    } catch (error: any) {
      ensuredReason = String(error?.message ?? error);
    }
  } else {
    const sp = spawnEngineDirect(parentCfg);
    ensuredOk = sp.ok;
    ensuredReason = sp.reason || "";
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
    lastSwitch = { device: target, at: Date.now(), restarted: false, message };
    log(message);
    return { ok: false, error: message };
  }

  // 6) 同步默认参考音并记下运行设备
  const refer = await changeRefer(ep.base, parentCfg);
  const pids = await listeningPids(ep.port);
  writeDeviceState(target, pids[0] || 0);
  const ms = Date.now() - started;
  const message = `已切换到 ${label} 运行（${(ms / 1000).toFixed(1)} 秒就绪）`;
  lastSwitch = { device: target, at: Date.now(), restarted: true, message };
  log(`设备切换 ${oldDev} → ${target} 成功，用时 ${ms}ms${refer.ok ? "，默认参考音已同步" : "，参考音未同步：" + refer.message}`);
  return { ok: true, switched: true, device: target, label, message, ms, refer, state: { parent: parentCfg } };
}
