#!/usr/bin/env node
/**
 * Fush Vue MCP Server
 * 
 * 这个MCP服务器允许Codex通过Chrome扩展来分析和控制浏览器页面
 * 
 * 功能：
 * - 获取当前页面信息（URL、标题、DOM结构等）
 * - 获取网络请求/API调用记录
 * - 获取Vue Router路由信息
 * - 注入和管理Hook脚本
 * - 获取Hook捕获的数据
 * - 控制页面导航
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createServer as createHttpServer } from "node:http";
import { createConnection as netConnect } from "node:net";
import { execFileSync } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { WebSocketServer, WebSocket } from "ws";
import {browserState, browserClient, pendingRequests, WS_PORT, HTTP_PORT, wsPortRetries, resolveWsReady, wsReady, probePortInUse, handleWsPortConflict, wss, currentPort, serverHeartbeat, initWebSocketServer, rejectAllPending, handleBrowserMessage, BROWSER_WAIT_TIMEOUT, BROWSER_WAIT_INTERVAL, isBrowserConnected, waitForBrowser, sendToBrowserRetry, SIDE_EFFECT_CMDS, isSideEffectCommand, sendToBrowser } from "./transport.js";
import {
  detectLoginWall,
  flattenJsonPaths,
  jsonSimilarity,
  tryParseJson,
  judgeUnauthorized,
  FRAMEWORK_FINGERPRINTS,
  SENSITIVE_ROUTE_RE,
  MODULE_PATH_RE,
  API_PATH_RE,
  RESOURCE_EXT_RE,
  NOISE_PATH_RE,
  normalizePath,
  getJSChunksCached,
  _tlsEnvPrev,
  enterInsecureTls,
  exitInsecureTls,
  TLS_ERR_RE,
  BASE_CFG_RE,
  CDN_ASSET_HOST_RE,
  normalizeBaseCfg,
  errDetail,
  safeFetch,
  anonFetchWithServerFallback,
  fetchChunkText,
  SAAS_PRODUCT_FINGERPRINTS,
  detectSaasProducts,
  isWriteLikeApi,
  extractLazyChunkNames,
  KEY_ASSIGN_RE,
  HEX_KEY_RE,
  SOURCEMAP_RE,
  extractChunkKeysFromCode,
  SENSITIVE_PATTERNS,
  analyzeSensitiveData,
  maskSensitiveData,
} from "./helpers.js";

import { register_page_tools } from "./tools/page.js";
import { register_vue_tools } from "./tools/vue.js";
import { register_api_tools } from "./tools/api.js";
import { register_security_tools } from "./tools/security.js";
import { register_scripts_tools } from "./tools/scripts.js";
import { register_crypto_tools } from "./tools/crypto.js";
import { register_quick_tools } from "./tools/quick.js";
import { register_debug_tools } from "./tools/debug.js";
import { resolveCapSelection, installToolSurface, loadCapsData } from "./tool-caps.js";



// ============== MCP 服务器 ==============
// V4.9.38：服务端版本单一事实源——MCP serverInfo 与 /health 共用。
// 版本六处之一定义在这里（tool_findings.js 的 --check 会校验它）；
// 改版本时只改这一处 + manifest/package/README/dist（build 生成）。
const SERVER_VERSION = "4.9.51";
// V4.9.51：与 tools/page.ts 的 PROJECT_ROOT 同口径（bundle 入口 __dirname = mcp-server/dist → 上两级为项目根）
const PROJECT_ROOT = (() => { try { return path.resolve(__dirname, "..", ".."); } catch { return process.cwd(); } })();

// V4.9.51：工具面控制（默认全量；--caps / ADB_CAPS 选分组；--slim / ADB_SLIM 压缩工具描述）
const CAP_SELECTION = resolveCapSelection();
let toolSurfaceInfo: { total: number; registered: number; skipped: number; slimmed: number; paramsSlimmed: number; caps: string | null; slim: boolean } | null = null;

// V4.9：工厂化——每个 MCP 会话持有独立 McpServer 实例（stdio 单会话 / HTTP 多会话），
// 共享模块级 browserState 与浏览器 WebSocket 桥；解决多个 AI 客户端抢 9527 单例的问题。
function createServer(): McpServer {
    const server = new McpServer({
        // serverInfo.name —— MCP 握手时自报的身份，客户端（Claude/Codex/Trae）连接信息里显示的就是它。
        // 与 package.json / 仓库名 / manifest 显示名保持一致。
        name: "fush-vue-mcp",
        version: SERVER_VERSION
    });

    // V4.9.51：接管 server.tool（必须在 register_* 之前）——按 --caps 过滤、按 --slim 压描述
    const surface = installToolSurface(server, CAP_SELECTION);

    // ============== 工具注册（按域分文件，见 tools/*.ts） ==============
register_page_tools(server);
register_vue_tools(server);
register_api_tools(server);
register_security_tools(server);
register_scripts_tools(server);
register_crypto_tools(server);
register_quick_tools(server);
register_debug_tools(server);

    // V4.9.51：doctor 诊断工具（服务端 + 扩展 + 环境一次看全）
    server.tool(
        "doctor",
        "诊断当前 MCP 服务与浏览器扩展状态（V4.9.51）：服务版本/pid/工具面（--caps/--slim 生效情况）、Node 版本、浏览器 WS 连接、扩展版本与权限/关键 API（downloads 等）、标签页概况、ADB_FILE_ROOT 白名单、native host 注册状态、已知问题与建议。一次调用排查“为什么工具不生效/版本没更新/权限缺失”",
        {
            tab_id: z.number().int().optional().describe("可选：标签页 ID（仅回显，不改变诊断范围）"),
            hostname: z.string().optional().describe("可选：hostname（仅回显，不改变诊断范围）")
        },
        async () => {
            const checks: any[] = [];
            const problems: string[] = [];
            const warnings: string[] = [];
            let ok = true;
            const add = (name: string, level: "info" | "warn" | "fail", passed: boolean, detail: string) => {
                checks.push({ name, level, ok: !!passed, detail });
                if (level === "fail" && !passed) { ok = false; problems.push(`${name}: ${detail}`); }
                if (level === "warn" && !passed) warnings.push(`${name}: ${detail}`);
            };
            const mode = (process.argv.includes("--http") || process.env.MCP_HTTP === "1") ? "http" : "stdio";
            const serverInfo: any = {
                version: SERVER_VERSION, pid: process.pid, uptimeSec: Math.round(process.uptime()), mode,
                wsPort: currentPort, httpPort: HTTP_PORT, browserConnected: browserState.connected,
                node: process.version,
                activeSessions: httpSessions.size, pendingRequests: pendingRequests.size,
                toolSurface: toolSurfaceInfo, caps: CAP_SELECTION.caps ? CAP_SELECTION.caps.join(",") : "all", slim: CAP_SELECTION.slim
            };
            add("mcp-server", "info", true, `v${SERVER_VERSION} pid=${process.pid} mode=${mode}`);
            // V4.9.51（2026-12-18）：环境体检补 Node 版本（package.json engines >=18）
            const nodeVer = process.versions.node || "未知";
            const nodeMajor = parseInt(String(nodeVer).split(".")[0], 10) || 0;
            add("node-version", "warn", nodeMajor >= 18, nodeMajor >= 18 ? `Node ${nodeVer}（要求 >=18）` : `Node ${nodeVer} 低于要求 >=18——请升级 Node`);
            add("browser-ws", "fail", !!browserState.connected, browserState.connected ? `已连接（ws 端口 ${currentPort}）` : `浏览器扩展未连接（ws 端口 ${currentPort}）——确认 Edge 开着、扩展已加载并启用`);
            let ext: any = null;
            try {
                ext = await sendToBrowser("GET_DIAGNOSTICS", {}, 5000);
            } catch (e: any) {
                ext = { error: String((e && e.message) || e).slice(0, 200) };
            }
            if (ext && !ext.error) {
                add("extension", "fail", true, `${ext.extension?.name || "?"} v${ext.extension?.version || "?"}（manifest v${ext.extension?.manifestVersion || "?"}）`);
                const verOk = String(ext.extension?.version || "") === SERVER_VERSION;
                add("version-match", "warn", verOk, verOk ? `扩展与 MCP 服务同为 v${SERVER_VERSION}` : `扩展 v${ext.extension?.version} ≠ MCP 服务 v${SERVER_VERSION}——请重载扩展（reload_extension）或重启服务`);
                const permList: string[] = (ext.permissions && ext.permissions.permissions) || [];
                const required = ["storage", "scripting", "tabs", "cookies", "debugger", "webRequest"];
                const missingPerms = required.filter(p => !permList.includes(p));
                add("permissions-core", "fail", missingPerms.length === 0, missingPerms.length ? `缺少权限: ${missingPerms.join(", ")}` : `核心权限齐全（${required.join(", ")}）`);
                const dl = !!(ext.apis && ext.apis.downloads);
                add("downloads-permission", "warn", dl, dl ? "downloads 权限已生效（get_downloads 可用）" : "downloads 权限未生效（get_downloads 不可用）——重载扩展；若仍缺失检查 manifest.permissions");
                add("tabs", "info", (ext.tabs?.count || 0) > 0, `标签页 ${ext.tabs?.count || 0} 个（http(s) ${ext.tabs?.httpCount || 0} 个）；活动: ${(ext.tabs?.active || []).map((t: any) => String(t.url || "").slice(0, 80)).join(" | ") || "无"}`);
            } else {
                add("extension", "fail", false, `扩展自检失败: ${(ext && ext.error) || "未知错误"}`);
            }
            let fileRoot: any = { active: false };
            const frRaw = String(process.env.ADB_FILE_ROOT || "").trim();
            if (frRaw) {
                // V4.9.51 修复：与 resolveSafeUserPath 同一根（项目根），不再用 process.cwd()（原生启动器 cwd=mcp-server 时会错位）
                const fr = path.isAbsolute(frRaw) ? path.resolve(frRaw) : path.resolve(PROJECT_ROOT, frRaw);
                let exists = false; try { exists = fs.existsSync(fr); } catch (e) { exists = false; }
                fileRoot = { active: true, configured: frRaw, resolved: fr, exists };
                add("file-root", "warn", exists, exists ? `ADB_FILE_ROOT=${fr}（file_path 仅允许该目录内）` : `ADB_FILE_ROOT=${fr} 不存在——file_path 会被拒绝，请创建目录或修正环境变量`);
            } else {
                add("file-root", "info", true, "未设置 ADB_FILE_ROOT（file_path 无白名单限制——默认兼容旧行为；防提示注入建议设置）");
            }
            // V4.9.51h（2026-12-18 续）：鉴权姿态（可选 token；默认匿名兼容旧客户端）——只提示不阻断
            const httpAuthOn = !!String(process.env.ADB_HTTP_TOKEN || "").trim();
            const wsAuthOn = !!String(process.env.ADB_WS_TOKEN || "").trim();
            const authOn = httpAuthOn && wsAuthOn;
            add("auth", "warn", authOn,
                authOn ? "HTTP Bearer Token + WS Token 已启用"
                    : `${httpAuthOn ? "HTTP Token 已启用" : "HTTP /mcp 未设 ADB_HTTP_TOKEN（匿名可调）"}；${wsAuthOn ? "WS Token 已启用" : "WS 桥未设 ADB_WS_TOKEN（匿名可连）"}——仅本机回环 + Host/Origin 校验，本机其他进程可直连。可选收紧：设 ADB_HTTP_TOKEN（客户端加 Authorization: Bearer <token>）与 ADB_WS_TOKEN（扩展 storage.local.adb_ws_token 同值）后重启服务/重连；详见 SECURITY.md。默认保持匿名以兼容旧客户端`);
            add("tool-surface", "info", true, toolSurfaceInfo ? `${toolSurfaceInfo.registered}/${toolSurfaceInfo.total} 工具（caps=${toolSurfaceInfo.caps || "all"}${toolSurfaceInfo.slim ? `，slim=on（工具描述 ${toolSurfaceInfo.slimmed} + 参数描述 ${toolSurfaceInfo.paramsSlimmed} 压缩）` : ""}）` : "工具面信息尚未初始化（尚无 MCP 会话）");
            // V4.9.51（2026-12-18）：native launcher 注册体检（仅 Windows；缺失只 warn，不影响手动启动）
            if (process.platform === "win32") {
                const hostJson = path.join(PROJECT_ROOT, "native-messaging-host.json");
                let hostJsonExists = false, hostManifestOk = false;
                try {
                    hostJsonExists = fs.existsSync(hostJson);
                    if (hostJsonExists) {
                        const mj = JSON.parse(fs.readFileSync(hostJson, "utf8"));
                        hostManifestOk = !!(mj && mj.name === "com.adb.http_launcher" && typeof mj.path === "string" && fs.existsSync(mj.path));
                    }
                } catch { /* 忽略 */ }
                // 注意：不要用 reg.exe + utf8 解码比较——reg 输出走控制台代码页，中文路径会乱码 → 误报“路径不一致”。
                // 改由一次 PowerShell 读取并比较（路径以 env 传入，输出仅 ASCII 状态 token）。
                const ps = "$keys=@(@('Edge','HKCU:\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.adb.http_launcher'),@('Chrome','HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.adb.http_launcher')); $want=$env:ADB_DOCTOR_HOST_JSON; foreach($p in $keys){ $v=$null; try { $v=(Get-ItemProperty -Path $p[1] -ErrorAction Stop).'(default)' } catch {}; if($v){ if($v -eq $want){ Write-Output ($p[0]+'|ok') } else { Write-Output ($p[0]+'|mismatch') } } else { Write-Output ($p[0]+'|missing') } }";
                let psOut = "";
                try {
                    psOut = String(execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 8000, env: { ...process.env, ADB_DOCTOR_HOST_JSON: hostJson } }) || "");
                } catch { psOut = ""; }
                const states: Record<string, string> = {};
                for (const line of psOut.split(/\r?\n/)) { const m = /^(Edge|Chrome)\|(ok|mismatch|missing)$/.exec(line.trim()); if (m) states[m[1]] = m[2]; }
                const okBrowsers = ["Edge", "Chrome"].filter((b) => states[b] === "ok");
                const mismatch = ["Edge", "Chrome"].filter((b) => states[b] === "mismatch");
                const missing = ["Edge", "Chrome"].filter((b) => states[b] !== "ok" && states[b] !== "mismatch");
                const nativeOk = okBrowsers.length === 2 && hostManifestOk;
                add("native-host", "warn", nativeOk,
                    nativeOk ? `已注册并校验 2/2（${okBrowsers.join("、")}）`
                        : `未全部校验通过（匹配: ${okBrowsers.join("、") || "无"}${mismatch.length ? `；路径不一致: ${mismatch.join("、")}` : ""}${missing.length ? `；未注册/读不到: ${missing.join("、")}` : ""}；native-messaging-host.json: ${hostManifestOk ? "有效" : hostJsonExists ? "无效（path 不存在或内容不对）" : "无"}）——如需“开插件即自动拉起 HTTP 服务”，运行 install-native-launcher.bat；不影响手动启动`);
            } else {
                add("native-host", "info", true, "非 Windows：native launcher 仅 Windows 实现（服务端仍可手动启动）");
            }
            return {
                content: [{ type: "text", text: JSON.stringify({ ok, version: SERVER_VERSION, server: serverInfo, extension: (ext && !ext.error) ? ext : { error: (ext && ext.error) || null }, fileRoot, checks, problems, warnings, hints: problems.length ? ["按 problems 逐项修复后重跑 doctor；版本不一致时先 build → 重启服务 → reload_extension"] : warnings.length ? ["无失败项，但有 warnings → 按 warnings 逐项检查（auth 鉴权 / native host / downloads 权限 / 版本匹配等）；其余正常"] : ["一切正常；若单个工具异常，看该工具返回体中的 note/warning/actionVerify"] }, null, 1) }]
            };
        }
    );

    // 启动日志只在首个 server 实例打印一次（stdout 留给 stdio 协议，日志走 stderr）
    if (!toolSurfaceInfo) {
        const total = surface.registered.length + surface.skipped.length;
        toolSurfaceInfo = {
            total,
            registered: surface.registered.length,
            skipped: surface.skipped.length,
            slimmed: surface.slimmed,
            paramsSlimmed: surface.paramsSlimmed,
            caps: CAP_SELECTION.caps ? CAP_SELECTION.caps.join(",") : null,
            slim: CAP_SELECTION.slim
        };
        if (CAP_SELECTION.caps || CAP_SELECTION.slim) {
            console.error(`[MCP] 工具面: ${surface.registered.length}/${total} 工具${CAP_SELECTION.caps ? `（caps=${CAP_SELECTION.caps.join(",")}）` : ""}${CAP_SELECTION.slim ? `；slim 压缩 ${surface.slimmed} 条工具描述 + ${surface.paramsSlimmed} 个参数描述` : ""}；可用分组: ${Object.keys(loadCapsData().groups || {}).join(", ")}`);
        } else {
            console.error(`[MCP] 工具面: 全量 ${surface.registered.length} 工具（未启用 --caps/--slim）`);
        }
    }

return server;
}

// ============== V4.9：Streamable HTTP 传输（多 AI 客户端共享一个服务端实例） ==============
// 竞品架构吸收：MCP 服务支持常驻 HTTP 模式，多个客户端（Claude Code 多会话 / Codex / Codex 等）
// 各自建立独立 MCP 会话（session），共享同一个浏览器 WebSocket 桥——根治多会话抢 9527 的问题。
// 启动方式：node dist/index.js --http  （或环境变量 MCP_HTTP=1）
// 端口：MCP_HTTP_PORT 环境变量，默认 18080。仅监听 127.0.0.1。
const httpSessions = new Map<string, StreamableHTTPServerTransport>();
// V4.9.1：会话活跃时间（审计 L4——回收失联客户端残留的会话）
const httpSessionActivity = new Map<string, number>();
// V4.9.46（审计 A4）：无状态降级计数（/health 暴露，便于判断客户端是否长期停留在降级路径）
let statelessFallbacks = 0;

async function startHttpMcpServer(): Promise<void> {
  // 会话回收：每 10 分钟清理 30 分钟无请求的会话（客户端崩溃/Ctrl+C 不发 DELETE 的残留）
  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [sid, at] of httpSessionActivity) {
      if (now - at > 30 * 60 * 1000) {
        const t = httpSessions.get(sid);
        try { t?.close(); } catch { /* 忽略 */ }
        httpSessions.delete(sid);
        httpSessionActivity.delete(sid);
        console.error(`[MCP-HTTP] 回收空闲会话 ${sid.slice(0, 8)}...`);
      }
    }
  }, 10 * 60 * 1000);
  (reaper as any).unref?.();

  // V4.9.12：HTTP 端点 token 认证（可选启用）——设 ADB_HTTP_TOKEN 环境变量后，
    // /mcp 要求 Authorization: Bearer <token>（/health 豁免）。未设置时保持匿名可用（本机回环 +
    // Host/Origin 校验已挡外部与恶意网页），启动日志会提示。适配配置见 README「安全」节。
  const HTTP_TOKEN = String(process.env.ADB_HTTP_TOKEN || '').trim();
  if (HTTP_TOKEN) {
        console.log(`[MCP-HTTP] ✅ Token 认证已启用（Bearer 校验，/health 豁免）`);
  } else {
        console.log(`[MCP-HTTP] ⚠️ 未设 ADB_HTTP_TOKEN——/mcp 匿名可用（仅 Host/Origin 校验，本机任意进程可直连）`);
  }

  const httpServer = createHttpServer(async (req, res) => {
        // V4.9.1：DNS rebinding 防护（审计 M2）——Host 必须为本机，Origin（若存在）必须为本机来源。
        // 防恶意网页通过域名重绑定直连 /mcp 调用 execute_script 等工具。
    const hostHeader = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHeader)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: invalid Host header' }));
      return;
    }
    const originHeader = req.headers.origin;
    if (originHeader && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(originHeader))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: cross-origin request rejected' }));
      return;
    }

        // Token 认证（V4.9.12，可选）：设 ADB_HTTP_TOKEN 后 /mcp 需 Bearer；/health 与 OPTIONS 预检豁免
    const isHealthPath = req.url === '/health' || req.url?.startsWith('/health?');
    if (HTTP_TOKEN && !isHealthPath && req.method !== 'OPTIONS') {
      const auth = String(req.headers.authorization || '');
      const expected = `Bearer ${HTTP_TOKEN}`;
      // 恒时比较（防时序侧信道；timingSafeEqual 要求等长，长度不等直接判否）
      const authBuf = Buffer.from(auth);
      const expBuf = Buffer.from(expected);
      const tokenOk = authBuf.length === expBuf.length && timingSafeEqual(authBuf, expBuf);
      if (!tokenOk) {
                console.error(`[MCP-HTTP] ⛔ 拒绝无有效 token 的请求（${req.method} ${req.url}）`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid Bearer token (set ADB_HTTP_TOKEN on server, send Authorization: Bearer <token>)' }));
        return;
      }
    }

        // 健康检查（供用户/脚本确认服务与扩展连接状态）
    if (req.url === '/health' || req.url?.startsWith('/health?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        // V4.9.38（批 4 审计 D-01 🔴）：/health 必须带 **version + pid**——
        // native launcher 原来只认 HTTP 200，于是"旧进程还在跑"与"新版本已生效"同形，
        // 新 build 静默不生效（START_HERE:61 记过同型事故：六处已是 4.9.34，运行中仍返 4.9.33）。
        // 现在 launcher 会拿这里的 version 与 mcp-server/package.json 比对，不一致就报 version-mismatch。
        version: SERVER_VERSION,
        pid: process.pid,
        browserConnected: browserState.connected,
        wsPort: currentPort,
        activeSessions: httpSessions.size,
        // V4.9.46（审计 A4）：无状态降级累计次数——客户端旧 session 失效后每次 tools/call 都会
        // 走无状态路径（每次重建 94 工具 server）。这个计数可观测"是否一直在降级"。
        statelessFallbacks,
        // V4.9.51：工具面（--caps/--slim 生效情况；便于客户端/诊断一眼看出"只暴露了哪些分组"）
        tools: toolSurfaceInfo ? toolSurfaceInfo.registered : null,
        caps: CAP_SELECTION.caps ? CAP_SELECTION.caps.join(",") : "all",
        slim: CAP_SELECTION.slim,
        mode: 'http'
      }));
      return;
    }

    if (!req.url?.startsWith('/mcp')) {
            // V4.9.6.2：404 一律返回 JSON——实测 Claude Code 的 OAuth 探测拿到纯文本 404 会当
            // "OAuth 错误响应"去 JSON.parse 并报 "SDK auth failed: ... Unexpected identifier Not" 噪音
            // （功能不受影响，但 /mcp 面板显示不干净）。JSON 404 让无 OAuth 的判定干净落定。
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: 'not_found',
        message: 'This MCP server uses no OAuth (local anonymous). Use POST /mcp (Streamable HTTP).',
        mcp_endpoint: '/mcp',
        health: '/health'
      }));
      return;
    }

        // 读取请求体
    let body: any = undefined;
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (chunks.length > 0) {
                    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }
    }

    try {
      const sid = req.headers['mcp-session-id'] as string | undefined;
      let transport = sid ? httpSessions.get(sid) : undefined;
      if (sid && transport) httpSessionActivity.set(sid, Date.now());

      if (!transport) {
        if (req.method === 'POST' && isInitializeRequest(body)) {
                    // 新会话：独立的 transport + 独立的 McpServer 实例（工具集相同，共享浏览器桥与全局状态）
          const newTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id: string) => {
              httpSessions.set(id, newTransport);
              httpSessionActivity.set(id, Date.now());
            }
          });
          newTransport.onclose = () => {
            if (newTransport.sessionId) {
              httpSessions.delete(newTransport.sessionId);
              httpSessionActivity.delete(newTransport.sessionId);
            }
          };
          const sessionServer = createServer();
          await sessionServer.connect(newTransport);
          transport = newTransport;
        } else if (req.method === 'POST') {
          // V4.9.46：**会话丢失降级**——服务端重启（改代码/崩溃）或 30 分钟空闲回收后，
          // 客户端手里的 mcp-session-id 已失效。原实现返回 400 "No valid session ID provided"，
          // 而客户端（如 DSH / Claude）不会自动重新 initialize，只能报「会话过期」，得人工重连。
          // 现在改用**无状态 transport** 直接处理本次请求（MCP SDK 支持 sessionIdGenerator: undefined，
          // 每个请求独立、无握手），请求结束即丢弃 → 重启对客户端无感，也不污染 session 表。
          const statelessTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          const statelessServer = createServer();
          statelessFallbacks++;   // V4.9.46：可观测（/health 暴露）
          try {
            await statelessServer.connect(statelessTransport);
            await statelessTransport.handleRequest(req, res, body);
          } finally {
            try { await statelessServer.close(); } catch { /* 忽略 */ }
            try { await statelessTransport.close(); } catch { /* 忽略 */ }
          }
          return;
        } else {
          // V4.9.46（审计 A3）：GET（SSE 长连接）/ DELETE（关闭会话）无 session 时返回 **405**。
          // MCP 客户端把 400 当"请求错误"抛出并退避重连（日志噪音 + SSE 通道永久失效），
          // 把 405 当"服务端不提供 SSE"而优雅降级——规范要求用 405。
          res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed: this server is POST-only (no SSE stream)' },
            id: null
          }));
          return;
        }
      }

      await transport.handleRequest(req, res, body);
    } catch (error: any) {
      console.error('[MCP-HTTP] 请求处理失败:', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null
        }));
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.on('error', (err: any) => {
      if (err.code === 'EADDRINUSE') {
                console.error(`[MCP] ❌ HTTP 端口 ${HTTP_PORT} 被占用——可能已有另一个 HTTP 模式实例在运行。`);
        console.error(`[MCP]    多客户端请共享同一实例；或设置环境变量 MCP_HTTP_PORT 使用其他端口。`);
        process.exit(1);
      }
      reject(err);
    });
    httpServer.listen(HTTP_PORT, '127.0.0.1', () => resolve());
  });
}

// ============== 启动服务器 ==============
async function main() {
    // 先初始化WebSocket服务器（stdio 模式下后台进行，不阻塞 MCP 握手——Claude Code 的握手超时很短，
  // 若因端口冲突重试导致握手延迟，会被判超时放弃连接，进程则沦为无人连接的孤儿）
  const wsInit = initWebSocketServer();

  const useHttp = process.argv.includes('--http') || process.env.MCP_HTTP === '1';
  if (useHttp) {
        // HTTP 模式：等 WS 就绪再对外服务（HTTP 客户端容忍度高；也避免"先报已启动后退出"的假窗口，审计 L5）
    await wsInit;
    await wsReady;
    await startHttpMcpServer();
        console.error("[MCP] Fush Vue MCP 服务器已启动 (HTTP 模式，多客户端共享)");
        console.error(`[MCP] MCP 端点: http://127.0.0.1:${HTTP_PORT}/mcp  健康检查: http://127.0.0.1:${HTTP_PORT}/health`);
    console.error("[MCP] 等待浏览器扩展连接到 ws://localhost:" + currentPort);
    return;
  }

  // stdio 模式：立即连接（协议握手优先），WS 绑定/重试在后台继续；
    // 若端口最终冲突失败，handleWsPortConflict 会 exit(1)——stdio 随之断开，客户端可感知
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[MCP] Fush Vue MCP 服务器已启动 (stdio 模式)");
  console.error("[MCP] 等待浏览器扩展连接到 ws://localhost:" + currentPort);
}

main().catch((error) => {
  console.error("[MCP] 启动失败:", error);
  process.exit(1);
});
