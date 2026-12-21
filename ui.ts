/*! 设置页渲染：读 views/settings.html，把首屏状态塞进 window.__HUB_STATE__，省一次请求。 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HERE } from "./config.ts";

function escapeJson(value: any): string {
  return JSON.stringify(value ?? {})
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const FALLBACK = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>翻唱</title></head>
<body style="font:15px system-ui;padding:24px"><h1>翻唱</h1>
<p>设置页模板 views/settings.html 没找到，先看接口：<code>POST /plugins/voice-gsv/hub/api/state</code></p>
<script>window.__HUB_STATE__ = /*__HUB_STATE__*/null;</script></body></html>`;

export function settingsTemplatePath(): string {
  return join(HERE, "views", "settings.html");
}

export function renderSettingsHtml(state: any, message = ""): string {
  const file = settingsTemplatePath();
  let html = FALLBACK;
  try {
    if (existsSync(file)) html = readFileSync(file, "utf8");
  } catch {
    html = FALLBACK;
  }
  let out = html.replace("/*__HUB_STATE__*/null", () => escapeJson(state));
  if (message) {
    out = out.replace("<!--__HUB_MESSAGE__-->", () => `<div class="notice err">${String(message).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string))}</div>`);
  }
  return out;
}
