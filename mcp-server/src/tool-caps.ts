/**
 * V4.9.51：工具面控制（--caps / --slim）—— 先量后改。
 *
 * 实测背景（2026-12-16）：100 个工具的 tools/list = 79,317 字符（约 112KB，粗估 ~3.3 万 token），
 * 其中工具描述 16,868 字符；对"只想点几下/看个页面"的会话是纯固定开销。
 * 本模块提供两个**可选**开关（默认全量，兼容旧客户端）：
 *   --caps=core[,network,...] / 环境变量 ADB_CAPS=core,network  只暴露所选分组的工具（合并去重）
 *   --slim / 环境变量 ADB_SLIM=1                              保留全部工具，但把工具 description 压缩为
 *                                                              首句（≤110 字符）——参数级 describe 不动
 * 分组表在 `mcp-server/tool-caps-data.json`（纯 JSON，测试与运行时共用同一份；新增工具必须补进至少一个分组，
 * `temp/test_v4951_tool_caps.js` 会校验"分组并集 == 已注册工具"）。
 *
 * 设计原则：不改变默认行为；unknown 分组忽略并告警；`all`/`*` 等价全量；只裁 tools/list 可见面与描述，
 * 不改变命令/派发链与客户端逻辑（被裁掉的工具若被调用，SDK 会按"未知工具"报错——这是预期语义）。
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface CapsData {
    version?: number;
    note?: string;
    groups: Record<string, string[]>;
}

export interface CapSelection {
    /** null = 全量（默认）；非空 = 仅这些分组并集 */
    caps: string[] | null;
    slim: boolean;
    source: string;
}

let cached: CapsData | null = null;

/** 读取分组表（`mcp-server/tool-caps-data.json`；dist/src 两种入口都按 `../tool-caps-data.json` 找） */
export function loadCapsData(): CapsData {
    if (cached) return cached;
    try {
        // 入口有两处：dist/index.bundle.cjs（__dirname=dist）与 dist/index.js（__dirname=dist），
        // 以及 tsx 直跑 src/index.ts（__dirname=src）——统一向上一级找 mcp-server/tool-caps-data.json
        const p = path.join(__dirname, "..", "tool-caps-data.json");
        const raw = fs.readFileSync(p, "utf8");
        const j = JSON.parse(raw);
        cached = { groups: (j && j.groups) || {} };
    } catch (e) {
        console.error(`[MCP] ⚠️ 读取 tool-caps-data.json 失败（--caps 将退化为全量）: ${String((e && (e as any).message) || e).slice(0, 120)}`);
        cached = { groups: {} };
    }
    return cached;
}

/** 解析命令行/环境变量中的工具面选择（纯函数，便于测试） */
export function resolveCapSelection(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): CapSelection {
    let raw = "";
    let source = "";
    const idx = argv.findIndex(a => a === "--caps" || a.startsWith("--caps="));
    if (idx >= 0) {
        const a = argv[idx];
        raw = a.includes("=") ? a.slice(a.indexOf("=") + 1) : String(argv[idx + 1] || "");
        source = "--caps";
    } else if (env.ADB_CAPS) {
        raw = String(env.ADB_CAPS);
        source = "ADB_CAPS";
    }
    const slim = argv.includes("--slim") || /^(1|true|yes|on)$/i.test(String(env.ADB_SLIM || ""));
    if (!raw.trim()) return { caps: null, slim, source: slim ? (argv.includes("--slim") ? "--slim" : "ADB_SLIM") : "" };
    const data = loadCapsData();
    const groups = data.groups || {};
    const names = Object.keys(groups);
    const req = raw.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    const valid: string[] = [];
    const unknown: string[] = [];
    for (const g of req) {
        if (g === "all" || g === "*") return { caps: null, slim, source };
        if (groups[g]) { if (!valid.includes(g)) valid.push(g); } else unknown.push(g);
    }
    if (!valid.length) {
        console.error(`[MCP] ⚠️ ${source}=${raw} 没有有效分组（可用: ${names.join(", ")} 或 all）——本次按全量工具暴露`);
        return { caps: null, slim, source };
    }
    if (unknown.length) console.error(`[MCP] ⚠️ ${source} 忽略未知分组: ${unknown.join(", ")}（可用: ${names.join(", ")} 或 all）`);
    return { caps: valid, slim, source };
}

/** 某工具是否在所选分组内（caps=null 恒 true） */
export function isToolAllowed(name: string, caps: string[] | null): boolean {
    if (!caps) return true;
    const groups = loadCapsData().groups || {};
    return caps.some(g => (groups[g] || []).includes(name));
}

/** --slim：把工具 description 压成首句（≤maxLen 字符；无句号则截断加省略号） */
export function slimDescription(desc: string, maxLen = 110): string {
    if (typeof desc !== "string") return desc;
    let s = desc.replace(/\s+/g, " ").trim();
    // 取首句（中文句号/英文句号+空格/换行；避免把 "e.g." 之类截坏——首句只在足够长的句号处切）
    const cut = s.search(/[。！？]/);
    if (cut >= 0 && cut + 1 <= maxLen) s = s.slice(0, cut + 1);
    if (s.length > maxLen) s = s.slice(0, maxLen - 1).replace(/[，,；;：:\s]+$/, "") + "…";
    return s;
}

/**
 * V4.9.51 修复（自评 #3）：参数级压缩——工具描述只占 tools/list 的一小部分，真正的大头是 485 个参数 describe。
 * 对 raw shape（`{ param: zodType }`）逐个把过长 describe 压成首句（≤maxLen）；校验语义不变（describe 只改文档）。
 * 注意：不处理 ZodObject（.shape 形态，本轮工具未使用）；失败时原样保留，绝不让 slim 破坏注册。
 */
export function slimParamSchema(schema: any, maxLen = 56): { schema: any; slimmed: number } {
    if (!schema || typeof schema !== "object") return { schema, slimmed: 0 };
    if (schema.shape && typeof schema.shape === "object") return { schema, slimmed: 0 };
    const out: any = {};
    let slimmed = 0;
    for (const k of Object.keys(schema)) {
        const v = schema[k];
        try {
            if (v && typeof v.describe === "function" && typeof v.description === "string" && v.description.length > maxLen) {
                const short = slimDescription(v.description, maxLen);
                if (short !== v.description) {
                    out[k] = v.describe(short);
                    slimmed++;
                    continue;
                }
            }
            out[k] = v;
        } catch (e) {
            out[k] = v;
        }
    }
    return { schema: out, slimmed };
}

/**
 * 给 McpServer 实例安装工具面过滤器（必须在 register_* 之前调用；会接管 server.tool）。
 * 返回实际注册/被裁掉的工具名，供启动日志与测试断言。
 */
export function installToolSurface(server: any, sel: CapSelection): { registered: string[]; skipped: string[]; slimmed: number; paramsSlimmed: number } {
    const orig = server.tool.bind(server);
    // 注意：返回的是**活对象**（调用方在 register_* 之后才读计数）——不能 return 里拷贝 primitive
    const state = { registered: [] as string[], skipped: [] as string[], slimmed: 0, paramsSlimmed: 0 };
    server.tool = (...args: any[]) => {
        const name = args[0];
        if (typeof name === "string" && !isToolAllowed(name, sel.caps)) {
            state.skipped.push(name);
            return undefined;
        }
        if (sel.slim && typeof args[1] === "string") {
            const before = args[1];
            args[1] = slimDescription(before);
            if (args[1] !== before) state.slimmed++;
        }
        if (sel.slim && args[2] && typeof args[2] === "object") {
            try {
                const ps = slimParamSchema(args[2]);
                if (ps.slimmed > 0) { args[2] = ps.schema; state.paramsSlimmed += ps.slimmed; }
            } catch (e) { /* 参数压缩失败不影响注册 */ }
        }
        if (typeof name === "string") state.registered.push(name);
        return orig(...args);
    };
    return state;
}
