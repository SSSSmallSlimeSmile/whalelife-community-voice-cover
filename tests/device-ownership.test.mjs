// node --experimental-test-module-mocks --test tests/device-ownership.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { isIPv4, isIPv6 } from "node:net";
import * as config from "../config.ts";

const pid = 731;
const port = 9880;
const exe = "C:\\Voice Engine\\gsv_server.exe";
const started = 1760000000000;
const ticks = String(621355968000000000n + BigInt(started) * 10000n + 9999n);
const info = { exe, started, ticks, cmd: '"C:\\Voice Engine\\gsv_server.exe" --port=9880 --host 0.0.0.0' };
const record = { exe, pid, port, started: ticks, at: new Date(started).toISOString() };
const parent = { gsv: { exe, port, host: "127.0.0.1" }, ref_audio: "mock", prompt_text: "mock" };
const ctx = { config: { read: async () => ({}), save: async () => {} } };

test("设备切换归属", async t => {
  const dir = resolve(".tmp");
  fs.mkdirSync(dir, { recursive: true });
  const data = fs.mkdtempSync(join(dir, "identity-"));
  const file = join(data, "started.json");
  const write = records => fs.writeFileSync(file, JSON.stringify(records));
  t.after(() => {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(data);
  });

  let state, queries, processes, kills, writes, posts, child, health, cfg, denyRead;
  function reset() {
    state = {};
    denyRead = false;
    queries = [];
    processes = [];
    kills = writes = posts = health = 0;
    child = Object.assign(new EventEmitter(), { pid, unref() {}, exitCode: null, signalCode: null });
    cfg = structuredClone(parent);
    write([]);
  }
  reset();

  // 所有系统进程、套接字、HTTP 和配置写入都由替身接管。未知命令直接报错。
  function spawn(cmd, args) {
    if (cmd === exe) return child;
    let out;
    if (cmd === "netstat") {
      const ids = queries.shift();
      assert.ok(ids, "unexpected netstat");
      out = "header\n" + ids.map(p => "TCP 127.0.0.1:9880 0.0.0.0:0 LISTENING " + p).join("\n");
    } else if (cmd === "powershell.exe" && args.at(-1).includes("taskkill.exe")) {
      assert.ok(args.at(-1).includes("Ticks.ToString() -cne '" + ticks + "'"));
      assert.ok(args.at(-1).includes("taskkill.exe /PID " + pid + " /T /F"));
      kills++;
      out = "OK";
    } else if (cmd === "powershell.exe") {
      const result = processes.shift();
      assert.ok(result, "unexpected process lookup");
      out = JSON.stringify(typeof result === "function" ? result() : result);
    } else if (cmd === "ss") {
      out = "header\n" + queries.shift().map(p =>
        'LISTEN 0 128 127.0.0.1:9880 0.0.0.0:* users:(("gsv_server",pid=' + p + ',fd=8))').join("\n");
    } else if (cmd === "ps") {
      out = pid + " 1";
    } else if (cmd === "tasklist") out = "no match";
    else assert.fail(cmd);
    const proc = new EventEmitter();
    proc.stdout = Object.assign(new EventEmitter(), { setEncoding() { return this; } });
    queueMicrotask(() => {
      proc.stdout.emit("data", out);
      proc.emit("close", 0);
    });
    return proc;
  }
  t.mock.module("node:child_process", { exports: { spawn } });
  t.mock.module("node:net", { exports: { isIPv4, isIPv6, createConnection() {
    const s = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
    queueMicrotask(() => s.emit("error"));
    return s;
  } } });
  t.mock.method(process, "kill", () => assert.fail("unexpected signal"));
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/change_refer")) posts++;
    return { ok: true, json: async () => ({ ready: ++health > 1 }) };
  });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    ms === 1500 ? queueMicrotask(fn) : timer(fn, ms, ...args));
  const load = async win => {
    const mod = t.mock.module("../config.ts", { exports: {
      ...config, IS_WIN: win, PARENT_DATA: data, readParentConfig: () => cfg, saveParentConfig() {},
      readIdentityFile(path) {
        if (denyRead) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        return config.readIdentityFile(path);
      },
      readDeviceState: () => state, clearDeviceState() { state = {}; },
      writeDeviceState(device, pid, extra) { writes++; state = { device, pid, ...extra }; return true; },
    } });
    const device = await import("../device.ts?win=" + win);
    mod.restore();
    return device;
  };
  const win = await load(true);
  let stats;
  t.mock.module("node:fs", { exports: {
    readlinkSync: () => "/opt/GSV/gsv_server",
    readFileSync(path) {
      if (path === "/proc/stat") return "btime " + (started / 1000 - 100);
      if (path.endsWith("/boot_id")) return "this";
      if (path.endsWith("/cmdline")) return "gsv_server\0--port\0" + port + "\0";
      if (path.endsWith("/stat")) return pid + " (name ) test) S " + "1 ".repeat(18) + stats.shift() + " 77";
      assert.fail(path);
    },
  } });
  const linux = await load(false);
  const own = (proc = info, evidence = {}, id = pid, cfg = parent) =>
    win.isOwnEngineProcess(proc, cfg, port, evidence, id);
  const matching = { pid, exe, started, ticks };

  await t.test("共享路径、端口、缺失字段、复用 PID 均不单独授权", () => {
    for (const bad of [pid, {}, { pid, started, exe }, { pid, started, ticks }, { ...matching, exe: "" },
      { ...matching, pid: String(pid) }, { ...matching, started: started - 1 }, { ...matching, ticks: "0" }]) {
      assert.equal(own(info, bad), false);
    }
    assert.equal(own(info, matching, pid + 1), false);
    assert.equal(own({ ...info, cmd: "" }, matching), true);
    assert.equal(own({ ...info, cmd: "" }), false);
    assert.equal(own(info, { ...matching, exe: "c:/VOICE ENGINE/GSV_SERVER.EXE" }), true);
    for (const path of ["", "gsv_server.exe", "other/gsv_server.exe", "C:/bad.exe"]) {
      assert.equal(own({ ...info, exe: path }, { ...matching, exe: path }, pid, { gsv: { exe: path } }), false);
    }
    assert.equal(own(info, matching, pid, { gsv: { exe: "C:/other/gsv_server.exe" } }), false);
    for (const cmd of ['--host="127.0.0.2"', "--host ::1", '--port 9880 -p "9999"', "--port=",
      "gsv_server\0--host\x00127.0.0.2\0", "--host 0.0.0.0 --port 90"]) {
      assert.equal(own({ ...info, cmd }, matching), false);
    }
  });

  await t.test("Ticks 精确到最后一位，±1.5 秒及其内外均不放行", () => {
    assert.equal(win.sameStarted(started, ticks, ticks), true);
    for (const delta of [1n, -1n, 14999999n, 15000000n, 15000001n, -15000000n]) {
      const other = String(BigInt(ticks) + delta);
      write([{ ...record, started: other }]);
      assert.equal(own(), false);
    }
    for (const bad of [[ticks], Number(ticks), "", "0", " " + ticks, "9".repeat(100)]) {
      assert.equal(win.sameStarted(started, bad), false);
    }
    write([record]);
    assert.equal(own(), true);
    assert.equal(own(info, {}, pid + 1), false);
    write([{ ...record, port: 9881 }]);
    assert.equal(own(), false);
  });

  await t.test("缺失、损坏、超限、目录、链接及轮转", () => {
    fs.unlinkSync(file);
    assert.deepEqual(win.readParentStartRecords(), { ok: true, list: [] });
    assert.equal(own(info, matching), true);
    denyRead = true;
    assert.equal(win.readParentStartRecords().ok, false);
    assert.equal(own(info, matching), false);
    denyRead = false;
    fs.mkdirSync(file);
    assert.equal(win.readParentStartRecords().ok, false);
    fs.rmdirSync(file);
    for (const raw of ["", "[", "{}", "null", " ".repeat(262144) + "[]"]) {
      fs.writeFileSync(file, raw);
      assert.equal(win.readParentStartRecords().ok, false);
      assert.equal(own(info, matching), false);
    }
    for (const bad of [null, {}, { ...record, pid: [pid] }, { ...record, pid: pid + 1, port: String(port) },
      { ...record, pid: pid + 1, started: [ticks] }, { ...record, pid: pid + 1, started: "bad" }]) {
      write([record, bad]);
      assert.equal(win.readParentStartRecords().ok, false);
    }
    const others = Array.from({ length: 20 }, (_, i) => ({ ...record, pid: pid + i + 1 }));
    write([record, ...others]);
    assert.equal(win.readParentStartRecords().ok, false);
    write(others);
    assert.equal(own(), false);
    write([{ ...record, started: undefined }]);
    assert.equal(own(), false);
    fs.unlinkSync(file);
    fs.symlinkSync(data, file, process.platform === "win32" ? "junction" : "dir");
    try { assert.equal(win.readParentStartRecords().ok, false); }
    finally { fs.unlinkSync(file); }
  });

  await t.test("Linux 逐滴答、区分大小写、排除上次开机", () => {
    const exe = "/opt/GSV/gsv_server";
    const proc = { exe, started: 123, bootId: "this", bootMs: started - 3000, cmd: "gsv_server\0--port=9880\0" };
    const check = (p = proc, st = {}) => linux.isOwnEngineProcess(p, { gsv: { exe } }, port, st, pid);
    const row = { ...record, exe, started: "123" };
    write([row]);
    assert.equal(check(), true);
    assert.equal(check({ ...proc, started: 124 }), false);
    assert.equal(check({ ...proc, exe: exe.toLowerCase() }), false);
    assert.equal(check({ ...proc, bootMs: started + 500 }), false);
    write([]);
    assert.equal(check(proc, { ...proc, pid, bootId: "previous" }), false);
    assert.equal(check(proc, { ...proc, pid }), true);
    assert.equal(linux.sameStarted(123, ticks), false);
  });

  await t.test("无需重启也不能把另一实例报为成功", async () => {
    reset();
    cfg.gsv.args = ["--device", "cpu", "--threads", "16"];
    health = 1;
    queries = [[pid], [pid]];
    processes = [info];
    assert.equal((await win.switchDevice("cpu", ctx)).ok, false);
    assert.deepEqual([kills, writes, posts], [0, 0, 0]);
  });

  await t.test("Linux 进程名含括号，复核时或发信号前第 22 字段变化", async () => {
    for (const sequence of [[123, 123, 124, 124], [123, 123, 123, 123, 124]]) {
      reset();
      cfg.gsv.exe = "/opt/GSV/gsv_server";
      write([{ ...record, exe: cfg.gsv.exe, started: "123" }]);
      queries = [[pid], [pid]];
      stats = sequence;
      const result = await linux.switchDevice("gpu", ctx);
      assert.match(result.error, /取消停止/);
      assert.deepEqual(stats, []);
      assert.deepEqual([kills, writes, posts], [0, 0, 0]);
    }
  });

  await t.test("停止前换 PID、换启动时间、记录失效或命令行冲突均取消", async () => {
    for (const fresh of [null, { ...info, ticks: String(BigInt(ticks) - 1n) },
      () => { write([]); return info; }, { ...info, cmd: "--port=9000" }]) {
      reset();
      write([record]);
      queries = [[pid], fresh ? [pid] : [pid + 1]];
      processes = [info, fresh];
      const result = await win.switchDevice("gpu", ctx);
      assert.match(result.error, /取消停止/);
      assert.deepEqual([kills, writes, posts], [0, 0, 0]);
    }
  });

  await t.test("ready 后无唯一 PID、换主、冲突、子进程退出或 PID 复用时不写入、不发参考音", async () => {
    reset();
    queries = [[], [pid], [pid]];
    processes = [info];
    const bare = await win.switchDevice("gpu", ctx, { ensureEngine: async () => ({ ok: true, pid }) });
    assert.match(bare.error, /未同步参考音/);
    assert.deepEqual([kills, writes, posts], [0, 0, 0]);
    for (const [ids, again, fresh] of [
      [[], [], info], [[pid, pid + 1], [], info], [[pid], [pid + 1], info], [[pid + 1], [pid + 1], info],
      [[pid], [pid], { ...info, ticks: String(BigInt(ticks) - 1n) }],
      [[pid], [pid], { ...info, cmd: "--host=::1" }], [[pid], [pid], { ...info, exe: "" }],
      [[pid], [pid], () => { child.exitCode = 0; return info; }],
    ]) {
      reset();
      queries = [[], ids, again];
      processes = [info, fresh];
      const result = await win.switchDevice("gpu", ctx);
      assert.match(result.error, /未同步参考音/);
      assert.deepEqual([kills, writes, posts], [0, 0, 0]);
    }
  });

  await t.test("父插件登记、钩子兜底、直接启动均能成功，旧引擎经复核只停一次", async () => {
    for (const mode of ["parent", "hook", "direct"]) {
      reset();
      state = matching;
      queries = [[pid], [pid], [pid], [pid]];
      processes = [info, info, info, info];
      const hooks = mode === "direct" ? {} : { ensureEngine: async () => {
        if (mode === "hook") return win.spawnEngineDirect(cfg);
        write([record]);
        return true;
      } };
      const result = await win.switchDevice("gpu", ctx, hooks);
      assert.equal(result.ok, true, result.error);
      assert.deepEqual([kills, writes, posts, state.ticks], [1, 1, 1, ticks]);
    }
  });
});
