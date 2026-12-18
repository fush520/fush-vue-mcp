// ===== 新增：浏览器控制功能 =====

// ============== CDP 真实交互（chrome.debugger）==============
// 合成事件（dispatchEvent）isTrusted=false，对带可信校验的站点（防自动化按钮、
// 受控组件）无效。chrome.debugger（CDP）产生的输入与真人操作同级（isTrusted=true），
// 并解锁全页截图能力。代价：attach 期间页面顶部短暂显示"正在调试"横幅——渗透场景可接受。
// 设计参照 chrome-devtools-mcp / mcp-chrome 的做法（CDP 真实输入 + 语义 DOM 快照）。

// V4.9.51d（调研 P0）：指针动作修饰键 → CDP Input.dispatchMouseEvent modifiers 位（Alt=1 Ctrl=2 Meta=4 Shift=8）
function pointerModifierBits(mods) {
    let bits = 0;
    for (const raw of (Array.isArray(mods) ? mods : (mods ? [mods] : []))) {
        const m = String(raw || '').toLowerCase();
        if (m === 'alt') bits |= 1;
        else if (m === 'control' || m === 'ctrl') bits |= 2;
        else if (m === 'meta' || m === 'command') bits |= 4;
        else if (m === 'shift') bits |= 8;
    }
    return bits;
}
function pointerModifierFlags(mods) {
    const b = pointerModifierBits(mods);
    return { altKey: !!(b & 1), ctrlKey: !!(b & 2), metaKey: !!(b & 4), shiftKey: !!(b & 8) };
}
// 统一定位 helper：支持 text= 语法、等待出现、滚动到可见、返回中心坐标（供 CDP 使用）
async function resolveInteractionTarget({ selector, x, y, wait = 3000, index = 0, tab: presetTab, tabId, hostname }) {
    // V4.9.1：支持外部传入已解析的目标 tab（审计 M3）——避免"坐标在活动页测量、操作却在目标页执行"的跨窗口错位
    // V4.9.33：收敛到 requireTab（`||` 短路语义不变——presetTab 有值时不调用）
    const tab = presetTab || await requireTab({ tabId, hostname });

    // 纯坐标模式：坐标是视口坐标，CDP 直接可用。审计 L4（2026-10-13）：回填 elementFromPoint 摘要
    // ——坐标点击正是"点错"高发形态（某在线学习平台记录 #1），原实现返回体无任何自检信号；
    // 坐标为空白处时标 emptyPoint（不报错——hover 移开鼠标等"点空白"是合法操作，决策留给调用方）
    if (x !== undefined && y !== undefined) {
        try {
            // 审计 L4（2026-10-13）：摘要只是锦上添花——冻结页最坏 8s+25s 会拖垮纯坐标点击本身，
            // 单独包 2s 短超时，超时即回退"无摘要"原行为
            const results = await withHardTimeout(adbExecuteScript({
                target: { tabId: tab.id },
                func: (px, py) => {
                    const at = document.elementFromPoint(px, py);
                    if (!at) return { found: false };
                    return {
                        found: true, tag: at.tagName, id: at.id || '',
                        className: String(at.className || '').slice(0, 60),
                        text: ((at.textContent || '') + '').trim().slice(0, 60)
                    };
                },
                args: [x, y],
                world: 'MAIN'
            }), 2000, '坐标摘要注入超时');
            const info = results[0]?.result;
            if (info && info.found) return { tab, x, y, via: 'coordinate', element: info };
            return { tab, x, y, via: 'coordinate', element: null, emptyPoint: true };
        } catch (e) {
            // 注入失败（页面冻结等）不阻塞纯坐标点击——回退原行为（无摘要）
            return { tab, x, y, via: 'coordinate' };
        }
    }
    if (!selector) throw new Error('必须提供 selector 或 x/y 坐标');
    // bug-hunt M1（2026-10-13）：空 text= 查询（"text=" / "text=  "）在 findByText 里
    // ''.includes('') === true → 命中所有带文本元素并**真实点击第一个**——外层快速失败
    if (typeof selector === 'string' && selector.startsWith('text=') && !selector.slice(5).trim()) {
        throw new Error('text= 缺少查询文本（用法：text=登录）');
    }

    const results = await adbExecuteScript({
        target: { tabId: tab.id },
        func: async (sel, waitMs, nth, isTextSel) => {
            const textQuery = isTextSel ? sel.slice(5).trim().toLowerCase() : null;
            const start = Date.now();

            // V4.9.50（借鉴 mcp-chrome「四层容错」/ playwright frame ref）：同源 iframe 跨帧定位——
            // 主文档找不到时递归进同源 iframe 查找，坐标换算回**顶层视口**（CDP Input 坐标是顶层视口坐标；
            // 实测 CDP 真实点击能穿透 iframe）。跨域 iframe 读不到 contentDocument → 计入 frameStats.crossOrigin
            // 如实返回，不假装找到。
            const frameStats = { total: 0, sameOrigin: 0, crossOrigin: 0 };
            const docs = [];
            const collectDocs = (doc, path, depth) => {
                if (!doc || depth > 3) return;
                docs.push({ doc, path });
                let frames = [];
                try { frames = Array.from(doc.querySelectorAll('iframe,frame')); } catch (e) { frames = []; }
                for (const fr of frames) {
                    frameStats.total++;
                    let fd = null;
                    try { fd = fr.contentDocument || null; } catch (e) { fd = null; }
                    if (!fd) { frameStats.crossOrigin++; continue; }
                    frameStats.sameOrigin++;
                    const label = fr.id ? '#' + fr.id : (fr.name ? 'name=' + fr.name : 'iframe');
                    collectDocs(fd, path ? path + ' > ' + label : label, depth + 1);
                }
            };
            try { collectDocs(document, '', 0); } catch (e) { docs.length = 0; docs.push({ doc: document, path: '' }); }

            // V4.9.51c：open shadow DOM 支持（snapshot 能看到 shadow 内节点并给 ref，但 querySelector/elementFromPoint 默认不穿透）
            // ① composedContains：跨 shadow 边界判断祖先/后代（element.contains 不穿 shadow）
            // ② deepElementFromPoint：命中点逐层下钻 shadowRoot（elementFromPoint 返回的是 host）
            // ③ getRoots：按 doc 缓存 open shadow roots，供 selector / text= 深度检索
            const composedContains = (parent, child) => {
                if (!parent || !child) return false;
                if (parent === child) return true;
                try { if (parent.contains && parent.contains(child)) return true; } catch (e) { /* 忽略 */ }
                let n = child;
                for (let i = 0; i < 20 && n; i++) {
                    let r = null;
                    try { r = n.getRootNode ? n.getRootNode() : null; } catch (e) { r = null; }
                    if (!r || !r.host) break;
                    if (r.host === parent) return true;
                    n = r.host;
                }
                return false;
            };
            const deepElementFromPoint = (doc, px, py) => {
                let el = null;
                try { el = doc.elementFromPoint(px, py); } catch (e) { el = null; }
                for (let i = 0; i < 12 && el && el.shadowRoot; i++) {
                    let inner = null;
                    try { inner = el.shadowRoot.elementFromPoint(px, py); } catch (e) { inner = null; }
                    if (!inner || inner === el) break;
                    el = inner;
                }
                return el;
            };
            const rootsCache = new Map();
            const getRoots = (doc) => {
                if (rootsCache.has(doc)) return rootsCache.get(doc);
                const roots = [], seen = [];
                const walk = (root, depth) => {
                    if (!root || depth > 8 || seen.indexOf(root) >= 0) return;
                    seen.push(root); roots.push(root);
                    let all = [];
                    try { all = Array.prototype.slice.call(root.querySelectorAll ? root.querySelectorAll('*') : []); } catch (e) { all = []; }
                    for (const el of all) { try { if (el.shadowRoot) walk(el.shadowRoot, depth + 1); } catch (e) { /* 忽略 */ } }
                };
                walk(doc, 0);
                rootsCache.set(doc, roots);
                return roots;
            };

            // 审计 M4（2026-10-13）：此列表必须与 clickElement 的 text= 分支、getSemanticDom 保持一致
            //（曾不一致：14 项 vs 11 项 → 同一 text= 在两工具命中不同元素、index 空间不同）
            const TEXTSEL = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [onclick], [type="submit"], [type="button"], [contenteditable="true"], summary, label';
            const findByText = () => {
                const out = [];
                const normQuery = textQuery.replace(/\s+/g, ''); // 查询串去空白：兼容"登 录"这类带空格的按钮文本
                for (const { doc } of docs) {
                    for (const root of getRoots(doc)) {
                        let all = [];
                        try { all = root.querySelectorAll(TEXTSEL); } catch (e) { continue; }
                        all.forEach(el => {
                            const t = ((el.textContent || el.value || el.placeholder || '')).trim().toLowerCase().replace(/\s+/g, '');
                            if (t && t.includes(normQuery)) out.push({ el, doc });
                        });
                    }
                }
                return out;
            };
            const findBySelector = () => {
                const out = [];
                for (const { doc } of docs) {
                    for (const root of getRoots(doc)) {
                        let ms = [];
                        try { ms = root.querySelectorAll(sel); } catch (e) { continue; }
                        ms.forEach(el => out.push({ el, doc }));
                    }
                }
                return out;
            };

            let element = null;
            let elementDoc = document;
            let matchCount = 0; // 2026-10-13：最后一次查询的命中数——区分"无匹配"与"index 超范围"
            // 等待元素出现（默认 3 秒，支持页面延迟渲染）
            while (Date.now() - start < waitMs) {
                const matches = textQuery !== null ? findByText() : findBySelector();
                matchCount = matches.length;
                const pick = matches[nth] || null;
                if (pick) {
                    const rect = pick.el.getBoundingClientRect();
                    if (rect.width > 0 && rect.height > 0) { element = pick.el; elementDoc = pick.doc; break; }
                }
                element = null; // 存在但不可见（display:none 等），继续等
                await new Promise(r => setTimeout(r, 200));
            }

            if (!element) return { found: false, selector: sel, matchCount, frameStats };

            // 滚动到可见区域（真实点击前必须让元素进入视口，否则坐标点不到）
            // behavior:'instant' 强制即时滚动：页面设 scroll-behavior:smooth 时动画超时会导致坐标漂移
            // V4.9.50：若元素在同源 iframe 内，先把外层 iframe 元素滚进视口，再滚目标元素
            const winChain = [];
            try {
                let w = elementDoc.defaultView || window;
                while (w && w.frameElement) { winChain.push(w.frameElement); w = w.frameElement.ownerDocument.defaultView; }
            } catch (e) { /* 跨域不可达则只滚本帧 */ }
            for (const fe of winChain.slice().reverse()) { try { fe.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { /* 忽略 */ } }
            try { element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { /* 忽略 */ }
            await new Promise(r => setTimeout(r, 200)); // 等待滚动/渲染稳定

            // 元素文本摘要（2026-10-13 审计 L2）：原取值链对复杂控件误导——select 拼接全部 option、
            // checkbox 恒 "on"、纯图标按钮（aria-label/title/img alt）为空。核对"点对了没有"靠这个字段，必须准
            // SYNC:pickText-v1（四处副本需同步修改）
            const pickText = (el) => {
                if (!el) return '';
                try {
                    const tag = el.tagName;
                    if (tag === 'SELECT') {
                        const so = el.selectedOptions && el.selectedOptions[0];
                        return String((so && so.textContent) || el.value || '').trim().slice(0, 60);
                    }
                    if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
                        const lb = el.labels && el.labels[0] ? el.labels[0].textContent : '';
                        return String(el.getAttribute('aria-label') || lb || el.value || '').trim().slice(0, 60);
                    }
                    const im = el.querySelector ? el.querySelector('img[alt]') : null;
                    return String(
                        el.getAttribute('aria-label') || el.getAttribute('title') ||
                        el.textContent || el.value || el.placeholder ||
                        (im ? im.getAttribute('alt') : '') || ''
                    ).trim().slice(0, 60);
                } catch (e) { return ''; }
            };

            // ===== 候选点取点（2026-10-13 调研落地 + 审计 M1/M2 修复）=====
            // 中心优先；不可用则按 四角 → 边中点 顺序找"点击确实作用在目标上"的点。
            // 有效点判定：elementFromPoint 命中元素**自身或其后代**——**命中祖先不算**（审计 M1：
            // 事件 target 会是祖先、元素不在事件路径上 = 点丢了；典型：visibility:hidden /
            // pointer-events:none / ::after 蒙层 / 换行 inline 元素的 bbox 中心落在行间空隙）。
            // 视口外候选点跳过（审计 M2：CDP 对越界坐标会静默派发，既不报遮挡也报不了越界）
            // V4.9.50：元素可能在同源 iframe 内——取点用**元素所在文档**的视口坐标做命中测试，
            // 再经 toTop 换算成顶层视口坐标（CDP Input 用顶层坐标）。
            const toTop = (lx, ly) => {
                let x = lx, y = ly;
                try {
                    let w = elementDoc.defaultView || window;
                    while (w && w.frameElement) {
                        const fe = w.frameElement;
                        const fr = fe.getBoundingClientRect();
                        // V4.9.51d：与 getSemanticDom / realHoverByRef 对齐——iframe 内容原点 = 边框盒 + clientLeft/Top + padding
                        let pL = 0, pT = 0;
                        try { const fcs = getComputedStyle(fe); pL = parseFloat(fcs.paddingLeft) || 0; pT = parseFloat(fcs.paddingTop) || 0; } catch (e) { /* 忽略 */ }
                        x += fr.left + fe.clientLeft + pL;
                        y += fr.top + fe.clientTop + pT;
                        w = fe.ownerDocument.defaultView;
                    }
                } catch (e) { /* 取不到偏移按 0 处理 */ }
                return { x, y };
            };
            const rect = element.getBoundingClientRect();
            const inset = 2;
            const cx0 = Math.round(rect.left + rect.width / 2);
            const cy0 = Math.round(rect.top + rect.height / 2);
            const cand = [
                [cx0, cy0],
                [Math.round(rect.left + inset), Math.round(rect.top + inset)],
                [Math.round(rect.right - inset), Math.round(rect.top + inset)],
                [Math.round(rect.left + inset), Math.round(rect.bottom - inset)],
                [Math.round(rect.right - inset), Math.round(rect.bottom - inset)],
                [cx0, Math.round(rect.top + inset)],
                [cx0, Math.round(rect.bottom - inset)],
                [Math.round(rect.left + inset), cy0],
                [Math.round(rect.right - inset), cy0]
            ];
            const topWin = window;
            const vw = topWin.innerWidth || 0, vh = topWin.innerHeight || 0;
            const centerTop = toTop(cx0, cy0);
            // V4.9.50（审计实测）：元素在同源 iframe 内时，帧内 elementFromPoint **看不到父文档的浮层/遮罩**——
            // 仅测帧内会把"父文档遮罩盖住 iframe"的点成"命中元素"，实际点到遮罩上还报 success。
            // 必须再用顶层文档做命中校验：顶层命中应为最外层 iframe 元素本身（或其后代）。
            const inFrame = elementDoc !== document;
            const outerFrameEl = inFrame ? winChain[winChain.length - 1] : null;
            let pick = null, occludedBy = null, inViewportTried = 0;
            for (const c of cand) {
                const lx = c[0], ly = c[1];
                const tp = toTop(lx, ly);
                if (!(tp.x >= 0 && tp.y >= 0 && tp.x < vw && tp.y < vh)) continue;   // 顶层视口外跳过
                inViewportTried++;
                let at = null;
                try { at = deepElementFromPoint(elementDoc, lx, ly); } catch (e) { /* 个别上下文不可用 */ }
                let topAt = null;
                if (inFrame && outerFrameEl) {
                    try { topAt = deepElementFromPoint(topWin.document, tp.x, tp.y); } catch (e) { topAt = null; }
                }
                const topHitOk = !inFrame || !topAt || topAt === outerFrameEl || composedContains(outerFrameEl, topAt);
                if (at && composedContains(element, at) && topHitOk) { pick = { x: tp.x, y: tp.y }; break; }
                if (!occludedBy) {
                    if (at && at !== element) {
                        occludedBy = {
                            tag: at.tagName, id: at.id || '',
                            className: String(at.className || '').slice(0, 60),
                            text: pickText(at),
                            isAncestor: composedContains(at, element)   // 祖先命中：点击落到祖先上、元素收不到事件（审计 M1；V4.9.51c 跨 shadow）
                        };
                    } else if (inFrame && topAt && !topHitOk) {
                        // 帧内命中了元素，但顶层命中的是父文档其它元素（遮罩/弹窗）——点击会落到它上面
                        occludedBy = {
                            tag: topAt.tagName, id: topAt.id || '',
                            className: String(topAt.className || '').slice(0, 60),
                            text: pickText(topAt),
                            isAncestor: false,
                            inParentDocument: true
                        };
                    }
                }
            }
            const clickX = pick ? pick.x : centerTop.x;
            const clickY = pick ? pick.y : centerTop.y;
            const topLeft = toTop(rect.left, rect.top);
            const docPath = (docs.find(d => d.doc === elementDoc) || {}).path || '';
            const frameEl = outerFrameEl;

            return {
                found: true,
                x: clickX,
                y: clickY,
                matchCount,
                altPointUsed: !!pick && !(pick.x === centerTop.x && pick.y === centerTop.y),   // 用了非中心候选点（换行 inline/局部遮挡的自动回退）
                clickWillMiss: !pick,                    // 九点均不可命中——点击大概率落空/落到别处（隐藏元素/全遮挡/越界）
                outOfViewport: inViewportTried === 0,    // 所有候选点都在视口外（审计 M2）
                occludedBy,
                // 文档坐标包围盒（视口坐标 + 滚动偏移）：供截图 clip 使用（captureScreenshot 的 clip 是文档坐标系）
                box: {
                    x: Math.round(topLeft.x + topWin.scrollX),
                    y: Math.round(topLeft.y + topWin.scrollY),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height)
                },
                // V4.9.51e：解析时的顶层滚动量——real_drag 用它把 from.x/from.y（可能是中心被遮挡时的候选点）
                // 按“解析后发生的滚动差”平移，而不是强行改回中心（否则中心遮罩时 mousedown 落到遮罩上）
                scrollX: Math.round(topWin.scrollX),
                scrollY: Math.round(topWin.scrollY),
                tag: element.tagName,
                id: element.id || '',
                type: element.type || '',
                text: pickText(element),
                disabled: element.disabled === true || element.getAttribute('aria-disabled') === 'true',
                ...(inFrame ? { inFrame: true, framePath: docPath, frameSrc: (frameEl && (frameEl.src || frameEl.name)) || '' } : {}),
                ...((frameStats.sameOrigin || frameStats.crossOrigin) ? { frameStats } : {})
            };
        },
        // 审计 L1：wait 传负数时循环一次都不跑（误报"无匹配"）——非正数一律回落 1000ms
        args: [selector || '', (typeof wait === 'number' && wait > 0) ? wait : 1000, index || 0, typeof selector === 'string' && selector.startsWith('text=')],
        world: 'MAIN'
    });

    const info = results[0]?.result;
    if (!info || info.found === false) {
        // 2026-10-13：区分四种失败——index 非法 / 无匹配 / index 超范围 / 命中但不可见。
        // 原先一律报"未找到可见元素"，AI 无从判断是选择器写错、索引越界还是元素被隐藏
        let extra;
        if (index < 0) {
            extra = `（index=${index} 无效——应为 0 到 ${Math.max(0, ((info && info.matchCount) || 1) - 1)} 之间的整数）`;
        } else if (!info || !info.matchCount) {
            extra = `（无匹配，等待 ${wait}ms）`;
        } else if (info.matchCount <= index) {
            extra = `（选择器命中 ${info.matchCount} 个元素，index=${index} 超出范围，可选 0-${info.matchCount - 1}）`;
        } else {
            extra = `（第 ${index + 1} 个匹配存在但不可见——display:none / 尺寸为 0，等待 ${wait}ms 超时）`;
        }
        // V4.9.50：同源 iframe 已纳入检索；跨域 iframe 读不到内容 → 如实提示边界
        if (info && info.frameStats && info.frameStats.crossOrigin > 0) {
            extra += `（页面另有 ${info.frameStats.crossOrigin} 个**跨域 iframe** 无法跨帧检索——目标若在其内，请用 take_screenshot 定位后按 x/y 坐标点击，或改用 real_click 的 ref）`;
        }
        throw new Error(`未找到可见元素: ${selector}${extra}`);
    }
    if (info.disabled) {
        throw new Error(`元素处于禁用状态: ${info.tag} "${info.text}"`);
    }
    return { tab, x: info.x, y: info.y, box: info.box, element: info, occludedBy: info.occludedBy || null, via: 'selector',
        ...(info.inFrame ? { inFrame: true, framePath: info.framePath || '' } : {}) };
}

// CDP attach 管理（引用计数）：
// - 同一 tab 重复 attach 会报错 → cdpAttachPromises 存 attach Promise，并发调用共享同一次 attach
// - 嵌套/并发使用（realKey 内嵌 realClick、两个工具并行同 tab）→ cdpUseCount 计数，归零才 detach
// - 用户点掉调试横幅/关 tab 导致被动 detach → onDetach 监听清理脏状态，下次重新 attach
const cdpAttachPromises = new Map(); // tabId -> Promise<attach>
const cdpUseCount = new Map();       // tabId -> 活跃使用计数

// V4.9.11：CDP 断点调试的调试会话（Debugger 域）——
// 与"用完即 detach"的 withDebugger 不同，断点调试必须**长驻 attach**：
// 断点与暂停态都绑定在调试会话上，detach 即断点全失效、暂停中的页面恢复执行。
// 故 debugSessionTabs 内的 tab 在引用计数上保持 +1，直到显式 detach / 被动分离才释放。
const debugSessionTabs = new Set();  // tabId：长驻调试会话
const cdpBreakpoints = new Map();    // breakpointId -> { tabId, urlRegex, line, at }（CDP 侧断点，随 detach 失效）
// V4.9.11（独立审计 M4）：暂停态按标签页存——原为单例，两个标签各有调试会话时，
// A 暂停 → B 暂停会覆盖 A 的调用帧；B resume 又把 A 的状态一并清掉（get_debug_state 谎报 paused:false）
const debuggerPausedStates = new Map();  // tabId -> 暂停快照 { at, tabId, reason, hitBreakpoints, callFrames }

// 用户取消调试横幅、页面关闭等被动 detach：清理 attach 状态，下次调用重新 attach。
// 注意：只删 attachPromises 不删 useCount——持有方各自通过 release 递减归零清理，
// 若在此处清计数会导致旧持有方的 release 误清后来新会话的计数（竞态误杀）
chrome.debugger.onDetach.addListener((source) => {
    if (source && source.tabId !== undefined) {
        cdpAttachPromises.delete(source.tabId);
        // V4.9.11：被动分离（用户点黄色横幅"取消"/关标签）→ 调试会话与断点全部失效，必须同步清理，
        // 否则 ensureDebugSession 误判"会话仍在"（不再重新 attach）、断点 Map 展示幽灵条目
        if (debugSessionTabs.delete(source.tabId)) {
            // 关键：长驻会话持有的那次计数必须在此回收。否则下次 attach 后计数永不归零——
            // 其它工具的 withDebugger 释放后仍剩 1（调试横幅常驻），而 debugSessionTabs 已被清、
            // releaseDebugSession 有 has 检查 → 再也无法经 detach 释放（计数永久泄漏）
            const n = (cdpUseCount.get(source.tabId) || 1) - 1;
            if (n <= 0) cdpUseCount.delete(source.tabId); else cdpUseCount.set(source.tabId, n);
        }
        for (const [id, v] of [...cdpBreakpoints]) if (v.tabId === source.tabId) cdpBreakpoints.delete(id);
        debuggerPausedStates.delete(source.tabId);
    }
});

async function cdpAcquire(tabId) {
    cdpUseCount.set(tabId, (cdpUseCount.get(tabId) || 0) + 1);
    if (!cdpAttachPromises.has(tabId)) {
        // 同步检查+写入，JS 单线程下此区间原子，并发调用共享同一 attach Promise
        const attachPromise = chrome.debugger.attach({ tabId }, '1.3');
        cdpAttachPromises.set(tabId, attachPromise);
        try {
            await attachPromise;
        } catch (e) {
            cdpAttachPromises.delete(tabId);
            // V4.9.11（独立审计 L7）：先与浏览器侧真实状态对账——SW 被回收（如 MCP 关闭期间）会丢掉
            // 全部内存态（attachPromises/计数/会话标记），而浏览器可能仍持有 attach。此时重复 attach 报
            // "Another debugger is already attached"，且 debugSessionTabs 无条目 → 既 detach 不掉也
            // attach 不上（只能用户手动点掉黄色横幅）。对账确认"确实仍附着"则视为成功，补登已解析占位
            if (await isOurAttach(tabId)) {
                cdpAttachPromises.set(tabId, Promise.resolve());
                return;
            }
            // V4.9.9.3（审计 High 修复）：attach 失败必须回滚计数——原实现计数永久 +1 →
            // cdpRelease 永不归零 → detach 永不执行（"正在调试"横幅常驻、用户 F12 报
            // "Another debugger is already attached"，只能关标签恢复）
            const n = (cdpUseCount.get(tabId) || 1) - 1;
            if (n <= 0) cdpUseCount.delete(tabId); else cdpUseCount.set(tabId, n);
            throw e;
        }
    } else {
        await cdpAttachPromises.get(tabId).catch(() => { /* 失败由首个调用者回滚，下面自行核对 */ });
        // V4.9.11（验收修复 A4）：**并发调用不能假装成功**——原实现把 attach 失败整个吞掉，
        // 第二个并发调用者的计数已 +1 却以为附着成功，直到后续 cdpSend 才报
        // "Debugger is not attached"（真因是 **attach 失败**，不是"未 attach"），误导排查方向。
        // 判据：失败时首个调用者会删除 attachPromises 记录（成功或采纳残留会话则保留）
        if (!cdpAttachPromises.has(tabId)) {
            const n = (cdpUseCount.get(tabId) || 1) - 1;
            if (n <= 0) cdpUseCount.delete(tabId); else cdpUseCount.set(tabId, n);
            throw new Error('调试器附着失败（该标签可能已被 DevTools 或其它扩展占用）');
        }
    }
}

// V4.9.11（复核 ⚠️-3）：判断"附着是不是我们自己的"——不能只看 targets[].attached，
// 那是 target 级排他标志，用户开着 DevTools/其它扩展调试时同样为 true（而这是 attach 失败最常见的原因），
// 误判会把别人的调试器当成"SW 重启残留"采纳 → 幽灵会话（has() 短路后续所有 pause/set_breakpoint）。
// 发一条无副作用命令探归属：命令通 = 确是我们的残留会话；报 not attached = 被别的调试器占用
async function isOurAttach(tabId) {
    try {
        const targets = await chrome.debugger.getTargets();
        const t = (targets || []).find(x => x.tabId === tabId);
        if (!t || !t.attached) return false;
        try {
            await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1', returnByValue: true });
            return true;
        } catch (e) {
            return false;
        }
    } catch (e) {
        return false;
    }
}

async function cdpRelease(tabId) {
    const n = (cdpUseCount.get(tabId) || 1) - 1;
    if (n <= 0) {
        cdpUseCount.delete(tabId);
        cdpAttachPromises.delete(tabId);
        try { await chrome.debugger.detach({ tabId }); } catch (e) { /* 已分离则忽略 */ }
    } else {
        cdpUseCount.set(tabId, n);
    }
}

// V4.9.9.2：探测标签是否"活着"（非冻结）——content script ping 优先 + executeScript 兜底，
// **不再走 CDP attach**（原 CDP 探测会挤掉用户的 F12 调试会话；勿再把 attach 引回本函数）。
// 用途：ensureTabAwake 的"后台优先"判定——活着就不激活标签（用户焦点不被打扰）；
// 冻结（Edge 睡眠标签，脚本注入与 CDP 均会挂死）才走激活解冻。
const probeAliveCache = new Map(); // tabId -> { at }（V4.9.9.3：仅缓存"活"结果，TTL 3 秒——连续操作省重复探测；"冻"不缓存，解冻后立即可用）
async function probeTabAlive(tabId, timeoutMs = 1500) {
    // V4.9.9.2：改用 content script ping 探测（更轻——零副作用、不 attach、绝不抢占用户 DevTools；
    // 冻结标签的 content script 不响应 → 超时判冻）。原 CDP attach 探测会挤掉用户的 F12 调试会话。
    // V4.9.9.3：活结果 TTL 缓存（3 秒）。
    const cached = probeAliveCache.get(tabId);
    if (cached && Date.now() - cached.at < 3000) return true;
    try {
        const pingOk = await Promise.race([
            new Promise((resolve) => {
                try {
                    chrome.tabs.sendMessage(tabId, { type: 'ADB_PING' }, (resp) => {
                        if (chrome.runtime.lastError) { resolve(false); return; }
                        resolve(!!(resp && resp.pong));
                    });
                } catch (e) { resolve(false); }
            }),
            new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs))
        ]);
        if (pingOk) { probeAliveCache.set(tabId, { at: Date.now() }); return true; }
    } catch (e) { /* 继续兜底 */ }

    // 兜底：executeScript 注入幂等表达式（content script 未注入的场景；仍不抢 DevTools；
    // 冻结标签的注入会挂起 → race 超时判冻）。1+1 无任何副作用。
    try {
        const injectOk = await Promise.race([
            chrome.scripting.executeScript({ target: { tabId }, func: () => 1 + 1, world: 'MAIN' }).then(() => true),
            new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs))
        ]);
        if (injectOk === true) { probeAliveCache.set(tabId, { at: Date.now() }); return true; }
        return false;
    } catch (e) {
        return false;
    }
}

// 发送 CDP 命令（需在 withDebugger 内使用）。会话失效时清理状态供下次重试
async function cdpSend(tabId, method, params = {}) {
    try {
        return await chrome.debugger.sendCommand({ tabId }, method, params);
    } catch (e) {
        // V4.9.11（独立审计 M2）：只有**会话真失效**才清理 attach 状态。原实现"任何错误都删"，
        // 在"用完即 detach"时代无害；断点调试引入长驻会话后，一个良性命令错误（如未暂停时
        // Debugger.resume、作用域对象已回收）会误删 attach 记录 → 下次 cdpAcquire 重复 attach →
        // "Another debugger is already attached" → real_click/take_screenshot/get_debug_state 等
        // 全部 CDP 工具失败，直到用户手动取消黄色横幅。非长驻会话保持原语义不变（那里误删代价小、自愈快）
        const msg = String((e && e.message) || e);
        if (!debugSessionTabs.has(tabId) || /detach|not attached|no tab with|target closed/i.test(msg)) {
            cdpAttachPromises.delete(tabId);
        }
        throw e;
    }
}

// 用完即 detach 的执行包装（引用计数支持并发/嵌套；缩短调试横幅显示时间）
// V4.9.46：CDP 链路硬超时。后台标签被节流（或 Edge 睡眠标签冻结）时，attach 与命令都可能
// **永不 settle**——原实现会一直挂到 MCP 客户端超时（30s+），调用方只看到"无响应"，拿不到原因，
// 也不知道下一步该干什么。这里给两段各自设上限，超时即报明确原因 + 可执行的解法。
const CDP_ATTACH_TIMEOUT_MS = 10000;
const CDP_CMD_TIMEOUT_MS = 20000;

function cdpTimeoutHint(tabId, phase, ms) {
    return `${phase}超时（${Math.round(ms / 1000)}s）——目标标签可能被节流（后台标签）或冻结。`
        + 'Chrome/Edge 会节流后台标签：CDP 输入可能被静默吞掉、页面定时器被拉长到秒级。'
        + `建议先 tab_manage({ action: "select", tab_id: ${tabId} }) 把该标签切到前台，再重试本操作；`
        + '若该标签处于调试暂停态，先 debug_control({ action: "resume" })。';
}

async function withDebugger(tabId, fn, opts = {}) {
    // V4.9.9.3（审计 High 修复）：acquire 移入 try——原实现在 try 之外，acquire 抛出时
    // 计数已 +1 却不会走 release（与 cdpAcquire 内部回滚双保险）
    let acquired = false;
    try {
        await withHardTimeout(cdpAcquire(tabId), CDP_ATTACH_TIMEOUT_MS, cdpTimeoutHint(tabId, 'CDP attach', CDP_ATTACH_TIMEOUT_MS));
        acquired = true;
        // V4.9.51（2026-12-18 修复）：允许调用方覆盖命令硬超时。execute_script 内层 25s 必须先于外层触发
        // （并以其超时文案返回）；否则外层 20s 先拒绝 → 报错后页面脚本仍在跑（实测 22s 脚本 +23s 完成）。
        const cmdTimeoutMs = Number(opts && opts.cmdTimeoutMs) || CDP_CMD_TIMEOUT_MS;
        const cmdTimeoutMessage = (opts && opts.cmdTimeoutMessage) || cdpTimeoutHint(tabId, 'CDP 命令', cmdTimeoutMs);
        return await withHardTimeout(fn(), cmdTimeoutMs, cmdTimeoutMessage);
    } catch (e) {
        // 超时后 attach 可能仍在飞（withHardTimeout 只丢弃、不取消）→ 尽力清理本标签状态，
        // 避免"计数 +1 永不归零"导致后续所有工具复用一个坏 promise（表现为全站 CDP 工具一起挂）。
        if (e && /超时/.test(e.message || '')) {
            try { cdpAttachPromises.delete(tabId); } catch (_) { /* 忽略 */ }
            if (!acquired) {
                // attach 阶段超时：计数回滚 + 尝试 detach 已可能建立的会话
                try {
                    const n = (cdpUseCount.get(tabId) || 1) - 1;
                    if (n <= 0) cdpUseCount.delete(tabId); else cdpUseCount.set(tabId, n);
                } catch (_) { /* 忽略 */ }
                try { await chrome.debugger.detach({ tabId }); } catch (_) { /* 未附着则忽略 */ }
            }
        }
        throw e;
    } finally {
        if (acquired) await cdpRelease(tabId);
    }
}

// ============== V4.9.11：CDP 断点调试（Debugger 域，吸收上游 adb_debug） ==============
// 与 withDebugger 的"用完即 detach"不同，这里用 ensureDebugSession/releaseDebugSession 维持长驻 attach。
async function ensureDebugSession(tabId) {
    // V4.9.11（独立审计 M1）：**先同步占位再 await acquire**——原实现是 check-then-act，
    // 两个并发的 debug_control（如 pause 与 set_breakpoint 并行下发）都会通过 has() 判定后各自
    // acquire：计数 +2 而 Set 只有 1 条 → detach 只减到 1 → 永不释放（调试横幅常驻、用户 F12 报
    // "Another debugger is already attached"）；且 Set 条目已删 → 后续 detach 因 has() 为假直接跳过，
    // 再无回收路径。占位写法让第二个调用在 await 前就看见标记，直接复用同一会话
    if (debugSessionTabs.has(tabId)) {
        // V4.9.11（复核 ⚠️-1）：复用占位时必须**等在飞 attach 完成**——直接返回会让紧接的 cdpSend
        // 撞上 "Debugger is not attached"（attach 尚未完成），而该错又命中 cdpSend 的会话失效守卫，
        // 把 attach 记录误删（形成"Set 有条目、记录缺失"的偏态，后续工具会重复 attach）
        const p = cdpAttachPromises.get(tabId);
        if (p) await p.catch(() => {});
        // V4.9.30：**复用分支也要核对 attach 结果**——V4.9.11 给并发分支补过同样的核对
        //（见 cdpAcquire 里"并发调用不能假装成功"那段），但这里只补了"等 attach 完成"，
        // 失败仍被静默吞成"会话已建立"。后果：紧接的 cdpSend 抛 Chrome 原文
        // "Debugger is not attached"，**真因是 attach 失败**（用户开着 F12 / 被其它扩展占用），
        // AI 会按"没 attach"去排查，方向从一开始就是错的。
        // 判据与并发分支一致：失败时首个调用者会删除 attachPromises 记录（成功则保留）。
        if (!cdpAttachPromises.has(tabId)) {
            throw new Error('调试器附着失败（该标签页可能被 DevTools 或其它扩展占用）——请关闭该页的 F12 后重试');
        }
        return;
    }
    debugSessionTabs.add(tabId);
    try {
        await cdpAcquire(tabId);
    } catch (e) {
        debugSessionTabs.delete(tabId);   // 占位回滚（attach 失败：用户 F12 占用、tab 已关等）
        throw e;
    }
    // 占位期间被 onDetach 回收的极端时序：onDetach 已按"占位存在"回收了计数，此处若继续持有
    // 会留下无主计数（无人能释放）——主动释放并如实报错
    if (!debugSessionTabs.has(tabId)) {
        try { await cdpRelease(tabId); } catch (e) { /* 已分离：忽略 */ }
        throw new Error('调试会话在建立过程中被分离（用户取消了调试横幅？），请重试');
    }
}

async function releaseDebugSession(tabId) {
    if (debugSessionTabs.has(tabId)) {
        debugSessionTabs.delete(tabId);
        await cdpRelease(tabId);
    }
}

// 暂停事件监听：全局注册一次（CDP 事件只在 attach 期间到达；暂停态按 tabId 存 Map）
chrome.debugger.onEvent.addListener((source, method, params) => {
    try {
        const tabId = source && source.tabId;
        if (method === 'Debugger.paused') {
            debuggerPausedStates.set(tabId, {
                at: Date.now(), tabId,
                reason: params.reason,
                hitBreakpoints: params.hitBreakpoints || [],
                callFrames: (params.callFrames || []).slice(0, 25).map((f) => ({
                    callFrameId: f.callFrameId,
                    functionName: f.functionName || '(anonymous)',
                    url: f.url || '',
                    line: ((f.location && f.location.lineNumber) || 0) + 1,   // CDP 0-based → 对外 1-based
                    column: ((f.location && f.location.columnNumber) || 0) + 1,
                    scopeChain: (f.scopeChain || []).map(s => ({ type: s.type, objectId: s.object && s.object.objectId }))
                }))
            });
        } else if (method === 'Debugger.resumed') {
            debuggerPausedStates.delete(tabId);   // M4：只清该标签页的（不连坐其它标签的暂停态）
        } else if (method === 'Page.frameStartedNavigating' || method === 'Page.frameRequestedNavigation') {
            // 2026-10-13：动作后验证探针（调研落地）。审计 M1 修正——
            // · 原 `sameDocument` 过滤是**死代码**：两事件的参数表都没有该字段（frameStartedNavigating 是
            //   {frameId,url,loaderId,navigationType}，frameRequestedNavigation 是 {frameId,reason,url,disposition}）
            // · 按主 frameId 过滤：子帧（广告/统计 iframe）导航不算本次动作
            // · 同文档判据改用 navigationType；frameRequestedNavigation 按 disposition 排除下载/新标签
            //   （当前页根本没动，写进 navigatedToUrl 是证据污染）
            const p = actionProbes.get(tabId);
            if (p) {
                const isMain = !p.mainFrameId || (params && params.frameId === p.mainFrameId);
                const sameDoc = !!(params && (params.sameDocument === true || params.navigationType === 'sameDocument'));
                const notCurrentTab = !!(params && params.disposition && params.disposition !== 'currentTab');
                if (isMain && !sameDoc && !notCurrentTab) {
                    p.navEvents.push({ url: (params && params.url) || '', at: Date.now() });
                } else if (isMain && sameDoc) {
                    // bug-hunt M7（2026-10-13）：SPA 同文档路由跳转（pushState/hash）单独标记——
                    // 点击 router-link 是最常被依赖的场景，不能并入 navigated:false 的"无导航"
                    p.sameDocNav = true;
                }
            }
        } else if (method === 'Page.navigatedWithinDocument') {
            // V4.9.49（实测反馈）：React/Vue Router 的 pushState/replaceState 属同文档导航——
            // CDP 触发的是本事件（Page.frameStartedNavigating 在部分版本不带 sameDocument）。
            // 原探针只挂 frameStartedNavigating → SPA 路由跳转报 navigated:false（"点了没反应"的假象）。
            const p = actionProbes.get(tabId);
            if (p && (!p.mainFrameId || !params || params.frameId === p.mainFrameId)) {
                p.sameDocNav = true;
                if (params && params.url) p.sameDocUrl = params.url;
            }
        } else if (method === 'Page.frameNavigated') {
            // 兜底：主帧完整导航即使错过 frameStartedNavigating 也能记录；同文档导航并入 sameDocNav
            const p = actionProbes.get(tabId);
            if (p && params && params.frame && !params.frame.parentId) {
                const url = params.frame.url || '';
                if (params.type === 'sameDocument') {
                    p.sameDocNav = true;
                    if (url) p.sameDocUrl = url;
                } else {
                    const isDup = p.navEvents.some(e => e.url === url && Date.now() - e.at < 1500);
                    if (!isDup) p.navEvents.push({ url, at: Date.now() });
                }
            }
        } else if (method === 'Page.javascriptDialogOpening') {
            // 对话框会阻塞渲染进程（防调试 alert/confirm 常见）——动作后能立即告知 AI，避免后续操作无响应
            const dlgType = (params && params.type) || '';
            const dlgMsg = String((params && params.message) || '').slice(0, 120);
            const dlgDefaultPrompt = (params && typeof params.defaultPrompt === 'string') ? params.defaultPrompt : '';
            // V4.9.51c：缓存最近一次对话框（含 prompt 默认值）——handle_dialog 在会话仍活着时可复用默认值
            lastDialogs.set(tabId, { type: dlgType, message: dlgMsg, defaultPrompt: dlgDefaultPrompt, at: Date.now() });
            const p = actionProbes.get(tabId);
            if (p) {
                p.dialogs.push({ type: dlgType, message: dlgMsg, ...(dlgType === 'prompt' ? { defaultPrompt: dlgDefaultPrompt } : {}) });
                // on_dialog 策略（bug-hunt 实测驱动 2026-10-13）：对话框只与"弹框时刻活着的 session"关联——
                // 事后新 attach（含补 Page.enable）接管不了（实测 "No dialog is showing"）。**必须在探针
                // 会话内处理**。默认（无策略）也处理——按"取消"：不处理会阻塞渲染进程导致探针的 await 链
                // 永远走不到 finally（会话永不结束、对话框永久悬挂 = 页面死锁，对照实测超时复现）。
                // dismiss 对 alert 与 accept 等效（单按钮），对 confirm 是"安全侧"（不执行危险操作）
                const accept = p.dialogPolicy === 'accept';
                const dlgParams = { accept };
                // V4.9.51c：prompt 语义修正——accept 时若未显式给 dialogPromptText，用页面 defaultPrompt（此前不传 → 实际得到空串而非默认值）；
                // 显式给空串=清空后确认（保留 bug-hunt 语义）
                if (dlgType === 'prompt' && accept) {
                    dlgParams.promptText = (p.dialogPromptText !== undefined && p.dialogPromptText !== null) ? String(p.dialogPromptText) : dlgDefaultPrompt;
                }
                cdpSend(tabId, 'Page.handleJavaScriptDialog', dlgParams)
                    .then(() => { p.dialogHandled = p.dialogPolicy ? (accept ? 'accepted' : 'dismissed') : 'dismissed-by-default'; })
                    .catch((e) => { p.dialogHandled = 'failed: ' + String((e && e.message) || e); });
            }
        } else if (method === 'Page.fileChooserOpened') {
            // V4.9.51c：拦截文件选择器——记录 backendNodeId 供 upload_file 的 trigger 模式注入文件
            pendingFileChoosers.set(tabId, {
                backendNodeId: (params && params.backendNodeId) || 0,
                mode: (params && params.mode) || '',
                frameId: (params && params.frameId) || '',
                at: Date.now()
            });
        }
    } catch (e) { /* 事件处理绝不抛——抛异常会污染整个调试器链路 */ }
});

// ===== 2026-10-13：动作后验证（调研落地——chrome-devtools-mcp waitForEventsAfterAction 简化版）=====
// 背景：原 real_click 返回"事件已派发"即止，页面是否导航/弹窗/DOM 变化全靠 AI 猜（某在线学习平台实测：
// 点击后需人工"延时 2.6s 读回"）。本探针在动作前 arm、动作后汇总，让返回体带上"页面发生了什么"。
// arm 用 cdpAcquire 持有 attach 引用跨动作——CDP 事件只在 attach 期间到达，中间 detach 会断流；
// 嵌套的 withDebugger 会各自增减计数，整体保持附着。
const actionProbes = new Map(); // tabId -> { navEvents: [], dialogs: [] }
// V4.9.51c：最近一次打开的对话框（tabId → {type,message,defaultPrompt,at}）——handle_dialog 复用 prompt 默认值
const lastDialogs = new Map();
// V4.9.51c：最近一次 Page.fileChooserOpened（tabId → {backendNodeId, mode, at}）——upload_file 的触发按钮模式用
const pendingFileChoosers = new Map();

// V4.9.18（复盘B1）：动作内联摘要——"点一下直接带回产生了哪些请求"（原要再调一次抓包工具：
// 多一次往返、AI 可能忘了查而遗漏关键请求）。读 webRequest 缓冲增量（动作时刻起的新 API 请求）。
// V4.9.28：`errOut` 把"摘要失败"回传给调用方——原实现 catch 后静默返回 []，于是
// "动作后确实没有新请求"与"摘要功能挂了"在返回值上完全同形。两处调用点都受影响：
// withActionProbe 的 afterRequests、clickAndCapture 的 newRequestCount。
// 同时 filter 加 `r &&`——networkRequests 里混入 null 条目是这里最常见的抛错源。
function summarizeAfter(sinceTs, tabId, max = 8, errOut) {
    try {
        return networkRequests
            .filter(r => r && (r.timestamp || 0) >= sinceTs && (typeof tabId !== 'number' || r.tabId === tabId))
            .slice(-max)
            .map(r => ({
                url: (r.url || '').length > 200 ? (r.url || '').slice(0, 200) + '…' : r.url,
                method: r.method,
                statusCode: r.statusCode,
                requestId: r.requestId,
                ...(r.error ? { error: r.error } : {})
            }));
    } catch (e) {
        if (errOut) errOut.error = String((e && e.message) || e);
        return [];
    }
}

// V4.9.51d（CDP 层审计实测）：同一标签的"带探针动作"必须串行——两个并发 real_click 会交错派发
// mousedown/mouseup（A move → B move → A down → B down → A up → B up）导致**两边都返回 success:true
// 但点击全部落空**（实测 b1=0、b2=0；单选时正常），且 actionProbes 单槽会被后一个覆盖、verify 串台。
// 按 tabId 排队（只串行 withActionProbe 入口；real_key/real_type/fill_input 在观察窗内的聚焦点击走
// _noProbe 内部通道，不经过队列，不会自锁）。跨标签互不影响。
const actionQueues = new Map(); // tabId -> Promise（队尾，始终 resolve）
function enqueueTabAction(tabId, fn) {
    const prev = actionQueues.get(tabId) || Promise.resolve();
    const run = prev.then(fn, fn);                 // 前一个失败也继续排队
    const tail = run.then(() => { }, () => { });
    actionQueues.set(tabId, tail);
    tail.then(() => { if (actionQueues.get(tabId) === tail) actionQueues.delete(tabId); });
    return run;
}
function withActionProbe(tabId, actionFn, opts = {}) {
    return enqueueTabAction(tabId, () => withActionProbeInner(tabId, actionFn, opts));
}
async function withActionProbeInner(tabId, actionFn, { settleMs = 250, dialogPolicy = '', dialogPromptText, observe = false, observeWindowMs = 900 } = {}) {
    const actionStart = Date.now();   // V4.9.18（B1）：动作起点——收集"本次动作产生的新请求"用
    let tabsBefore = null;   // V4.9.51d（调研 P0）：记录动作前标签集，用于 actionVerify.newTabs
    let newTabsProbeError = '';
    try { const ids = (await chrome.tabs.query({})).map(t => t.id); tabsBefore = ids.length ? ids : null; } catch (e) { newTabsProbeError = String((e && e.message) || e).slice(0, 120); }
    const obsEnabled = observe === true || observe === 'compact' || observe === 'full';
    // V4.9.51（自评 #8）：observe 观察窗可调（默认 900ms 保持原行为；显式设更长可捕捉 >900ms 的延迟导航/异步渲染）
    const obsCap = Math.max(300, Math.min(5000, Number(observeWindowMs) || 900));
    const probe = { navEvents: [], dialogs: [], mainFrameId: '', sameDocNav: false, sameDocUrl: '', urlBefore: '', dialogPolicy: dialogPolicy || '', dialogHandled: '', dialogPromptText: (dialogPromptText !== undefined && dialogPromptText !== null) ? String(dialogPromptText) : undefined, obsBefore: null };
    let observed = null;
    actionProbes.set(tabId, probe);
    let armed = false;
    try {
        await cdpAcquire(tabId);          // 持引用（失败自带回滚，见 cdpAcquire 注释）
        armed = true;
        await cdpSend(tabId, 'Page.enable');   // Page 域事件（幂等；detach 后失效，下次 arm 重新 enable）
        // 审计 M1（2026-10-13）：取主 frameId——frameStartedNavigating/frameRequestedNavigation 对
        // **子帧**（广告/统计 iframe）同样触发，不按帧过滤会把 ad 跳转当"本次动作引发的导航"写进
        // navigatedToUrl（AI 信任的证据字段不能被污染）。取不到则不按帧过滤（降级为全帧，注释在事件处理侧）
        try {
            const tree = await cdpSend(tabId, 'Page.getFrameTree');
            probe.mainFrameId = (tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id) || '';
        } catch (e) {
            // V4.9.28：取不到主 frameId 时，事件侧会退化为**全帧收录**——广告/统计 iframe 的
            // 跳转同样会被写进 verify.navigatedToUrl。必须在 verify 里留标记：那是 AI 最信任
            // 的证据字段，它无从知道这次没有按帧过滤。
            probe.frameFilterDisabled = true;
        }
        // V4.9.49：记录动作前 URL——SPA 同文档跳转的事件兜底判据（即使事件漏收，URL 变了就是变了）
        try {
            const u = await cdpSend(tabId, 'Runtime.evaluate', { expression: 'location.href', returnByValue: true });
            probe.urlBefore = String((u && u.result && u.result.value) || '');
        } catch (e) { /* 取不到只影响兜底判据，不影响主流程 */ }
        // V4.9.50：observe 基线——动作前抓可见文本 + 装未捕获异常监听（只读，不写页面 DOM 属性）
        if (obsEnabled) {
            try {
                const ob = await cdpSend(tabId, 'Runtime.evaluate', {
                    // V4.9.50（审计实测）：observe 原来只看顶层文档——同源 iframe 内的 DOM 变化/error 全漏
                    // （后台系统的 iframe 页签很常见）。这里改为：文本聚合顶层 + 同源 iframe（带 `[frame 路径]` 标记），
                    // error/unhandledrejection 监听也挂到同源 iframe 的 window 上（事件带 frame 字段）。
                    expression: `(()=>{ const st = window.__ADB_OBS = window.__ADB_OBS || { errs: [], bound: false }; st.errs = []; try { (st.obsList || []).forEach(o => o.disconnect()); } catch (e) {} st.obsList = []; const walk = (doc, path, depth, out) => { out.push({ doc: doc, path: path }); if (depth >= 2) return; let fs = []; try { fs = Array.prototype.slice.call(doc.querySelectorAll('iframe, frame')); } catch (e) { return; } for (let i = 0; i < fs.length; i++) { const f = fs[i]; let sub = null; try { sub = f.contentDocument || (f.contentWindow && f.contentWindow.document); } catch (e) { sub = null; } if (!sub) continue; let own = ''; try { own = f.id ? ('#' + f.id) : (f.name ? ('iframe[name="' + f.name + '"]') : ('iframe[' + i + ']')); } catch (e) { own = 'iframe[' + i + ']'; } walk(sub, path ? (path + ' > ' + own) : own, depth + 1, out); } }; const roots = []; walk(document, '', 0, roots); st.roots = roots.map(x => x.doc); const pushErr = (o) => { try { st.errs.push(o); if (st.errs.length > 20) st.errs.shift(); } catch (e) {} }; const attach = (w, tag) => { if (!w || w.__adbObsBound) return; try { w.__adbObsBound = true; w.addEventListener('error', e => { try { pushErr({ type: 'error', msg: String((e && (e.message || (e.error && e.error.message))) || 'error').slice(0, 300), where: (e && e.filename ? (String(e.filename).slice(-120) + ':' + (e.lineno || 0)) : ''), ...(tag ? { frame: tag } : {}) }); } catch (_) {} }, true); w.addEventListener('unhandledrejection', e => { try { const r = e && e.reason; pushErr({ type: 'unhandledrejection', msg: String((r && (r.message || r)) || 'rejection').slice(0, 300), ...(tag ? { frame: tag } : {}) }); } catch (_) {} }, true); } catch (e) {} }; st.bound = true; attach(window, ''); for (let i = 0; i < roots.length; i++) { if (roots[i].doc !== document && roots[i].doc.defaultView) { try { attach(roots[i].doc.defaultView, roots[i].path); } catch (e) {} } } st.mutCount = 0; for (let i = 0; i < roots.length; i++) { try { const mo = new MutationObserver(recs => { st.mutCount += (recs ? recs.length : 1); }); mo.observe(roots[i].doc.documentElement || roots[i].doc, { subtree: true, childList: true, characterData: true, attributes: true }); st.obsList.push(mo); } catch (e) {} } const collectText = (max) => { let s = ''; for (let i = 0; i < roots.length; i++) { try { const t = (roots[i].doc.body ? roots[i].doc.body.innerText : ''); const head = (roots[i].doc === document) ? '' : ('[frame ' + roots[i].path + ']'); s += (s ? '\\n' : '') + head + '\\n' + t; if (s.length >= max) break; } catch (e) {} } return s.slice(0, max); }; return { text: collectText(40000), url: location.href, title: document.title, conLen: (window.__ADB_CONSOLE_HOOKED && Array.isArray(window.__ADB_CONSOLE)) ? window.__ADB_CONSOLE.length : -1, conLens: roots.map(x => { try { const w = x.doc.defaultView; if (!w || !(w.__ADB_CONSOLE_HOOKED && Array.isArray(w.__ADB_CONSOLE))) return { p: x.path, n: -1 }; return { p: x.path, n: w.__ADB_CONSOLE.length }; } catch (e) { return { p: x.path, n: -1 }; } }), frames: roots.length - 1 }; })()`,
                    returnByValue: true
                });
                const v = ob && ob.result && ob.result.value;
                if (v && typeof v === 'object') probe.obsBefore = { text: String(v.text || ''), url: String(v.url || ''), title: String(v.title || ''), conLen: Number(v.conLen), conLens: Array.isArray(v.conLens) ? v.conLens : [], frames: Number(v.frames) || 0 };
            } catch (e) { /* 取不到则不产出 observed */ }
        }
    } catch (e) { /* 探针不可用不阻塞动作本身——验证是增强不是依赖 */ }
    try {
        const result = await actionFn();
        if (armed) {
            // 收尾窗口（2026-10-13 实测改进）：默认 250ms——"点击 → 100ms 后延迟跳转"（表单提交、
            // SPA 路由的常见模式）在旧 100ms 窗口外会漏报 navigated（测试页实测命中）；
            // 有事件到达则立即提前结束——无导航的普通点击最多多等约 150ms，导航场景几乎零等待
            const t0 = Date.now();
            while (Date.now() - t0 < settleMs && !probe.navEvents.length && !probe.dialogs.length) {
                await new Promise(r => setTimeout(r, 25));
            }
        }
        const nav = probe.navEvents;
        const lastUrl = nav.length ? nav[nav.length - 1].url : '';
        // 对话框策略已触发时，等其处理结果落地（有界 2s——handleJavaScriptDialog 通常毫秒级返回）
        if (probe.dialogs.length && (probe.dialogPolicy === 'accept' || probe.dialogPolicy === 'dismiss')) {
            const t0d = Date.now();
            while (!probe.dialogHandled && Date.now() - t0d < 2000) await new Promise(r => setTimeout(r, 25));
        }
        // 本轮补强：后台标签节流诊断。
        // 起因（真实痛点）：AI 并行测试时标签全在后台（document.hidden === true），
        // Chrome 会对后台标签做节流，CDP 输入可能被**静默吞掉**。此时工具返回 success:true、
        // navigated:false，AI 无从区分「点了但页面没反应」与「压根没点上」，只能反复重试
        //（今天测 iframe 时就踩了：点两次才确认是坐标问题而非节流）。
        // 这里取一次 visibilityState，把"无人知道"变成"明确的可疑原因"。
        let pageVisibility = '';
        let urlNow = '';
        if (armed) {
            try {
                // 一次 evaluate 同时取 URL 与可见性（少一次往返）
                const v = await cdpSend(tabId, 'Runtime.evaluate', { expression: '({url: location.href, vis: document.visibilityState})', returnByValue: true });
                const val = v && v.result && v.result.value;
                if (val && typeof val === 'object') {
                    urlNow = String(val.url || '');
                    pageVisibility = String(val.vis || '');
                } else {
                    pageVisibility = String(val || '');
                }
            } catch (e) { /* 取不到就不带该字段（不假装知道） */ }
        }
        // V4.9.49：URL 变了 ⇒ 发生了同文档路由跳转（事件漏收时的兜底；完整导航不在这里判，走 navEvents）
        if (urlNow && probe.urlBefore && urlNow !== probe.urlBefore && !probe.sameDocNav && !nav.length) {
            probe.sameDocNav = true;
            probe.sameDocUrl = urlNow;
        }
        // V4.9.50：动作后观察（借鉴 browser-use 的自动 state / chrome-devtools 的 includeSnapshot /
        // agent-browser 的 --observe）——一次动作返回"最小观察"：等 DOM 静默（有上限）后给出
        // 可见文本增删、新请求、未捕获异常、console error/warn、URL/标题。设上限防大页面/长轮询爆 token。
        if (obsEnabled && armed && probe.obsBefore) {
            try {
                const navHappened = nav.length > 0;
                let quiet = null;
                if (navHappened) {
                    // 整页导航：等标签页加载完成（最多 5s），避免读到空白/过渡态
                    const t0n = Date.now();
                    while (Date.now() - t0n < 5000) {
                        try { const t = await chrome.tabs.get(tabId); if (t && t.status === 'complete') break; } catch (e) { break; }
                        await new Promise(r => setTimeout(r, 60));
                    }
                } else {
                    // DOM 静默（V4.9.50 重做：审计实测两点缺陷）
                    // ① 旧实现在动作+250ms 收尾窗口**之后**才装 MutationObserver → 同步点击造成的 DOM 变更
                    //    全部错过（domMutations 恒 0，与 textDelta 自相矛盾）。现在观察器在动作前（arm）就装好，
                    //    计数覆盖"动作开始 → 静默结束"全过程。
                    // ② 旧实现靠页面内 setTimeout 轮询——后台标签被节流时静默判定被拉长。现在由 SW 侧
                    //    每 40ms 读一次 st.mutCount（CDP evaluate 不受标签节流影响），静默窗口用 SW 时钟判定。
                    const t0q = Date.now();
                    let prevN = -1, lastChangeAt = t0q;
                    while (true) {
                        let q = null;
                        try {
                            const r = await cdpSend(tabId, 'Runtime.evaluate', { expression: `(()=>{ const st = window.__ADB_OBS || {}; return { n: Number(st.mutCount) || 0, alive: !!(st && st.bound) }; })()`, returnByValue: true });
                            q = r && r.result && r.result.value;
                        } catch (e) { q = null; }
                        if (!q || q.alive === false) break;   // 文档被整页替换（lateNav）→ 交给后面的导航判定
                        const n = Number(q.n) || 0;
                        if (n !== prevN) { prevN = n; lastChangeAt = Date.now(); }
                        // 导航/对话框事件已到 → 不必等满观察窗（交给后面的导航等待逻辑）
                        if (probe.navEvents.length || probe.dialogs.length) break;
                        const el = Date.now() - t0q;
                        const sinceChange = Date.now() - lastChangeAt;
                        // 默认窗（≤900ms）维持原提前结束语义；长窗（>900ms，用户显式要求）等满窗口以捕捉延迟变化
                        const earlyDone = obsCap <= 900
                            ? (el >= obsCap || (n > 0 && sinceChange >= 200) || (n === 0 && el >= Math.min(300, obsCap)))
                            : (el >= obsCap);
                        if (earlyDone) {
                            quiet = { mutations: n, waitedMs: el, sinceChangeMs: sinceChange };
                            break;
                        }
                        await new Promise(r => setTimeout(r, 40));
                    }
                }
                const ar = await cdpSend(tabId, 'Runtime.evaluate', {
                    expression: `(()=>{ const st = window.__ADB_OBS || {}; const hooked = (window.__ADB_CONSOLE_HOOKED && Array.isArray(window.__ADB_CONSOLE)); const roots = []; const walk = (doc, path, depth) => { roots.push({ doc: doc, path: path }); if (depth >= 2) return; let fs = []; try { fs = Array.prototype.slice.call(doc.querySelectorAll('iframe, frame')); } catch (e) { return; } for (let i = 0; i < fs.length; i++) { const f = fs[i]; let sub = null; try { sub = f.contentDocument || (f.contentWindow && f.contentWindow.document); } catch (e) { sub = null; } if (!sub) continue; let own = ''; try { own = f.id ? ('#' + f.id) : (f.name ? ('iframe[name="' + f.name + '"]') : ('iframe[' + i + ']')); } catch (e) { own = 'iframe[' + i + ']'; } walk(sub, path ? (path + ' > ' + own) : own, depth + 1); } }; walk(document, '', 0); const conAll = []; const conLens = []; let hookedAny = hooked; for (let i = 0; i < roots.length; i++) { try { const w = roots[i].doc.defaultView; if (w && w.__ADB_CONSOLE_HOOKED && Array.isArray(w.__ADB_CONSOLE)) { hookedAny = true; conLens.push({ p: roots[i].path, n: w.__ADB_CONSOLE.length }); const arr = w.__ADB_CONSOLE; for (let k = 0; k < arr.length; k++) { const e = arr[k]; conAll.push(roots[i].doc === document ? e : Object.assign({}, e, { frame: roots[i].path })); } } } catch (e) {} } conAll.sort((a, b) => (a.ts || 0) - (b.ts || 0)); let s = ''; for (let i = 0; i < roots.length; i++) { try { const t = (roots[i].doc.body ? roots[i].doc.body.innerText : ''); const head = (roots[i].doc === document) ? '' : ('[frame ' + roots[i].path + ']'); s += (s ? '\\n' : '') + head + '\\n' + t; if (s.length >= 40000) break; } catch (e) {} } const alive = !!(window.__ADB_OBS && window.__ADB_OBS.bound); try { (st.obsList || []).forEach(o => o.disconnect()); st.obsList = []; } catch (e) {} return { text: s.slice(0, 40000), url: location.href, title: document.title, ready: document.readyState, errs: Array.isArray(st.errs) ? st.errs.slice(-10) : [], con: hookedAny ? conAll.slice(-200) : null, conTotal: hookedAny ? conAll.length : -1, conLens: conLens, conFrames: Math.max(0, conLens.length - 1), obsAlive: alive, frames: roots.length - 1 }; })()`,
                    returnByValue: true
                });
                let after = (ar && ar.result && ar.result.value) || {};
                // V4.9.50（审计实测）：延迟整页导航（点击后 500ms 才跳）可能在探针收尾窗口之后才发生——
                // 此时 after 读到的是新文档但 navEvents 为空，旧实现会报 navigated:false 且 textDelta
                // 拿两页文本硬比（误导）。判据：页面里动作前装的 __ADB_OBS 不见了 = 顶层文档被整页替换；
                // 或 URL 变了且新文档还没加载完。命中则等加载完成再读一次，并标记 lateNavigation。
                let lateNav = false;
                const urlChanged = !!(after.url && probe.obsBefore.url && after.url !== probe.obsBefore.url);
                if (!navHappened && (after.obsAlive === false || (urlChanged && after.ready && after.ready !== 'complete'))) {
                    lateNav = true;
                    const t0l = Date.now();
                    while (Date.now() - t0l < 5000) {
                        try { const t = await chrome.tabs.get(tabId); if (t && t.status === 'complete') break; } catch (e) { break; }
                        await new Promise(r => setTimeout(r, 60));
                    }
                    try {
                        const ar2 = await cdpSend(tabId, 'Runtime.evaluate', {
                            expression: `({ url: location.href, title: document.title, ready: document.readyState, text: (document.body ? document.body.innerText : '').slice(0, 40000), obsAlive: !!(window.__ADB_OBS && window.__ADB_OBS.bound) })`,
                            returnByValue: true
                        });
                        const a2 = (ar2 && ar2.result && ar2.result.value) || null;
                        if (a2 && typeof a2 === 'object') after = { ...after, ...a2, errs: after.errs || [] };
                    } catch (e) { /* 保持第一次读到的值 */ }
                }
                const navDetected = navHappened || lateNav;
                const beforeText = probe.obsBefore.text || '';
                const afterText = String(after.text || '');
                // V4.9.50（审计实测）：可见文本抓取上限 40k 字符——超限时 textDelta 可能漏掉超出部分的改动，
                // 必须如实标注而不是让调用方以为"diff 完整"（大页面可用 full 模式或 query/快照核对）。
                const textCapHit = beforeText.length >= 40000 || afterText.length >= 40000;
                let textDelta = null;
                if (!navDetected) {
                    // V4.9.50（审计实测）：超长行（如 40k 单行）在此前会整行进 added/removed → compact 模式
                    // 回包 78KB（爆 token）。现在每行超 300 字符截断并标注原长（`…<len=N>`），信号保留、体积可控。
                    const LINE_CAP = 300;
                    const splitLines = (s) => String(s || '').split(/\n+/).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean).map(x => x.length > LINE_CAP ? (x.slice(0, LINE_CAP) + '…<len=' + x.length + '>') : x);
                    const bLines = splitLines(beforeText), aLines = splitLines(afterText);
                    const count = (arr) => { const m = new Map(); for (const l of arr) m.set(l, (m.get(l) || 0) + 1); return m; };
                    const bM = count(bLines), aM = count(aLines);
                    const added = [], removed = [];
                    for (const [l, n] of aM) { const d = n - (bM.get(l) || 0); if (d > 0) for (let i = 0; i < d; i++) added.push(l); }
                    for (const [l, n] of bM) { const d = n - (aM.get(l) || 0); if (d > 0) for (let i = 0; i < d; i++) removed.push(l); }
                    const CAP = 10;
                    textDelta = {
                        added: added.slice(0, CAP), removed: removed.slice(0, CAP),
                        addedCount: added.length, removedCount: removed.length,
                        ...(added.length > CAP || removed.length > CAP ? { truncated: true } : {})
                    };
                }
                const pageErrors = Array.isArray(after.errs) ? after.errs.slice(-5) : [];
                let consoleErrors = null;
                if (Array.isArray(after.con)) {
                    // V4.9.51：console 捕获已覆盖同源 iframe；按帧长度差切出"本次动作新增"（与页面时钟无关）。
                    // after.con 已按 ts 排序且带 frame 字段（顶层无 frame）；旧客户端/无 conLens 时退化为全量纳入。
                    const beforeLens = Array.isArray(probe.obsBefore.conLens) ? probe.obsBefore.conLens : [];
                    const afterLens = Array.isArray(after.conLens) ? after.conLens : [];
                    const prevByPath = {};
                    for (const x of beforeLens) { if (x && typeof x.p === 'string' && Number.isFinite(Number(x.n)) && Number(x.n) >= 0) prevByPath[x.p] = Number(x.n); }
                    const freshByFrame = {};
                    for (const x of afterLens) {
                        if (!x || typeof x.p !== 'string') continue;
                        const n = Number(x.n);
                        if (!Number.isFinite(n) || n < 0) continue;
                        const prev = prevByPath[x.p];
                        freshByFrame[x.p] = (prev === undefined) ? n : Math.max(0, n - prev);
                    }
                    const fresh = [];
                    if (afterLens.length) {
                        for (let i = after.con.length - 1; i >= 0; i--) {
                            const e = after.con[i]; if (!e) continue;
                            const key = e.frame || '';
                            if ((freshByFrame[key] || 0) > 0) { fresh.unshift(e); freshByFrame[key]--; }
                        }
                    } else {
                        fresh.push(...after.con);
                    }
                    const list = fresh.filter(e => e && (e.level === 'error' || e.level === 'warn')).slice(-5);
                    if (list.length) consoleErrors = list;
                }
                const reqs = summarizeAfter(actionStart, tabId, 10);
                const mode = (observe === 'full') ? 'full' : 'compact';
                observed = {
                    mode,
                    navigated: navDetected,
                    ...(navDetected && (lastUrl || after.url) ? { navigatedToUrl: (lastUrl || after.url) } : {}),
                    ...(lateNav ? { lateNavigation: true } : {}),
                    url: String(after.url || urlNow || ''),
                    title: String(after.title || ''),
                    readyState: String(after.ready || ''),
                    // V4.9.50（审计实测）：静默等待撞到 900ms 上限时说明页面仍在持续变更 → settled 必须为 false
                    // （旧实现只要 quiet 对象存在就报 true，与 domMutations 持续增长自相矛盾）。
                    // V4.9.51：长观察窗（>900ms）下改用"距上次变更 ≥200ms"判 settled（等满窗口不代表还在变）
                    settled: navDetected ? true : (quiet ? (quiet.mutations === 0 || (obsCap <= 900 ? quiet.waitedMs < 900 : Number(quiet.sinceChangeMs) >= 200)) : false),
                    ...(quiet && !navDetected ? { domMutations: quiet.mutations, waitedMs: quiet.waitedMs } : {}),
                    ...(obsCap !== 900 ? { observeWindowMs: obsCap } : {}),
                    ...(textDelta ? { textDelta } : {}),
                    ...(after.frames > 0 ? { framesObserved: Number(after.frames) } : {}),
                    ...(textCapHit ? { textTruncated: true, textNote: '可见文本超过 40k 字符上限——textDelta 可能不完整；需要完整内容用 observe:"full" 或 take_a11y_snapshot(query)' } : {}),
                    ...(reqs.length ? { requests: reqs } : {}),
                    ...(pageErrors.length ? { pageErrors } : {}),
                    ...(consoleErrors && consoleErrors.length ? { consoleErrors } : {}),
                    ...(mode === 'full' ? { fullText: afterText.slice(0, 60000) } : {})
                };
            } catch (e) { observed = { error: 'observe 采集失败: ' + String((e && e.message) || e).slice(0, 160) }; }
        }
        // armed=false 时探针没装上——verify 置 null（不返回"未导航"的假信号，区分"没导航"与"没探针"）
        // V4.9.51d（调研 P0）：动作期间新出现的标签（target=_blank / window.open）→ actionVerify.newTabs
        let newTabs = [];
        if (tabsBefore) {
            try {
                const tabsAfter = await chrome.tabs.query({});
                newTabs = (tabsAfter || []).filter(t => !tabsBefore.includes(t.id)).map(t => ({
                    tabId: t.id, url: t.url || t.pendingUrl || '', title: t.title || '', windowId: t.windowId, active: !!t.active
                }));
            } catch (e) { newTabsProbeError = String((e && e.message) || e).slice(0, 120); }
        }
        const verify = armed ? {
            navigated: nav.length > 0,
            ...(lastUrl ? { navigatedToUrl: lastUrl } : {}),
            // bug-hunt M7：SPA 路由跳转 + V4.9.49 补 URL 字段，让"跳到哪了"可直接读
            ...(probe.sameDocNav && !nav.length ? {
                sameDocumentNav: true,
                ...(probe.sameDocUrl ? { sameDocumentUrl: probe.sameDocUrl } : {})
            } : {}),
            ...(probe.frameFilterDisabled ? { frameFilterDisabled: true } : {}),     // V4.9.28：未按帧过滤（导航可能来自 iframe）
            ...((tabsBefore === null || newTabsProbeError) ? { newTabsProbeUnavailable: true, ...(newTabsProbeError ? { newTabsProbeError } : {}) } : (newTabs.length ? {
                newTabs,
                newTabWarning: '动作期间出现了新标签（target=_blank / window.open）——若下一步不传 tab_id 可能落到新标签；请显式指定 tab_id，或先 tab_manage(list) 查看'
            } : {})),
            ...(pageVisibility ? {
                pageVisibility,
                // 判据本身回传给调用方——上一版把 note 挂在
                // `visibilityState==='hidden' && nav.length===0 && dialogs===0` 三个条件上，
                // 结果实测里 note 不出现、却无从判断是哪一条不成立（"条件永不成立 = 提示永不出现"，
                // 又是一种静默）。这里把计数摊开，根因可见。
                probeCounts: { nav: nav.length, dialogs: probe.dialogs.length }
            } : {}),
            // 后台窗口提示（条件放宽为只看 visibilityState）：
            //
            // ⚠️ 一段被实测推翻的假设，记下来防复发：最初写的是「标签在后台 → CDP 输入可能被
            // 静默丢弃 → 无法确认操作生效」。实测（后台标签点带 onclick 的按钮）clicked 计数 +1 ——
            // **CDP 的 Input.dispatchMouseEvent 直接注入渲染进程，不受标签节流影响**。
            // 被节流的是页面自身的 setTimeout / requestAnimationFrame。
            // 所以按原措辞会让 AI 以为"没点上"而反复重点（有写副作用风险）。
            ...(pageVisibility === 'hidden' ? {
                // V4.9.49：原 ~100 字长文案每次动作都带 → 压缩；结论保留（CDP 输入不受影响、异步渲染可能延迟）
                backgroundTabNote: '标签在后台（visibilityState=hidden）：CDP 输入不受影响；页面自身 setTimeout/rAF 可能延迟——无导航≠没点上，先核对页面变化再决定是否重试'
            } : {}),
            ...(probe.dialogs.length ? {
                dialogOpened: probe.dialogs[0],
                ...(probe.dialogHandled ? { dialogHandled: probe.dialogHandled } : {})
            } : {})
        } : null;
        // V4.9.18（复盘B1）：把"本次动作后的新请求摘要"并入返回体（对象形态才挂；摘要失败不影响动作返回）
        try {
            if (result && typeof result === 'object' && !Array.isArray(result)) {
                const sumErr = {};
                const after = summarizeAfter(actionStart, tabId, 8, sumErr);
                if (after.length) result.afterRequests = after;
                // V4.9.28：摘要失败必须留标记——否则 result 里没有 afterRequests
                // 就等于告诉 AI「动作后没有新请求」，与"摘要挂了"无法区分
                if (sumErr.error) result.afterRequestsUnavailable = sumErr.error;
            }
        } catch (e) { /* 写标记本身失败不再上抛（能做的标记上一行已给出） */ }
        // V4.9.50：把 observe 结果挂到动作返回体（对象形态才挂）
        try {
            if (observed && result && typeof result === 'object') result.observed = observed;
        } catch (e) { /* 忽略 */ }
        return { result, verify };
    } finally {
        // bug-hunt M2（2026-10-13）：只删自己的探针——原无条件 delete 会让并发动作中"早结束方"
        // 抹掉"仍在飞方"的探针（其 verify 被静默降级为假 navigated:false）
        if (actionProbes.get(tabId) === probe) actionProbes.delete(tabId);
        if (armed) { try { await cdpRelease(tabId); } catch (e) { /* 已分离 */ } }
    }
}

async function debugControl({ action, tabId, urlRegex, lineNumber, columnNumber, breakpointId } = {}) {
    // 纯本地读，不需要 attach
    if (action === 'list_breakpoints') {
        return {
            breakpoints: [...cdpBreakpoints.entries()].map(([id, v]) => ({ breakpointId: id, ...v })),
            debugSessions: [...debugSessionTabs]
        };
    }
    // V4.9.11（独立审计 M3）：noActivate=true——调试目标常处于 CDP 暂停态（渲染进程主线程冻结），
    // 活性探测必然判"冻"→ 把标签抢到前台（打脸 V4.9.9 焦点不打扰体系）+ 白等两轮探测约 5.5s。
    // CDP 通道独立于渲染主线程，暂停不影响命令下发
    const tab = await requireTab({ tabId }, true);
    const tid = tab.id;

    // V4.9.11（独立审计 L1）：需要既有调试会话的动作先做前置检查——原实现直接下发 CDP 命令，
    // 未 attach 时抛 Chrome 原文（"Debugger is not attached to the tab with id: N."），对 AI 无指导性
    const requireSession = () => {
        if (!debugSessionTabs.has(tid)) {
            throw new Error(`标签页 ${tid} 当前没有调试会话，无法执行 ${action}——请先 debug_control(set_breakpoint) 或 debug_control(pause) 建立会话`);
        }
    };

    switch (action) {
        case 'pause': {
            await ensureDebugSession(tid);
            await cdpSend(tid, 'Debugger.enable');
            await cdpSend(tid, 'Debugger.pause');
            return { paused_requested: true, tabId: tid, hint: '等 1-2 秒后 get_debug_state 读调用帧。⚠️ 暂停期间页面冻结，其它页面操作类工具会挂起——分析完必须 resume' };
        }
        case 'resume':
            requireSession();
            await cdpSend(tid, 'Debugger.resume');
            return { resumed: true, tabId: tid, hint: '暂停已解除；已设断点仍有效，再次命中需再次 resume' };
        case 'step_into':
        case 'step_over':
        case 'step_out': {
            requireSession();
            const m = { step_into: 'Debugger.stepInto', step_over: 'Debugger.stepOver', step_out: 'Debugger.stepOut' }[action];
            await cdpSend(tid, m);
            return { stepped: action.replace('step_', ''), tabId: tid, hint: '新暂停后 callFrameId 全部变化，用 get_debug_state 重新读' };
        }
        case 'set_breakpoint': {
            if (!urlRegex) throw new Error('set_breakpoint 需要 url_regex（如 ".*encrypt.*\\.js"）');
            if (!lineNumber) throw new Error('set_breakpoint 需要 line_number（1-based）');
            await ensureDebugSession(tid);
            await cdpSend(tid, 'Debugger.enable');
            const r = await cdpSend(tid, 'Debugger.setBreakpointByUrl', {
                urlRegex, lineNumber: lineNumber - 1, columnNumber: columnNumber ? columnNumber - 1 : 0
            });
            cdpBreakpoints.set(r.breakpointId, { tabId: tid, urlRegex, line: lineNumber, at: Date.now() });
            return {
                breakpointId: r.breakpointId,
                locations: (r.locations || []).map(l => ({ scriptId: l.scriptId, line: ((l.lineNumber || 0) + 1), column: ((l.columnNumber || 0) + 1) })),
                tabId: tid,
                hint: 'locations 为空 = 当前无已加载脚本匹配该正则（页面后续加载仍会生效，非错误）。命中后用 get_debug_state 读变量'
            };
        }
        case 'remove_breakpoint': {
            if (!breakpointId) throw new Error('remove_breakpoint 需要 breakpoint_id');
            requireSession();
            // V4.9.11（独立审计 L3）：本地条目必删（finally）——原实现 CDP 报错时本地残留幽灵条目，
            // onDetach 只按 tab 整体清、覆盖不到这种漂移；而断点已失效时删除 Map 条目本就是幂等的
            try {
                await cdpSend(tid, 'Debugger.removeBreakpoint', { breakpointId });
            } finally {
                cdpBreakpoints.delete(breakpointId);
            }
            return { removed: true, hint: '删除断点不会自动恢复执行——若正暂停需 resume' };
        }
        case 'detach': {
            // 显式结束调试会话：先 resume（若暂停中）再 disable，最后释放计数（黄色调试横幅消失）
            const hadSession = debugSessionTabs.has(tid);   // V4.9.11（验收修复 B2）：先记录"是否真有过会话"
            // 批2审计 M3：SW 重启后 debugSessionTabs（纯内存态）清零，但浏览器侧 attach 仍在
            // （调试横幅常驻）——对账确认是本扩展的 attach 则强制回收，否则 AI 永远无法清理
            let orphanAttach = false;
            if (!hadSession) {
                try { orphanAttach = await isOurAttach(tid); } catch (e) { orphanAttach = false; }
            }
            try { await cdpSend(tid, 'Debugger.resume'); } catch (e) { /* 未暂停时报错忽略 */ }
            try { await cdpSend(tid, 'Debugger.disable'); } catch (e) { /* 忽略 */ }
            for (const [id, v] of [...cdpBreakpoints]) if (v.tabId === tid) cdpBreakpoints.delete(id);
            debuggerPausedStates.delete(tid);
            await releaseDebugSession(tid);
            // V4.9.11（独立审计 L2）：如实回报释放结果——计数未归零时（截图/chunk 收集等 CDP 操作在飞）
            // 调试横幅不会立刻消失，原实现恒报"横幅消失"，与用户实际观察不符
            // V4.9.11（验收修复 B2，实测确认）：`detached` 还必须反映**是否真的结束过一个会话**——
            // 原实现只看 remaining===0，在"从来就没有会话"时也回报"调试会话已结束、调试横幅消失"，
            // 是虚假陈述（会让 AI 以为已清理）。现按三种情况如实区分
            const remaining = cdpUseCount.get(tid) || 0;
            return {
                detached: (hadSession || orphanAttach) && remaining === 0,
                hadSession,
                orphanAttach,
                remainingCdpUsers: remaining,
                hint: (!hadSession && !orphanAttach)
                    ? '该标签页此前没有活动的 CDP 调试会话（本次无事可解除）。若页面仍显示调试横幅，可能来自其它扩展或已打开的 DevTools'
                    : (!hadSession && orphanAttach
                        ? '已回收 SW 重启后残留的孤儿调试会话（横幅应已消失）'
                        : (remaining === 0
                        ? '调试会话已结束：断点全部清除、页面恢复执行、调试横幅消失'
                        : `调试会话已释放，但仍有 ${remaining} 个 CDP 操作在飞（截图/chunk 收集等），调试横幅可能稍后才消失`))
            };
        }
        default:
            throw new Error(`未知 debug action: ${action}`);
    }
}

async function getDebugState({ tabId, callFrameIndex = 0, scopeIndex, maxVars = 30 } = {}) {
    // V4.9.11（独立审计 M4）：优先取指定标签页的暂停态，未指定则取最近一次暂停（多标签调试各自独立）
    const requestedTab = typeof tabId === 'number' ? tabId : null;
    let st = null;
    if (requestedTab !== null) st = debuggerPausedStates.get(requestedTab) || null;
    // V4.9.25（清单🟡-23）：**回退必须显式标注**——指定了 tab 却在该 tab 无暂停时静默改用
    // 别的标签页的暂停态，调用方会以为帧/变量来自目标标签页（多标签调试各自独立，两者毫无关系）
    const fellBackToOtherTab = requestedTab !== null && !st;
    if (!st) {
        for (const v of debuggerPausedStates.values()) if (!st || v.at > st.at) st = v;
    }
    if (!st) {
        return {
            paused: false,
            pausedTabs: [...debuggerPausedStates.keys()],
            hint: typeof tabId === 'number'
                ? `标签页 ${tabId} 当前无暂停。debug_control(pause) 主动暂停，或 set_breakpoint 后触发命中`
                : '当前无暂停。debug_control(pause) 主动暂停，或 set_breakpoint 后触发命中'
        };
    }
    const out = {
        ...(fellBackToOtherTab ? {
            fallback: true,
            fallbackNote: `标签页 ${requestedTab} **当前无暂停**；以下是**标签页 ${st.tabId}** 的暂停态——帧/变量属于另一个页面，与请求的标签页无关`
        } : {}),
        paused: true, reason: st.reason, tabId: st.tabId, hitBreakpoints: st.hitBreakpoints,
        callFrames: st.callFrames.map(f => ({
            callFrameId: f.callFrameId, functionName: f.functionName, url: f.url,
            line: f.line, column: f.column, scopes: f.scopeChain.map(s => s.type)
        }))
    };
    if (typeof scopeIndex === 'number') {
        const frame = st.callFrames[callFrameIndex];
        if (!frame) throw new Error(`callFrameIndex ${callFrameIndex} 越界（共 ${st.callFrames.length} 帧）`);
        const scope = frame.scopeChain[scopeIndex];
        if (!scope || !scope.objectId) throw new Error(`scopeIndex ${scopeIndex} 无对象（该作用域可能无变量或被回收）`);
        // 读变量用 withDebugger（长驻会话在时计数不归零；不在则临时 attach 也够用）
        const props = await withDebugger(st.tabId, async () =>
            cdpSend(st.tabId, 'Runtime.getProperties', { objectId: scope.objectId, ownProperties: true }));
        out.scope = scope.type;
        out.variables = (props.result || []).slice(0, maxVars).map(p => {
            const v = p.value || {};
            let val = v.value;
            if (val === undefined && v.type === 'object') val = v.description || v.className || '[object]';
            if (typeof val === 'string' && val.length > 300) val = val.slice(0, 300) + '…';
            return { name: p.name, type: v.type, value: val };
        });
    }
    return out;
}

// 点击类返回体的"点错风险"警告构建（realClick 与 realClickByRef 共用——2026-10-13 抽出自消除重复）。
// target 形如 resolveInteractionTarget 的返回：{ x, y, element, occludedBy, emptyPoint? }
function applyClickWarnings(out, target, index = 0) {
    const el = target && target.element;
    if (target && target.emptyPoint) {
        out.emptyPointWarning = `坐标 (${target.x}, ${target.y}) 处没有元素（空白区域或视口外）——点击已派发但可能无任何效果`;
    }
    if (el && el.matchCount > 1) {
        out.warning = `选择器命中 ${el.matchCount} 个元素，本次操作第 ${index + 1} 个（index=${index}）——请核对 element.text 是否为预期目标；如需其它元素请调整 index`;
    }
    if (el && el.altPointUsed) {
        out.clickPointNote = `元素中心点不可用（被局部遮挡或换行布局），已自动改用元素内的候选点 (${target.x}, ${target.y}) 点击——element.text 仍为目标元素文本`;
    }
    // 审计 M3（2026-10-13）：occlusionWarning 只在九点全灭时报——altPointUsed 成功回退时实际点击点没被遮挡，
    // 再报"被遮挡"与 clickPointNote 自相矛盾（还会把 AI 推向更弱的合成点击）
    if (el && el.clickWillMiss) {
        const oc = target.occludedBy;
        out.clickWillMissWarning = `目标元素的九个候选点均无法命中其自身（元素隐藏 / 被浮层完全覆盖 / 在视口外）——本次点击大概率落在其它元素上而非目标` +
            (oc ? `（候选点命中处是 <${oc.tag}${oc.id ? '#' + oc.id : ''}>${oc.text ? ` text:"${oc.text}"` : ''}${oc.isAncestor ? '，它是目标的祖先元素（事件不会到达目标）' : ''}）` : '') +
            `，请核对页面状态或用 click_element（合成事件直达元素）`;
    }
    if (el && el.outOfViewport) {
        out.outOfViewportWarning = `元素所有候选点都在视口外（元素过大或被滚动出屏）——CDP 已按越界坐标派发（通常无效），建议先 scroll_page 滚动到元素可见处再点击`;
    }
    return out;
}

// ref 路径的真实点击（2026-10-13，映射 chrome-devtools-mcp 的 uid 点击）：a11y 快照引用 → 元素 →
// 与 selector 路径一致的滚动/取点/派发行为。取点逻辑（中心优先、九点候选、祖先命中不算、视口外跳过）
// 与 resolveInteractionTarget 的注入**保持同步——修改任一处需同时改另一处**。
async function realClickByRef({ ref, dblClick = false, onDialog, dialogPromptText, observe, observeTimeout, tabId, hostname, _noProbe = false, strict = false, modifiers }) {
    const tab = await requireTab({ tabId, hostname });
    const action = () => withDebugger(tab.id, async () => {
        // V4.9.51d（CDP 层审计实测）：与 selector 路径一致——先释放 mouse_control 残留的按下态，
        // 否则 down → real_click(ref) 后仍处于 held（后续 move 带 buttons=1、pressedState=held）；
        // 原 selector 路径已做（见 realClick），ref 分支漏了。
        if (mousePressedTabs.has(tab.id)) {
            const lp = mouseLastPos.get(tab.id);
            try { await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: lp ? lp.x : 0, y: lp ? lp.y : 0, button: (lp && lp.button) || 'left', buttons: 0, clickCount: 1 }); } catch (e) { /* 忽略 */ }
            mousePressedTabs.delete(tab.id);
            mouseLastPos.delete(tab.id);
        }
        const { objectId } = await resolveAxRef(tab.id, ref);
        // 在元素上执行"滚动 + 九点取点"（callFunctionOn 的 this = 元素本身）
        const fnSrc = `async function () {
            const element = this;
            if (!element || element.nodeType !== 1) return JSON.stringify({ error: 'ref 指向的不是元素节点（可能是文本节点，请对父元素快照取 ref）' });
            if (element.disabled === true || element.getAttribute('aria-disabled') === 'true') return JSON.stringify({ error: '元素处于禁用状态（disabled）——点击不会生效' });
            // SYNC:pickText-v1（四处副本需同步修改）
            const pickText = (el) => {
                if (!el) return '';
                try {
                    const tag = el.tagName;
                    if (tag === 'SELECT') {
                        const so = el.selectedOptions && el.selectedOptions[0];
                        return String((so && so.textContent) || el.value || '').trim().slice(0, 60);
                    }
                    if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
                        const lb = el.labels && el.labels[0] ? el.labels[0].textContent : '';
                        return String(el.getAttribute('aria-label') || lb || el.value || '').trim().slice(0, 60);
                    }
                    const im = el.querySelector ? el.querySelector('img[alt]') : null;
                    return String(
                        el.getAttribute('aria-label') || el.getAttribute('title') ||
                        el.textContent || el.value || el.placeholder ||
                        (im ? im.getAttribute('alt') : '') || ''
                    ).trim().slice(0, 60);
                } catch (e) { return ''; }
            };
            // V4.9.51c：shadow DOM 感知（elementFromPoint 在 shadow 上返回 host → 需逐层下钻；contains 不跨 shadow）
            const composedContains = (parent, child) => {
                if (!parent || !child) return false;
                if (parent === child) return true;
                try { if (parent.contains && parent.contains(child)) return true; } catch (e) { /* 忽略 */ }
                let n = child;
                for (let i = 0; i < 20 && n; i++) {
                    let r = null;
                    try { r = n.getRootNode ? n.getRootNode() : null; } catch (e) { r = null; }
                    if (!r || !r.host) break;
                    if (r.host === parent) return true;
                    n = r.host;
                }
                return false;
            };
            const deepElementFromPoint = (doc, px, py) => {
                let el = null;
                try { el = doc.elementFromPoint(px, py); } catch (e) { el = null; }
                for (let i = 0; i < 12 && el && el.shadowRoot; i++) {
                    let inner = null;
                    try { inner = el.shadowRoot.elementFromPoint(px, py); } catch (e) { inner = null; }
                    if (!inner || inner === el) break;
                    el = inner;
                }
                return el;
            };
            // V4.9.50：元素可能在同源 iframe 内——先把外层 iframe 滚进视口，并把 iframe 偏移加到坐标上
            // （CDP Input 用顶层视口坐标；原实现直接用帧内 rect → 点偏）。跨域 iframe 的 frameElement
            // 不可读（null）→ 偏移未知，如实标记 frameCrossOrigin 而不是假装点对。
            let inFrame = false, frameWalked = 0;
            try { inFrame = window !== window.top; } catch (e) { inFrame = true; }
            const frameEls = [];
            try { let w = window; while (w && w.frameElement) { frameEls.push(w.frameElement); w = w.frameElement.ownerDocument.defaultView; } } catch (e) { /* 跨域不可达 */ }
            frameWalked = frameEls.length;
            for (const fe of frameEls.slice().reverse()) { try { fe.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { /* 忽略 */ } }
            try { element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { /* 忽略 */ }
            await new Promise(r => setTimeout(r, 200));
            let offX = 0, offY = 0;
            for (const fe of frameEls) {
                try {
                    const fr = fe.getBoundingClientRect();
                    let pL = 0, pT = 0;
                    try { const fcs = getComputedStyle(fe); pL = parseFloat(fcs.paddingLeft) || 0; pT = parseFloat(fcs.paddingTop) || 0; } catch (e) { /* 忽略 */ }
                    offX += fr.left + fe.clientLeft + pL;
                    offY += fr.top + fe.clientTop + pT;
                } catch (e) { /* 忽略 */ }
            }
            const rect = element.getBoundingClientRect();
            const inset = 2;
            const cx0 = Math.round(rect.left + rect.width / 2);
            const cy0 = Math.round(rect.top + rect.height / 2);
            const cand = [
                [cx0, cy0],
                [Math.round(rect.left + inset), Math.round(rect.top + inset)],
                [Math.round(rect.right - inset), Math.round(rect.top + inset)],
                [Math.round(rect.left + inset), Math.round(rect.bottom - inset)],
                [Math.round(rect.right - inset), Math.round(rect.bottom - inset)],
                [cx0, Math.round(rect.top + inset)],
                [cx0, Math.round(rect.bottom - inset)],
                [Math.round(rect.left + inset), cy0],
                [Math.round(rect.right - inset), cy0]
            ];
            const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
            let pick = null, occludedBy = null, inViewportTried = 0;
            for (const c of cand) {
                const px = c[0], py = c[1];
                if (!(px >= 0 && py >= 0 && px < vw && py < vh)) continue;
                inViewportTried++;
                let at = null;
                try { at = deepElementFromPoint(document, px, py); } catch (e) { /* 忽略 */ }
                if (at && composedContains(element, at)) { pick = { x: px, y: py }; break; }
                if (!occludedBy && at && at !== element) {
                    occludedBy = {
                        tag: at.tagName, id: at.id || '',
                        className: String(at.className || '').slice(0, 60),
                        text: pickText(at),
                        isAncestor: composedContains(at, element)
                    };
                }
            }
            let clickX = (pick ? pick.x : cx0) + offX;
            let clickY = (pick ? pick.y : cy0) + offY;
            // V4.9.50（审计实测）：同源 iframe 内元素——若父文档有遮罩/浮层盖住 iframe，帧内
            // elementFromPoint 看不到，必须用顶层文档复核：顶层命中应为最外层 iframe 元素。
            let topOccluded = null;
            if (inFrame && frameWalked > 0 && pick) {
                try {
                    const outerFrameEl = frameEls[frameEls.length - 1];
                    const topAt = deepElementFromPoint(window.top.document, clickX, clickY);
                    if (topAt && topAt !== outerFrameEl && !composedContains(outerFrameEl, topAt)) {
                        topOccluded = {
                            tag: topAt.tagName, id: topAt.id || '',
                            className: String(topAt.className || '').slice(0, 60),
                            text: String(topAt.textContent || '').trim().slice(0, 60),
                            inParentDocument: true
                        };
                    }
                } catch (e) { /* 跨域 frame 读不到顶层文档 → 不校验（frameCrossOrigin 另行告警） */ }
            }
            if (topOccluded) {
                pick = null;
                clickX = cx0 + offX;
                clickY = cy0 + offY;
                if (!occludedBy) occludedBy = topOccluded;
            }
            // V4.9.50（审计实测）：box 语义与 selector 路径统一为**顶层文档坐标**（可直接作截图 clip）——
            // 原实现 iframe 内元素返回的是帧内文档坐标（+ frameOffset 另给），两条路径同名不同义。
            let boxScrollX = window.scrollX || 0, boxScrollY = window.scrollY || 0;
            if (inFrame && frameWalked > 0) {
                try { boxScrollX = window.top.scrollX || 0; boxScrollY = window.top.scrollY || 0; } catch (e) { boxScrollX = window.scrollX || 0; boxScrollY = window.scrollY || 0; }
            }
            const cls = element.className;
            return JSON.stringify({
                found: true, x: clickX, y: clickY,
                altPointUsed: !!pick && !(pick.x === cx0 && pick.y === cy0),
                clickWillMiss: !pick,
                outOfViewport: inViewportTried === 0,
                occludedBy,
                ...(inFrame ? {
                    inFrame: true,
                    frameWalked,
                    ...(frameWalked === 0 ? { frameCrossOrigin: true } : { frameOffset: { x: Math.round(offX), y: Math.round(offY) } })
                } : {}),
                box: {
                    x: Math.round(rect.left + (frameWalked > 0 ? offX : 0) + boxScrollX),
                    y: Math.round(rect.top + (frameWalked > 0 ? offY : 0) + boxScrollY),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height)
                },
                tag: element.tagName, id: element.id || '',
                className: typeof cls === 'string' ? cls : String((cls && cls.baseVal) || ''),
                text: pickText(element)
            });
        }`;
        let probe;
        try {
            probe = await cdpSend(tab.id, 'Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: fnSrc,
                awaitPromise: true,
                returnByValue: true
            });
        } finally {
            // 远程对象用完即释放（防 objectId 泄漏）——释放失败（上下文已销毁等）无碍
            try { await cdpSend(tab.id, 'Runtime.releaseObject', { objectId }); } catch (e) { /* 忽略 */ }
        }
        let info = null;
        try { info = JSON.parse((probe && probe.result && probe.result.value) || ''); } catch (e) { /* 下方统一报错 */ }
        if (!info || info.error) {
            throw new Error('ref 取点失败: ' + ((info && info.error) || JSON.stringify((probe && probe.result) || {}).slice(0, 200)));
        }
        // V4.9.51：strict fail-closed——目标隐藏/视口外/候选点全被遮挡时拒绝派发（不落任何鼠标事件）
        if (strict && (info.clickWillMiss || info.outOfViewport)) {
            const oc = info.occludedBy || null;
            return {
                success: false, strictBlocked: true, ref, x: info.x, y: info.y, element: info,
                error: 'strict 模式已阻止真实点击：' + (info.outOfViewport ? '元素所有候选点都在视口外' : '九个候选点均无法命中目标（隐藏 / 被浮层完全覆盖）')
                    + (oc ? `（命中处是 <${oc.tag}${oc.id ? '#' + oc.id : ''}>${oc.text ? ` text:"${oc.text}"` : ''}）` : '')
                    + '——未派发任何鼠标事件；确认可接受后再去掉 strict，或改用 click_element（合成点击直达元素/可加 strict 自检）',
                ...(oc ? { occludedBy: oc } : {}),
                ...(info.inFrame ? { inFrame: true, framePath: info.framePath || '' } : {})
            };
        }
        // 派发点击（与 selector 路径同序列：mousemove → press → release）
        const modBits = pointerModifierBits(modifiers);
        const opts = { x: info.x, y: info.y, button: 'left', ...(modBits ? { modifiers: modBits } : {}) };
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...opts, clickCount: 0 });
        if (dblClick) {
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed', buttons: 1, clickCount: 1 });
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased', buttons: 0, clickCount: 1 });
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed', buttons: 1, clickCount: 2 });
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased', buttons: 0, clickCount: 2 });
        } else {
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed', buttons: 1, clickCount: 1 });
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased', buttons: 0, clickCount: 1 });
        }
        const out = {
            success: true,
            method: 'CDP 真实点击（isTrusted=true，ref 定位）',
            ref, x: info.x, y: info.y,
            element: info,
            dblClick
        };
        applyClickWarnings(out, { x: info.x, y: info.y, element: info, occludedBy: info.occludedBy || null }, 0);
        if (info.frameCrossOrigin) {
            out.frameWarning = '元素位于**跨域 iframe** 内——无法读取 iframe 偏移，CDP 坐标点击可能落偏（已按帧内坐标派发）。建议改用 click_element（合成点击直达元素）或先截图确认位置后再点';
        } else if (info.inFrame) {
            out.inFrame = true;
        }
        return out;
    });
    if (_noProbe) {
        const direct = await action();
        Object.assign(direct, tabTargetMeta(tab, { tabId, hostname }));
        return direct;
    }
    const { result: out, verify } = await withActionProbe(tab.id, action, { dialogPolicy: onDialog, dialogPromptText, observe, observeWindowMs: observeTimeout });
    if (verify) out.actionVerify = verify;
    // V4.9.46：回包带实际作用对象 + 未指定目标时 warning
    Object.assign(out, tabTargetMeta(tab, { tabId, hostname }));
    return out;
}

// 真实点击（isTrusted=true）：mousemove → mousedown → mouseup 完整序列；
// 双击为两段式 press/release（clickCount 1→2），与真实双击事件流一致
async function realClick({ selector, x, y, ref, dblClick = false, wait = 3000, index = 0, onDialog, dialogPromptText, observe, observeTimeout, tabId, hostname, _noProbe = false, strict = false, modifiers }) {
    // ref 路径（2026-10-13）：a11y 快照引用——无选择器歧义，优先于 selector/坐标
    if (ref) {
        return realClickByRef({ ref, dblClick, onDialog, dialogPromptText, observe, observeTimeout, tabId, hostname, _noProbe, strict, modifiers });
    }
    const target = await resolveInteractionTarget({ selector, x, y, wait, index, tabId, hostname });
    // V4.9.51：strict fail-closed——命中点/视口/禁用自检不通过则不派发任何鼠标事件
    if (strict) {
        const el = target.element;
        const oc = target.occludedBy || (el && el.occludedBy) || null;
        const risk = target.emptyPoint || (el && (el.clickWillMiss || el.outOfViewport || el.disabled));
        if (risk) {
            const why = target.emptyPoint ? '坐标处没有元素（空白区域或视口外）'
                : (el && el.disabled) ? '元素处于禁用状态'
                : (el && el.outOfViewport) ? '元素所有候选点都在视口外'
                : '九个候选点均无法命中目标（隐藏 / 被浮层完全覆盖）';
            return {
                success: false, strictBlocked: true, x: target.x, y: target.y, element: el || null,
                error: `strict 模式已阻止真实点击：${why}` + (oc ? `（命中处是 <${oc.tag}${oc.id ? '#' + oc.id : ''}>${oc.text ? ` text:"${oc.text}"` : ''}${oc.isAncestor ? '，它是目标的祖先元素' : ''}）` : '')
                    + '——未派发任何鼠标事件；确认可接受后再去掉 strict，或改用 click_element（合成点击直达元素/可加 strict 自检）',
                ...(oc ? { occludedBy: oc } : {}),
                ...(target.inFrame ? { inFrame: true, framePath: target.framePath || '' } : {})
            };
        }
    }
    // 2026-10-13：动作后验证（调研落地）——withActionProbe 持 attach 跨整个动作收集导航/对话框事件；
    // 嵌套的 withDebugger 自行增减计数，整体保持附着（见 withActionProbe 注释）
    try {
        const action = () => withDebugger(target.tab.id, async () => {
            // V4.9.49：若该标签有 mouse_control 残留的按下态，先补发释放——避免点击变成"按住延续"
            if (mousePressedTabs.has(target.tab.id)) {
                const lp = mouseLastPos.get(target.tab.id);
                try { await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: lp ? lp.x : 0, y: lp ? lp.y : 0, button: (lp && lp.button) || 'left', buttons: 0, clickCount: 1 }); } catch (e) { /* 忽略 */ }
                mousePressedTabs.delete(target.tab.id);
                mouseLastPos.delete(target.tab.id);
            }
            const modBits = pointerModifierBits(modifiers);
            const opts = { x: target.x, y: target.y, button: 'left', ...(modBits ? { modifiers: modBits } : {}) };
            if (target.via === 'selector') {
                await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...opts, clickCount: 0 });
            }
            if (dblClick) {
                await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed', buttons: 1, clickCount: 1 });
                await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased', buttons: 0, clickCount: 1 });
                await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed', buttons: 1, clickCount: 2 });
                await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased', buttons: 0, clickCount: 2 });
            } else {
                await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed', buttons: 1, clickCount: 1 });
                await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased', buttons: 0, clickCount: 1 });
            }
            // 2026-10-13（某在线学习平台场景驱动 + 审计 M1/M2/L3/M3）：点错风险自检信号统一由 applyClickWarnings 构建
            const out = {
                success: true,
                method: 'CDP 真实点击（isTrusted=true）',
                x: target.x, y: target.y,
                element: target.element || null,
                dblClick,
                ...(target.inFrame ? { inFrame: true, framePath: target.framePath || '' } : {})
            };
            applyClickWarnings(out, target, index);
            return out;
        });
        if (_noProbe) {
            const direct = await action();
            Object.assign(direct, tabTargetMeta(target.tab, { tabId, hostname }));
            return direct;
        }
        const { result: out, verify } = await withActionProbe(target.tab.id, action, { dialogPolicy: onDialog, dialogPromptText, observe, observeWindowMs: observeTimeout });
        if (verify) out.actionVerify = verify;   // 动作后验证：是否引发导航/对话框（armed 失败时不返回，避免假信号）
        // V4.9.46：回包带「实际作用对象」+ 未显式指定目标时的 warning（防"以为动 A 实际动 B"）
        Object.assign(out, tabTargetMeta(target.tab, { tabId, hostname }));
        return out;
    } catch (e) {
        // V4.9.46 修订（独立审计 P1）：**只对「确定一个鼠标事件都没派发」的情况回退**。
        // 原实现用 /超时/ 中文子串判定，有两个漏洞：
        //   ① "点击已落地、但回包报非超时错"（点击引发导航时 mouseReleased 回包随执行上下文销毁失败）
        //      仍会进 fallback → 双点；
        //   ② attach 阶段超时的文本也含"超时" → 被误判成"可能已点击"而**不**回退
        //      （其实 attach 都没成功，安全可回退）。
        // 新判据：只有 attach/连接阶段失败（一个输入事件都没发出）才回退。
        const msg = String((e && e.message) || e || 'unknown');
        const notDispatched = /CDP attach 超时|Cannot attach|Debugger is not attached|attach 失败|未能附着|Cannot access a chrome/i.test(msg);
        if (!notDispatched) {
            throw new Error(msg + '\n【说明】CDP 点击**未自动回退**——无法确认鼠标事件是否已派发（已派发后再点会双点）。'
                + '请先核对页面状态：get_page_info / get_semantic_dom 看操作是否已生效；'
                + '确认未生效后再用 click_element（DOM 合成点击）或 execute_script 手动 .click()。');
        }
        // attach 阶段失败 → 一个输入事件都未发出，安全回退 DOM 合成点击。
        // 钉住 target.tab.id（不传 hostname，避免点击已切前后落到别的标签）、透传 onDialog。
        try {
            const fb = await clickElement({ selector, x, y, dblClick, index, onDialog, dialogPromptText, observe, observeTimeout, tabId: target.tab.id, modifiers });
            if (!fb || fb.error) throw new Error(String((fb && fb.error) || 'DOM 点击返回错误'));
            return {
                ...fb,
                fallbackUsed: true,
                fallbackReason: `CDP 连接阶段失败（${msg.slice(0, 150)}）→ 已回退 DOM 合成点击（isTrusted=false；反作弊页面可能忽略合成事件，请核对返回值确认是否生效）`,
                ...tabTargetMeta(target.tab, { tabId, hostname })
            };
        } catch (e2) {
            throw new Error(`CDP 点击失败（${msg.slice(0, 150)}）；DOM fallback 也失败（${String((e2 && e2.message) || e2).slice(0, 150)}）。`
                + '建议 execute_script 手动 .click() 并核对页面状态，勿盲目重试。');
        }
    }
}

// V4.9.51：ref 定位的悬停（a11y ref → 元素 → 顶层视口中心；支持同源 iframe 偏移换算与遮挡自检）
async function realHoverByRef({ ref, tabId, hostname }) {
    const tab = await requireTab({ tabId, hostname });
    return withDebugger(tab.id, async () => {
        const { objectId } = await resolveAxRef(tab.id, ref);
        const fnSrc = `async function () {
            const element = this;
            if (!element || element.nodeType !== 1) return JSON.stringify({ error: 'ref 指向的不是元素节点' });
            // V4.9.51d（CDP 层审计实测）：原先 scrollIntoView 用默认 auto——页面 CSS scroll-behavior:smooth 时
            // 滚动是异步动画，紧接着读 getBoundingClientRect 拿到的是滚动前坐标（实测 y=2539 → 悬停在视口外，
            // 页面完全没收到 hover）。与 resolveInteractionTarget/realClickByRef 对齐：外层 iframe 先滚、
            // behavior:'instant'、等 200ms 再取 rect。
            let inFrame = false;
            try { inFrame = window !== window.top; } catch (e) { inFrame = true; }
            const frameEls = [];
            try { let fw = window; while (fw && fw.frameElement) { frameEls.push(fw.frameElement); fw = fw.frameElement.ownerDocument.defaultView; } } catch (e) { /* 跨域帧读不到 frameElement */ }
            for (const fe of frameEls.slice().reverse()) { try { fe.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { /* 忽略 */ } }
            try { element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { /* 忽略 */ }
            await new Promise(r => setTimeout(r, 200));
            const rect = element.getBoundingClientRect();
            let cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
            let w = element.ownerDocument.defaultView, offX = 0, offY = 0, framePath = '', crossed = 0;
            try {
                while (w && w !== window.top) {
                    const fe = w.frameElement;
                    if (!fe) break;
                    const fr = fe.getBoundingClientRect();
                    const fcs = getComputedStyle(fe);
                    offX += fr.left + (fe.clientLeft || 0) + (parseFloat(fcs.paddingLeft) || 0);
                    offY += fr.top + (fe.clientTop || 0) + (parseFloat(fcs.paddingTop) || 0);
                    let own = ''; try { own = fe.id ? ('#' + fe.id) : (fe.name ? ('iframe[name="' + fe.name + '"]') : 'iframe'); } catch (e) { own = 'iframe'; }
                    framePath = framePath ? (own + ' > ' + framePath) : own;
                    w = fe.ownerDocument.defaultView; crossed++;
                }
            } catch (e) { /* 跨域帧：保持已累计偏移 */ }
            // V4.9.51d：修复跨域 iframe 内 ref 的误判——原先 inFrame 用 crossed>0，跨域时 frameElement=null
            // 导致 crossed=0 → 当成主文档、按帧内坐标派发且无告警。现在 inFrame 以 window!==top 为准，
            // crossed=0 时如实标 frameCrossOrigin 并在外层拒绝派发（坐标无法换算，宁可报错不点错）。
            const topX = cx + offX, topY = cy + offY;
            // V4.9.51c：shadow DOM 感知（同 realClickByRef）
            const composedContains = (parent, child) => {
                if (!parent || !child) return false;
                if (parent === child) return true;
                try { if (parent.contains && parent.contains(child)) return true; } catch (e) { /* 忽略 */ }
                let n = child;
                for (let i = 0; i < 20 && n; i++) {
                    let r = null;
                    try { r = n.getRootNode ? n.getRootNode() : null; } catch (e) { r = null; }
                    if (!r || !r.host) break;
                    if (r.host === parent) return true;
                    n = r.host;
                }
                return false;
            };
            const deepElementFromPoint = (doc, px, py) => {
                let el = null;
                try { el = doc.elementFromPoint(px, py); } catch (e) { el = null; }
                for (let i = 0; i < 12 && el && el.shadowRoot; i++) {
                    let inner = null;
                    try { inner = el.shadowRoot.elementFromPoint(px, py); } catch (e) { inner = null; }
                    if (!inner || inner === el) break;
                    el = inner;
                }
                return el;
            };
            let clickWillMiss = false, occludedBy = null;
            try {
                const at = deepElementFromPoint(element.ownerDocument, cx, cy);
                if (!at || !composedContains(element, at)) {
                    clickWillMiss = !at;
                    if (at && at !== element) occludedBy = { tag: at.tagName, id: at.id || '', text: String(at.textContent || '').trim().slice(0, 60), isAncestor: composedContains(at, element) };
                }
                if (!clickWillMiss && inFrame) {
                    try {
                        let outer = element.ownerDocument.defaultView;
                        while (outer && outer !== window.top) {
                            const fe = outer.frameElement;
                            if (fe && fe.ownerDocument.defaultView === window.top) {
                                const topAt = deepElementFromPoint(window.top.document, topX, topY);
                                if (topAt && topAt !== fe && !composedContains(fe, topAt)) {
                                    clickWillMiss = true;
                                    occludedBy = { tag: topAt.tagName, id: topAt.id || '', text: String(topAt.textContent || '').trim().slice(0, 60), inParentDocument: true };
                                }
                                break;
                            }
                            outer = outer ? outer.parent : null;
                        }
                    } catch (e) { /* 忽略 */ }
                }
            } catch (e) { /* 忽略 */ }
            const text = (() => { try { return String((element.getAttribute && (element.getAttribute('aria-label') || element.getAttribute('title'))) || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80); } catch (e) { return ''; } })();
            return JSON.stringify({ found: true, x: Math.round(topX), y: Math.round(topY), tag: element.tagName, id: element.id || '', text: text, inFrame: inFrame, framePath: framePath, ...(inFrame && crossed === 0 ? { frameCrossOrigin: true } : {}), clickWillMiss: clickWillMiss, occludedBy: occludedBy });
        }`;
        let probe = null;
        try {
            probe = await cdpSend(tab.id, 'Runtime.callFunctionOn', { objectId, functionDeclaration: fnSrc, awaitPromise: true, returnByValue: true });
        } finally {
            try { await cdpSend(tab.id, 'Runtime.releaseObject', { objectId }); } catch (e) { /* 忽略 */ }
        }
        let info = null;
        try { info = JSON.parse((probe && probe.result && probe.result.value) || ''); } catch (e) { /* 下方统一报错 */ }
        if (!info || info.error) throw new Error('ref 取点失败: ' + ((info && info.error) || JSON.stringify((probe && probe.result) || {}).slice(0, 160)));
        if (info.frameCrossOrigin) {
            // V4.9.51d：跨域 iframe 的偏移无法读取——不再按帧内坐标乱派发，如实失败（宁可不做，不假装成功）
            const out = {
                success: false, ref, x: info.x, y: info.y, element: info, frameCrossOrigin: true,
                error: '目标位于跨域 iframe 内——无法把帧内坐标换算到顶层视口，未派发悬停事件（避免悬停到错误元素）；请改用 take_screenshot 定位后按 x/y 坐标悬停，或 click_element（合成事件直达元素）'
            };
            Object.assign(out, tabTargetMeta(tab, { tabId, hostname }));
            return out;
        }
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: info.x, y: info.y });
        const out = {
            success: true, method: 'CDP 真实悬停（isTrusted=true，ref 定位）', ref, x: info.x, y: info.y,
            element: info,
            ...(info.inFrame ? { inFrame: true, framePath: info.framePath || '' } : {})
        };
        if (info.clickWillMiss || info.occludedBy) {
            const oc = info.occludedBy;
            out.hoverWillMissWarning = '目标元素无法命中其自身（隐藏 / 被浮层覆盖 / 视口外）——悬停大概率作用在其它元素上' + (oc ? `（命中处是 <${oc.tag}${oc.id ? '#' + oc.id : ''}>${oc.text ? ` text:"${oc.text}"` : ''}${oc.isAncestor ? '，它是目标的祖先元素' : ''}）` : '');
        }
        Object.assign(out, tabTargetMeta(tab, { tabId, hostname }));
        return out;
    });
}

// 真实悬停
async function realHover({ selector, x, y, wait = 3000, index = 0, ref, tabId, hostname}) {
    if (ref) return realHoverByRef({ ref, tabId, hostname });
    const target = await resolveInteractionTarget({ selector, x, y, wait, index, tabId, hostname });
    return withDebugger(target.tab.id, async () => {
        await cdpSend(target.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
        // 审计 L5（2026-10-13）：悬停挂错菜单是同类"点错"问题——resolveInteractionTarget 已算好
        // 各信号，透传成本为零
        const out = { success: true, method: 'CDP 真实悬停（isTrusted=true）', x: target.x, y: target.y, element: target.element || null,
            ...(target.inFrame ? { inFrame: true, framePath: target.framePath || '' } : {}) };
        if (target.emptyPoint) {
            out.emptyPointWarning = `坐标 (${target.x}, ${target.y}) 处没有元素（移开鼠标式悬停可能正是意图，仅提示）`;
        }
        if (target.element && target.element.matchCount > 1) {
            out.warning = `选择器命中 ${target.element.matchCount} 个元素，本次悬停第 ${index + 1} 个（index=${index}）——请核对 element.text 是否为预期目标；如需其它元素请调整 index`;
        }
        if (target.element && target.element.altPointUsed) {
            out.clickPointNote = `元素中心点不可用（被局部遮挡或换行布局），已改用元素内候选点 (${target.x}, ${target.y}) 悬停`;
        }
        // 审计 M3：同 realClick——occludedBy 只在九点全灭时报（altPointUsed 回退成功即不外报遮挡）
        if (target.element && target.element.clickWillMiss) {
            const oc = target.occludedBy;
            out.hoverWillMissWarning = `目标元素的九个候选点均无法命中其自身（隐藏 / 被浮层完全覆盖 / 视口外）——悬停大概率作用在其它元素上` +
                (oc ? `（候选点命中处是 <${oc.tag}${oc.id ? '#' + oc.id : ''}>${oc.isAncestor ? '，它是目标的祖先元素' : ''}）` : '');
        }
        if (target.element && target.element.outOfViewport) {
            out.outOfViewportWarning = `元素所有候选点都在视口外——建议先 scroll_page 滚动后再悬停`;
        }
        // V4.9.46：回包带实际作用对象 + 未显式指定目标时 tabScopeWarning（不覆盖 out.warning）
        Object.assign(out, tabTargetMeta(target.tab, { tabId, hostname }));
        return out;
    });
}

// ============== V4.9.39：鼠标级拖拽（滑块验证码 / rc-slider / 拖拽排序） ==============
// 为什么补这组能力：此前只有 click / hover / type——**没有"按住 → 移动 → 释放"的完整鼠标序列**，
// rc-slider-captcha 这类像素级滑块做不了。且滑块验证码普遍检测 isTrusted，合成 DOM 事件
// （dispatchEvent(new MouseEvent)）isTrusted=false 会被识破，必须走 CDP Input 域。
//
// 拟人化：真实人类拖动的速度曲线是"慢起 → 加速 → 减速停"，轨迹带微小抖动。
// 直线匀速是最容易被判定为机器人的特征之一——所以默认 human 缓动 + 正态抖动，
// 每步延迟也带 ±30% 随机。抖动逐点衰减（越接近终点越稳，像人对准时收手）。

// Box-Muller 正态分布（mean=0, stddev=1）——抖动用它而不是均匀分布，更接近人手微颤
function randn() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// 缓动曲线：human = easeInOutQuad（慢起-中段快-慢收，滑块手势的典型形态）
function applyEasing(t, kind) {
    if (kind === 'linear') return t;
    if (kind === 'easeOut') return 1 - Math.pow(1 - t, 3);        // 快速启动、慢收尾
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // human（默认）
}

// 生成拖拽轨迹（纯计算，不含 IO）：从 (x0,y0) 到 (x1,y1)，steps 个中间点 + 精确终点
function buildDragPath(x0, y0, x1, y1, { steps = 24, easing = 'human', jitter = 1.5 } = {}) {
    const pts = [];
    const n = Math.max(1, Math.min(200, Math.round(steps)));
    for (let i = 1; i <= n; i++) {
        const t = i / n;
        const e = applyEasing(t, easing);
        const decay = 1 - e * 0.7;                 // 越接近终点抖动越小
        const jx = jitter > 0 ? randn() * jitter * decay : 0;
        const jy = jitter > 0 ? randn() * jitter * decay : 0;
        pts.push({
            x: Math.round(x0 + (x1 - x0) * e + jx),
            y: Math.round(y0 + (y1 - y0) * e + jy),
            t
        });
    }
    // 终点必须精确落位（抖动量归零）——滑块松手的落点差 1-2px 就可能判定失败
    pts.push({ x: Math.round(x1), y: Math.round(y1), t: 1 });
    return pts;
}

// V4.9.40（验收 R1 根修）：用 CDP Runtime.evaluate 取元素的**视口中心**——**不滚动页面**。
// 为什么不用 resolveInteractionTarget：它为九点取点会 scrollIntoView(block:'center')，
// 解析终点时会把已经测好的起点顶出视口/顶偏（验收 🔴：目标本来可见也滚 72px，
// 按下的不再是起点元素，工具仍 success=true）。终点只需要中心点，读 getBoundingClientRect 即可。
async function getSelectorViewportCenter(tabId, selector) {
    const expr = `(() => {
        let el = null;
        const sel = ${JSON.stringify(selector)};
        try { el = document.querySelector(sel); } catch (e) { return { found: false, error: 'invalid-selector' }; }
        // V4.9.51c：open shadow DOM 深度查询（拖拽终点在 shadow 内时也能定位）
        if (!el) {
            const seen = [];
            const walk = (root, depth) => {
                if (el || !root || depth > 8 || seen.indexOf(root) >= 0) return;
                seen.push(root);
                let all = [];
                try { all = Array.from(root.querySelectorAll('*')); } catch (e) { all = []; }
                for (const host of all) {
                    let sr = null;
                    try { sr = host.shadowRoot; } catch (e) { sr = null; }
                    if (!sr) continue;
                    try { const hit = sr.querySelector(sel); if (hit) { el = hit; return; } } catch (e) { /* 忽略 */ }
                    walk(sr, depth + 1);
                    if (el) return;
                }
            };
            try { walk(document, 0); } catch (e) { /* 忽略 */ }
        }
        if (!el) return { found: false };
        const r = el.getBoundingClientRect();
        return {
            found: true,
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
            visible: r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth,
            box: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) },
            tag: el.tagName, id: el.id || '',
            text: ((el.textContent || '') + '').trim().slice(0, 60)
        };
    })()`;
    return await withDebugger(tabId, async () => {
        const r = await cdpSend(tabId, 'Runtime.evaluate', { expression: expr, returnByValue: true });
        return (r && r.result && r.result.value) || { found: false };
    });
}

// 真实拖拽（CDP isTrusted=true）：mouseMoved → mousePressed → N×mouseMoved(buttons=1) → mouseReleased
// 起点：selector / x,y（ref 不在本工具范围——拖拽目标通常是可见的滑块元素）
// 终点：to_selector（拖到元素中心）/ to_x+to_y（绝对视口坐标）/ dx(+dy)（相对起点的偏移，
//       滑块最常用：dx = 缺口X - 滑块X）
// 失败安全：一旦按下鼠标，无论后续哪一步抛错都**保证发出 mouseReleased**——否则页面会卡在
// "按住"状态，后续所有交互都乱（这是合成拖拽最常见的坑）。
async function realDrag({ selector, x, y, toSelector, toX, toY, dx, dy, steps = 24, durationMs = 800, easing = 'human', jitter = 1.5, button = 'left', modifiers, wait = 3000, index = 0, holdBeforeReleaseMs = 0, onDialog, dialogPromptText, observe, observeTimeout, tabId, hostname }) {
    const t0All = Date.now();
    const ptrModField = (() => { const b = pointerModifierBits(modifiers); return b ? { modifiers: b } : {}; })();
    // V4.9.40（独立验收 R1/Y6）：**终点形式必须恰好一种**——原实现按 if/else 优先级静默取值，
    // 混用（如给 to_x 又给 dy）时被忽略的参数不报错、语义被悄悄改写（实测 to_x=500 + dy=0 → 原地不动）。
    const toForms = [
        toSelector ? 'to_selector' : null,
        (toX !== undefined || toY !== undefined) ? 'to_x/to_y' : null,
        (dx !== undefined || dy !== undefined) ? 'dx/dy' : null
    ].filter(Boolean);
    if (toForms.length > 1) {
        throw new Error(`终点参数只能给一种形式（收到: ${toForms.join(' + ')}）——to_selector / to_x+to_y / dx(+dy) 三选一；混用会被静默改写，故直接拒绝`);
    }
    if (toForms.length === 0) {
        throw new Error('缺少拖拽终点：请提供 to_selector / to_x+to_y / dx(+dy) 之一');
    }

    const from = await resolveInteractionTarget({ selector, x, y, wait, index, tabId, hostname });
    // selector / ref 模式会带 box（**文档坐标**，= rect + 当时的 scroll）——R1 用它反算视口坐标
    const fromBox = (from.element && from.element.box) ? from.element.box : null;

    // ---- 终点解析 ----
    // V4.9.40（验收 R1 根修）：终点优先用 CDP 直接取视口中心（**零滚动**）——不再走会 scrollIntoView 的
    // resolveInteractionTarget。text= 语法无法用 querySelector，才回退旧路径（下方用 box 文档坐标反算校正）。
    let ex, ey, toInfo = null, toBox = null;
    if (toSelector) {
        let cv = null;
        if (!/^text=/.test(toSelector)) {
            try { cv = await getSelectorViewportCenter(from.tab.id, toSelector); } catch (e) { cv = null; }
        }
        if (cv && cv.found) {
            ex = cv.x; ey = cv.y;
            toBox = cv.box || null;
            toInfo = { tag: cv.tag, id: cv.id, text: cv.text, matchCount: 1, box: cv.box, found: true };
            if (!cv.visible) {
                // 终点在视口外：CDP 坐标会落到视口外（无效或打到别的元素）→ 明确拒绝，不静默
                throw new Error(`终点元素不在视口内（${toSelector} 视口位置 ${cv.x},${cv.y}）——请先滚动到它能看见，或改用 to_x/to_y 视口坐标`);
            }
        } else {
            const t = await resolveInteractionTarget({ selector: toSelector, wait, index: 0, tabId, hostname });
            ex = t.x; ey = t.y; toInfo = t.element || null;
            toBox = (t.element && t.element.box) ? t.element.box : null;
        }
    } else if (toX !== undefined || toY !== undefined) {
        if (toX === undefined || toY === undefined) throw new Error('to_x 与 to_y 必须同时提供（只给一个会被静默忽略）');
        ex = toX; ey = toY;
    } else {
        ex = from.x + (Number.isFinite(dx) ? dx : 0);
        ey = from.y + (Number.isFinite(dy) ? dy : 0);
    }

    const { result: out, verify } = await withActionProbe(from.tab.id, () => withDebugger(from.tab.id, async () => {
        // V4.9.49（实测反馈：fush 经常"抢窗口/抢标签"）：**不再无条件 Page.bringToFront**。
        // 实测（后台标签 + 前台窗口）：CDP 的 click / type / hover / key 在后台标签全部送达；
        // 而 Page.bringToFront 会把标签激活（用户正在看别的标签时被直接切走），还要靠 8s 后的
        // 焦点恢复再切回来——一来一回就是"抢窗口"体感；后台标签的拖拽同样不需要它。
        // 仅当窗口**最小化**（CDP 输入可能无法投递）才临时前置，并交焦点恢复租约。
        let prevActiveId = null;
        try {
            let winState = '';
            try { const w = await chrome.windows.get(from.tab.windowId); winState = (w && w.state) || ''; } catch (e) { /* 取不到当非最小化 */ }
            if (winState === 'minimized') {
                try { const [cur] = await chrome.tabs.query({ active: true, currentWindow: true }); prevActiveId = cur && cur.id; } catch (e) { /* 忽略 */ }
                try { await cdpSend(from.tab.id, 'Page.bringToFront'); } catch (e) { /* 忽略 */ }
                if (prevActiveId && prevActiveId !== from.tab.id) {
                    try { selfActivateMark.set(from.tab.id, Date.now()); } catch (e) { /* 忽略 */ }
                    try { scheduleFocusRestore(from.tab.id, prevActiveId); } catch (e) { /* 忽略 */ }
                }
            }
        } catch (e) { /* 忽略：窗口查询失败不阻塞拖拽 */ }
        // V4.9.49：先释放 mouse_control 残留的按下态，避免与拖拽的按下态叠加
        if (mousePressedTabs.has(from.tab.id)) {
            const lp = mouseLastPos.get(from.tab.id);
            try { await cdpSend(from.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: lp ? lp.x : 0, y: lp ? lp.y : 0, button: (lp && lp.button) || 'left', buttons: 0, clickCount: 1 }); } catch (e) { /* 忽略 */ }
            mousePressedTabs.delete(from.tab.id);
            mouseLastPos.delete(from.tab.id);
        }
        // V4.9.49：后台标签的拖拽事件可能被浏览器节流/合并（实测：某些页面布局下 8 步只送达 2-3 个
        // move、甚至 mouseup 丢失）。装一个页面内事件计数器，拖完核对实际送达量——送达不足如实告警，
        // 不把"浏览器吞了事件"说成拖拽成功。仅后台标签装探针（前台送达稳定；也避免给单测桩增加调用）。
        let deliveryProbe = false;
        if (!from.tab.active) {
            try {
                await cdpSend(from.tab.id, 'Runtime.evaluate', {
                    expression: `(()=>{const p=window.__adbDragProbe=window.__adbDragProbe||{down:0,move:0,up:0};p.down=0;p.move=0;p.up=0;if(!p.__bound){p.__bound=true;document.addEventListener('mousedown',()=>{p.down++;},true);document.addEventListener('mousemove',()=>{p.move++;},true);document.addEventListener('mouseup',()=>{p.up++;},true);}return 'ok';})()`,
                    returnByValue: true
                });
                deliveryProbe = true;
            } catch (e) { deliveryProbe = false; }
        }

        // 一次取：视口尺寸 + **当前滚动位置**（Page.getLayoutMetrics 的 pageX/pageY 即滚动偏移）
        let vw = 0, vh = 0, scrollX = 0, scrollY = 0;
        try {
            const lm = await cdpSend(from.tab.id, 'Page.getLayoutMetrics');
            const css = (lm && lm.cssLayoutViewport) || (lm && lm.layoutViewport) || null;
            if (css) {
                vw = Number(css.clientWidth || 0); vh = Number(css.clientHeight || 0);
                scrollX = Number(css.pageX || 0); scrollY = Number(css.pageY || 0);
            }
        } catch (e) { /* 取不到视口就按原值派发 */ }

        // ---- R1 修复：起点坐标按当前滚动校正 ----
        let sx = from.x, sy = from.y;
        let scrollAdjusted = false;
        if (fromBox) {
            // V4.9.51e：不能一律取中心——resolveInteractionTarget 在中心被遮挡/换行时会回退到候选点
            // （altPointUsed，实测中心被遮罩盖住时 real_click 用候选点 (42,62)，而 real_drag 强改回中心 (150,90)
            // → mousedown 落到遮罩 #cover 上）。现在以解析出的 from.x/from.y 为基准，只按解析后发生的
            // 顶层滚动差平移（resolver 返回 scrollX/scrollY）。无 scroll 字段的旧桩/旧调用仍按 box 中心兜底。
            const resScrollX = (from.element && Number.isFinite(from.element.scrollX)) ? from.element.scrollX : null;
            const resScrollY = (from.element && Number.isFinite(from.element.scrollY)) ? from.element.scrollY : null;
            let nx, ny;
            if (resScrollX !== null && resScrollY !== null) {
                nx = Math.round(from.x - (scrollX - resScrollX));
                ny = Math.round(from.y - (scrollY - resScrollY));
            } else {
                nx = Math.round(fromBox.x + (fromBox.width || 0) / 2 - scrollX);
                ny = Math.round(fromBox.y + (fromBox.height || 0) / 2 - scrollY);
            }
            if (Math.abs(nx - sx) > 1 || Math.abs(ny - sy) > 1) { sx = nx; sy = ny; scrollAdjusted = true; }
        } else if (toSelector) {
            // 纯坐标起点 + to_selector：解析终点会滚动，而坐标起点无从反算 → 明确拒绝，
            // 不能"按错元素还返回 success"（验收 R1 的核心教训）
            throw new Error('起点是纯坐标、终点是 to_selector：解析终点会滚动页面，坐标起点无法校正。请改用 selector 起点，或把 to_selector 换成 to_x/to_y（视口坐标）');
        }
        // 坐标起点 + to_x/to_y：页面若因起点解析滚过，to_x/to_y 的视口含义也变了 → 明确提示（no silent）
        let coordWarn = '';
        if (!fromBox && !toSelector && (toX !== undefined || toY !== undefined) && (scrollY !== 0 || scrollX !== 0)) {
            coordWarn = '起点/终点都用了视口坐标，而页面当前已滚动（scroll=' + scrollX + ',' + scrollY + '）——坐标以当前视口为准，若按滚动前截图取的坐标请重新取';
        }

        // ---- 终点坐标校正（to_selector 用 box 反算，不受滚动影响）----
        let tx = ex, ty = ey;
        if (toBox) {
            tx = Math.round(toBox.x + toBox.width / 2 - scrollX);
            ty = Math.round(toBox.y + toBox.height / 2 - scrollY);
        } else if (toX === undefined && (dx !== undefined || dy !== undefined)) {
            // dx/dy 相对**校正后的起点**（自动继承校正）
            tx = sx + (Number.isFinite(dx) ? dx : 0);
            ty = sy + (Number.isFinite(dy) ? dy : 0);
        }

        // 视口钳制
        let fx = tx, fy = ty;
        if (vw > 0 && vh > 0) {
            fx = Math.max(0, Math.min(vw - 1, fx));
            fy = Math.max(0, Math.min(vh - 1, fy));
        }

        const path = buildDragPath(sx, sy, fx, fy, { steps: Number.isFinite(steps) ? steps : 24, easing, jitter });
        const stepDelay = Math.max(0, durationMs) / Math.max(1, path.length);
        let lastPt = path[path.length - 1];
        let pressed = false;
        let truncated = false;
        const t0 = Date.now();
        // 被节流的标签会让每步 setTimeout 被拉长到秒级（实测 600ms 的轨迹跑成 23s 并撞服务端超时，
        // 且 mouseReleased 可能因此没发出去 → 页面停在"按住"状态）。给轨迹一个硬期限：
        // 超期就**跳到终点并立即释放**——宁可少几个中间点，也要保证 down/up 配对完整。
        const hardDeadline = Date.now() + Math.max(5000, durationMs * 3 + 3000);
        try {
            // 拖动前先 hover 到起点（真实操作必有这一步；也能让悬停态组件先响应）
            // V4.9.40（验收 C2）：`pressed = true` 提到 await **之前**——mousePressed 可能
            // "已派发但 Promise 拒绝"（会话抖动），原顺序会让兜底 release 不执行、鼠标停在按下态。
            // 对未按下的鼠标发 release 是空操作，提前置位无副作用。
            pressed = true;
            // V4.9.51e：button 位掩码（left=1/right=2/middle=4）——原来恒发 buttons:1，Chrome 会把 button 位 OR 进去
            // （实测右键 mousedown buttons=3、中键=5）。hover 用 button:'none' 避免未按下时误带按键位。
            await cdpSend(from.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, button: 'none', buttons: 0, clickCount: 0, ...ptrModField });
            await cdpSend(from.tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button, buttons: mouseButtonMask(button), clickCount: 1, ...ptrModField });
            for (const p of path) {
                // V4.9.49（后台拖拽被拖慢）：实测在后台标签上"先真点过可聚焦元素（button/input）"后，
                // 单条 mouseMoved 的 CDP 回包能拖到 ~500ms → 800ms 轨迹跑成 6s+ 并撞 5s 硬期限被截断。
                // CDP 命令按会话顺序处理，所以这里给 ack 设 25ms 上限：超时就继续下一步（不阻塞节奏）；
                // cdpSend 若**明确 reject**（会话断开等），Promise.race 会立刻 reject → 走 catch 兜底释放。
                await Promise.race([
                    cdpSend(from.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons: mouseButtonMask(button), clickCount: 0, ...ptrModField }),
                    new Promise(r => setTimeout(r, 25))
                ]);
                // 硬期限检查：被节流时单步 setTimeout 会被拉长到秒级，继续逐点发会撞服务端超时
                if (Date.now() > hardDeadline) { truncated = true; break; }
                if (stepDelay > 0) {
                    await new Promise(r => setTimeout(r, Math.max(1, Math.round(stepDelay * (0.7 + Math.random() * 0.6)))));
                }
            }
            if (truncated) {
                // 截断也要把轨迹补到终点（保证 mouseReleased 的落点正确）
                await cdpSend(from.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: lastPt.x, y: lastPt.y, button: 'none', buttons: mouseButtonMask(button), clickCount: 0, ...ptrModField });
            }
            if (holdBeforeReleaseMs > 0) await new Promise(r => setTimeout(r, holdBeforeReleaseMs));
            await cdpSend(from.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: lastPt.x, y: lastPt.y, button, buttons: 0, clickCount: 1, ...ptrModField });
            pressed = false;
            // V4.9.49：读回事件送达计数（仅在后台探针装入成功时）
            let eventsReceived = null;
            if (deliveryProbe) {
                try {
                    const pr = await cdpSend(from.tab.id, 'Runtime.evaluate', {
                        expression: 'window.__adbDragProbe ? {down:window.__adbDragProbe.down, move:window.__adbDragProbe.move, up:window.__adbDragProbe.up} : null',
                        returnByValue: true
                    });
                    eventsReceived = (pr && pr.result && pr.result.value) || null;
                } catch (e) { eventsReceived = null; }
            }
            const expectedMoves = path.length + 1;   // hover 1 次 + 轨迹 path.length 次
            const deliveryPoor = !!(eventsReceived && (
                eventsReceived.up < 1 ||
                eventsReceived.move < Math.max(2, Math.ceil(expectedMoves * 0.5))
            ));
            // V4.9.40（验收 Y1）：tabActive 要**拖拽后重新取**（原实现读的是解析起点时的旧快照）。
            // V4.9.49：现在不主动切标签了，后台标签拖拽完 tabActive 通常就是 false——这是真实状态，
            // 不再等同"输入被吞"（见下方 throttleWarning 文案修正）。
            let tabActiveAfter = null;
            try { const t = await chrome.tabs.get(from.tab.id); tabActiveAfter = !!t.active; } catch (e) { /* 取不到则 null=未知 */ }
            const result = {
                success: true,
                method: 'CDP 真实拖拽（isTrusted=true）',
                from: { x: sx, y: sy },
                to: { x: lastPt.x, y: lastPt.y },
                distance: { dx: lastPt.x - sx, dy: lastPt.y - sy },
                trajectory: { steps: path.length - 1, durationMs, easing, jitter: jitter > 0 ? jitter : 0 },
                element: from.element || null,
                ...(toInfo ? { toElement: toInfo } : {}),
                // V4.9.40（验收 Y7）：改名口径——elapsedMs 是**整个调用**耗时（含解析起点/终点/激活/attach），
                // 不是"轨迹耗时"；轨迹耗时是 trajectory.durationMs（目标值，节流时会超）
                elapsedMs: Date.now() - t0All,
                trajectoryMs: Date.now() - t0,
                ...(scrollAdjusted ? { scrollAdjusted: true, scrollNote: '解析终点时页面发生滚动，起点已用元素文档坐标反算校正（V4.9.40 R1 修复）' } : {}),
                ...(coordWarn ? { coordinateWarning: coordWarn } : {}),
                ...(truncated
                    ? {
                        trajectoryTruncated: true,
                        throttleWarning: '轨迹被提前截断（耗时超过硬期限）——目标标签/浏览器窗口很可能被节流（后台标签或窗口失焦）。事件可能不完整（实测可能出现 move/up 到了但 down 丢失），先把标签和浏览器窗口带到前台再重试'
                    }
                    : {}),
                // tabActive 三态：true=拖拽后确认激活 / false=后台 / null=取不到（不猜）
                tabActive: tabActiveAfter,
                ...(eventsReceived ? { eventsReceived } : {}),
                ...(deliveryPoor ? {
                    backgroundDeliveryWarning: `后台标签的拖拽事件被浏览器节流/合并（页面收到 move ${eventsReceived.move}/${expectedMoves}、mouseup ${eventsReceived.up}）——为不抢用户焦点，本工具不自动切标签；请先 tab_manage({action:"select", tab_id:${from.tab.id}}) 激活该标签后重试${eventsReceived.up < 1 ? '（当前页面可能停在按住态）' : ''}`
                } : {}),
                ...(tabActiveAfter === false
                    ? { throttleWarning: '目标标签在后台（active=false）——本工具**不会**主动把标签切到前台；CDP 输入实测可送达，被节流的是页面自身定时器/rAF。若拖拽无效果（如轨迹被截断），再显式 tab_manage({action:"select"}) 激活该标签后重试' }
                    : {})
            };
            applyClickWarnings(result, from, index);
            return result;
        } catch (e) {
            // 按下后中途失败：必须把鼠标放开（否则页面卡在按住状态）
            if (pressed) {
                try { await cdpSend(from.tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: sx, y: sy, button, buttons: 0, clickCount: 1 }); } catch (e2) { /* 忽略 */ }
            }
            throw e;
        }
    }), { dialogPolicy: onDialog, dialogPromptText, observe, observeWindowMs: observeTimeout });
    if (verify) out.actionVerify = verify;
    // V4.9.46：回包带实际作用对象 + 未指定目标时 warning。
    // 注：realDrag 会被 temp/test_drag_*.js 以「源码切片」方式单独执行，切片里没有
    // mcp-client-page.js 的 tabTargetMeta —— 故做存在性判断（切片场景跳过，生产照常）。
    if (typeof tabTargetMeta === 'function' && from && from.tab) {
        Object.assign(out, tabTargetMeta(from.tab, { tabId, hostname }));
    }
    return out;
}

// V4.9.40：分步拖拽的"按下状态"记忆（tabId 集合）。
// 为什么需要：down 之后同一标签的 move **必须带 buttons=1**——部分滑块/拖拽组件在 mousemove 里检查
// event.buttons/which 判断是否处于拖拽态；原实现 move 不传 buttons（CDP 默认 0），分步拖拽可能完全无效。
// 显式维护比依赖"CDP 跨 detach 保留按键状态"更可靠（后者正是验收的待确认项）。
const mousePressedTabs = new Set();
// V4.9.49（实测反馈）：down 后被打断会残留按下状态、必须手动 up。补三件事：
//  ① 记录最后位置/按下时间/按键 → up 可省略 x/y（按最后位置释放，不再默认 (0,0)）
//  ② 按下态 TTL：超过 60s 未续（move/up）视为残留，下一次鼠标操作前自动补发 mouseReleased
//  ③ 新的 down/drag 前若仍有残留按下态，先自动释放再开始（不再叠加两层按住态）
const mouseLastPos = new Map();       // tabId -> { x, y, at, button }
const MOUSE_PRESS_TTL_MS = 60000;
// V4.9.51e：CDP Input.dispatchMouseEvent 的 buttons 是位掩码（left=1, right=2, middle=4）——
// 不能恒发 1；Chrome 会把 button 的位再 OR 进来（实测右键 drag mousedown buttons=3 / 中键=5）。
function mouseButtonMask(button) {
    return button === 'right' ? 2 : (button === 'middle' ? 4 : 1);
}
function mouseRememberPos(tabId, x, y, button) {
    mouseLastPos.set(tabId, { x, y, at: Date.now(), button: button || 'left' });
}
function mousePendingState(tabId) {
    if (!mousePressedTabs.has(tabId)) return null;
    const p = mouseLastPos.get(tabId);
    return {
        x: p ? p.x : 0,
        y: p ? p.y : 0,
        button: (p && p.button) || 'left',
        stale: !p || Date.now() - p.at > MOUSE_PRESS_TTL_MS
    };
}

// 低层鼠标原语（滑块验证码调试用）：move / down / up / drag 分别发送。
// 使用场景：需要"先按住 → 看页面反馈 → 分几次微调"——一次 real_drag 做不到的精细控制。
// V4.9.40（独立验收 Y2/N4 + 实现者自查 S1）：
//  · 补 bringToFront + 焦点恢复租约（后台标签的输入会被吞，与 real_drag 同策略）
//  · 补硬期限 / drag 视口钳制 / tabActive 警告 —— 原实现隐藏窗口下 down/move/up **全 success 但页面什么都没收到**，且无任何警告
//  · move 带 buttons=1（按下态记忆），见 mousePressedTabs
async function mouseControl({ action, x, y, toX, toY, steps = 24, durationMs = 800, easing = 'human', jitter = 1.5, button = 'left', clickCount = 1, modifiers, tabId, hostname }) {
    const tab = await requireTab({ tabId, hostname });
    // V4.9.49：up 省略坐标时按"最后位置"释放（此前默认 (0,0) 会把释放点打到页面左上角）
    const lastPos = mouseLastPos.get(tab.id);
    const px = Number.isFinite(x) ? x : (action === 'up' && lastPos ? lastPos.x : 0);
    const py = Number.isFinite(y) ? y : (action === 'up' && lastPos ? lastPos.y : 0);
    const t0 = Date.now();
    return withDebugger(tab.id, async () => {
        const ptrModField = (() => { const b = pointerModifierBits(modifiers); return b ? { modifiers: b } : {}; })();
        // V4.9.49（实测反馈：抢窗口/抢标签）：与 real_drag 同策略——**不无条件 Page.bringToFront**，
        // 后台标签的鼠标原语实测可送达；只有窗口最小化时才临时前置（并交焦点恢复租约）。
        let prevActiveId = null;
        try {
            let winState = '';
            try { const w = await chrome.windows.get(tab.windowId); winState = (w && w.state) || ''; } catch (e) { /* 取不到当非最小化 */ }
            if (winState === 'minimized') {
                try { const [cur] = await chrome.tabs.query({ active: true, currentWindow: true }); prevActiveId = cur && cur.id; } catch (e) { /* 忽略 */ }
                try { await cdpSend(tab.id, 'Page.bringToFront'); } catch (e) { /* 忽略 */ }
                if (prevActiveId && prevActiveId !== tab.id) {
                    try { selfActivateMark.set(tab.id, Date.now()); } catch (e) { /* 忽略 */ }
                    try { scheduleFocusRestore(tab.id, prevActiveId); } catch (e) { /* 忽略 */ }
                }
            }
        } catch (e) { /* 忽略 */ }
        // 视口 + 滚动（drag 钳制用）
        let vw = 0, vh = 0, scrollX = 0, scrollY = 0;
        try {
            const lm = await cdpSend(tab.id, 'Page.getLayoutMetrics');
            const css = (lm && lm.cssLayoutViewport) || (lm && lm.layoutViewport) || null;
            if (css) {
                vw = Number(css.clientWidth || 0); vh = Number(css.clientHeight || 0);
                scrollX = Number(css.pageX || 0); scrollY = Number(css.pageY || 0);
            }
        } catch (e) { /* 忽略 */ }
        // 拖拽后的真实激活态（非旧快照；取不到为 null=未知，不猜）
        let tabActiveAfter = null;
        try { const t = await chrome.tabs.get(tab.id); tabActiveAfter = !!(t && t.active); } catch (e) { tabActiveAfter = null; }
        const finish = (payload) => ({
            ...payload,
            tabActive: tabActiveAfter,
            elapsedMs: Date.now() - t0,
            ...(tabActiveAfter === false
                ? { throttleWarning: '目标标签在后台（active=false）——本工具**不会**主动把标签切到前台；CDP 输入实测可送达（被节流的是页面自身定时器/rAF）。若操作无效果，再显式 tab_manage({action:"select"}) 激活该标签后重试' }
                : {})
        });
        // V4.9.49：自动释放残留的按下态——条件：已过期（TTL）或本次要重新 down/drag。
        // 结果带 autoReleased 字段（AI 能看见"上一次 down 没 up，这里替你放掉了"）。
        let autoReleased = null;
        const pending = mousePendingState(tab.id);
        if (pending && (pending.stale || action === 'down' || action === 'drag')) {
            try {
                await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pending.x, y: pending.y, button: pending.button, buttons: 0, clickCount: 1 });
                autoReleased = { x: pending.x, y: pending.y, button: pending.button, reason: pending.stale ? 'stale-timeout' : ('before-' + action) };
            } catch (e) { /* 释放失败也清状态，避免永久卡在 held */ }
            mousePressedTabs.delete(tab.id);
            mouseLastPos.delete(tab.id);
        }
        const relField = autoReleased ? { autoReleased } : {};

        if (action === 'move') {
            const held = mousePressedTabs.has(tab.id);
            // 按住态以 down 时记录的 button 为准（move 不一定重复传 button，默认 left 会把右键的 buttons 位搞错）
            const heldButton = (held && (mouseLastPos.get(tab.id) || {}).button) || button;
            const heldMask = held ? mouseButtonMask(heldButton) : 0;
            if (held) mouseRememberPos(tab.id, px, py, heldButton);
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none', buttons: heldMask, clickCount: 0, ...ptrModField });
            return finish({ success: true, action, x: px, y: py, buttons: heldMask, pressedState: held ? 'held' : 'released', ...relField });
        }
        if (action === 'down') {
            mousePressedTabs.add(tab.id);
            mouseRememberPos(tab.id, px, py, button);
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button, buttons: mouseButtonMask(button), clickCount, ...ptrModField });
            return finish({ success: true, action, x: px, y: py, pressedState: 'held', button, ...relField, note: '已按下——后续 move 会带对应按键位掩码（左 1 / 右 2 / 中 4）。中断/忘记 up 时：直接 mouse_control({action:"up"})（可省略 x/y，按最后位置释放）；超过 60s 未续也会在下次鼠标操作前自动释放' });
        }
        if (action === 'up') {
            const wasPressed = mousePressedTabs.has(tab.id) || !!autoReleased;
            await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button, buttons: 0, clickCount, ...ptrModField });
            mousePressedTabs.delete(tab.id);
            mouseLastPos.delete(tab.id);
            return finish({ success: true, action, x: px, y: py, wasPressed, ...relField, ...(wasPressed ? {} : { note: '此前没有按下记录（可能已自动释放/已 up）——仍发送了释放事件' }) });
        }
        if (action === 'drag') {
            // 低层 drag：一次完成 down → 拟人 move → up（不做元素解析；坐标由调用方给）
            const tx0 = Number.isFinite(toX) ? toX : px;
            const ty0 = Number.isFinite(toY) ? toY : py;
            let tx = tx0, ty = ty0;
            if (vw > 0 && vh > 0) {   // V4.9.40（验收 N4/S6）：与 real_drag 一致做视口钳制
                tx = Math.max(0, Math.min(vw - 1, tx));
                ty = Math.max(0, Math.min(vh - 1, ty));
            }
            const path = buildDragPath(px, py, tx, ty, { steps: Number.isFinite(steps) ? steps : 24, easing, jitter });
            const stepDelay = Math.max(0, durationMs) / Math.max(1, path.length);
            const lastPt = path[path.length - 1];
            let pressed = false;
            let truncated = false;
            // V4.9.40（验收 N4）：与 real_drag 同一套硬期限，防节流标签上撞服务端超时且迟迟不释放
            const hardDeadline = Date.now() + Math.max(5000, durationMs * 3 + 3000);
            try {
                pressed = true;
                mousePressedTabs.add(tab.id);
                mouseRememberPos(tab.id, px, py, button);
                await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button, buttons: mouseButtonMask(button), clickCount: 1, ...ptrModField });
                for (const p of path) {
                    // V4.9.49：与 real_drag 同策略——后台标签上单条 mouseMoved 回包可能被拖到 ~500ms，
                    // 给 ack 25ms 上限（CDP 命令仍按序处理；明确 reject 时 Promise.race 立刻 reject 走兜底释放）
                    await Promise.race([
                        cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons: mouseButtonMask(button), clickCount: 0, ...ptrModField }),
                        new Promise(r => setTimeout(r, 25))
                    ]);
                    if (Date.now() > hardDeadline) { truncated = true; break; }
                    if (stepDelay > 0) await new Promise(r => setTimeout(r, Math.max(1, Math.round(stepDelay * (0.7 + Math.random() * 0.6)))));
                }
                if (truncated) {
                    await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: lastPt.x, y: lastPt.y, button: 'none', buttons: mouseButtonMask(button), clickCount: 0, ...ptrModField });
                }
                await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: lastPt.x, y: lastPt.y, button, buttons: 0, clickCount: 1, ...ptrModField });
                pressed = false;
                mousePressedTabs.delete(tab.id);
                mouseLastPos.delete(tab.id);
                return finish({
                    success: true, action: 'drag',
                    from: { x: px, y: py }, to: { x: lastPt.x, y: lastPt.y },
                    trajectory: { steps: path.length - 1, durationMs, easing, jitter: jitter > 0 ? jitter : 0 },
                    ...(truncated ? { trajectoryTruncated: true } : {}),
                    ...relField
                });
            } catch (e) {
                if (pressed) { try { await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button, buttons: 0, clickCount: 1, ...ptrModField }); } catch (e2) { /* 忽略 */ } }
                mousePressedTabs.delete(tab.id);
                mouseLastPos.delete(tab.id);
                throw e;
            }
        }
        throw new Error(`未知 action: ${action}（支持 move / down / up / drag）`);
    });
}

// V4.9.49：按下状态的被动清理——标签关闭时清掉记忆。
// ⚠️ 实测踩坑：不能挂 chrome.tabs.onUpdated(status=loading) 来做清理——Edge/Chrome 对
// history.pushState（SPA 路由）也会发 status=loading→complete，会把 mousedown 里触发路由跳转的
// 分步拖拽按下态误清（实测 mousedown pushState 后第二次 down 的 autoReleased 消失）。
// 也不挂 chrome.debugger.onDetach——withDebugger 每次用完都会 detach，会在 down 返回瞬间清掉状态。
// 导航后的残留由 TTL 过期 + 下一次鼠标操作前自动释放兜底。
try {
    chrome.tabs.onRemoved.addListener((tid) => {
        mousePressedTabs.delete(tid); mouseLastPos.delete(tid);
        geolocationShims.delete(tid);
        // V4.9.51c：标签关闭时恢复本工具改过的 geolocation 权限（避免残留 allow）
        // V4.9.51e：geolocationGrants 现为 Map<origin,{primaryPattern,prior}>，逐个回滚
        try {
            const gm = geolocationGrants.get(tid);
            if (gm && gm.size) {
                geolocationGrants.delete(tid);
                for (const g of gm.values()) {
                    chrome.contentSettings.geolocation.set({ primaryPattern: g.primaryPattern, setting: g.prior || 'ask', scope: 'regular' }).catch(() => { /* 忽略 */ });
                }
            }
        } catch (e) { /* 忽略 */ }
        try { emulateOwnedTabs.delete(tid); } catch (e) { /* 忽略：单测切片可能未声明 */ }
    });
} catch (e) { /* 忽略：扩展环境外（单测切片）不注册 */ }

// CDP 键码映射（常用按键的 windowsVirtualKeyCode）
const CDP_KEY_MAP = {
    'enter': { key: 'Enter', code: 'Enter', vk: 13 },
    'tab': { key: 'Tab', code: 'Tab', vk: 9 },
    'escape': { key: 'Escape', code: 'Escape', vk: 27 },
    'esc': { key: 'Escape', code: 'Escape', vk: 27 },
    'backspace': { key: 'Backspace', code: 'Backspace', vk: 8 },
    'delete': { key: 'Delete', code: 'Delete', vk: 46 },
    'arrowup': { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    'arrowdown': { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    'arrowleft': { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    'arrowright': { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    'home': { key: 'Home', code: 'Home', vk: 36 },
    'end': { key: 'End', code: 'End', vk: 35 },
    'pageup': { key: 'PageUp', code: 'PageUp', vk: 33 },
    'pagedown': { key: 'PageDown', code: 'PageDown', vk: 34 },
    'space': { key: ' ', code: 'Space', vk: 32 },
};

// 真实按键（Enter/Tab/Escape/方向键等）：rawKeyDown → keyUp
// V4.9.51c：支持可信组合键——`modifiers:['Control']` 或 key 写 'ctrl+shift+a'/'ctrl+enter'（CDP modifiers 位：Alt=1 Ctrl=2 Meta=4 Shift=8）
const REAL_KEY_MOD_MAP = { alt: 'Alt', control: 'Control', ctrl: 'Control', meta: 'Meta', command: 'Meta', cmd: 'Meta', shift: 'Shift' };
const REAL_KEY_SUPPORTED_HINT = '支持：enter/tab/escape/esc/backspace/delete/arrowup/arrowdown/arrowleft/arrowright/home/end/pageup/pagedown/space、单个字母/数字 a-z A-Z 0-9、以及组合键（key="ctrl+a"/"ctrl+shift+tab" 或传 modifiers）';
function parseRealKeySpec(key, modifiers) {
    let rawKey = String(key == null ? '' : key);
    const modNames = [];
    const addMod = (raw, srcLabel) => {
        const n = REAL_KEY_MOD_MAP[String(raw == null ? '' : raw).trim().toLowerCase()];
        if (!n) throw new Error(`${srcLabel}不支持的修饰键: ${raw}（支持 Control/Ctrl、Shift、Alt、Meta/Command）`);
        if (!modNames.includes(n)) modNames.push(n);
    };
    for (const m of (Array.isArray(modifiers) ? modifiers : (modifiers ? [modifiers] : []))) addMod(m, '');
    if (rawKey.includes('+') && rawKey.length > 1) {
        const parts = rawKey.split('+');
        rawKey = parts.pop();
        for (const p of parts) addMod(p, '组合键中');
    }
    if (!rawKey) throw new Error('必须提供 key');
    let mapped = CDP_KEY_MAP[rawKey.toLowerCase()];
    let printable = '';
    if (!mapped && rawKey.length === 1 && /[a-zA-Z0-9]/.test(rawKey)) {
        // V4.9.51：单个字母/数字键（此前只支持命名键；V4.9.51c 起可带修饰键）
        const isDigit = /[0-9]/.test(rawKey);
        const up = rawKey.toUpperCase();
        const vk = isDigit ? rawKey.charCodeAt(0) : up.charCodeAt(0);
        mapped = { key: rawKey, code: (isDigit ? 'Digit' : 'Key') + (isDigit ? rawKey : up), vk: vk, shift: /[A-Z]/.test(rawKey) };
        printable = rawKey;
    }
    if (!mapped) throw new Error(`不支持的按键: ${rawKey}（${REAL_KEY_SUPPORTED_HINT}）`);
    const autoShift = mapped.shift === true;
    if (autoShift && !modNames.includes('Shift')) modNames.push('Shift');
    const wantShift = modNames.includes('Shift');
    let keyOut = mapped.key;
    let textOut = printable;
    if (printable && /[a-zA-Z]/.test(printable) && wantShift) { keyOut = printable.toUpperCase(); textOut = printable.toUpperCase(); }
    let modBits = 0;
    for (const n of modNames) modBits |= (n === 'Alt' ? 1 : n === 'Control' ? 2 : n === 'Meta' ? 4 : n === 'Shift' ? 8 : 0);
    return { mapped: { ...mapped, key: keyOut }, printable: textOut, modBits, modNames };
}
async function realKey({ key, modifiers, selector, ref, wait = 3000, index = 0, observe, observeTimeout, tabId, hostname }) {
    const spec = parseRealKeySpec(key, modifiers);
    const mapped = spec.mapped;

    const tab = await requireTab({ tabId, hostname });

    // 指定 selector 时先点击聚焦该元素（真实点击保证焦点）
    // 2026-10-13 审计 L6：透传目标 tab——原实现不带参数，内部点击落在**活动标签页**
    //（多标签场景点错页面）；审计 L3：透传 index；点错风险警告一并带回（原被静默吞掉）
    let focusClick = null;
    if ((selector || ref) && !observe) {
        focusClick = await realClick({ selector, ref, wait, index, tabId: tab.id, observe: false });
    }
    const run = () => withDebugger(tab.id, async () => {
        // V4.9.51：observe 时把聚焦点击并入同一观察窗（同 real_type）
        if ((selector || ref) && observe && !focusClick) {
            focusClick = await realClick({ selector, ref, wait, index, tabId: tab.id, observe: false, _noProbe: true });
        }
        const base = { key: mapped.key, code: mapped.code, windowsVirtualKeyCode: mapped.vk, nativeVirtualKeyCode: mapped.vk, ...(spec.modBits ? { modifiers: spec.modBits } : {}) };
        // Enter 需带 text:'\r'（触发 keypress/表单提交）、Space 需带 text:' '（在输入框中插入空格）；
        // 纯控制键用 rawKeyDown（与 Puppeteer 一致：无 text 时不派发字符）
        const isEnter = mapped.key === 'Enter';
        const isSpace = mapped.key === ' ';
        // V4.9.51c 修复：Ctrl/Alt/Meta 组合键**不能带 text**（带 text 会插入字符——实测 Ctrl+A 在空输入框里插入 'a'、
        // 使全选失效）；真实键盘在 Ctrl/Alt/Meta 下不产生可打印字符，只发 rawKeyDown → 浏览器默认快捷键生效
        const nonTextMod = (spec.modBits & 7) !== 0;   // Alt=1 Ctrl=2 Meta=4
        const useText = !nonTextMod && (isEnter || isSpace || !!spec.printable);
        const downParams = !useText ? base
            : isEnter ? { ...base, text: '\r' }
            : isSpace ? { ...base, text: ' ' }
            : spec.printable ? { ...base, text: spec.printable, unmodifiedText: spec.printable }
            : base;
        await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: useText ? 'keyDown' : 'rawKeyDown', ...downParams });
        await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        const out = { success: true, method: 'CDP 真实按键（isTrusted=true）', key: mapped.key, focusedViaSelector: !!(selector || ref),
            ...(spec.modNames.length ? { modifiers: spec.modNames, combo: spec.modNames.concat(mapped.key).join('+') } : {}) };
        if (focusClick) {
            const fw = {};
            for (const k of ['warning', 'occlusionWarning', 'clickPointNote', 'clickWillMissWarning', 'outOfViewportWarning', 'emptyPointWarning', 'frameWarning', 'actionVerify']) {
                if (focusClick[k]) fw[k] = focusClick[k];
            }
            if (Object.keys(fw).length) out.focusClickWarnings = fw;
        }
        // V4.9.46：回包带实际作用对象 + 未指定目标时 warning
        Object.assign(out, tabTargetMeta(tab, { tabId, hostname }));
        return out;
    });
    if (!observe) return await run();
    const { result: out, verify } = await withActionProbe(tab.id, run, { observe, observeWindowMs: observeTimeout });
    if (verify) out.actionVerify = verify;
    return out;
}

// V4.9.51d（CDP 层审计实测）：real_type 逐字符发送时原先 windowsVirtualKeyCode=ch.charCodeAt(0)
// （小写 n→110=NumpadDecimal、e→101、w→119），code 恒为空，大写/符号也不带 Shift 位——
// 页面 keydown 监听（快捷键、反自动化校验）看到的是"假字段"（实测 keyCode 110/101/119、code=""）。
// 按 US 布局补齐 windowsVirtualKeyCode / code / modifiers(Shift=8) / unmodifiedText，与真实键盘一致。
const TYPE_SHIFT_SYMBOLS = { '!': ['1', 49, 'Digit1'], '@': ['2', 50, 'Digit2'], '#': ['3', 51, 'Digit3'], '$': ['4', 52, 'Digit4'], '%': ['5', 53, 'Digit5'], '^': ['6', 54, 'Digit6'], '&': ['7', 55, 'Digit7'], '*': ['8', 56, 'Digit8'], '(': ['9', 57, 'Digit9'], ')': ['0', 48, 'Digit0'], '_': ['-', 189, 'Minus'], '+': ['=', 187, 'Equal'], '{': ['[', 219, 'BracketLeft'], '}': [']', 221, 'BracketRight'], '|': ['\\', 220, 'Backslash'], ':': [';', 186, 'Semicolon'], '"': ["'", 222, 'Quote'], '<': [',', 188, 'Comma'], '>': ['.', 190, 'Period'], '?': ['/', 191, 'Slash'], '~': ['`', 192, 'Backquote'] };
const TYPE_PLAIN_PUNCT = { '-': [189, 'Minus'], '=': [187, 'Equal'], '[': [219, 'BracketLeft'], ']': [221, 'BracketRight'], '\\': [220, 'Backslash'], ';': [186, 'Semicolon'], "'": [222, 'Quote'], '`': [192, 'Backquote'], ',': [188, 'Comma'], '.': [190, 'Period'], '/': [191, 'Slash'] };
function typingKeyInfo(ch) {
    if (ch === ' ') return { key: ' ', code: 'Space', vk: 32, shift: false, unmod: ' ' };
    if (/[a-z]/.test(ch)) { const up = ch.toUpperCase(); return { key: ch, code: 'Key' + up, vk: up.charCodeAt(0), shift: false, unmod: ch }; }
    if (/[A-Z]/.test(ch)) return { key: ch, code: 'Key' + ch, vk: ch.charCodeAt(0), shift: true, unmod: ch.toLowerCase() };
    if (/[0-9]/.test(ch)) return { key: ch, code: 'Digit' + ch, vk: ch.charCodeAt(0), shift: false, unmod: ch };
    const sh = TYPE_SHIFT_SYMBOLS[ch];
    if (sh) return { key: ch, code: sh[2], vk: sh[1], shift: true, unmod: sh[0] };
    const pl = TYPE_PLAIN_PUNCT[ch];
    if (pl) return { key: ch, code: pl[1], vk: pl[0], shift: false, unmod: ch };
    return { key: ch, code: '', vk: ch.charCodeAt(0), shift: false, unmod: ch };
}

// 真实键入：逐字符 CDP 输入（isTrusted=true，触发页面 keydown/input 全链路）
// ASCII 可打印字符 → keyDown(text)+keyUp 逐字符（可带 delay 模拟人工节奏）；
// 非 ASCII（中文等）→ CDP Input.insertText 整段插入（同样 isTrusted=true）
async function realType({ selector, text, delay = 60, submit = false, clear = true, wait = 3000, index = 0, ref, observe, observeTimeout, tabId, hostname }) {
    if (!text && text !== '') throw new Error('必须提供 text');

    const tab = await requireTab({ tabId, hostname });

    // 先真实点击聚焦输入框（2026-10-13 审计 L6：透传目标 tab——原实现不带参数，
    // 聚焦点击落在**活动标签页**，多标签场景点错页面；审计 L3：透传 index；点错风险警告一并带回）
    let focusClick = null;
    if ((selector || ref) && !observe) {
        focusClick = await realClick({ selector, ref, wait, index, tabId: tab.id, observe: false });
    }

    const run = () => withDebugger(tab.id, async () => {
        // V4.9.51：observe 时把聚焦点击并入同一观察窗（原先在装探针之前点，点击引发的导航/弹窗/请求全漏）
        if ((selector || ref) && observe && !focusClick) {
            focusClick = await realClick({ selector, ref, wait, index, tabId: tab.id, observe: false, _noProbe: true });
        }
        // 清空已有内容：真实键盘路径 Ctrl+A → Backspace（isTrusted=true，
        // 天然支持 text=/index 定位的元素——旧版 executeScript querySelector 对 text= 会抛 SyntaxError）
        if ((selector || ref) && clear) {
            const keyA = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 }; // modifiers:2 = Ctrl
            // V4.9.51d：与 realKey 的 Ctrl+A 一致——带 text 的 keyDown 在空输入框会插入 'a'（实测 realKey 踩过），
            // 统一用 rawKeyDown 不带 text（组合键只触发浏览器默认行为，不产生字符）
            await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...keyA });
            await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', ...keyA });
            const backspace = CDP_KEY_MAP['backspace'];
            const bsBase = { key: backspace.key, code: backspace.code, windowsVirtualKeyCode: backspace.vk, nativeVirtualKeyCode: backspace.vk };
            await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...bsBase });
            await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', ...bsBase });
        }

        const hasNonAscii = /[^\x20-\x7E]/.test(text);
        if (hasNonAscii) {
            // 含中文等非 ASCII：整段 insertText（逐字符 keydown 无法生成 IME 文本）
            await cdpSend(tab.id, 'Input.insertText', { text });
        } else {
            for (const ch of text) {
                const ki = typingKeyInfo(ch);
                const base = { key: ki.key, code: ki.code, windowsVirtualKeyCode: ki.vk, nativeVirtualKeyCode: ki.vk, ...(ki.shift ? { modifiers: 8 } : {}) };
                await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: ch, unmodifiedText: ki.unmod });
                await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
                if (delay > 0) await new Promise(r => setTimeout(r, delay));
            }
        }

        if (submit) {
            const enter = CDP_KEY_MAP['enter'];
            const base = { key: enter.key, code: enter.code, windowsVirtualKeyCode: enter.vk, nativeVirtualKeyCode: enter.vk };
            await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: '\r' });
            await cdpSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        }
        const out = {
            success: true,
            method: 'CDP 真实键入（isTrusted=true）',
            length: text.length,
            mode: hasNonAscii ? 'insertText（含非 ASCII 字符）' : `逐字符键入（delay=${delay}ms）`,
            submitted: !!submit,
            cleared: !!(selector || ref) && clear
        };
        if (focusClick) {
            const fw = {};
            for (const k of ['warning', 'occlusionWarning', 'clickPointNote', 'clickWillMissWarning', 'outOfViewportWarning', 'emptyPointWarning', 'frameWarning', 'actionVerify']) {
                if (focusClick[k]) fw[k] = focusClick[k];
            }
            if (Object.keys(fw).length) out.focusClickWarnings = fw;
        }
        // V4.9.46：回包带实际作用对象 + 未指定目标时 warning
        Object.assign(out, tabTargetMeta(tab, { tabId, hostname }));
        return out;
    });
    if (!observe) return await run();
    const { result: out, verify } = await withActionProbe(tab.id, run, { observe, observeWindowMs: observeTimeout });
    if (verify) out.actionVerify = verify;
    return out;
}

// 处理 JavaScript 对话框（2026-10-13 审计 M5）：探针能报 dialogOpened 但项目原本没有处理手段——
// 对话框阻塞渲染进程，期间所有注入/截图/慢路径全部停摆（防调试 alert 是渗透站常客）。
// 这是"确认/取消"的逃生口。不要求 Page.enable（handleJavaScriptDialog 是命令不是事件）
async function handleDialog({ accept = true, promptText, tabId, hostname } = {}) {
    const tab = await requireTab({ tabId, hostname });
    return withDebugger(tab.id, async () => {
        try {
            // 2026-10-13 实测结论：对话框只与"弹框时刻活着的 CDP 会话"关联——事后新 attach 接管不了
            // （"No dialog is showing"；补 Page.enable 也无效，已实测）。本工具只在"探针会话仍挂着"的
            // 窗口有效（cdpAcquire 经 isOurAttach 采纳残留会话——同日 M5 的成功正是此路径）。
            // 根治方案：real_click / click_element 的 on_dialog 参数（在动作会话内处理）
            const params = { accept: accept !== false };
            // bug-hunt（2026-10-13）：判据改 !== undefined——原"空串当未提供"会把 promptText:"" 
            // （意图=清空后确认）静默降级成"用页面预填值确认"，副作用语义被悄悄改写
            if (promptText !== undefined && promptText !== null) params.promptText = String(promptText);
            // V4.9.51c：prompt 未显式给 promptText 时，复用弹窗事件里的 defaultPrompt（否则 CDP 会传空串，页面默认值丢失）
            const cached = lastDialogs.get(tab.id);
            let usedDefaultPrompt = false;
            if (accept !== false && params.promptText === undefined && cached && cached.type === 'prompt' && Date.now() - cached.at < 60000) {
                params.promptText = cached.defaultPrompt || '';
                usedDefaultPrompt = true;
            }
            await cdpSend(tab.id, 'Page.handleJavaScriptDialog', params);
            return { success: true, method: 'CDP Page.handleJavaScriptDialog', accepted: accept !== false, ...(params.promptText !== undefined ? { promptText: params.promptText } : {}), ...(usedDefaultPrompt ? { usedDefaultPrompt: true } : {}) };
        } catch (e) {
            throw new Error(`处理对话框失败: ${String((e && e.message) || e)}。注意（2026-10-13 实测）：对话框只与"弹出它时活着的 CDP 会话"关联——页面在无会话期间弹出的对话框，本工具（新会话）接管不了。请在 real_click / click_element 上用 on_dialog 参数在**动作会话内**处理；若触发对话框的动作刚超时返回（探针会话可能仍挂着），可**立即重试本工具**（会谈上残留会话）`);
        }
    });
}

// ===== 2026-10-13：a11y 树 ref 元素定位（映射自 chrome-devtools-mcp 的 uid 机制）=====
// 背景：CSS selector 歧义是"点错元素"的头号原因（某在线学习平台实测）。三大主流浏览器 MCP 的共识——
// 用 a11y 树给元素分配机器编号（ref），AI 先快照拿 ref 再操作，从根本上消灭选择器歧义。
// 实现映射自 ChromeDevTools/chrome-devtools-mcp 源码（Accessibility.ts / TextSnapshot.ts / McpPage.ts）：
//   · 身份键 `frameId_backendNodeId` 挂 page 级 Map（跨快照存活）→ 同 document 同节点复用旧 ref
//     （跨多轮操作稳定：AI 快照一次可多轮引用，不因中间重新快照而指向别的元素）
//   · 每次快照未见到的键删除（节点消失后重现会分新 ref）
//   · 防误指三件套（PR #2788 形态）：① 无效节点（backendNodeId 缺失/≤0、frameId 缺失）不给 ref
//     （issue #2960 教训）② 重复 key **歧义作废**、不共享 ref ③ 解析前后双重 loaderId 校验；
//     解析失败一律显式报错"请重新快照"，绝不静默落到别的元素
//   · 树 = Accessibility.getFullAXTree 的扁平数组按 childIds 连接（CDP 不返回现成树）
const axRefTables = new Map(); // tabId -> { byBackendKey: Map, byRef: Map, snapshotCounter, loaderId }

// 过滤判据的角色表（照抄 isInteresting）
const AX_CONTROL_ROLES = new Set(['button', 'checkbox', 'ColorWell', 'combobox', 'DisclosureTriangle', 'listbox', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'radio', 'scrollbar', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'tree', 'treeitem']);
const AX_LANDMARK_ROLES = new Set(['banner', 'complementary', 'contentinfo', 'form', 'main', 'navigation', 'region', 'search']);
const AX_LEAF_ROLES = new Set(['LineBreak', 'text', 'InlineTextBox', 'StaticText']);
const AX_SHOW_PROPS = new Set(['checked', 'disabled', 'expanded', 'selected', 'focused', 'required', 'pressed', 'valuetext', 'value', 'level', 'haspopup']);

// a11y 树快照（带 ref）——AI 先快照，再用 ref 操作元素
async function takeA11ySnapshot({ filter = '', limit = 200, includeClickable = true, clickableLimit = 40, diff = false, query = '', context = 2, maxMatches = 20, tabId, hostname } = {}) {
    const tab = await requireTab({ tabId, hostname });

    return withDebugger(tab.id, async () => {
        // 当前 loaderId（供 ref 失效校验——存表对照）
        let curLoaderId = '';
        let childFrames = [];   // V4.9.50：同源子帧列表（a11y 跨帧合并用）
        try {
            const ft = await cdpSend(tab.id, 'Page.getFrameTree');
            curLoaderId = (ft && ft.frameTree && ft.frameTree.frame && ft.frameTree.frame.loaderId) || '';
            const collectFrames = (node, depth) => {
                if (!node || !node.childFrames || depth > 3) return;
                for (const c of node.childFrames) {
                    if (c && c.frame) childFrames.push({ frameId: c.frame.id, url: c.frame.url || '' });
                    collectFrames(c, depth + 1);
                }
            };
            collectFrames(ft && ft.frameTree, 0);
        } catch (e) { /* 取不到则不校验 loaderId（frameId 键仍能防跨导航复用） */ }

        // DOM agent 激活（2026-10-13 实测：未激活时 getFullAXTree 的节点普遍没有 backendDOMNodeId，
        // 只有 document 根（固定 bnode）有 → ref 分不出来。源实现背后是 Puppeteer 会话常驻 DOM enabled，
        // 裸 CDP 需要自己激活；DOM.getDocument 一次调用即可）
        await cdpSend(tab.id, 'DOM.getDocument', { depth: 0 });
        await cdpSend(tab.id, 'Accessibility.enable');
        let nodes = [];
        try {
            const r = await cdpSend(tab.id, 'Accessibility.getFullAXTree', {});
            nodes = (r && r.nodes) || [];
        } finally {
            // 及时 disable：AX 树持续计算有开销；DOM.resolveNode 等解析命令不依赖本域
            try { await cdpSend(tab.id, 'Accessibility.disable'); } catch (e) { /* 忽略 */ }
        }
        if (!nodes.length) throw new Error('a11y 树为空（页面可能无内容或尚未加载完成）');

        // 建树：nodeId → 节点 map，按 parentId 归位（与 childIds 等价——CDP 只给扁平数组；N3 措辞修正）
        const byId = new Map();
        for (const n of nodes) { n.__adbkids = []; byId.set(n.nodeId, n); }
        let root = null;
        for (const n of nodes) {
            if (n.parentId && byId.has(n.parentId)) byId.get(n.parentId).__adbkids.push(n);
            else if (!root) root = n;
            else root.__adbkids.push(n);   // L5（第四批审计）：孤儿节点（parentId 不在响应里）挂到 root，防静默丢弃
        }
        if (!root) root = nodes[0];

        // ref 表（page 级、跨快照存活）
        let tbl = axRefTables.get(tab.id);
        if (!tbl) { tbl = { byBackendKey: new Map(), byRef: new Map(), snapshotCounter: 0, loaderId: '', lastTreeLines: null, lastSnapshotId: 0 }; axRefTables.set(tab.id, tbl); }
        // V4.9.50：diff 基线——同一标签页上一份快照的完整行（含 clickable 段）
        const prevTreeLines = Array.isArray(tbl.lastTreeLines) ? tbl.lastTreeLines.slice() : null;
        const prevSnapshotId = tbl.lastSnapshotId || 0;
        tbl.snapshotCounter += 1;
        tbl.loaderId = curLoaderId;
        const snapshotId = tbl.snapshotCounter;
        let counter = 0;
        const seenKeys = new Set();

        const propsOf = (n) => {
            const out = {};
            for (const p of (n.properties || [])) { if (p && p.name) out[p.name] = p.value ? p.value.value : undefined; }
            return out;
        };
        // 过滤判据（非 interesting 节点不上行、**子节点深度上提**）。角色表与 Chromium 的
        // kControlRoles/kLandmarkRoles/kLeafRoles 一致——上游 chrome-devtools-mcp 把过滤交给
        // Puppeteer/Chromium 侧，我们裸 CDP 自实现同一语义（第四批审计 N1 出处修正）
        const isInteresting = (n) => {
            const role = (n.role && n.role.value) || '';
            const p = propsOf(n);
            if (n.ignored === true || role === 'Ignored' || role === 'none' || p.hidden === true) return false;
            if (AX_LANDMARK_ROLES.has(role)) return true;
            if (p.focusable || p.richlyEditable || p.busy || (p.live && p.live !== 'off') || p.modal || p.roledescription) return true;
            if (AX_CONTROL_ROLES.has(role)) return true;
            if (p.insideControl) return false;
            const isLeaf = p.plainTextField || AX_LEAF_ROLES.has(role);
            return !!(isLeaf && ((n.name && n.name.value) || (n.description && n.description.value)));
        };
        // 节点身份键（issue #2960 教训：backendDOMNodeId 缺失/非法会使 key 退化撞键——verbose 下
        // 所有 InlineTextBox 曾共用一个 uid、点击报"元素不存在"）。bnode 缺失必须拒绝（无法 resolveNode）；
        // frameId 缺失退化为 'mf'（主帧）——跨帧撞键由下方"重复作废"兜底，不会误指。
        // N2（第四批审计）：键用 frameId 而非上游的 loaderId——裸 CDP 的 AXNode **不携带 loaderId**
        // （那是 Puppeteer 从 frameNavigated 自补的），硬用会退化成 #2960 的撞键形态；
        // 导航隔离改由 byRef 条目里的创建世代（loaderId 字段）+ 世代校验承担（见 assignRef / resolveAxRef）
        const axNodeKey = (n) => {
            const bnode = n.backendDOMNodeId;
            if (typeof bnode !== 'number' || bnode <= 0) return '';
            const fid = n.frameId || 'mf';
            return `${fid}_${bnode}`;
        };
        // PR #2788 形态：全树先统计 key 频次——**重复 key 直接作废**（不共享 ref、不回落，防撞键误指）。
        // diag 计数用于定位"拿不到 ref"的真实原因（2026-10-13 首测只有根节点有 ref 的排查）
        const diag = { noBnode: 0, noFrame: 0, dupKey: 0 };
        const keyCounts = new Map();
        const collectKeys = (n) => {
            if (isInteresting(n)) {
                const bnode = n.backendDOMNodeId;
                if (typeof bnode !== 'number' || bnode <= 0) diag.noBnode++;
                else if (!n.frameId) diag.noFrame++;
                const k = axNodeKey(n);
                if (k) keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
            }
            for (const c of n.__adbkids) collectKeys(c);
        };
        collectKeys(root);
        for (const cnt of keyCounts.values()) if (cnt > 1) diag.dupKey++;

        const assignRef = (n) => {
            const key = axNodeKey(n);
            if (!key) return '';
            if ((keyCounts.get(key) || 0) > 1) return '';   // 歧义作废（PR #2788 形态）
            // M1 修复（第四批审计实测复现）：键命中但**世代不符**（跨文档导航后 frameId 不变、同键节点
            // 可能撞车——上游用 loaderId 作键天然隔离，我们的 frameId 键没有）→ 当新节点处理：
            // 作废旧 ref、发新 ref——防止"重新快照后旧 ref 字符串被原样复用、静默指向新文档同键节点"
            const gen = tbl.loaderId || '';
            let ref = tbl.byBackendKey.get(key);
            if (ref) {
                const ent = tbl.byRef.get(ref);
                if (ent && ent.loaderId && gen && ent.loaderId !== gen) {
                    tbl.byRef.delete(ref);
                    ref = null;
                }
            }
            if (!ref) {
                ref = `${snapshotId}_${++counter}`;
                tbl.byBackendKey.set(key, ref);
                tbl.byRef.set(ref, {
                    backendNodeId: n.backendDOMNodeId, frameId: n.frameId || '',
                    loaderId: gen,
                    role: (n.role && n.role.value) || '',
                    name: ((n.name && n.name.value) || '').slice(0, 80)
                });
            }
            return ref;
        };

        const fLow = String(filter || '').toLowerCase();
        const lines = [];
        let emitted = 0, truncated = 0;
        const walk = (n, depth, parentRole) => {
            const role = (n.role && n.role.value) || '';
            const name = (n.name && n.name.value) || '';
            // 冗余削减（源项目 #2895/#2896 同款）：StaticText 下的 InlineTextBox 不重复输出
            //（其文本与父行相同——否则每个文本在树里出现两遍）
            const redundantInline = role === 'InlineTextBox' && parentRole === 'StaticText';
            let nextDepth = depth;
            if (isInteresting(n)) {
                if (!redundantInline) {
                    const k = axNodeKey(n);
                    if (k) seenKeys.add(k);
                    const hitFilter = !fLow || role.toLowerCase().includes(fLow) || name.toLowerCase().includes(fLow);
                    if (hitFilter) {
                        if (emitted >= limit) { truncated++; }
                        else {
                            const ref = assignRef(n);
                            const attrs = [];
                            if (ref) attrs.push(`uid=${ref}`);
                            if (role && role !== 'StaticText') attrs.push(role);
                            // N4（第四批审计）：引号转义——页面可控的 name 可塞引号伪造 uid token 样式（换行已折叠）
                            if (name) attrs.push(`"${name.replace(/\s+/g, ' ').replace(/"/g, "'").slice(0, 100)}"`);
                            const p = propsOf(n);
                            for (const k of AX_SHOW_PROPS) {
                                if (p[k] === undefined) continue;
                                if (typeof p[k] === 'boolean') { if (p[k]) attrs.push(k); }
                                else if (p[k] !== '') attrs.push(`${k}="${String(p[k]).slice(0, 40)}"`);
                            }
                            lines.push(`${' '.repeat(depth * 2)}${attrs.join(' ')}`);
                            emitted++;
                        }
                    }
                }
                nextDepth = depth + 1;
            }
            for (const c of n.__adbkids) walk(c, nextDepth, role);
        };
        walk(root, 0, '');

        // ===== V4.9.50：同源 iframe 的 a11y 树合并（跨帧 ref）=====
        // 裸 CDP 的 getFullAXTree 默认只回主帧；同源子帧用 {frameId} 单独取并合并（ref 键 frameId_backendNodeId
        // 天然区分帧；跨帧 ref 的坐标偏移由 realClickByRef 的 frameElement 链换算）。跨域帧不合并（resolveNode 不可靠）。
        let mainOrigin = '';
        try { mainOrigin = new URL(tab.url).origin; } catch (e) { mainOrigin = ''; }
        // V4.9.50（审计实测）：srcdoc / about:blank iframe 与父文档**同源继承**（URL origin 是 'null'，
        // 直接比 origin 会把它们全跳过 → 快照里没有它们的 ref）。同样纳入 AX 合并，resolve 失败时由
        // 逐帧 try/catch 与点击时的显式报错兜底。
        const sameOriginFrame = (u) => {
            if (!u || u === 'about:srcdoc' || u === 'about:blank') return true;
            try { return new URL(u).origin === mainOrigin; } catch (e) { return false; }
        };
        let iframeMerged = 0;
        for (const f of childFrames) {
            if (!mainOrigin || !sameOriginFrame(f.url)) continue;
            try {
                const fr = await cdpSend(tab.id, 'Accessibility.getFullAXTree', { frameId: f.frameId });
                const fnodes = (fr && fr.nodes) || [];
                if (!fnodes.length) continue;
                const fById = new Map();
                for (const n of fnodes) { n.__adbkids = []; if (!n.frameId) n.frameId = f.frameId; fById.set(n.nodeId, n); }
                let froot = null;
                for (const n of fnodes) {
                    if (n.parentId && fById.has(n.parentId)) fById.get(n.parentId).__adbkids.push(n);
                    else if (!froot) froot = n;
                    else froot.__adbkids.push(n);
                }
                if (!froot) froot = fnodes[0];
                const mark = lines.length;
                walk(froot, 1, '');
                if (lines.length > mark) {
                    lines.splice(mark, 0, `── iframe ${f.url || f.frameId} ──`);
                    iframeMerged++;
                }
            } catch (e) { /* 单帧失败不影响主树 */ }
        }

        // ===== V4.9.50：cursor-interactive 补全（借鉴 agent-browser 的只读 cursor 扫描）=====
        // a11y 树只含"有 role/name/可聚焦"的节点；现代 Vue/React 大量 <div onclick> / cursor:pointer
        // 卡片没有 uid → 之前只能回退 selector/text=。这里做**只读**扫描（不往页面写属性），
        // 与 AX 树按 backendNodeId 去重后补 ref；新 ref 注册进同一张表 → real_click / click_element 可直接用。
        let clickableLines = [];
        let clickableCount = 0, clickableTruncated = 0, clickableScanNote = '', clickableScanCapped = false;
        const clickableActive = includeClickable !== false;
        if (clickableActive) {
            const cLimit = Math.max(0, Math.min(120, Number.isFinite(Number(clickableLimit)) ? Number(clickableLimit) : 40));
            try {
                const scanExpr = `(function(){
                    var out = [], els = [], scanned = 0;
                    function docWin(el) { try { return (el.ownerDocument && el.ownerDocument.defaultView) || window; } catch (e) { return window; } }
                    function csOf(el) { try { return docWin(el).getComputedStyle(el); } catch (e) { return null; } }
                    function textOf(el) { try { var t = el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.value || el.getAttribute('placeholder') || ''; t = String(t).replace(/[ \\t\\n\\r]+/g, ' ').trim(); return t.length > 80 ? t.slice(0, 80) + '…' : t; } catch (e) { return ''; } }
                    function visible(el) { var r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false; var c = csOf(el); if (c && (c.display === 'none' || c.visibility === 'hidden' || Number(c.opacity) === 0)) return false;
                        // V4.9.50（审计实测）：opacity 不继承（子元素 computed opacity 仍为 1）——祖先 opacity:0 的孩子实际不可见；向上查几层一并判掉
                        var rootBody = (el.ownerDocument && el.ownerDocument.body) || null;
                        var p = el.parentElement, hops = 0;
                        while (p && p !== rootBody && hops < 6) {
                            var pcs = csOf(p); if (pcs && (Number(pcs.opacity) === 0 || pcs.display === 'none' || pcs.visibility === 'hidden')) return false;
                            p = p.parentElement; hops++;
                        }
                        return true; }
                    var STD = { A: 1, BUTTON: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1 };
                    function ancestorClickable(el, selfExplicit) {
                        var rootBody = (el.ownerDocument && el.ownerDocument.body) || null;
                        var p = null; try { p = el.parentElement; } catch (e) { p = null; }
                        while (p && p !== rootBody) {
                            try {
                                if (p.hasAttribute && (p.hasAttribute('onclick') || p.hasAttribute('role') || p.hasAttribute('tabindex'))) return true;
                                var pcs = csOf(p);
                                if (!selfExplicit && pcs && pcs.cursor === 'pointer') return true;
                            } catch (e) { /* 忽略 */ }
                            try { p = p.parentElement; } catch (e) { break; }
                        }
                        return false;
                    }
                    function scan(root, framePath) {
                        if (!root || scanned > 4000 || els.length >= 80) return;
                        var all = [];
                        try { all = root.querySelectorAll('*'); } catch (e) { return; }
                        for (var i = 0; i < all.length && els.length < 80; i++) {
                            if (++scanned > 4000) break;
                            var el = all[i];
                            var tag = el.tagName || '';
                            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG' || tag === 'NOSCRIPT') { continue; }
                            var role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
                            var hasOnclick = !!(el.hasAttribute && el.hasAttribute('onclick'));
                            var explicit = hasOnclick || !!role || !!(el.hasAttribute && (el.hasAttribute('tabindex') || el.hasAttribute('contenteditable'))) || !!(el.onclick && typeof el.onclick === 'function');
                            if (STD[tag]) { try { if (el.shadowRoot) scan(el.shadowRoot, framePath); } catch (e) { /* 忽略 */ } continue; }
                            var c = csOf(el);
                            var cursorPointer = !!(c && c.cursor === 'pointer');
                            if (explicit || cursorPointer) {
                                if (visible(el)) {
                                    var skip = false;
                                    try { if (ancestorClickable(el, explicit)) skip = true; } catch (e) { /* 忽略 */ }
                                    if (!skip) {
                                        els.push(el);
                                        out.push({
                                            text: textOf(el), tag: tag, role: role,
                                            explicit: explicit, cursor: cursorPointer ? 'pointer' : '',
                                            onclick: hasOnclick,
                                            ...(framePath ? { frame: framePath } : {}),
                                            hint: (function () { try { return el.id ? ('#' + el.id) : (el.getAttribute('data-testid') ? ('testid=' + el.getAttribute('data-testid')) : (el.getAttribute('name') ? ('name=' + el.getAttribute('name')) : '')); } catch (e) { return ''; } })()
                                        });
                                    }
                                }
                            }
                            try { if (el.shadowRoot) scan(el.shadowRoot, framePath); } catch (e) { /* 忽略 */ }
                        }
                    }
                    try { scan(document, ''); } catch (e) { /* 忽略 */ }
                    // V4.9.50（审计续查）：同源 iframe 内的可点击节点（经典后台 iframe 页签里的 div 卡片/按钮）
                    // 一并扫描（≤2 层；跨域帧跳过）——否则同源 iframe 里 a11y 未覆盖的 clickable 拿不到 uid。
                    var walkFrames = function (doc, path, depth) {
                        if (depth >= 2) return;
                        var fs = [];
                        try { fs = Array.prototype.slice.call(doc.querySelectorAll('iframe, frame')); } catch (e) { return; }
                        for (var i = 0; i < fs.length; i++) {
                            var f = fs[i]; var sub = null;
                            try { sub = f.contentDocument || (f.contentWindow && f.contentWindow.document); } catch (e) { sub = null; }
                            if (!sub) continue;
                            var own = ''; try { own = f.id ? ('#' + f.id) : (f.name ? ('iframe[name="' + f.name + '"]') : ('iframe[' + i + ']')); } catch (e) { own = 'iframe[' + i + ']'; }
                            var np = path ? (path + ' > ' + own) : own;
                            try { scan(sub, np); } catch (e) { /* 忽略 */ }
                            walkFrames(sub, np, depth + 1);
                        }
                    };
                    try { walkFrames(document, '', 0); } catch (e) { /* 忽略 */ }
                    window.__adbClkEls = els;
                    return out;
                })()`;
                const scan = await cdpSend(tab.id, 'Runtime.evaluate', { expression: scanExpr, returnByValue: true });
                const meta = (scan && scan.result && Array.isArray(scan.result.value)) ? scan.result.value : [];
                let examinedCount = 0;
                if (meta.length && cLimit > 0) {
                    const arrRes = await cdpSend(tab.id, 'Runtime.evaluate', { expression: 'window.__adbClkEls', returnByValue: false, objectGroup: 'adbclk' });
                    const arrObjId = arrRes && arrRes.result && arrRes.result.objectId;
                    if (arrObjId) {
                        const props = await cdpSend(tab.id, 'Runtime.getProperties', { objectId: arrObjId, ownProperties: true, generatePreview: false });
                        const objIds = [];
                        for (const p of (props && props.result) || []) {
                            if (p && p.value && p.value.objectId) objIds.push(p.value.objectId);
                        }
                        for (let i = 0; i < meta.length; i++) {
                            if (clickableCount >= cLimit) break;
                            examinedCount = i + 1;
                            const oid = objIds[i];
                            if (!oid) continue;
                            const m = meta[i] || {};
                            // V4.9.50（审计实测）：filter 原来只收窄 AX 树，clickable 段仍全量输出——
                            // 传 filter 想收窄快照却拿到一堆无关可点击项。按同一关键词过滤 clickable（text/role/tag/hint）。
                            if (filter) {
                                const hay = [m.text, m.role, m.tag, m.hint, m.id, m.frame].map(v => String(v || '')).join(' ').toLowerCase();
                                if (hay.indexOf(String(filter).toLowerCase()) === -1) {
                                    // 不计入输出/limit，但保留已有 ref 不被 cleanup 误删（避免 filter↔无 filter 切换时 ref 抖动）
                                    try {
                                        const dn0 = await cdpSend(tab.id, 'DOM.describeNode', { objectId: oid });
                                        const bn0 = (dn0 && dn0.node && dn0.node.backendNodeId) || 0;
                                        if (bn0 > 0) { const k0 = `${(dn0.node.frameId) || 'mf'}_${bn0}`; if (tbl.byBackendKey.has(k0)) seenKeys.add(k0); }
                                    } catch (e) { /* 忽略 */ }
                                    continue;
                                }
                            }
                            let bnode = 0, frameId = '';
                            try {
                                const dn = await cdpSend(tab.id, 'DOM.describeNode', { objectId: oid });
                                bnode = (dn && dn.node && dn.node.backendNodeId) || 0;
                                frameId = (dn && dn.node && dn.node.frameId) || '';
                            } catch (e) { bnode = 0; }
                            if (typeof bnode !== 'number' || bnode <= 0) continue;
                            const k = `${frameId || 'mf'}_${bnode}`;
                            if (seenKeys.has(k) || (keyCounts.get(k) || 0) > 1) continue;
                            // V4.9.50：跨快照复用 clickable ref（按 backendNodeId 键）——既保持 ref 稳定，
                            // 也把该键加入 seenKeys 防止 cleanup 误删（否则下次快照会发新 ref → diff 误报）。
                            let ref = tbl.byBackendKey.get(k) || '';
                            if (!ref) {
                                ref = `${snapshotId}_${++counter}`;
                                tbl.byBackendKey.set(k, ref);
                            }
                            if (!tbl.byRef.has(ref)) {
                                tbl.byRef.set(ref, { backendNodeId: bnode, frameId, loaderId: tbl.loaderId || '', role: 'clickable', name: String(meta[i].text || '').slice(0, 80) });
                            }
                            seenKeys.add(k);
                            const attrs = [`uid=${ref}`, 'clickable'];
                            if (m.role) attrs.push(m.role);
                            if (m.text) attrs.push(`"${String(m.text).replace(/"/g, "'")}"`);
                            attrs.push(`tag=${String(m.tag || '').toLowerCase()}`);
                            if (m.onclick) attrs.push('onclick');
                            if (m.cursor) attrs.push('cursor=pointer');
                            if (m.hint) attrs.push(`hint="${String(m.hint).replace(/"/g, "'").slice(0, 60)}"`);
                            if (m.frame) attrs.push(`frame="${String(m.frame).replace(/"/g, "'").slice(0, 60)}"`);
                            clickableLines.push(attrs.join(' '));
                            clickableCount++;
                        }
                        try { await cdpSend(tab.id, 'Runtime.releaseObjectGroup', { objectGroup: 'adbclk' }); } catch (e) { /* 忽略 */ }
                    }
                }
                try { await cdpSend(tab.id, 'Runtime.evaluate', { expression: 'try { delete window.__adbClkEls; } catch (e) {}' }); } catch (e) { /* 忽略 */ }
                // V4.9.50（审计实测）：原实现把"与 AX 树去重掉的候选"也算进 truncated（数字虚高、语义错）。
                // 现在只统计"因 limit 未处理到的候选"；另用 clickableScanCapped 标注扫描达到 80 候选上限。
                if (cLimit === 0) clickableTruncated = meta.length;
                else if (examinedCount < meta.length) clickableTruncated = meta.length - examinedCount;
                if (meta.length >= 80) clickableScanCapped = true;
            } catch (e) { clickableScanNote = 'clickable 扫描失败（a11y 树仍可用）: ' + String((e && e.message) || e).slice(0, 120); }
        }

        // 组合树（a11y + clickable 段）：diff / query 都基于它
        const fullLines = clickableLines.length
            ? lines.concat(['', '── clickable（a11y 未覆盖：cursor:pointer / onclick / shadow；uid 可用于 real_click / click_element）──'], clickableLines)
            : lines;

        // ===== V4.9.50：diff（相对同一标签页上一份快照；借鉴 agent-browser --delta / playwright Snapshot changes）=====
        let diffResult = null;
        if (diff) {
            if (prevTreeLines && prevTreeLines.length) {
                const multiset = (arr) => { const mm = new Map(); for (const l of arr) mm.set(l, (mm.get(l) || 0) + 1); return mm; };
                const prevM = multiset(prevTreeLines), curM = multiset(fullLines);
                const added = [], removed = [];
                for (const [l, n] of curM) { const d = n - (prevM.get(l) || 0); if (d > 0) for (let i = 0; i < d; i++) added.push(l); }
                for (const [l, n] of prevM) { const d = n - (curM.get(l) || 0); if (d > 0) for (let i = 0; i < d; i++) removed.push(l); }
                const MAXDIFF = 4000;
                let diffText = '';
                for (const l of added) diffText += '+ ' + l + '\n';
                for (const l of removed) diffText += '- ' + l + '\n';
                let diffTruncated = false;
                if (diffText.length > MAXDIFF) { diffText = diffText.slice(0, MAXDIFF) + '\n…（diff 已截断，完整树请不传 diff 重新快照）'; diffTruncated = true; }
                diffResult = {
                    baselineSnapshotId: prevSnapshotId,
                    added: added.length, removed: removed.length,
                    text: diffText || '（无变化）',
                    ...(diffTruncated ? { truncated: true } : {}),
                    ...(added.length === 0 && removed.length === 0 ? { unchanged: true } : {})
                };
            } else {
                diffResult = { baselineSnapshotId: 0, note: '该标签页没有上一份快照可作基线（首次快照）——本次返回完整树' };
            }
        }

        // ===== V4.9.50：query（按文本/正则检索 + 上下文 + 祖先路径；借鉴 playwright browser_find）=====
        let queryResult = null;
        if (query) {
            const q = String(query);
            let re = null;
            let regexInvalid = false;
            const qm = q.match(/^\/(.+)\/([gimsuy]*)$/);
            // V4.9.50（审计实测）：g/y 标志会让 re.test() 带 lastIndex 状态、逐行测试时漏掉一半命中——
            // 逐行检索语义下 g/y 无意义，直接剥掉（i/m/s/u 保留）。
            try { if (qm) re = new RegExp(qm[1], (qm[2] || 'i').replace(/[gy]/g, '')); } catch (e) { re = null; regexInvalid = true; }
            const qLow = q.toLowerCase();
            const hits = [];
            for (let i = 0; i < fullLines.length; i++) {
                const line = fullLines[i];
                if (!line) continue;
                const hit = re ? re.test(line) : line.toLowerCase().includes(qLow);
                if (hit) hits.push(i);
            }
            const ctxN = Math.max(0, Math.min(10, Number.isFinite(Number(context)) ? Number(context) : 2));
            const maxM = Math.max(1, Math.min(50, Number.isFinite(Number(maxMatches)) ? Number(maxMatches) : 20));
            const ancestorsOf = (idx) => {
                const out = [];
                const curIndent = (fullLines[idx].match(/^\s*/) || [''])[0].length;
                let wantIndent = curIndent - 2;
                for (let j = idx - 1; j >= 0 && wantIndent >= 0; j--) {
                    const l = fullLines[j];
                    if (!l || !l.trim()) continue;
                    const ind = (l.match(/^\s*/) || [''])[0].length;
                    if (ind === wantIndent) { out.unshift(l.trim()); wantIndent -= 2; }
                }
                return out;
            };
            const shown = hits.slice(0, maxM).map(idx => ({
                line: fullLines[idx].trim(),
                path: ancestorsOf(idx),
                context: fullLines.slice(Math.max(0, idx - ctxN), Math.min(fullLines.length, idx + ctxN + 1)).map(s => s.trim()).filter(Boolean)
            }));
            queryResult = {
                query: q, totalMatches: hits.length, shown: shown.length, truncated: hits.length > shown.length,
                matches: shown,
                ...(regexInvalid ? { regexInvalid: true, note: '正则语法无效，已按普通文本子串检索；未匹配到时请检查正则或改用子串' } : {}),
                ...(hits.length || regexInvalid ? {} : { note: '未匹配到包含该文本的行——可换关键词/正则，或不传 query 看完整树' })
            };
        }

        // 更新 diff 基线（本次完整行）
        tbl.lastTreeLines = fullLines;
        tbl.lastSnapshotId = snapshotId;

        // 清理：本次未见到的键删除（照抄 TextSnapshot 的清理语义）
        for (const key of [...tbl.byBackendKey.keys()]) {
            if (!seenKeys.has(key)) {
                const ref = tbl.byBackendKey.get(key);
                tbl.byBackendKey.delete(key);
                tbl.byRef.delete(ref);
            }
        }

        return {
            success: true,
            snapshotId,
            liveRefs: tbl.byRef.size,   // 表内总存活 ref 数（跨快照累计）；shown 是本次输出数（第四批审计 L6）
            shown: emitted,
            ...(iframeMerged ? { iframeSections: iframeMerged } : {}),
            ...(clickableActive ? { clickables: clickableCount, ...(clickableTruncated ? { clickableTruncated } : {}), ...(clickableScanCapped ? { clickableScanCapped: true } : {}), ...(clickableScanNote ? { clickableScanNote } : {}) } : {}),
            ...(truncated ? { truncated, note: `已按 limit=${limit} 截断 ${truncated} 个节点（提高 limit 或用 filter 收窄）` } : {}),
            ...((diag.noBnode || diag.noFrame || diag.dupKey) ? { diag } : {}),
            ...(diag.noFrame ? { frameNote: `${diag.noFrame} 个节点缺 frameId（按主帧处理）——同键撞车已按歧义作废（树中无 uid 的行即因此没有 ref）` } : {}),
            ...(tbl.loaderId ? {} : { loaderNote: '未取到当前文档 loaderId（页面冻结等）——ref 的跨导航失效保护本次不可用' }),
            ...(queryResult ? { query: queryResult } : {}),
            ...(diffResult ? { diff: diffResult } : {}),
            ...(queryResult || (diffResult && prevTreeLines) ? { treeOmitted: true } : { tree: fullLines.join('\n') }),
            usage: '用 ref 操作：real_click / click_element 传 ref 参数（如 "2_5"）；页面导航/刷新后旧 ref 失效（操作时明确报错，重新快照即可）。clickable 段是 a11y 未覆盖但可点击的元素（cursor:pointer/onclick/shadow），同样有 uid 可点。diff=true 只回相对上一份快照的增删（省 token）；query 按文本检索（省 token）；要完整树请不传 diff/query'
        };
    });
}

// ref → 元素解析（realClick / clickElement 共用）。
// 失效语义（照抄 chrome-devtools-mcp 的防护）：显式报错、**绝不回落**——
// 回落"同 role/name 的另一元素"是该机制最危险的事故形态（点错人）
async function resolveAxRef(tabId, ref) {
    const tbl = axRefTables.get(tabId);
    const entry = tbl && tbl.byRef.get(ref);
    if (!entry) {
        throw new Error(`ref "${ref}" 不在该标签页的快照表中——请先调用 take_a11y_snapshot 获取有效引用（页面导航/刷新后旧 ref 会全部失效）`);
    }
    // 条目级 loaderId 校验（第四批审计 M1 修订）：比对**该 ref 创建时的文档世代**——表级 tbl.loaderId
    // 在"导航后重新快照"时已被更新为新世代，拦不住"旧 ref 指向新文档同键节点"（审计实测 S7）
    try {
        const ft = await cdpSend(tabId, 'Page.getFrameTree');
        const cur = (ft && ft.frameTree && ft.frameTree.frame && ft.frameTree.frame.loaderId) || '';
        if (cur && entry.loaderId && cur !== entry.loaderId) {
            throw new Error(`ref "${ref}" 已失效（属于导航前的旧文档——该 ref 创建时的文档世代与当前不符）——请重新 take_a11y_snapshot`);
        }
    } catch (e) { if (String((e && e.message) || '').includes('已失效')) throw e; /* 取不到则跳过此防线 */ }
    // 解析回元素（DOM.resolveNode——与 chrome-devtools-mcp 的 adoptBackendNode 同源）
    let objectId = null;
    try {
        const r = await cdpSend(tabId, 'DOM.resolveNode', { backendNodeId: entry.backendNodeId });
        objectId = r && r.object && r.object.objectId;
    } catch (e) { /* 节点已不存在 → 下方统一报错（快速失败——源项目 issue #2994 教训：别拖成等待超时） */ }
    if (!objectId) {
        throw new Error(`ref "${ref}" 已失效（元素已从页面移除或 DOM 已重建）——请重新 take_a11y_snapshot`);
    }
    // 解析后二次校验（PR #2788 形态：resolve 期间 document 可能已变化，旧 ref 会解析到替换后的 renderer）。
    // 同样用**条目级**世代比对
    try {
        const ft2 = await cdpSend(tabId, 'Page.getFrameTree');
        const cur2 = (ft2 && ft2.frameTree && ft2.frameTree.frame && ft2.frameTree.frame.loaderId) || '';
        if (cur2 && entry.loaderId && cur2 !== entry.loaderId) {
            try { await cdpSend(tabId, 'Runtime.releaseObject', { objectId }); } catch (e) { /* 释放失败无碍 */ }
            throw new Error(`ref "${ref}" 在解析期间失效（页面发生了导航）——请重新 take_a11y_snapshot`);
        }
    } catch (e) { if (String((e && e.message) || '').includes('失效')) throw e; /* 校验调用自身失败则跳过（不阻塞正常操作） */ }
    return { objectId, entry };
}

// 重载扩展自身（2026-10-13 用户驱动）：chrome.runtime.reload 封装——**先返回响应、延迟 0.8s 再重载**
// （SW 重启、WS 自动重连；页面侧已注入的 hook/脚本不受影响）。用途：client 侧代码改动后 AI 自行闭环重载
async function reloadExtension() {
    setTimeout(() => { try { chrome.runtime.reload(); } catch (e) { /* reload 失败仅日志 */ } }, 800);
    return { success: true, note: '扩展将在约 0.8 秒后重载（SW 重启、MCP 自动重连）——短暂的连接中断属正常现象；重载会清空扩展内存态（a11y ref 表/缓存等），页面内已注入脚本不受影响' };
}

// 语义 DOM 快照：提取页面全部可交互元素为紧凑索引清单（AI 先拍快照，再用 selector/坐标操作）
// 设计借鉴 chrome-devtools-mcp 的 DOM snapshot + mcp-chrome 的内容分析
async function getSemanticDom({ filter = '', limit = 150, includeFrames = false, tabId, hostname } = {}) {
    const tab = await requireTab({ tabId, hostname });

    const results = await adbExecuteScript({
        target: { tabId: tab.id },
        func: (kw, maxItems, includeFrames) => {
            const selector = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"], [onclick], [contenteditable="true"], summary, label';
            const seen = new Set();
            const items = [];
            // 过滤前的可见元素总数：用于区分"页面没有可交互元素"与"filter 没匹配到"（见返回体）
            let totalBeforeFilter = 0;
            // iframe 覆盖统计：即使不展开也要报数量——否则"只扫主文档"这件事是无声的
            const frameStats = { total: 0, sameOrigin: 0, crossOrigin: 0, expanded: false, depthLimit: 3 };
            const crossOriginFrames = [];

            const kws = kw
                ? String(kw).split(/[|,\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
                : [];

            const selOf = (el) => {
                if (el.id) return `#${el.id}`;
                if (el.name) return `${el.tagName.toLowerCase()}[name="${el.name}"]`;
                if (el.type === 'password') return 'input[type="password"]';
                if (el.type === 'submit') return '[type="submit"]';
                return null; // 无稳定定位时由 text= 兜底
            };

            // 从某个 document 收集元素；offX/offY 是该 document 视口原点在主视口中的偏移
            //（iframe 内元素的 getBoundingClientRect 是相对**该 iframe 视口**的，必须累加祖先 iframe 的偏移）
            const pushFrom = (doc, offX, offY, framePath, frameSel) => {
                let list = [];
                try { list = Array.prototype.slice.call(doc.querySelectorAll(selector)); } catch (e) { return; }
                const win = doc.defaultView || null;
                list.forEach(el => {
                    if (items.length >= maxItems) return;
                    if (seen.has(el)) return;
                    seen.add(el);
                    const rect = el.getBoundingClientRect();
                    let visible = rect.width > 0 && rect.height > 0;
                    if (visible && win) {
                        try {
                            const style = win.getComputedStyle(el);
                            visible = style.display !== 'none' && style.visibility !== 'hidden';
                        } catch (e) { /* 跨文档取样式失败 → 保留尺寸判据 */ }
                    }
                    if (!visible) return;
                    totalBeforeFilter++;

                    const item = {
                        tag: el.tagName.toLowerCase(),
                        type: el.type || (el.getAttribute('role') || ''),
                        id: el.id || '',
                        name: el.name || '',
                        cls: (typeof el.className === 'string' ? el.className : '').split(/\s+/).slice(0, 3).join('.').slice(0, 60),
                        text: ((el.textContent || el.value || el.placeholder || '') + '').trim().replace(/\s+/g, ' ').slice(0, 50),
                        placeholder: el.placeholder || '',
                        disabled: el.disabled === true,
                        rect: { x: Math.round(offX + rect.left), y: Math.round(offY + rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
                        sel: selOf(el)
                    };
                    // 仅 iframe 内元素才带路径（主文档保持原样，避免破坏既有消费方）
                    if (framePath) {
                        item.framePath = framePath;
                        item.frameSel = frameSel;   // 逐层可达的 iframe 选择器链（`->` 分隔）
                        try { item.frameUrl = String(doc.location && doc.location.href || '').slice(0, 160); } catch (e) { /* 跨域 */ }
                    }
                    if (el.tagName === 'SELECT') {
                        item.options = Array.from(el.options || []).slice(0, 20).map(o => o.text.trim().slice(0, 30));
                    }
                    // 真实站实测（某账号中心，ant-design-vue 登录页）：
                    // 原实现把 filter 当**整体字面量**做 includes —— 传 `input|button|登录` 匹配 0 条，
                    // 而返回体只有 count:0，与"页面没有可交互元素"**完全同形**。
                    // 现改为 OR 多关键字（`|` `,` 空白 分隔）。
                    if (kws.length) {
                        const hay = `${item.tag} ${item.id} ${item.name} ${item.cls} ${item.text} ${item.placeholder}`.toLowerCase();
                        if (!kws.some(k => hay.includes(k))) return;
                    }
                    items.push(item);
                });
            };

            const walkFrames = (doc, offX, offY, path, depth, parentSel) => {
                let frames = [];
                try { frames = Array.prototype.slice.call(doc.querySelectorAll('iframe, frame')); } catch (e) { return; }
                frames.forEach((f, i) => {
                    frameStats.total++;
                    const childPath = path ? path + ' > iframe[' + i + ']' : 'iframe[' + i + ']';
                    let sub = null;
                    try { sub = f.contentDocument || (f.contentWindow && f.contentWindow.document); } catch (e) { sub = null; }
                    if (!sub) {
                        // 跨域：JS 层读不到（这是浏览器同源策略，不是我们没做）。必须显式告知，
                        // 否则调用方会以为"整个页面就这些元素"。
                        frameStats.crossOrigin++;
                        if (crossOriginFrames.length < 10) {
                            crossOriginFrames.push({
                                path: childPath,
                                src: String(f.src || f.getAttribute('src') || '').slice(0, 140),
                                reason: '跨域 iframe——contentDocument 不可读（浏览器同源策略，非工具缺陷）。其内部元素无法枚举；'
                                    + '对其内部元素的坐标点击也命中不到（事件被 iframe 边界挡住），需跨域 frame 级方案才能覆盖'
                            });
                        }
                        return;
                    }
                    frameStats.sameOrigin++;
                    if (!includeFrames) return;
                    if (depth >= frameStats.depthLimit) return;
                    const fr = f.getBoundingClientRect();
                    // V4.9.50：子文档视口原点是 iframe 的**内容盒**——getBoundingClientRect 含边框，
                    // 必须加 clientLeft/clientTop（+padding）才是内容原点（审计实测：24px 边框时 rect 偏 24px，
                    // 按 rect 坐标点 20px 小按钮会点到 iframe 本体上）。
                    let padL = 0, padT = 0;
                    try { const fcs = getComputedStyle(f); padL = parseFloat(fcs.paddingLeft) || 0; padT = parseFloat(fcs.paddingTop) || 0; } catch (e) { /* 忽略 */ }
                    const cx = offX + fr.left + (f.clientLeft || 0) + padL;
                    const cy = offY + fr.top + (f.clientTop || 0) + padT;
                    // 逐层可达的 iframe 选择器（父链用 `->` 分隔）：
                    // 同源 iframe 内元素现在可直接用 real_click/click_element/fill_input/select_option 的
                    // selector/text/ref 操作（V4.9.50 起 CDP 输入已支持跨帧，坐标换算到顶层视口）；
                    // frameSel 仍保留给 execute_script 手工逐层定位用。
                    const ownSel = (function () {
                        try {
                            if (f.id) return '#' + f.id;
                            if (f.name) return 'iframe[name="' + f.name + '"]';
                        } catch (e) { /* 忽略 */ }
                        return 'iframe:nth-of-type(' + (i + 1) + ')';
                    })();
                    const fullSel = parentSel ? (parentSel + ' -> ' + ownSel) : ownSel;
                    pushFrom(sub, cx, cy, childPath, fullSel);
                    walkFrames(sub, cx, cy, childPath, depth + 1, fullSel);
                });
            };

            // 1) 主文档
            pushFrom(document, 0, 0, '', '');
            // 2) iframe（includeFrames 才展开；不展开时也要统计数量）
            frameStats.expanded = !!includeFrames;
            walkFrames(document, 0, 0, '', 0, '');

            return {
                url: location.href,
                title: document.title,
                count: items.length,
                totalBeforeFilter,
                filterApplied: !!kw,
                truncated: items.length >= maxItems,
                frameStats,
                ...(crossOriginFrames.length ? { crossOriginFrames } : {}),
                ...(frameStats.sameOrigin > 0 && includeFrames ? {
                    frameNote: 'iframe 内元素已枚举（带 framePath / frameSel / 主视口 rect）。'
                        + 'V4.9.50 起：同源 iframe 内元素可直接用 real_click / real_type / real_hover / click_element / fill_input / select_option 的 selector、text= 或 ref 操作（坐标自动换算到顶层视口）；'
                        + '也可按 rect 坐标点击，或用 frameSel 经 execute_script 逐层 contentDocument 定位（如 document.querySelector("<frameSel 第一段>").contentDocument.querySelector("<sel>")）。'
                        + '跨域 iframe 不可枚举/不可点击。'
                } : {}),
                ...(frameStats.total > 0 && !includeFrames ? {
                    frameHint: `本页有 ${frameStats.total} 个 iframe（同源 ${frameStats.sameOrigin} / 跨域 ${frameStats.crossOrigin}），**本次只扫了主文档**。需要 iframe 内元素请传 include_frames=true`
                } : {}),
                items
            };
        },
        args: [filter || '', limit, !!includeFrames],
        world: 'MAIN'
    });

    const snap = results[0]?.result;
    if (!snap) throw new Error('语义快照提取失败');
    // 真实站实测：filter 命中 0 条时必须区分"页面没有可交互元素"与"filter 没匹配到"。
    // 原实现两者都只返回 count:0，AI 会据此认为页面无可操作元素（实测 ant-design-vue 登录页
    // 有 11 个元素，只因 filter 写成 `input|button|登录` 就得到空结果）。
    const filterMissed = !!snap.filterApplied && snap.count === 0 && (snap.totalBeforeFilter || 0) > 0;
    return {
        success: true,
        ...snap,
        ...(filterMissed ? {
            filterMissed: true,
            filterNote: `filter「${filter}」未匹配任何元素——本页共有 ${snap.totalBeforeFilter} 个可交互元素。`
                + 'filter 是 OR 匹配（支持 | , 空格 分隔多个关键字），也可能只是关键字拼错；去掉 filter 可看全部。'
        } : {}),
        hint: 'text= 语法按可见文本定位（自动忽略空格差异）；rect 为视口坐标可直接用于坐标点击；React/Vue 合成事件的 div/span 按钮不在快照中，此类元素用 x/y 坐标点击'
    };
}

// 截取屏幕（增强版：fullPage 走 CDP captureBeyondViewport，全页完整；AI 可直接看到图像）
async function takeScreenshot({ fullPage = false, selector, tabId, hostname } = {}) {
    const tab = await requireTab({ tabId, hostname });

    // 窗口最小化时 CDP captureScreenshot 报 "image readback failed"、captureVisibleTab 拿到黑图
    // ——先恢复窗口（不聚焦不抢前台）再截
    try {
        const win = await chrome.windows.get(tab.windowId);
        if (win.state === 'minimized') {
            await chrome.windows.update(tab.windowId, { state: 'normal' });
            await new Promise((r) => setTimeout(r, 300));
        }
    } catch (e) { /* 窗口可能已关闭，走原逻辑自然报错 */ }

    // 全页/元素截图走 CDP（captureVisibleTab 只能截可见区）
    if (fullPage || selector) {
        let clip;
        if (selector) {
            // 复用统一定位 helper：支持 text= 语法与 index 第 N 匹配（旧版 querySelector 对 text= 会抛错）
            // V4.9.1：传入已解析的 tab（审计 M3）——元素坐标必须在目标标签页上测量，而非活动标签页
            const target = await resolveInteractionTarget({ selector, wait: 3000, tab });
            if (!target.box || target.via !== 'selector') {
                throw new Error(`元素截图需要 selector 定位（坐标模式不支持）: ${selector}`);
            }
            // clip 是文档坐标系：resolveInteractionTarget 已含 scroll 偏移（旧版裸视口坐标在有滚动时错位）
            clip = { x: target.box.x, y: target.box.y, width: target.box.width, height: target.box.height, scale: 1 };
        }

        return withDebugger(tab.id, async () => {
            const shot = await cdpSend(tab.id, 'Page.captureScreenshot', {
                format: 'png',
                ...(clip ? { clip } : { captureBeyondViewport: true })
            });
            return {
                success: true,
                dataUrl: `data:image/png;base64,${shot.data}`,
                format: 'png',
                mode: selector ? 'element' : 'fullPage',
                timestamp: Date.now()
            };
        });
    }

    // 可视区截图：captureVisibleTab 在窗口被完全遮挡/特定 GPU 合成场景报 "image readback failed"
    // （实测 zb 站窗口正常可见也复现）——失败时降级 CDP（默认截视口，对窗口状态宽容）
    // V4.9.9.3（审计 High 修复）：captureVisibleTab(windowId) 截的是**该窗口的活动标签**——
    // V4.9.9 后台优先后目标标签不再被激活，直接调用会静默截到别的页面（success:true 无感知）。
    // 非活动目标直接走 CDP Page.captureScreenshot（按 tabId，与可见区截图等效且不受窗口状态影响）。
    let needCdpViewport = false;
    try {
        const [winActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
        needCdpViewport = !(winActive && winActive.id === tab.id);
    } catch (e) {
        // V4.9.28：查询失败**必须走 CDP**（按 tabId 精确截图）。原实现在这里保持 false、
        // 并注释成"保守走 captureVisibleTab 原路径"——那恰恰**不保守**：captureVisibleTab
        // 截的是该**窗口的活动标签**，而后台优先模式下目标通常不是活动标签，于是 AI 拿到
        // 的是**另一个页面**的截图，返回却仍是 success:true / mode:'viewport'，无任何标记。
        needCdpViewport = true;
    }
    if (needCdpViewport) {
        return withDebugger(tab.id, async () => {
            const shot = await cdpSend(tab.id, 'Page.captureScreenshot', { format: 'png' });
            return {
                success: true,
                dataUrl: `data:image/png;base64,${shot.data}`,
                format: 'png',
                mode: 'viewport(cdp)',
                timestamp: Date.now()
            };
        });
    }
    try {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        return {
            success: true,
            dataUrl,
            format: 'png',
            mode: 'viewport',
            timestamp: Date.now()
        };
    } catch (e) {
        return withDebugger(tab.id, async () => {
            const shot = await cdpSend(tab.id, 'Page.captureScreenshot', { format: 'png' });
            return {
                success: true,
                dataUrl: `data:image/png;base64,${shot.data}`,
                format: 'png',
                mode: 'viewport-cdp-fallback',
                fallbackReason: e.message,
                timestamp: Date.now()
            };
        });
    }
}

// 点击元素
async function clickElement({ selector, x, y, ref, dblClick = false, index = 0, onDialog, dialogPromptText, observe, observeTimeout, tabId, hostname, strict = false, wait = 1500, modifiers }) {
    if (!ref && !selector && (x === undefined || y === undefined)) {
        // M5 修复：缺参时旧实现静默点击 (0,0)（页面左上角元素）——真实副作用风险
        throw new Error('必须提供 ref、selector 或完整 x/y 坐标（三者缺一会误点页面左上角）');
    }
    const tab = await requireTab({ tabId, hostname });
    // V4.9.51d（调研 P0）：selector 路径先等元素出现（present 即可，不要求可见）；ref/坐标路径不等待。
    if (!ref && selector && wait > 0 && !String(selector).startsWith('text=')) {
        try { await waitForSelector({ selector, timeout: wait, visible: false, tabId: tab.id, hostname }); } catch (e) { /* 交给原定位路径给精确错误 */ }
    }

    // ref 路径（2026-10-13）：a11y 快照引用 → 合成事件直达元素（不受遮挡影响）
    if (ref) {
        const { result, verify } = await withActionProbe(tab.id, () => withDebugger(tab.id, async () => {
            const { objectId } = await resolveAxRef(tab.id, ref);
            // pickText / DOM 探测逻辑与 clickElement 的 selector 注入**保持同步（修改需两处一起）**
            const fnSrc = `async function (modFlags) {
                const element = this;
                if (!element || element.nodeType !== 1) return JSON.stringify({ error: 'ref 指向的不是元素节点（请对父元素快照取 ref）' });
                if (element.disabled === true || element.getAttribute('aria-disabled') === 'true') return JSON.stringify({ error: '元素处于禁用状态（disabled）——点击不会生效' });
                // SYNC:pickText-v1（四处副本需同步修改）
                const pickText = (el) => {
                    if (!el) return '';
                    try {
                        const tag = el.tagName;
                        if (tag === 'SELECT') {
                            const so = el.selectedOptions && el.selectedOptions[0];
                            return String((so && so.textContent) || el.value || '').trim().slice(0, 60);
                        }
                        if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
                            const lb = el.labels && el.labels[0] ? el.labels[0].textContent : '';
                            return String(el.getAttribute('aria-label') || lb || el.value || '').trim().slice(0, 60);
                        }
                        const im = el.querySelector ? el.querySelector('img[alt]') : null;
                        return String(
                            el.getAttribute('aria-label') || el.getAttribute('title') ||
                            el.textContent || el.value || el.placeholder ||
                            (im ? im.getAttribute('alt') : '') || ''
                        ).trim().slice(0, 60);
                    } catch (e) { return ''; }
                };
                // V4.9.51c：shadow DOM 感知（命中点下钻 + 跨 shadow 祖先判断）
                const composedContains = (parent, child) => {
                    if (!parent || !child) return false;
                    if (parent === child) return true;
                    try { if (parent.contains && parent.contains(child)) return true; } catch (e) { /* 忽略 */ }
                    let n = child;
                    for (let i = 0; i < 20 && n; i++) {
                        let rr = null;
                        try { rr = n.getRootNode ? n.getRootNode() : null; } catch (e) { rr = null; }
                        if (!rr || !rr.host) break;
                        if (rr.host === parent) return true;
                        n = rr.host;
                    }
                    return false;
                };
                const deepElementFromPoint = (doc, px, py) => {
                    let el = null;
                    try { el = doc.elementFromPoint(px, py); } catch (e) { el = null; }
                    for (let i = 0; i < 12 && el && el.shadowRoot; i++) {
                        let inner = null;
                        try { inner = el.shadowRoot.elementFromPoint(px, py); } catch (e) { inner = null; }
                        if (!inner || inner === el) break;
                        el = inner;
                    }
                    return el;
                };
                // V4.9.51e：ref 也可能在同源 iframe 内——命中测试/观察者/strict/realm 必须用元素所在文档与窗口
                // （原先全部用顶层 document/window：iframe 内 domMutations 恒 0、hitChild 失真、strict 可能误拦、事件跨 realm）
                const ownDoc = element.ownerDocument || document;
                const ownWin = ownDoc.defaultView || window;
                let muts = 0, ob = null, lastMutAt = 0;
                try {
                    const MO = ownWin.MutationObserver || MutationObserver;
                    ob = new MO((recs) => { muts += (recs ? recs.length : 1); lastMutAt = Date.now(); });
                    ob.observe(ownDoc.body || ownDoc.documentElement, { childList: true, subtree: true, attributes: true });
                } catch (e) { /* 观察不可用则跳过探测 */ }
                // V4.9.49（实测反馈：合成点击对 React 卡片无效）：
                // ① 命中点元素可能不是"被点元素"而是它的**子元素**（卡片里的链接/图标）——
                //    真实点击命中的是 elementFromPoint 的返回值；在父容器上 dispatch 事件不会往下传，
                //    子元素上的处理器永远收不到。这里按坐标命中子元素（仍须在 element 内）再派发。
                // ② 补 pointerdown/mousedown/pointerup/mouseup：React 组件常把逻辑挂在 mousedown/pointerdown
                //    （原实现只发 click，这类组件无反应）。事件序列与真实点击一致，冒泡到父级处理器。
                const r = element.getBoundingClientRect();
                const cx = Math.round(r.left + r.width / 2);
                const cy = Math.round(r.top + r.height / 2);
                let target = element;
                try {
                    if (cx >= 0 && cy >= 0 && cx < ownWin.innerWidth && cy < ownWin.innerHeight) {
                        const hit = deepElementFromPoint(ownDoc, cx, cy);
                        if (hit && composedContains(element, hit)) target = hit;
                    }
                } catch (e) { /* 取不到命中元素则退回原元素 */ }
                if (${strict === true}) {
                    const rcs = ownWin.getComputedStyle(element);
                    const hidden = rcs.display === 'none' || rcs.visibility === 'hidden' || Number(rcs.opacity) === 0 || r.width < 1 || r.height < 1;
                    let oc = null;
                    try { const h = deepElementFromPoint(ownDoc, cx, cy); if (!(h && composedContains(element, h))) oc = h ? { tag: h.tagName, id: h.id || '', text: String(h.textContent || '').trim().slice(0, 60) } : null; } catch (e) { /* 忽略 */ }
                    if (hidden || oc) return JSON.stringify({ error: 'strict 模式已阻止合成点击：' + (hidden ? '元素不可见或尺寸为 0' : '元素中心被遮挡') + (oc ? '（命中处是 <' + oc.tag + (oc.id ? '#' + oc.id : '') + '>' + (oc.text ? ' text:"' + oc.text + '"' : '') + '）' : '') + '——未派发任何点击事件', strictBlocked: true, element: { tag: element.tagName, id: element.id || '', text: pickText(element) }, ...(oc ? { occludedBy: oc } : {}) });
                }
                const base = { bubbles: true, cancelable: true, composed: true, view: ownWin, clientX: cx, clientY: cy, button: 0, ...(modFlags || {}) };
                const ME = ownWin.MouseEvent || window.MouseEvent;
                const PE = ownWin.PointerEvent || window.PointerEvent;
                let hasPointer = false;
                try { hasPointer = typeof PE === 'function'; } catch (e) { hasPointer = false; }
                if (hasPointer) target.dispatchEvent(new PE('pointerdown', Object.assign({}, base, { buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
                target.dispatchEvent(new ME('mousedown', Object.assign({}, base, { buttons: 1, detail: 1 })));
                if (hasPointer) target.dispatchEvent(new PE('pointerup', Object.assign({}, base, { buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
                target.dispatchEvent(new ME('mouseup', Object.assign({}, base, { buttons: 0, detail: 1 })));
                if (${dblClick === true}) {
                    target.dispatchEvent(new ME('click', Object.assign({}, base, { detail: 1 })));
                    target.dispatchEvent(new ME('click', Object.assign({}, base, { detail: 2 })));
                    target.dispatchEvent(new ME('dblclick', Object.assign({}, base, { detail: 2 })));
                } else {
                    target.dispatchEvent(new ME('click', Object.assign({}, base, { detail: 1 })));
                }
                if (ob) {
                    await new Promise(res => {
                        const t0 = Date.now();
                        const tick = () => {
                            if (Date.now() - t0 >= 150) return res();
                            if (lastMutAt && Date.now() - lastMutAt >= 60) return res();
                            setTimeout(tick, 20);
                        };
                        setTimeout(tick, 20);
                    });
                    try { ob.disconnect(); } catch (e) { /* 已断开 */ }
                }
                const cls = element.className;
                const tcls = target.className;
                return JSON.stringify({
                    success: true, element: element.tagName, id: element.id,
                    className: typeof cls === 'string' ? cls : String((cls && cls.baseVal) || ''),
                    text: pickText(element), matchedCount: 1, domMutations: muts,
                    ...(target !== element ? {
                        hitChild: true,
                        hitElement: target.tagName + (typeof tcls === 'string' && tcls ? '.' + tcls.split(/\s+/).slice(0, 2).join('.') : '')
                    } : {})
                });
            }`;
            let probe;
            try {
                probe = await cdpSend(tab.id, 'Runtime.callFunctionOn', { objectId, functionDeclaration: fnSrc, arguments: [{ value: pointerModifierFlags(modifiers) }], awaitPromise: true, returnByValue: true });
            } finally {
                // 远程对象用完即释放（防 objectId 泄漏）——释放失败无碍
                try { await cdpSend(tab.id, 'Runtime.releaseObject', { objectId }); } catch (e) { /* 忽略 */ }
            }
            let out = null;
            try { out = JSON.parse((probe && probe.result && probe.result.value) || ''); } catch (e) { /* 下方统一报错 */ }
            // V4.9.51：strict 拦截是"有意的拒绝"——保留结构化 strictBlocked 返回（不抛异常），handler 会置 isError
            if (out && out.strictBlocked) { out.success = false; out.ref = ref; return out; }
            if (!out || out.error) {
                throw new Error('ref 点击失败: ' + ((out && out.error) || JSON.stringify((probe && probe.result) || {}).slice(0, 200)));
            }
            out.ref = ref;
            return out;
        }), { dialogPolicy: onDialog, dialogPromptText, observe, observeWindowMs: observeTimeout });
        if (verify) result.actionVerify = verify;
        // V4.9.49（实测反馈）：合成点击零变化时给出可执行建议（有 DOM 变化的场景不刷提示）
        if (verify && verify.navigated === false && !verify.sameDocumentNav && result.domMutations === 0 && !result.warning) {
            result.clickHint = '已派发合成点击，但未观察到导航/DOM 变化——元素可能未绑定 click 处理器（或处理器在子元素/依赖可信事件）。可改用 real_click（CDP isTrusted），或先 get_semantic_dom 核对目标';
        }
        // V4.9.46：回包带实际作用对象 + 未指定目标时 warning
        Object.assign(result, tabTargetMeta(tab, { tabId, hostname }));
        return result;
    }

    return new Promise((resolve, reject) => {
        // 2026-10-13（审计 M2 实测驱动）：动作后验证包裹合成点击——点击引发导航时注入结果会随
        // 页面上下文销毁（实测：chrome.scripting 返回空结果，既不 hang 也不 reject、慢路径不启动、
        // **无双点**）；但返回字面"执行失败"会误导 AI 重试——**重试才是双点的真实来源**。
        // 用探针的 navigatedToUrl 补齐"结果不可读但导航了"的信息真空
        // S3 双执行守卫（bug-hunt 2026-10-13）：防"合成点击"双执行
        const dupTok = '__adbk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        withActionProbe(tab.id, () => adbExecuteScript({
            target: { tabId: tab.id },
            // 2026-10-13（某在线学习平台实站驱动 + 审计修复）：增强——
            // ① index 参数：selector 命中多个时可选第 N 个（原实现只能取第一个，AI 遇歧义无解）
            // ② 返回 text + matchedCount：AI 事后能核对"点的是不是我要的元素"（选择器歧义是点错头号原因）
            // ③ MouseEvent 补 clientX/clientY：原实现坐标恒为 (0,0)，页面若用坐标做命中判定会判错
            // ④ text= 文本定位（审计 L3：real_click 的遮挡警告让"改用 click_element"，但对文本场景原不可用）
            // ⑤ domMutations（调研落地）：点击是否引发 DOM 变化——观察者先于点击装上（捕捉同步变化），
            //    点击后 150ms 收集；注入函数相应改 async（快慢路径都支持）
            // ⑥ pickText 取值链增强（审计 L2：select 拼全部 option / checkbox 恒 "on" / 图标按钮为空）
            func: async (__tok, sel, coordX, coordY, isDouble, nth, strictFlag, modFlags) => {
                // S3 双执行守卫（bug-hunt 2026-10-13）
                if (window[__tok]) return { __adbDupSkipped: true };
                try { window[__tok] = 1; } catch (e) { /* window 冻结：fail-open 放行 */ }
                let element;
                let matchedCount = 0;
                let inFrame = false, framePath = '';
                // V4.9.50（同源 iframe 跨帧）：synthetic 事件直达元素本身（不受 iframe 偏移影响），
                // 所以这里只做"跨帧查找"；命中点测试/观察者改用元素所在文档。
                const clauseDocs = [];
                const collectClauseDocs = (doc, path, depth) => {
                    if (!doc || depth > 3) return;
                    clauseDocs.push({ doc, path });
                    let frames = [];
                    try { frames = Array.from(doc.querySelectorAll('iframe,frame')); } catch (e) { frames = []; }
                    for (const fr of frames) {
                        let fd = null;
                        try { fd = fr.contentDocument || null; } catch (e) { fd = null; }
                        if (!fd) continue;
                        const label = fr.id ? '#' + fr.id : (fr.name ? 'name=' + fr.name : 'iframe');
                        collectClauseDocs(fd, path ? path + ' > ' + label : label, depth + 1);
                    }
                };
                try { collectClauseDocs(document, '', 0); } catch (e) { clauseDocs.length = 0; clauseDocs.push({ doc: document, path: '' }); }
                // V4.9.51c：open shadow DOM 深度检索（selector / text= 均可进 shadow；命中点测试跨 shadow）
                const composedContains = (parent, child) => {
                    if (!parent || !child) return false;
                    if (parent === child) return true;
                    try { if (parent.contains && parent.contains(child)) return true; } catch (e) { /* 忽略 */ }
                    let n = child;
                    for (let i = 0; i < 20 && n; i++) {
                        let rr = null;
                        try { rr = n.getRootNode ? n.getRootNode() : null; } catch (e) { rr = null; }
                        if (!rr || !rr.host) break;
                        if (rr.host === parent) return true;
                        n = rr.host;
                    }
                    return false;
                };
                const deepElementFromPoint = (doc, px, py) => {
                    let el = null;
                    try { el = doc.elementFromPoint(px, py); } catch (e) { el = null; }
                    for (let i = 0; i < 12 && el && el.shadowRoot; i++) {
                        let inner = null;
                        try { inner = el.shadowRoot.elementFromPoint(px, py); } catch (e) { inner = null; }
                        if (!inner || inner === el) break;
                        el = inner;
                    }
                    return el;
                };
                const rootsCache = new Map();
                const getRoots = (doc) => {
                    if (rootsCache.has(doc)) return rootsCache.get(doc);
                    const roots = [], seen = [];
                    const walk = (root, depth) => {
                        if (!root || depth > 8 || seen.indexOf(root) >= 0) return;
                        seen.push(root); roots.push(root);
                        let all = [];
                        try { all = Array.prototype.slice.call(root.querySelectorAll ? root.querySelectorAll('*') : []); } catch (e) { all = []; }
                        for (const el of all) { try { if (el.shadowRoot) walk(el.shadowRoot, depth + 1); } catch (e) { /* 忽略 */ } }
                    };
                    walk(doc, 0);
                    rootsCache.set(doc, roots);
                    return roots;
                };
                if (sel) {
                    if (typeof sel === 'string' && sel.startsWith('text=')) {
                        const q = sel.slice(5).trim().toLowerCase().replace(/\s+/g, '');
                        if (!q) return { error: 'text= 文本定位缺少查询文本（用法：text=登录）' };
                        // 审计 M4/L7：此列表与 resolveInteractionTarget 的 findByText 保持一致；
                        // getSemanticDom 有独立的语义列表（含 role=checkbox/switch 等），刻意不同——勿盲目对齐
                        const matches = [];
                        for (const { doc, path } of clauseDocs) {
                            for (const root of getRoots(doc)) {
                                let all = [];
                                try { all = root.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [onclick], [type="submit"], [type="button"], [contenteditable="true"], summary, label'); } catch (e) { continue; }
                                all.forEach(el => {
                                    const t = ((el.textContent || el.value || el.placeholder || '')).trim().toLowerCase().replace(/\s+/g, '');
                                    if (t && t.includes(q)) matches.push({ el, path });
                                });
                            }
                        }
                        matchedCount = matches.length;
                        const hit = matches[nth] || null;
                        if (hit) { element = hit.el; inFrame = hit.el.ownerDocument !== document; framePath = hit.path; }
                    } else {
                        const matches = [];
                        for (const { doc, path } of clauseDocs) {
                            for (const root of getRoots(doc)) {
                                let ms = [];
                                try { ms = root.querySelectorAll(sel); } catch (e) { continue; }
                                ms.forEach(el => matches.push({ el, path }));
                            }
                        }
                        matchedCount = matches.length;
                        const hit = matches[nth] || null;
                        if (hit) { element = hit.el; inFrame = hit.el.ownerDocument !== document; framePath = hit.path; }
                    }
                    if (!element) {
                        return {
                            error: matchedCount > 0
                                ? `选择器命中 ${matchedCount} 个元素，但 index=${nth} 超出范围（可选 0-${matchedCount - 1}）：${sel}`
                                : `未找到元素: ${sel}`
                        };
                    }
                } else if (coordX !== undefined && coordY !== undefined) {
                    element = deepElementFromPoint(document, coordX, coordY);
                    matchedCount = 1;
                    if (!element) {
                        return { error: `坐标 (${coordX}, ${coordY}) 处没有元素` };
                    }
                } else {
                    return { error: '必须提供 selector 或 x/y 坐标' };
                }

                // 元素文本摘要（审计 L2 取值链）
                // SYNC:pickText-v1（四处副本需同步修改）
                const pickText = (el) => {
                    if (!el) return '';
                    try {
                        const tag = el.tagName;
                        if (tag === 'SELECT') {
                            const so = el.selectedOptions && el.selectedOptions[0];
                            return String((so && so.textContent) || el.value || '').trim().slice(0, 60);
                        }
                        if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
                            const lb = el.labels && el.labels[0] ? el.labels[0].textContent : '';
                            return String(el.getAttribute('aria-label') || lb || el.value || '').trim().slice(0, 60);
                        }
                        const im = el.querySelector ? el.querySelector('img[alt]') : null;
                        return String(
                            el.getAttribute('aria-label') || el.getAttribute('title') ||
                            el.textContent || el.value || el.placeholder ||
                            (im ? im.getAttribute('alt') : '') || ''
                        ).trim().slice(0, 60);
                    } catch (e) { return ''; }
                };

                // 动作后 DOM 探测：观察者**先于点击**装上（捕捉 onclick 内的同步 DOM 变化）。
                // 审计 L1：累加 records 数（原实现数回调批次，"变化数"名不副实）；记录最后变化时刻供静默判定
                // V4.9.50：元素可能在同源 iframe 内——观察者与命中测试用元素所在文档
                const ownDoc = element.ownerDocument || document;
                const ownWin = ownDoc.defaultView || window;
                let muts = 0, ob = null, lastMutAt = 0;
                try {
                    ob = new MutationObserver((recs) => { muts += (recs ? recs.length : 1); lastMutAt = Date.now(); });
                    ob.observe(ownDoc.body || ownDoc.documentElement, { childList: true, subtree: true, attributes: true });
                } catch (e) { /* 观察不可用则跳过探测 */ }

                // V4.9.49（实测反馈：合成点击对 React 卡片无效）：
                // ① 命中点元素可能是"被选元素"的子元素（卡片里的链接/图标/按钮）——真实点击命中的是
                //    elementFromPoint 的结果；在父容器上 dispatch 不会往下传，子元素处理器永远收不到。
                // ② 补 pointerdown/mousedown/pointerup/mouseup：React 组件常把逻辑挂在 mousedown/pointerdown，
                //    原实现只发 click → 这类组件无反应（且可能只产生非导航的 DOM 变化）。
                const r = element.getBoundingClientRect();
                const cx = Math.round(r.left + r.width / 2);
                const cy = Math.round(r.top + r.height / 2);
                let target = element;
                try {
                    if (cx >= 0 && cy >= 0 && cx < ownWin.innerWidth && cy < ownWin.innerHeight) {
                        const hit = deepElementFromPoint(ownDoc, cx, cy);
                        if (hit && composedContains(element, hit)) target = hit;
                    }
                } catch (e) { /* 取不到命中元素则退回原元素 */ }
                if (strictFlag === true) {
                    const rcs = ownWin.getComputedStyle(element);
                    const hidden = rcs.display === 'none' || rcs.visibility === 'hidden' || Number(rcs.opacity) === 0 || r.width < 1 || r.height < 1;
                    let oc = null;
                    try { const h = deepElementFromPoint(ownDoc, cx, cy); if (!(h && composedContains(element, h))) oc = h ? { tag: h.tagName, id: h.id || '', text: String(h.textContent || '').trim().slice(0, 60) } : null; } catch (e) { /* 忽略 */ }
                    if (hidden || oc) return { error: 'strict 模式已阻止合成点击：' + (hidden ? '元素不可见或尺寸为 0' : '元素中心被遮挡') + (oc ? '（命中处是 <' + oc.tag + (oc.id ? '#' + oc.id : '') + '>' + (oc.text ? ' text:"' + oc.text + '"' : '') + '）' : '') + '——未派发任何点击事件', strictBlocked: true, element: { tag: element.tagName, id: element.id || '', text: (element.getAttribute('aria-label') || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80) }, ...(oc ? { occludedBy: oc } : {}) };
                }
                const base = { bubbles: true, cancelable: true, composed: true, view: ownWin, clientX: cx, clientY: cy, button: 0, ...(modFlags || {}) };
                // V4.9.51e（CDP 层审计实测）：事件构造器必须取**元素所在 window** 的——原先用顶层 window 的
                // MouseEvent/PointerEvent，iframe 内处理器 e instanceof MouseEvent 为 false（跨 realm）。
                const ME = ownWin.MouseEvent || window.MouseEvent;
                const PE = ownWin.PointerEvent || window.PointerEvent;
                let hasPointer = false;
                try { hasPointer = typeof PE === 'function'; } catch (e) { hasPointer = false; }
                if (hasPointer) target.dispatchEvent(new PE('pointerdown', Object.assign({}, base, { buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
                target.dispatchEvent(new ME('mousedown', Object.assign({}, base, { buttons: 1, detail: 1 })));
                if (hasPointer) target.dispatchEvent(new PE('pointerup', Object.assign({}, base, { buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
                target.dispatchEvent(new ME('mouseup', Object.assign({}, base, { buttons: 0, detail: 1 })));
                if (isDouble) {
                    target.dispatchEvent(new ME('click', Object.assign({}, base, { detail: 1 })));
                    target.dispatchEvent(new ME('click', Object.assign({}, base, { detail: 2 })));
                    target.dispatchEvent(new ME('dblclick', Object.assign({}, base, { detail: 2 })));
                } else {
                    target.dispatchEvent(new ME('click', Object.assign({}, base, { detail: 1 })));
                }

                if (ob) {
                    // 收集窗口（审计 L2）：上限 150ms；一旦出现变化且静默 60ms 即提前结束——批量点击省时。
                    // 注意：页面自身动画/计时器造成的非 0 只代表"DOM 有变化"，不代表"点击生效"（判定归 AI 层）
                    await new Promise(res => {
                        const t0 = Date.now();
                        const tick = () => {
                            if (Date.now() - t0 >= 150) return res();
                            if (lastMutAt && Date.now() - lastMutAt >= 60) return res();
                            setTimeout(tick, 20);
                        };
                        setTimeout(tick, 20);
                    });
                    try { ob.disconnect(); } catch (e) { /* 已断开 */ }
                }

                const cls = element.className;   // 审计 L6：SVG 的 className 是 SVGAnimatedString，直接序列化为 {}
                const tcls = target.className;
                const out = {
                    success: true,
                    element: element.tagName,
                    id: element.id,
                    className: typeof cls === 'string' ? cls : String((cls && cls.baseVal) || ''),
                    text: pickText(element),
                    matchedCount,
                    domMutations: muts,
                    ...(inFrame ? { inFrame: true, framePath } : {}),
                    ...(target !== element ? {
                        hitChild: true,
                        hitElement: target.tagName + (typeof tcls === 'string' && tcls ? '.' + tcls.split(/\s+/).slice(0, 2).join('.') : '')
                    } : {})
                };
                if (matchedCount > 1) {
                    out.warning = `选择器命中 ${matchedCount} 个元素，本次点击第 ${nth + 1} 个（index=${nth}）——请用 text 字段核对是否为预期目标；如需点击其它元素请调整 index`;
                }
                return out;
            },
            args: [dupTok, selector || '', x ?? 0, y ?? 0, dblClick === true, index || 0, strict === true, pointerModifierFlags(modifiers)],
            world: 'MAIN'
        }), { dialogPolicy: onDialog, dialogPromptText, observe, observeWindowMs: observeTimeout }).then(({ result: results, verify }) => {
            const r = results && results[0] ? results[0].result : undefined;
            let out;
            if (r && typeof r === 'object' && r.__adbNavSkipped) {
                // V4.9.51e（CDP 层审计实测）：点击即导航 → 2s 快路径超时；若新文档同 selector 存在，
                // 旧实现会在新文档重放注入 = 第二次点击（实测 /a→/b：a=1 且 b=1）。现在 adbExecuteScript
                // 检测到导航代际变化即拒绝重放并返回 marker；这里按"可能已生效"如实告知（勿重试）。
                out = {
                    success: true,
                    replayMissedAfterNav: true,
                    skippedReplayAfterNavigation: true,
                    warning: `点击注入超时且页面已发生导航/刷新（${r.__adbNavUrl || '文档已更换'}）——为避免双执行（新文档同 selector 会被再点一次），未在新文档重放注入。点击大概率已生效，勿直接重试；先核对页面状态（get_page_info / get_semantic_dom）`
                };
            } else if (r && typeof r === 'object' && r.error && verify && verify.navigated) {
                // V4.9.50（审计实测）：点击后页面立即整页导航 → 快路径注入结果丢失、慢路径在**新文档**重放
                // 找不到原元素，返回 {error:"未找到元素"}。点击其实已生效（actionVerify 显示 navigated）——
                // 不能把"重放没找到元素"当失败报错（会误导 AI 重试 → 双导航）。
                out = {
                    success: true,
                    replayMissedAfterNav: true,
                    warning: `注入结果不可读：点击后页面已导航到 ${verify.navigatedToUrl || '(新页面)'}（慢路径在新文档重放找不到原元素）——点击大概率已生效，勿直接重试；先核对页面状态`,
                };
            } else {
                out = (r !== undefined && r !== null) ? r : {
                    // 实测（2026-10-13）：点击引发导航/刷新时执行上下文销毁 → 结果不可读（空结果）。
                    // 此时点击大概率**已成功**——如实标注，防止 AI 把"读不到结果"当"没点成功"而重试
                    warning: '注入结果不可读——页面可能在点击后立即导航/刷新（执行上下文已销毁）。点击可能已成功，勿直接重试；先核对页面状态（get_page_info 看 URL / get_semantic_dom 看 DOM 变化）'
                };
            }
            // V4.9.50：observe 结果挂在注入结果数组上（withActionProbe 只对对象/数组 attach）——转挂到 out
            if (results && results.observed) out.observed = results.observed;
            if (verify) out.actionVerify = verify;   // 探针补齐：结果不可读时 navigatedToUrl 仍能告诉你跳哪了
            // V4.9.49（实测反馈）：合成点击零变化时给出可执行建议（有 DOM 变化的场景不刷提示）
            if (verify && verify.navigated === false && !verify.sameDocumentNav && out.domMutations === 0 && !out.warning) {
                out.clickHint = '已派发合成点击，但未观察到导航/DOM 变化——元素可能未绑定 click 处理器（或处理器在子元素/依赖可信事件）。可改用 real_click（CDP isTrusted），或先 get_semantic_dom 核对目标';
            }
            // V4.9.46：回包带实际作用对象 + 未指定目标时 warning
            Object.assign(out, tabTargetMeta(tab, { tabId, hostname }));
            resolve(out);
        }).catch(reject);
    });
}

// 填充输入框（V4.9.50 增强：ref 支持 / 同源 iframe / checkbox·radio / 回读校验 warning）
async function fillInput({ selector, value, clear = true, ref, wait = 1500, observe, observeTimeout, tabId, hostname }) {
    const tab = await requireTab({ tabId, hostname });
    // V4.9.51d（调研 P0）：selector 路径先等元素出现（present 即可，不要求可见）；ref/坐标路径不等待。
    if (!ref && selector && wait > 0) {
        try { await waitForSelector({ selector, timeout: wait, visible: false, tabId: tab.id, hostname }); } catch (e) { /* 交给原定位路径给精确错误 */ }
    }
    // V4.9.50（借鉴 playwright/agent-browser 的 ref 交互）：ref 模式先 trusted 点击聚焦，
    // 页面侧用"深层 activeElement"找输入框（自动兼容同源 iframe 内元素）。
    let focusClick = null;
    if (ref && !observe) {
        focusClick = await realClick({ ref, tabId: tab.id, observe: false });
    }
    const run = async () => {
        // V4.9.51：observe 时把 ref 聚焦点击并入同一观察窗（否则点击引发的副作用不在 observed 里）
        if (ref && observe && !focusClick) {
            focusClick = await realClick({ ref, tabId: tab.id, observe: false, _noProbe: true });
        }
        return await new Promise((resolve, reject) => {
        // S3 双执行守卫（bug-hunt 2026-10-13）：快慢路径竞态下保证"填值"只执行一次
        const dupTok = '__adbk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        adbExecuteScript({
            target: { tabId: tab.id },
            func: (__tok, sel, val, shouldClear, useActive, isRefMode) => {
                if (window[__tok]) return { __adbDupSkipped: true };
                try { window[__tok] = 1; } catch (e) { /* window 冻结：fail-open 放行 */ }
                // V4.9.50：同源 iframe 跨帧查找（ref 模式用深层 activeElement）
                const collectDocs = (doc, path, depth, out) => {
                    if (!doc || depth > 3) return;
                    out.push({ doc, path });
                    let frames = [];
                    try { frames = Array.from(doc.querySelectorAll('iframe,frame')); } catch (e) { frames = []; }
                    for (const fr of frames) {
                        let fd = null;
                        try { fd = fr.contentDocument || null; } catch (e) { fd = null; }
                        if (!fd) continue;
                        const label = fr.id ? '#' + fr.id : (fr.name ? 'name=' + fr.name : 'iframe');
                        collectDocs(fd, path ? path + ' > ' + label : label, depth + 1, out);
                    }
                };
                let element = null, matchedPath = '';
                if (useActive) {
                    let a = document.activeElement;
                    const chain = [];
                    for (let guard = 0; guard < 24 && a; guard++) {
                        if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
                            let d = null;
                            try { d = a.contentDocument; } catch (e) { d = null; }
                            if (!d || !d.activeElement) break;
                            chain.push(a.id ? '#' + a.id : 'iframe');
                            a = d.activeElement;
                            continue;
                        }
                        // V4.9.51c：open shadow root 内聚焦时 document.activeElement 停在外层 host，需下钻 shadowRoot.activeElement
                        let deep = null;
                        try { deep = a.shadowRoot && a.shadowRoot.activeElement; } catch (e) { deep = null; }
                        if (deep && deep !== a) {
                            chain.push((a.id ? '#' + a.id : String(a.tagName || '').toLowerCase()) + '::shadow');
                            a = deep;
                            continue;
                        }
                        break;
                    }
                    element = a;
                    matchedPath = chain.join(' > ');
                }
                if (!element) {
                    const docs = [];
                    try { collectDocs(document, '', 0, docs); } catch (e) { docs.length = 0; docs.push({ doc: document, path: '' }); }
                    for (const { doc, path } of docs) {
                        let el = null;
                        try { el = doc.querySelector(sel); } catch (e) { el = null; }
                        if (!el) {
                            // V4.9.51c：open shadow DOM 深度查询（主文档找不到时逐层进 shadow root）
                            const seen = [];
                            const walk = (root, depth) => {
                                if (el || !root || depth > 8 || seen.indexOf(root) >= 0) return;
                                seen.push(root);
                                let all = [];
                                try { all = Array.prototype.slice.call(root.querySelectorAll('*')); } catch (e) { all = []; }
                                for (const host of all) {
                                    let sr = null;
                                    try { sr = host.shadowRoot; } catch (e) { sr = null; }
                                    if (!sr) continue;
                                    try { const hit = sr.querySelector(sel); if (hit) { el = hit; return; } } catch (e) { /* 忽略 */ }
                                    walk(sr, depth + 1);
                                    if (el) return;
                                }
                            };
                            try { walk(doc, 0); } catch (e) { /* 忽略 */ }
                        }
                        if (el) { element = el; matchedPath = path; break; }
                    }
                }
                if (!element) {
                    return { error: `未找到元素: ${sel}${isRefMode ? '（ref 聚焦后未找到活动元素——若 ref 指向非输入元素，请改用 selector）' : ''}` };
                }
                const win = element.ownerDocument.defaultView || window;
                const inFrame = element.ownerDocument !== document;
                const baseOut = inFrame ? { inFrame: true, framePath: matchedPath } : {};

                // V4.9.50（借鉴 agent-browser）：checkbox/radio 直接按布尔值设置（click 走真实事件链）
                if (element.tagName === 'INPUT' && (element.type === 'checkbox' || element.type === 'radio')) {
                    const s = String(val).trim().toLowerCase();
                    const truthy = ['true', '1', 'on', 'yes', 'checked', 'y'];
                    const falsy = ['false', '0', 'off', 'no', 'unchecked', 'n'];
                    if (!truthy.includes(s) && !falsy.includes(s)) {
                        return { error: 'checkbox/radio 的 value 需为 true/false（或 1/0/on/off）——如需点击切换请用 click_element / real_click', ...baseOut };
                    }
                    const want = truthy.includes(s);
                    const before = !!element.checked;
                    if (element.type === 'radio' && !want && before) {
                        return { error: 'radio 选中态无法通过点击取消（要改选请点击其它 radio）', ...baseOut };
                    }
                    if (before !== want) { try { element.click(); } catch (e) { /* 忽略 */ } }
                    const after = !!element.checked;
                    return {
                        success: true, ...baseOut, checked: after, changed: before !== after, type: element.type,
                        method: 'click-toggle',
                        ...(after !== want ? { warning: '点击后 checked 状态未达期望值（可能被页面脚本/校验拦截）' } : {}),
                        ...(before === after ? { note: '已是目标状态，未触发点击' } : {})
                    };
                }

                if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
                    element.focus();
                    // V4.9.41（fill_input 对 Vue v-model 不生效问题）：改用**原型上的原生 value setter**——
                    // ① 绕过 React 的 value tracker（直接 el.value= 会被 React 判为"未变更"而丢事件）；
                    // ② Vue 的 v-model 在 input 事件里读 event.target.value，setter 写进去后能读到；
                    // ③ 事件用 InputEvent（带 data/inputType），部分组件库检查事件类型。
                    // V4.9.50：同源 iframe 内元素属于**帧的 realm**——原型/事件构造器必须取元素所在窗口的，
                    // 否则 getOwnPropertyDescriptor 在主 realm 原型上取不到、setter 不生效。
                    const proto = element.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
                    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                    const setVal = (v) => { if (desc && desc.set) desc.set.call(element, v); else element.value = v; };
                    if (shouldClear) setVal('');
                    setVal(val);
                    let ev;
                    try {
                        ev = new win.InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' });
                    } catch (e) {
                        ev = new win.Event('input', { bubbles: true });
                    }
                    element.dispatchEvent(ev);
                    element.dispatchEvent(new win.Event('change', { bubbles: true }));
                    // 兼容 Vue2 的 $emit('input') 路径（v-model 有时依赖组件的 input 事件而非原生）
                    try {
                        if (element.__vue__ && typeof element.__vue__.$emit === 'function') element.__vue__.$emit('input', val);
                    } catch (e) { /* 忽略 */ }
                    // V4.9.50 安全：password 字段**不回显明文**（value/valueAfter 一概省略，只报长度/是否改过）
                    const isPw = element.type === 'password';
                    const out = { success: true, ...baseOut, ...(isPw ? { valueMasked: true } : { value: element.value }), method: 'native-value-setter + InputEvent', type: element.type || '' };
                    // V4.9.50：回读校验（借鉴 agent-browser 的 fill 回读 warning）——写入值被 maxlength /
                    // type 约束（date 要 YYYY-MM-DD、number 要数字、color 要 #rrggbb）或页面脚本改写时如实提示。
                    const after = String(element.value === undefined || element.value === null ? '' : element.value);
                    if (isPw) out.valueLength = after.length;
                    if (after !== String(val)) {
                        out.valueLength = after.length;
                        if (!isPw) out.valueAfter = after.length > 200 ? after.slice(0, 200) + '…' : after;
                        out.warning = `回读值不一致：写入 ${String(val).length} 字符、实际 ${after.length} 字符——可能被 maxlength/type 约束（date 需 YYYY-MM-DD、number 需数字、color 需 #rrggbb）或页面脚本改写；请核对`;
                        if (after.length < String(val).length) out.valueTruncated = true;
                        if (element.type === 'range') out.valueNote = 'range 会按 min/max/step 吸附到最近合法值';
                    }
                    return out;
                } else if (element.tagName === 'SELECT') {
                    const sdesc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
                    if (sdesc && sdesc.set) sdesc.set.call(element, val); else element.value = val;
                    element.dispatchEvent(new win.Event('change', { bubbles: true }));
                    return { success: true, ...baseOut, value: element.value, type: 'select' };
                } else if (element.isContentEditable) {
                    element.focus();
                    if (shouldClear) {
                        element.textContent = '';
                    }
                    element.textContent = val;
                    element.dispatchEvent(new win.Event('input', { bubbles: true }));
                    return { success: true, ...baseOut, value: element.textContent };
                }

                return { error: '元素不可编辑', ...baseOut };
            },
            args: [dupTok, selector || '', value ?? '', clear === true, !!focusClick, !!ref],
            world: 'MAIN'
        }).then(results => {
            const fiOut = results[0]?.result || { error: '执行失败' };
            // V4.9.51e：快路径超时 + 页面已导航 → 未在新文档重放（避免双写），按"可能已生效"提示
            if (fiOut && typeof fiOut === 'object' && fiOut.__adbNavSkipped) {
                const navOut = {
                    success: true, navSkipped: true,
                    warning: `填写注入超时且页面已发生导航/刷新（${fiOut.__adbNavUrl || '文档已更换'}）——为避免双执行未在新文档重放；填写可能已生效，勿直接重试，先核对页面状态`
                };
                Object.assign(navOut, tabTargetMeta(tab, { tabId, hostname }));
                resolve(navOut);
                return;
            }
            // V4.9.46：回包带实际作用对象 + 未指定目标时 warning
            Object.assign(fiOut, tabTargetMeta(tab, { tabId, hostname }));
            if (focusClick) {
                const fw = {};
                for (const k of ['warning', 'occlusionWarning', 'clickPointNote', 'clickWillMissWarning', 'outOfViewportWarning', 'emptyPointWarning', 'frameWarning', 'actionVerify']) {
                    if (focusClick[k] !== undefined) fw[k] = focusClick[k];
                }
                if (Object.keys(fw).length) fiOut.focusClickWarnings = fw;
            }
            resolve(fiOut);
        }).catch(reject);
        });
    };
    if (!observe) return await run();
    const { result: out, verify } = await withActionProbe(tab.id, run, { observe, observeWindowMs: observeTimeout });
    if (verify) out.actionVerify = verify;
    return out;
}

// 下拉选择（V4.9.50 新增；借鉴 agent-browser 的 select --by value|label 与 playwright 的 select_option）：
// 原生 <select> 按 value / label 选择（精确 → 忽略大小写精确 → label 包含唯一命中）；
// 歧义或未匹配时把可选 options 列表带回（不猜、不静默）；支持 ref（a11y 快照）与同源 iframe 内 select。
const SELECT_OPTION_CORE = `
    const element0 = (this && this.nodeType === 1) ? this : null;
    if (!element0) return JSON.stringify({ error: '未找到元素' });
    const element = element0;
    const norm = (s) => String(s == null ? '' : s).trim();
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    // ===== 原生 <select>（V4.9.50）=====
    if (element.tagName === 'SELECT') {
        const opts = Array.from(element.options || []).map((o, i) => ({ index: i, value: o.value, label: (o.textContent || '').trim().slice(0, 80), selected: !!o.selected, disabled: !!o.disabled }));
        // V4.9.51c：多选支持（values[]/labels[]）——单值仍走原逻辑；多值需 <select multiple>
        const multiSpecs = [];
        if (Array.isArray(spec.values)) for (const v of spec.values) multiSpecs.push({ by: 'value', v: v });
        if (Array.isArray(spec.labels)) for (const l of spec.labels) multiSpecs.push({ by: 'label', v: l });
        const matchNativeOne = (sp) => {
            if (sp.by === 'value') {
                const v = norm(sp.v);
                const ex = opts.filter(o => o.value === v);
                if (ex.length > 1) return { error: 'value 精确命中多个选项（重复 value），请改用 label 或直接用 fill_input', ambiguous: ex };
                if (ex.length === 1) return { pick: ex[0], matchedBy: 'value' };
                const ci = opts.filter(o => o.value.toLowerCase() === v.toLowerCase());
                if (ci.length === 1) return { pick: ci[0], matchedBy: 'value(ci)' };
                if (ci.length > 1) return { error: 'value 忽略大小写后命中多个选项，请用精确 value', ambiguous: ci };
                return { error: '未匹配到选项（value=' + sp.v + '）' };
            }
            const lb = norm(sp.v);
            const exact = opts.filter(o => o.label === lb);
            if (exact.length === 1) return { pick: exact[0], matchedBy: 'label' };
            if (exact.length > 1) return { error: 'label 精确命中多个选项，请改用 value 指定', ambiguous: exact };
            const ci = opts.filter(o => o.label.toLowerCase() === lb.toLowerCase());
            if (ci.length === 1) return { pick: ci[0], matchedBy: 'label(ci)' };
            if (ci.length > 1) return { error: 'label 忽略大小写后命中多个选项，请改用 value 指定', ambiguous: ci };
            const inc = opts.filter(o => o.label.toLowerCase().includes(lb.toLowerCase()));
            if (inc.length === 1) return { pick: inc[0], matchedBy: 'label(contains)' };
            if (inc.length > 1) return { error: 'label 包含匹配到多个选项，请改用 value 或更精确的 label', ambiguous: inc };
            return { error: '未匹配到选项（label=' + sp.v + '）' };
        };
        const targetSpecs = multiSpecs.length ? multiSpecs : [{
            by: (spec.value !== undefined && spec.value !== null) ? 'value' : 'label',
            v: (spec.value !== undefined && spec.value !== null) ? spec.value : spec.label
        }];
        const picks = [], matchedBys = [];
        for (const sp of targetSpecs) {
            const mr = matchNativeOne(sp);
            if (mr.error || !mr.pick) {
                return JSON.stringify({
                    error: (multiSpecs.length ? '第 ' + (picks.length + 1) + ' 项匹配失败：' : '') + (mr.error || '未匹配到选项'),
                    ...(mr.ambiguous ? { ambiguous: mr.ambiguous } : {}),
                    options: opts.slice(0, 60), optionsCount: opts.length,
                    ...(multiSpecs.length ? { matchedSoFar: picks, failedTarget: sp } : {})
                });
            }
            if (mr.pick.disabled) {
                return JSON.stringify({
                    error: '目标选项被禁用：' + mr.pick.label, option: mr.pick,
                    ...(multiSpecs.length ? { matchedSoFar: picks, failedTarget: sp } : {})
                });
            }
            picks.push(mr.pick); matchedBys.push(mr.matchedBy);
        }
        const win = element.ownerDocument.defaultView || window;
        const fireChange = () => {
            element.dispatchEvent(new win.Event('input', { bubbles: true }));
            element.dispatchEvent(new win.Event('change', { bubbles: true }));
            try { if (element.__vue__ && typeof element.__vue__.$emit === 'function') element.__vue__.$emit('change', element.multiple ? Array.from(element.selectedOptions || []).map(o => o.value) : picks[0].value); } catch (e) { /* 忽略 */ }
        };
        // 多选路径：<select multiple> + 一个或多个目标 → 按列表**替换**选中集
        if (multiSpecs.length > 1 || (multiSpecs.length === 1 && element.multiple === true)) {
            if (element.multiple !== true) {
                return JSON.stringify({ error: '目标 <select> 不是 multiple，无法多选 ' + picks.length + ' 项——请改用单个 value/label，或检查是否选错 select', mode: 'native-select', matchedSoFar: picks, options: opts });
            }
            const optEls = Array.from(element.options || []);
            for (const o of optEls) { try { o.selected = false; } catch (e) { /* 忽略 */ } }
            for (const p of picks) { const o = optEls[p.index]; if (o) { try { o.selected = true; } catch (e) { /* 忽略 */ } } }
            fireChange();
            const after = Array.from(element.selectedOptions || []).map(o => ({ value: o.value, label: (o.textContent || '').trim().slice(0, 80) }));
            return JSON.stringify({ success: true, mode: 'native-select-multiple', multiple: true, selected: picks, matchedBy: matchedBys, selectedAfter: after, values: after.map(o => o.value), optionsCount: opts.length });
        }
        const pick = picks[0], matchedBy = matchedBys[0];
        const sdesc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
        if (sdesc && sdesc.set) sdesc.set.call(element, pick.value); else element.value = pick.value;
        fireChange();
        const after = Array.from(element.selectedOptions || []).map(o => ({ value: o.value, label: (o.textContent || '').trim().slice(0, 80) }));
        return JSON.stringify({ success: true, mode: 'native-select', selected: pick, selectedAfter: after, value: element.value, matchedBy, optionsCount: opts.length });
    }

    // ===== V4.9.51：ARIA combobox / listbox（Element Plus / Ant Design 等自定义下拉）=====
    const win0 = element.ownerDocument.defaultView || window;
    const roleOf = (el) => { try { return String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase(); } catch (e) { return ''; } };
    let combo = null;
    try { combo = element.closest ? element.closest('[role="combobox"],[role="listbox"],[aria-haspopup="listbox"],[aria-expanded]') : null; } catch (e) { combo = null; }
    // V4.9.51 修复（真框架验证）：选择器可能指向组件外壳（如 AntD 的 <a-select id="x"> 渲染成 div.ant-select，
    // role=combobox 在内部 input 上；Element Plus 的 id 会落到 input 本身）——找不到就向下找内部 combobox。
    let trigger = element;
    if (!combo) {
        try {
            const inner = element.querySelector ? element.querySelector('[role="combobox"],[aria-haspopup="listbox"],input[aria-expanded]') : null;
            if (inner) { combo = inner; trigger = inner; }
        } catch (e) { /* 忽略 */ }
    }
    // 组件外壳（用于回读选中后显示的文本：Element Plus 的 .el-select、AntD 的 .ant-select 会把选中 label 渲染在外壳里）
    const wrapOf = (el) => { try { return (el && el.closest && el.closest('.el-select,.ant-select,.ivu-select,.arco-select,.t-select,.n-select')) || null; } catch (e) { return null; } };
    const triggerWrap = wrapOf(trigger) || wrapOf(element);
    const wrapText = () => { try { return triggerWrap ? norm(triggerWrap.textContent || '') : ''; } catch (e) { return ''; } };
    // 展开尝试的候选点击目标：外壳/内部 combobox/组件专有触发层（Element Plus wrapper、AntD selector 等）
    const openCands = [];
    const addCand = (x) => { if (x && openCands.indexOf(x) < 0) openCands.push(x); };
    addCand(element); addCand(trigger); addCand(combo); addCand(triggerWrap);
    try {
        for (const sel of ['.el-select__wrapper', '.ant-select-selector', '.ivu-select-selection', '.arco-select-view', '[class*="select-selector"]', '[class*="select__wrapper"]', '[class*="select-selection"]']) {
            let c = null;
            try { c = (element.querySelector ? element.querySelector(sel) : null) || (triggerWrap && triggerWrap.querySelector ? triggerWrap.querySelector(sel) : null) || (element.closest ? element.closest(sel) : null); } catch (e) { c = null; }
            addCand(c);
        }
    } catch (e) { /* 忽略 */ }
    const isAria = !!(combo || roleOf(element) === 'combobox' || roleOf(element) === 'listbox'
        || (element.hasAttribute && (element.hasAttribute('aria-expanded') || String(element.getAttribute('aria-haspopup') || '').toLowerCase() === 'listbox')));
    if (!isAria) {
        return JSON.stringify({ error: '目标不是原生 <select>，也不是 ARIA combobox/listbox（tag=' + element.tagName + '）——原生 select 直接用本工具；自定义下拉需带 role=combobox/listbox 或 aria-haspopup=listbox；否则请用 click_element 展开后 click_element(text=选项)', tag: element.tagName });
    }
    const vis = (el) => {
        try {
            const r = el.getBoundingClientRect();
            if (r.width < 1 || r.height < 1) return false;
            const w = (el.ownerDocument && el.ownerDocument.defaultView) || window;
            let cs = w.getComputedStyle(el);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) return false;
            let p = el.parentElement, hops = 0;
            while (p && hops < 8) { const pcs = w.getComputedStyle(p); if (pcs && (pcs.display === 'none' || pcs.visibility === 'hidden' || Number(pcs.opacity) === 0)) return false; p = p.parentElement; hops++; }
            return true;
        } catch (e) { return false; }
    };
    const docsOf = () => {
        const docs = [], seen = [];
        const walk = (doc, depth) => {
            if (!doc || depth > 2 || seen.indexOf(doc) >= 0) return;
            seen.push(doc); docs.push(doc);
            let fs = [];
            try { fs = Array.prototype.slice.call(doc.querySelectorAll('iframe,frame')); } catch (e) { fs = []; }
            for (let i = 0; i < fs.length; i++) {
                let sub = null;
                try { sub = fs[i].contentDocument || null; } catch (e) { sub = null; }
                if (sub) walk(sub, depth + 1);
            }
        };
        // 下拉菜单常 portal 到顶层 body（哪怕触发元素在 iframe 里）——先扫 window.top.document 再扫本上下文
        try { const td = window.top && window.top.document; if (td) walk(td, 0); } catch (e) { /* 跨域读不到 top */ }
        try { walk(document, 0); } catch (e) { /* 忽略 */ }
        try { if (seen.indexOf(element.ownerDocument) < 0) walk(element.ownerDocument, 0); } catch (e) { /* 忽略 */ }
        return docs;
    };
    const OPT_FALLBACK = '[role="option"], .el-select-dropdown__item, .ant-select-item-option, .ivu-select-item, .arco-select-option, .t-select-option, .n-base-select-option, .el-dropdown-menu__item, [class*="select-option"], [class*="select-dropdown"] li, [class*="dropdown-item"], [class*="SelectItem"], [class*="option-item"]';
    const visibleOptions = () => {
        const docs = docsOf();
        let scopes = [];
        try {
            const ctrl = String((combo || trigger).getAttribute('aria-controls') || (combo || trigger).getAttribute('aria-owns') || '').trim();
            if (ctrl) {
                for (const d of docs) { const c = d.getElementById ? d.getElementById(ctrl) : null; if (c) scopes.push(c); }
            }
        } catch (e) { scopes = []; }
        const found = [], seen = [];
        const scanIn = (root) => {
            // V4.9.51 修复（真框架验证）：不能"有 [role=option] 就不看类名 fallback"——AntD 4 的虚拟列表
            // 在 DOM 里放了隐藏的 role=option 无障碍节点，真正可点的项是 .ant-select-item-option（无 role）；
            // 旧逻辑只拿到隐藏 role=option → 全部被可见性过滤掉 → 误报"未能展开/无可见选项"。
            let prim = [], fb = [];
            try { prim = Array.prototype.slice.call(root.querySelectorAll('[role="option"]')); } catch (e) { prim = []; }
            try { fb = Array.prototype.slice.call(root.querySelectorAll(OPT_FALLBACK)); } catch (e) { fb = []; }
            let els = [];
            const visPrim = prim.filter(e => e !== trigger && vis(e));
            if (visPrim.length) { els = visPrim.concat(fb.filter(e => e !== trigger && vis(e))); }
            else { els = fb; }
            for (const el of els) { if (seen.indexOf(el) < 0) { seen.push(el); if (vis(el)) found.push(el); } }
        };
        if (scopes.length) {
            for (const s of scopes) scanIn(s);
            // AntD 等：aria-controls 指向隐藏的 listbox（只有无障碍 role=option），可见选项在别的 portal 层——
            // 作用域内没扫到可见项时回退扫描全部文档（否则报"无可见选项"）
            if (!found.length) { for (const d of docs) { try { scanIn(d); } catch (e) { /* 忽略 */ } } }
        } else { for (const d of docs) { try { scanIn(d); } catch (e) { /* 忽略 */ } } }
        return found.filter(el => el !== trigger);
    };
    const infoOf = (el, i) => {
        let text = '';
        try { text = String(el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80); } catch (e) { text = ''; }
        let value = '';
        try {
            const attrs = ['data-value', 'value', 'data-value-key', 'data-key', 'data-id'];
            for (const a of attrs) { const v = el.getAttribute(a); if (v != null && v !== '') { value = String(v); break; } }
        } catch (e) { value = ''; }
        let cls = ''; try { cls = String(el.className || ''); } catch (e) { cls = ''; }
        let disabled = false, selected = false;
        try { disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true' || /(^|\\s)(is-disabled|disabled|ant-select-item-option-disabled)(\\s|$)/.test(cls); } catch (e) { disabled = false; }
        try { selected = el.getAttribute('aria-selected') === 'true' || /(^|\\s)(is-selected|selected|ant-select-item-option-selected)(\\s|$)/.test(cls); } catch (e) { selected = false; }
        return { index: i, text: text, label: text, value: value, disabled: disabled, selected: selected };
    };
    const stripEl = (o) => ({ index: o.index, text: o.text, label: o.label, value: o.value, disabled: o.disabled, selected: o.selected });
    // 展开：依次对候选触发元素尝试 click → mousedown/mouseup/click；全不行再 focus(内部 combobox)+ArrowDown
    let opened = visibleOptions().length > 0;
    if (!opened) {
        for (const c of openCands) {
            try { c.click(); } catch (e) { /* 忽略 */ }
            await sleep(90);
            if (visibleOptions().length) { opened = true; break; }
            try {
                for (const t of ['mousedown', 'mouseup', 'click']) c.dispatchEvent(new win0.MouseEvent(t, { bubbles: true, cancelable: true, view: win0 }));
            } catch (e) { /* 忽略 */ }
            await sleep(90);
            if (visibleOptions().length) { opened = true; break; }
        }
        if (!opened && combo) {
            try { combo.focus && combo.focus(); combo.dispatchEvent(new win0.KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true })); } catch (e) { /* 忽略 */ }
        }
        const t0 = Date.now();
        while (Date.now() - t0 < 1400 && !visibleOptions().length) await sleep(70);
        opened = visibleOptions().length > 0;
    }
    if (!opened) {
        return JSON.stringify({ error: 'ARIA combobox 未能展开或无可见选项（已尝试 click / mousedown+mouseup+click / ArrowDown）——可改用 click_element 展开后 click_element(text=选项)', mode: 'aria-combobox', cannotOpen: true, tag: element.tagName });
    }
    const optEls = visibleOptions();
    const opts = optEls.map((el, i) => { const inf = infoOf(el, i); inf.el = el; return inf; });
    const failClose = async (payload) => {
        // 收起：Escape（input/外壳/document 各发一次）→ 仍可见则轮流点候选触发元素；等待关闭动画结束（最多 ~900ms）
        for (const c of [combo, trigger, triggerWrap, document]) { try { c && c.dispatchEvent(new win0.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })); } catch (e) { /* 忽略 */ } }
        await sleep(120);
        let tries = 0;
        while (visibleOptions().length && tries < 8) {
            const c = openCands[(openCands.length - 1) - (tries % openCands.length)];
            try { c && c.click(); } catch (e) { /* 忽略 */ }
            await sleep(120);
            tries++;
        }
        return JSON.stringify(payload);
    };
    // 回读：input 的 value；若为空（Element Plus/AntD 把选中 label 渲染在外壳），退到组件外壳文本——
    // 否则真实组件选完会被误判 verified:false（初版只在自建 ARIA 页验证，没覆盖这种结构）
    const readVal = () => {
        try {
            if (trigger.tagName === 'INPUT' || trigger.tagName === 'TEXTAREA') {
                const tv = String(trigger.value || '');
                if (tv) return tv;
                const wt = wrapText();
                if (wt) return wt;
                return '';
            }
            const dv = trigger.getAttribute('data-value'); if (dv != null) return String(dv);
            const vt = trigger.getAttribute('aria-valuetext'); if (vt != null) return String(vt);
            return norm(trigger.textContent) || wrapText();
        } catch (e) { return ''; }
    };
    const beforeVal = readVal();
    const beforeTxt = norm(trigger.textContent) || wrapText();
    // V4.9.51c：ARIA 多选（values[]/labels[]）——逐项打开/匹配/点击，以 aria-selected/外壳文本/值变化校验
    const ariaMultiSpecs = [];
    if (Array.isArray(spec.values)) for (const v of spec.values) ariaMultiSpecs.push({ by: 'value', v: v });
    if (Array.isArray(spec.labels)) for (const l of spec.labels) ariaMultiSpecs.push({ by: 'label', v: l });
    if (ariaMultiSpecs.length) {
        const matchAriaIn = (list, sp) => {
            if (sp.by === 'value') {
                const v = norm(sp.v);
                const ex = list.filter(o => o.value === v);
                if (ex.length > 1) return { error: 'value 精确命中多个 ARIA 选项，请改用 label', ambiguous: ex };
                if (ex.length === 1) return { pick: ex[0], matchedBy: 'value' };
                const ci = list.filter(o => o.value.toLowerCase() === v.toLowerCase());
                if (ci.length === 1) return { pick: ci[0], matchedBy: 'value(ci)' };
                if (ci.length > 1) return { error: 'value 忽略大小写后命中多个 ARIA 选项，请用精确 value', ambiguous: ci };
                return { error: '未匹配到 ARIA 选项（value=' + sp.v + '）' };
            }
            const lb = norm(sp.v);
            const exact = list.filter(o => o.text === lb);
            if (exact.length === 1) return { pick: exact[0], matchedBy: 'label' };
            if (exact.length > 1) return { error: 'label 精确命中多个 ARIA 选项，请改用 value 指定', ambiguous: exact };
            const ci = list.filter(o => o.text.toLowerCase() === lb.toLowerCase());
            if (ci.length === 1) return { pick: ci[0], matchedBy: 'label(ci)' };
            if (ci.length > 1) return { error: 'label 忽略大小写后命中多个 ARIA 选项，请改用 value 指定', ambiguous: ci };
            const inc = list.filter(o => o.text.toLowerCase().includes(lb.toLowerCase()));
            if (inc.length === 1) return { pick: inc[0], matchedBy: 'label(contains)' };
            if (inc.length > 1) return { error: 'label 包含匹配到多个 ARIA 选项，请改用 value 或更精确的 label', ambiguous: inc };
            return { error: '未匹配到 ARIA 选项（label=' + sp.v + '）' };
        };
        const results = [];
        const ensureOpen = async () => {
            if (visibleOptions().length) return true;
            for (const c of openCands) {
                try { c.click(); } catch (e) { /* 忽略 */ }
                await sleep(90);
                if (visibleOptions().length) return true;
            }
            const t0 = Date.now();
            while (Date.now() - t0 < 1400 && !visibleOptions().length) await sleep(70);
            return visibleOptions().length > 0;
        };
        for (let i = 0; i < ariaMultiSpecs.length; i++) {
            const sp = ariaMultiSpecs[i];
            const reopened = await ensureOpen();
            if (!reopened) return await failClose({ error: 'ARIA 多选第 ' + (i + 1) + ' 项前下拉未能打开/保持', target: sp, done: results, mode: 'aria-combobox-multiple' });
            const curEls = visibleOptions();
            const curOpts = curEls.map((el, idx) => { const inf = infoOf(el, idx); inf.el = el; return inf; });
            const mr = matchAriaIn(curOpts, sp);
            if (mr.error || !mr.pick) return await failClose({ error: '第 ' + (i + 1) + ' 项匹配失败：' + (mr.error || '未匹配到 ARIA 选项'), ...(mr.ambiguous ? { ambiguous: mr.ambiguous.map(stripEl) } : {}), target: sp, done: results, mode: 'aria-combobox-multiple' });
            if (mr.pick.disabled) return await failClose({ error: '目标选项被禁用：' + mr.pick.text, option: stripEl(mr.pick), target: sp, done: results, mode: 'aria-combobox-multiple' });
            let clicked = false;
            try { mr.pick.el.click(); clicked = true; } catch (e) { clicked = false; }
            if (!clicked) { try { mr.pick.el.dispatchEvent(new win0.MouseEvent('click', { bubbles: true, cancelable: true, view: win0 })); clicked = true; } catch (e) { /* 忽略 */ } }
            await sleep(200);
            const readMarked = () => {
                if (!visibleOptions().length) return false;
                const now = visibleOptions().map((el, idx) => { const inf = infoOf(el, idx); inf.el = el; return inf; });
                const same = now.find(o => sp.by === 'value' ? (o.value !== '' && o.value === mr.pick.value) : (o.text === mr.pick.text));
                return !!(same && (same.selected || same.el.getAttribute('aria-selected') === 'true'));
            };
            let marked = readMarked();
            if (!marked) {
                // 某些组件只认 mousedown/mouseup 序列：补一次完整序列再回读（不重复 click，避免双选）
                try { for (const t of ['mousedown', 'mouseup']) mr.pick.el.dispatchEvent(new win0.MouseEvent(t, { bubbles: true, cancelable: true, view: win0 })); } catch (e) { /* 忽略 */ }
                await sleep(160);
                marked = readMarked();
            }
            results.push({ target: sp, matchedBy: mr.matchedBy, selected: stripEl(mr.pick), clicked: clicked, marked: marked });
        }
        await sleep(120);
        let afterVal = readVal();
        let afterTxt = norm(trigger.textContent) || wrapText();
        const stillOpen = visibleOptions().length > 0;
        if (stillOpen) {
            // 选完收下拉：Escape → 仍开则点触发元素；不阻塞返回
            try { (combo || trigger).dispatchEvent(new win0.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })); } catch (e) { /* 忽略 */ }
            await sleep(100);
            let tries = 0;
            while (visibleOptions().length && tries < 4) { const c = openCands[(openCands.length - 1) - (tries % openCands.length)]; try { c && c.click(); } catch (e) { /* 忽略 */ } await sleep(110); tries++; }
        }
        const verified = results.some(r => r.marked) || afterVal !== beforeVal || afterTxt !== beforeTxt;
        return JSON.stringify({
            success: true, mode: 'aria-combobox-multiple',
            selected: results.map(r => r.selected), results: results, selectedCount: results.length,
            beforeValue: beforeVal, afterValue: afterVal, afterText: afterTxt,
            opened: true, verified: verified,
            ...(verified ? {} : { warning: '已逐项点击选项，但未读到 aria-selected/选中值/外壳文本变化——自定义组件可能用受控状态或需要真实鼠标事件；请核对页面（可改用 real_click/click_element(text=选项) 复测）' }),
            ...(visibleOptions().length ? { dropdownStillOpen: true } : {})
        });
    }
    // 匹配：value 优先匹配 data-value/value 等；label/text 走 精确 → 忽略大小写精确 → 包含唯一
    let pick = null, matchedBy = '';
    if (spec.value !== undefined && spec.value !== null) {
        const v = norm(spec.value);
        const vExact = opts.filter(o => o.value === v);
        if (vExact.length > 1) return await failClose({ error: 'value 精确命中多个 ARIA 选项，请改用 label', ambiguous: vExact.map(stripEl), options: opts.map(stripEl), mode: 'aria-combobox' });
        if (vExact.length === 1) { pick = vExact[0]; matchedBy = 'value'; }
        else {
            const vci = opts.filter(o => o.value.toLowerCase() === v.toLowerCase());
            if (vci.length === 1) { pick = vci[0]; matchedBy = 'value(ci)'; }
            else if (vci.length > 1) return await failClose({ error: 'value 忽略大小写后命中多个 ARIA 选项，请用精确 value', ambiguous: vci.map(stripEl), options: opts.map(stripEl), mode: 'aria-combobox' });
        }
    }
    if (!pick && spec.label !== undefined && spec.label !== null) {
        const lb = norm(spec.label);
        const exact = opts.filter(o => o.text === lb);
        if (exact.length === 1) { pick = exact[0]; matchedBy = 'label'; }
        else if (exact.length > 1) return await failClose({ error: 'label 精确命中多个 ARIA 选项，请改用 value 指定', ambiguous: exact.map(stripEl), options: opts.map(stripEl), mode: 'aria-combobox' });
        if (!pick) {
            const ci = opts.filter(o => o.text.toLowerCase() === lb.toLowerCase());
            if (ci.length === 1) { pick = ci[0]; matchedBy = 'label(ci)'; }
            else if (ci.length > 1) return await failClose({ error: 'label 忽略大小写后命中多个 ARIA 选项，请改用 value 指定', ambiguous: ci.map(stripEl), options: opts.map(stripEl), mode: 'aria-combobox' });
        }
        if (!pick) {
            const inc = opts.filter(o => o.text.toLowerCase().includes(lb.toLowerCase()));
            if (inc.length === 1) { pick = inc[0]; matchedBy = 'label(contains)'; }
            else if (inc.length > 1) return await failClose({ error: 'label 包含匹配到多个 ARIA 选项，请改用 value 或更精确的 label', ambiguous: inc.map(stripEl), options: opts.map(stripEl), mode: 'aria-combobox' });
        }
    }
    if (!pick) {
        return await failClose({ error: '未匹配到 ARIA 选项（value=' + spec.value + ' label=' + spec.label + '）', options: opts.map(stripEl).slice(0, 60), optionsCount: opts.length, mode: 'aria-combobox' });
    }
    if (pick.disabled) return await failClose({ error: '目标选项被禁用：' + pick.text, option: stripEl(pick), mode: 'aria-combobox' });
    // （V4.9.51c：readVal / beforeVal / beforeTxt 已上移到多选分支之前，单选取用同一份）
    let clicked = false;
    try { pick.el.click(); clicked = true; } catch (e) { clicked = false; }
    if (!clicked) { try { pick.el.dispatchEvent(new win0.MouseEvent('click', { bubbles: true, cancelable: true, view: win0 })); clicked = true; } catch (e) { /* 忽略 */ } }
    await sleep(200);
    let afterVal = readVal();
    let afterTxt = norm(trigger.textContent) || wrapText();
    let verified = afterVal !== beforeVal || afterTxt !== beforeTxt;
    if (!verified) {
        // 某些组件只认 mousedown/mouseup 序列：补一次完整鼠标序列再回读（不重复 click，避免双选）
        try {
            for (const t of ['mousedown', 'mouseup']) pick.el.dispatchEvent(new win0.MouseEvent(t, { bubbles: true, cancelable: true, view: win0 }));
        } catch (e) { /* 忽略 */ }
        await sleep(180);
        afterVal = readVal(); afterTxt = norm(trigger.textContent) || wrapText();
        verified = afterVal !== beforeVal || afterTxt !== beforeTxt;
    }
    const stillOpen = visibleOptions().length > 0;
    if (!verified && stillOpen) { try { (combo || trigger).dispatchEvent(new win0.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })); } catch (e) { /* 忽略 */ } }
    return JSON.stringify({
        success: true, mode: 'aria-combobox', matchedBy: matchedBy,
        selected: stripEl(pick), selectedText: pick.text,
        beforeValue: beforeVal, afterValue: afterVal, afterText: afterTxt,
        optionsCount: opts.length, opened: true, verified: verified, clicked: clicked,
        ...(verified ? {} : { warning: '已点击选项，但未读到选中值/文本变化——自定义组件可能用受控状态或需要真实鼠标事件；请核对页面（可改用 click_element(text=选项) 复测）' }),
        ...(stillOpen ? { dropdownStillOpen: true } : {})
    });
`;

async function selectOption({ selector, ref, value, label, values, labels, wait = 1500, observe, observeTimeout, tabId, hostname }) {
    if (!selector && !ref) throw new Error('必须提供 selector 或 ref');
    const hasMulti = Array.isArray(values) || Array.isArray(labels);
    if (!hasMulti && value === undefined && label === undefined) throw new Error('必须提供 value / label，或多选 values[] / labels[]（按选项值或显示文本选择）');
    if (hasMulti && (value !== undefined || label !== undefined)) throw new Error('value/label 与 values[]/labels[] 不能混用（多选请只传 values 或 labels 数组）');
    if (hasMulti && ((Array.isArray(values) && !values.length) || (Array.isArray(labels) && !labels.length))) throw new Error('values[] / labels[] 不能为空数组');
    if (values !== undefined && !Array.isArray(values)) throw new Error('values 必须是字符串数组');
    if (labels !== undefined && !Array.isArray(labels)) throw new Error('labels 必须是字符串数组');
    const tab = await requireTab({ tabId, hostname });
    // V4.9.51d（调研 P0）：selector 路径先等元素出现（present 即可，不要求可见）；ref/坐标路径不等待。
    if (!ref && selector && wait > 0) {
        try { await waitForSelector({ selector, timeout: wait, visible: false, tabId: tab.id, hostname }); } catch (e) { /* 交给原定位路径给精确错误 */ }
    }
    const spec = { value, label, ...(hasMulti ? { values: Array.isArray(values) ? values : undefined, labels: Array.isArray(labels) ? labels : undefined } : {}) };
    const run = async () => {
        const parsed = await withDebugger(tab.id, async () => {
            // 1) 拿到目标 <select> 的 objectId（ref 走 a11y 表；selector 走同源 iframe 递归查找）
            let objectId = null, releaseGroup = '';
            if (ref) {
                const r = await resolveAxRef(tab.id, ref);
                objectId = r.objectId;
            } else {
                const expr = `(function(sel){
                    const docs = [{ doc: document, path: '' }];
                    const walk = (doc, path, depth) => {
                        if (!doc || depth > 3) return;
                        docs.push({ doc, path });
                        let frames = [];
                        try { frames = Array.from(doc.querySelectorAll('iframe,frame')); } catch (e) { frames = []; }
                        for (const fr of frames) {
                            let fd = null;
                            try { fd = fr.contentDocument || null; } catch (e) { fd = null; }
                            if (fd) walk(fd, path ? path + ' > ' + (fr.id ? '#' + fr.id : 'iframe') : (fr.id ? '#' + fr.id : 'iframe'), depth + 1);
                        }
                    };
                    walk(document, '', 0);
                    for (const d of docs) { let el = null; try { el = d.doc.querySelector(sel); } catch (e) { el = null; } if (el) return el; }
                    return null;
                })(${JSON.stringify(String(selector))})`;
                const ev = await cdpSend(tab.id, 'Runtime.evaluate', { expression: expr, returnByValue: false, objectGroup: 'adbsel' });
                objectId = (ev && ev.result && ev.result.objectId) || null;
                releaseGroup = 'adbsel';
                if (!objectId) return { error: `未找到元素: ${selector}` };
            }
            try {
                const probe = await cdpSend(tab.id, 'Runtime.callFunctionOn', {
                    objectId,
                    functionDeclaration: `async function (spec) { ${SELECT_OPTION_CORE} }`,
                    arguments: [{ value: spec }],
                    awaitPromise: true,
                    returnByValue: true
                });
                const raw = (probe && probe.result && probe.result.value) || '';
                try { return JSON.parse(raw || '{}'); } catch (e) { return { error: '选择结果解析失败' }; }
            } finally {
                try { await cdpSend(tab.id, 'Runtime.releaseObject', { objectId }); } catch (e) { /* 忽略 */ }
                // V4.9.50：selector 路径的临时 objectGroup 用完即释放（避免远程对象滞留）
                if (releaseGroup) { try { await cdpSend(tab.id, 'Runtime.releaseObjectGroup', { objectGroup: releaseGroup }); } catch (e) { /* 忽略 */ } }
            }
        });
        if (parsed && !parsed.error) { parsed.selector = selector || ref; if (!parsed.method) parsed.method = parsed.mode === 'aria-combobox' ? 'ARIA combobox: click trigger → click matched role=option' : 'native-select-value-setter + input/change'; }
        return parsed;
    };
    if (!observe) {
        const out = await run();
        Object.assign(out, tabTargetMeta(tab, { tabId, hostname }));
        return out;
    }
    const { result: out } = await withActionProbe(tab.id, run, { observe, observeWindowMs: observeTimeout });
    Object.assign(out, tabTargetMeta(tab, { tabId, hostname }));
    return out;
}

// 按键
async function pressKey({ key, modifiers = [], tabId, hostname }) {
    const tab = await requireTab({ tabId, hostname });
    
    return new Promise((resolve, reject) => {
        // V4.9.36 双执行守卫（补漏）：本函数是**唯一漏网的「有副作用 + world:'MAIN'」调用点**。
        // 8s 快路径超时**不取消**已在飞的注入，CDP 慢路径会把**同一次按键再发一遍** ——
        // 而按键**不是幂等**的：回车可能提交两次表单、快捷键触发两次。
        // 全项目扫过一遍（temp/tool_double_exec_audit.js）：同族的 clickElement / fillInput /
        // autoFillForm / clickAndCapture / loginAndGetBurp / autoLoginAndCapture /
        // injectEncryptionCapture 共 7 处早已有守卫；scrollPage 虽也无守卫但
        // scrollTo / scrollIntoView **幂等**（重跑终态相同），故不加。
        // anonFetch / executeScript 走 ISOLATED，慢路径直接 fail-fast、不会重放；
        // decryptRSA / signPayload 是纯计算，重跑结果一样。
        const dupTok = '__adbk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        adbExecuteScript({
            target: { tabId: tab.id },
            func: (__tok, k, mods) => {
                if (window[__tok]) return { __adbDupSkipped: true };
                try { window[__tok] = 1; } catch (e) { /* window 冻结：fail-open 放行 */ }
                const eventInit = {
                    key: k,
                    code: k,
                    bubbles: true,
                    cancelable: true,
                    ctrlKey: mods.includes('Control') || mods.includes('Ctrl'),
                    shiftKey: mods.includes('Shift'),
                    altKey: mods.includes('Alt'),
                    metaKey: mods.includes('Meta') || mods.includes('Command')
                };
                
                const activeElement = document.activeElement || document.body;
                activeElement.dispatchEvent(new KeyboardEvent('keydown', eventInit));
                activeElement.dispatchEvent(new KeyboardEvent('keypress', eventInit));
                activeElement.dispatchEvent(new KeyboardEvent('keyup', eventInit));
                
                return { success: true, key: k, modifiers: mods };
            },
            args: [dupTok, key || '', modifiers || ''],
            world: 'MAIN'
        }).then(results => {
            const pkOut = results[0]?.result || { error: '执行失败' };
            // V4.9.51e：快路径超时 + 页面已导航 → 未在新文档重放（避免按键双发），按"可能已生效"提示
            if (pkOut && typeof pkOut === 'object' && pkOut.__adbNavSkipped) {
                resolve({ success: true, navSkipped: true, warning: `按键注入超时且页面已发生导航/刷新（${pkOut.__adbNavUrl || '文档已更换'}）——为避免双执行未在新文档重放；按键可能已生效，勿直接重试，先核对页面状态` });
                return;
            }
            resolve(pkOut);
        }).catch(reject);
    });
}

// 获取控制台消息
// ⚠️ 数据源是 **hookDataBuffer 里 scriptId==='console' 的记录**，不是 `consoleMessages` 数组
// ——后者全项目**只有声明与读取、零写入点**，读它**永远返回空数组**（AI 会把"数据源不存在"
// 读成"页面控制台没有输出"）。未启用 hook_console_bridge 时返回**带 note 的空结果**：
// 必须区分"没输出"与"桥没开"。
// ⚠️ **空 ≠ 页面无输出**：桥只转发命中关键词且 ≤4000 字符的 log/warn/error/info，
// 普通日志根本不进来。**有数据时同样要说清覆盖范围**（否则 AI 把"我看到的"当成全量）。
// 完整来龙去脉（原实现为什么永远为空、note 曾是过度承诺）→ INTERNALS.md「getConsoleMessages」。
const CONSOLE_BRIDGE_LEVELS = ['log', 'warn', 'error', 'info'];   // 桥包装的 console 方法（debug 未包）
async function getConsoleMessages({ limit = 50, types = [], tabId } = {}) {
    // 记录来源过滤：hookDataBuffer 全标签页共享（未指定 tabId 时不做过滤，但每条带 tabId 可自行区分）
    let records = hookDataBuffer.filter((d) => d && d.scriptId === 'console');
    if (typeof tabId === 'number') {
        records = records.filter((d) => d.tabId === tabId);
    }

    let messages = records.map((d) => ({
        type: d.level || 'log',
        text: d.message,
        timestamp: d.pageTimestamp || d.timestamp,
        ...(typeof d.tabId === 'number' ? { tabId: d.tabId } : {})
    }));

    const matchedTotal = messages.length;   // 过滤 types 之前的命中数（用于如实标注截断）
    if (types.length > 0) {
        messages = messages.filter((m) => types.includes(m.type));
    }
    messages = messages.slice(-limit);

    // 探测桥的启用状态：区分"桥没开"与"开了但没命中"——两者此前都只得到一句"页面没输出"
    let bridgeEnabled = null;   // null = 未探明（无 http(s) 标签页等）
    try {
        const tab = await resolveTab({ tabId }, true);
        if (tab && tab.url) {
            const host = new URL(tab.url).hostname;
            const st = await chrome.storage.local.get(['antidebug_mode', 'global_scripts', host]);
            const list = ((st.antidebug_mode || 'standard') === 'global' ? st.global_scripts : st[host]) || [];
            bridgeEnabled = list.includes('hook_console_bridge');
        }
    } catch (e) { /* 探测失败保持 null（不猜） */ }

    const coverage = {
        source: 'hook_console_bridge 脚本（劫持页面 console → content.js 转发）',
        forwardedLevels: CONSOLE_BRIDGE_LEVELS,
        filtered: '仅转发命中关键词（加密/签名/token/cookie/XHR/fetch 等）且 ≤4000 字符的日志',
        bridgeEnabled,
        scope: typeof tabId === 'number'
            ? `仅 tab ${tabId}`
            : '全部标签页（每条的 tabId 字段标明来源）',
        matchedTotal,
        returned: messages.length,
        ...(matchedTotal > messages.length ? { truncated: true } : {})
    };

    let note;
    if (messages.length === 0) {
        if (bridgeEnabled === false) {
            note = 'hook_console_bridge **未对该页启用**——请先 toggle_script 启用并刷新页面。当前为空**不代表**页面没有 console 输出';
        } else if (bridgeEnabled === true) {
            note = '桥已启用但缓冲中无命中记录。桥**只转发命中关键词且 ≤4000 字符的 log/warn/error/info**——为空**不代表**页面没有 console 输出（多数普通日志不会进来）';
        } else {
            note = '无命中记录；且未能探明桥是否启用（无 http(s) 活动标签页）。桥只转发命中关键词的日志，为空**不代表**页面无输出';
        }
    } else {
        note = '以上是 hook_console_bridge **过滤后**的日志（关键词命中 + ≤4000 字符 + 仅 log/warn/error/info），**不是**页面 console 的全量输出';
    }
    if (types.some(t => !CONSOLE_BRIDGE_LEVELS.includes(t))) {
        note += '；注意：请求的等级中含桥不转发的类型（debug），该类恒为空、不代表页面没有';
    }

    return { messages, coverage, note };
}

// 滚动页面
async function scrollPage({ x = 0, y = 0, selector, behavior = 'smooth', tabId, hostname }) {
    const tab = await requireTab({ tabId, hostname });
    
    return new Promise((resolve, reject) => {
        adbExecuteScript({
            target: { tabId: tab.id },
            func: (scrollX, scrollY, sel, scrollBehavior) => {
                if (sel) {
                    // V4.9.51：同源 iframe 跨帧（≤3 层）——先顶层再子帧，命中即滚动
                    const docs = [];
                    const walk = (doc, path, depth) => {
                        if (!doc || depth > 3) return;
                        docs.push({ doc: doc, path: path });
                        let fs = [];
                        try { fs = Array.prototype.slice.call(doc.querySelectorAll('iframe, frame')); } catch (e) { fs = []; }
                        for (let i = 0; i < fs.length; i++) {
                            let sub = null;
                            try { sub = fs[i].contentDocument || (fs[i].contentWindow && fs[i].contentWindow.document); } catch (e) { sub = null; }
                            if (!sub) continue;
                            let own = ''; try { own = fs[i].id ? ('#' + fs[i].id) : (fs[i].name ? ('iframe[name="' + fs[i].name + '"]') : ('iframe[' + i + ']')); } catch (e) { own = 'iframe[' + i + ']'; }
                            walk(sub, path ? (path + ' > ' + own) : own, depth + 1);
                        }
                    };
                    walk(document, '', 0);
                    for (const d of docs) {
                        let element = null;
                        try { element = d.doc.querySelector(sel); } catch (e) { element = null; }
                        if (!element) {
                            // V4.9.51c：open shadow DOM 深度查询
                            const seen = [];
                            const deepWalk = (root, depth) => {
                                if (element || !root || depth > 8 || seen.indexOf(root) >= 0) return;
                                seen.push(root);
                                let all = [];
                                try { all = Array.prototype.slice.call(root.querySelectorAll('*')); } catch (e) { all = []; }
                                for (const host of all) {
                                    let sr = null;
                                    try { sr = host.shadowRoot; } catch (e) { sr = null; }
                                    if (!sr) continue;
                                    try { const hit = sr.querySelector(sel); if (hit) { element = hit; return; } } catch (e) { /* 忽略 */ }
                                    deepWalk(sr, depth + 1);
                                    if (element) return;
                                }
                            };
                            try { deepWalk(d.doc, 0); } catch (e) { /* 忽略 */ }
                        }
                        if (element) {
                            element.scrollIntoView({ behavior: scrollBehavior, block: 'center' });
                            return { success: true, scrolledTo: sel, ...(d.path ? { inFrame: true, framePath: d.path } : {}) };
                        }
                    }
                    return { error: `未找到元素: ${sel}` };
                }
                
                window.scrollTo({ left: scrollX, top: scrollY, behavior: scrollBehavior });
                return { success: true, scrollX, scrollY };
            },
            args: [x ?? 0, y ?? 0, selector || null, behavior || 'auto'],
            world: 'MAIN'
        }).then(results => {
            resolve(results[0]?.result || { error: '执行失败' });
        }).catch(reject);
    });
}

// 等待条件（V4.9.41 扩展：selector 或 text 二选一——对齐 chrome-devtools 的 wait_for）
async function waitForSelector({ selector, text, timeout = 5000, visible = true, state, tabId, hostname }) {
    const tab = await requireTab({ tabId, hostname });
    const isText = typeof text === 'string' && text.trim().length > 0;
    if (!selector && !isText) throw new Error('必须提供 selector 或 text（二选一）');
    if (selector && isText) throw new Error('selector 与 text 只能给一个');
    // V4.9.50（借鉴 playwright 的 wait_for state / browser-use 的 textGone）：等"出现"之外，
    // 还能等"加载中消失 / 弹窗关闭 / 元素被移除"——原来只能自己轮询。兼容旧 visible 参数。
    const st = state === undefined ? null : String(state).toLowerCase();
    if (st !== null && !['visible', 'hidden', 'detached'].includes(st)) {
        throw new Error(`state 只能是 visible / hidden / detached（收到: ${state}）`);
    }
    const want = st || (visible === false ? 'present' : 'visible');

    return new Promise((resolve, reject) => {
        adbExecuteScript({
            target: { tabId: tab.id },
            func: async (sel, txt, timeoutMs, shouldBeVisible, stateStr) => {
                const want = stateStr || (shouldBeVisible ? 'visible' : 'present');
                const deadline = Date.now() + timeoutMs;
                // V4.9.51：同源 iframe 跨帧（≤3 层）——selector / text 两种模式都覆盖；隐藏 iframe 里的内容不算"出现"
                const collectDocs = () => {
                    const out = [];
                    const walk = (doc, path, depth) => {
                        if (!doc || depth > 3) return;
                        let frameVisible = true;
                        if (depth > 0) {
                            try {
                                const fr = doc.defaultView && doc.defaultView.frameElement;
                                if (fr) {
                                    const r = fr.getBoundingClientRect();
                                    const cs = fr.ownerDocument.defaultView.getComputedStyle(fr);
                                    frameVisible = r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
                                }
                            } catch (e) { frameVisible = true; }
                        }
                        out.push({ doc, path, visible: frameVisible });
                        if (!frameVisible) return;
                        let fs = [];
                        try { fs = Array.prototype.slice.call(doc.querySelectorAll('iframe, frame')); } catch (e) { fs = []; }
                        for (let i = 0; i < fs.length; i++) {
                            const f = fs[i];
                            let sub = null;
                            try { sub = f.contentDocument || (f.contentWindow && f.contentWindow.document); } catch (e) { sub = null; }
                            if (!sub) continue;
                            let own = ''; try { own = f.id ? ('#' + f.id) : (f.name ? ('iframe[name="' + f.name + '"]') : ('iframe[' + i + ']')); } catch (e) { own = 'iframe[' + i + ']'; }
                            walk(sub, path ? (path + ' > ' + own) : own, depth + 1);
                        }
                    };
                    walk(document, '', 0);
                    return out;
                };
                const isElVisible = (el) => {
                    try {
                        const r = el.getBoundingClientRect();
                        if (!(r.width > 0 && r.height > 0)) return false;
                        const w = (el.ownerDocument && el.ownerDocument.defaultView) || window;
                        const cs = w.getComputedStyle(el);
                        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
                        let p = el.parentElement, hops = 0;
                        while (p && hops < 8) {
                            const pcs = w.getComputedStyle(p);
                            if (pcs && (pcs.display === 'none' || pcs.visibility === 'hidden' || Number(pcs.opacity) === 0)) return false;
                            p = p.parentElement; hops++;
                        }
                        return true;
                    } catch (e) { return false; }
                };
                // V4.9.51c：open shadow DOM 深度查询 / 文本收集
                const deepQuery = (doc, sel) => {
                    try { const el = doc.querySelector(sel); if (el) return { el: el, inShadow: false }; } catch (e) { /* 忽略 */ }
                    const seen = [];
                    const walk = (root, depth) => {
                        if (!root || depth > 8 || seen.indexOf(root) >= 0) return null;
                        seen.push(root);
                        let all = [];
                        try { all = Array.prototype.slice.call(root.querySelectorAll('*')); } catch (e) { all = []; }
                        for (const host of all) {
                            let sr = null;
                            try { sr = host.shadowRoot; } catch (e) { sr = null; }
                            if (!sr) continue;
                            try { const hit = sr.querySelector(sel); if (hit) return { el: hit, inShadow: true }; } catch (e) { /* 忽略 */ }
                            const sub = walk(sr, depth + 1);
                            if (sub) return sub;
                        }
                        return null;
                    };
                    return walk(doc, 0);
                };
                const docTextOf = (doc) => {
                    let s = (doc.body && doc.body.innerText) || '';
                    const seen = [];
                    const walk = (root, depth) => {
                        if (!root || depth > 8 || seen.indexOf(root) >= 0) return;
                        seen.push(root);
                        let all = [];
                        try { all = Array.prototype.slice.call(root.querySelectorAll('*')); } catch (e) { all = []; }
                        for (const host of all) {
                            let sr = null;
                            try { sr = host.shadowRoot; } catch (e) { sr = null; }
                            if (!sr) continue;
                            try { s += '\\n' + (sr.textContent || ''); } catch (e) { /* 忽略 */ }
                            walk(sr, depth + 1);
                        }
                    };
                    walk(doc, 0);
                    return s;
                };
                while (Date.now() < deadline) {
                    const docs = collectDocs();
                    if (txt) {
                        let present = false, where = '';
                        for (const d of docs) {
                            if (!d.visible) continue;
                            const bodyText = docTextOf(d.doc);
                            if (bodyText.indexOf(txt) !== -1) { present = true; where = d.path; break; }
                        }
                        if (want === 'visible' && present) return { success: true, found: true, mode: 'text', text: txt, ...(where ? { inFrame: true, framePath: where } : {}) };
                        if ((want === 'hidden' || want === 'detached') && !present) return { success: true, found: true, mode: 'text', text: txt, textGone: true, ...(docs.length > 1 ? { framesScanned: docs.length - 1 } : {}) };
                    } else {
                        let hit = null;
                        for (const d of docs) {
                            const dq = deepQuery(d.doc, sel);
                            if (dq) { hit = { el: dq.el, path: d.path, inShadow: dq.inShadow }; break; }
                        }
                        if (want === 'detached') {
                            if (!hit) return { success: true, found: true, detached: true, mode: 'selector', ...(docs.length > 1 ? { framesScanned: docs.length - 1 } : {}) };
                        } else if (want === 'hidden' && !hit) {
                            // V4.9.50（审计实测/Playwright 语义）：hidden = 不可见**或不存在**
                            return { success: true, found: false, visible: false, hidden: true, absent: true, mode: 'selector' };
                        } else if (hit) {
                            const isVisible = isElVisible(hit.el);
                            const frameInfo = { ...(hit.path ? { inFrame: true, framePath: hit.path } : {}), ...(hit.inShadow ? { inShadow: true } : {}) };
                            if (want === 'present') return { success: true, found: true, mode: 'selector', ...frameInfo };
                            if (want === 'visible' && isVisible) return { success: true, found: true, visible: true, mode: 'selector', ...frameInfo };
                            if (want === 'hidden' && !isVisible) return { success: true, found: true, visible: false, hidden: true, mode: 'selector', ...frameInfo };
                        }
                    }
                    await new Promise(r => setTimeout(r, 100));
                }
                return { success: false, found: false, timeout: true, mode: txt ? 'text' : 'selector', state: want };
            },
            args: [selector || '', isText ? String(text) : '', timeout || 3000, visible !== false, st],
            world: 'MAIN'
        }).then(results => {
            const r = results[0]?.result || { error: '执行失败' };
            resolve(r);
        }).catch(reject);
    });
}

// 文件上传（V4.9.41，对齐 chrome-devtools 的 upload_file）：CDP `DOM.setFileInputFiles` 把本地文件
// **直接注入** input[type=file]——走的是真实文件选择的 DOM 层，isTrusted 不适用（也不需要）。
// 渗透场景：上传点测试（图片马/后缀绕过/.htaccess）第一步就是把文件塞进 input。
async function uploadFile({ selector, files, triggerSelector, triggerRef, wait = 3000, tabId, hostname }) {
    const list = Array.isArray(files) ? files.filter(Boolean) : (files ? [files] : []);
    if (!list.length) throw new Error('必须提供 files（本地绝对路径，字符串或数组）');
    const hasTrigger = !!(triggerSelector || triggerRef);
    if (!hasTrigger && !selector) throw new Error('必须提供 selector（指向 input[type=file]），或 trigger_selector / trigger_ref（自定义上传按钮，走文件选择器拦截）');
    if (hasTrigger && selector) throw new Error('selector（直接注入 input）与 trigger_selector/trigger_ref（点击触发并拦截文件选择器）二选一，不能同时传');
    const tab = await requireTab({ tabId, hostname });
    if (!hasTrigger) {
        return withDebugger(tab.id, async () => {
            await cdpSend(tab.id, 'DOM.enable');
            const doc = await cdpSend(tab.id, 'DOM.getDocument', { depth: -1, pierce: true });
            const q = await cdpSend(tab.id, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector });
            if (!q || !q.nodeId) {
                throw new Error(`未找到文件输入框: ${selector}（确认选择器指向 input[type=file]；隐藏 input 也能注入，但选择器必须对；自定义上传按钮请改用 trigger_selector/trigger_ref）`);
            }
            await cdpSend(tab.id, 'DOM.setFileInputFiles', { files: list, nodeId: q.nodeId });
            return {
                success: true,
                method: 'CDP DOM.setFileInputFiles（真实文件注入）',
                selector,
                files: list,
                note: '文件已注入 input[type=file]，Chrome 会派发 input/change；若页面有自定义上传逻辑，接着用 real_click 点上传按钮'
            };
        });
    }
    // V4.9.51c：自定义上传按钮模式——Page.setInterceptFileChooserDialog 拦截文件选择器，
    // 用可信点击触发（真实用户手势），捕获 Page.fileChooserOpened.backendNodeId 后 DOM.setFileInputFiles 注入。
    return withDebugger(tab.id, async () => {
        await cdpSend(tab.id, 'Page.enable');
        try { await cdpSend(tab.id, 'DOM.enable'); } catch (e) { /* 忽略 */ }
        pendingFileChoosers.delete(tab.id);
        await cdpSend(tab.id, 'Page.setInterceptFileChooserDialog', { enabled: true });
        let clickInfo = null;
        try {
            const clickArgs = { tabId: tab.id, observe: false, _noProbe: true };
            try {
                clickInfo = triggerRef
                    ? await realClick({ ref: triggerRef, ...clickArgs })
                    : await realClick({ selector: triggerSelector, ...clickArgs });
            } catch (e) {
                return {
                    success: false, error: '点击触发元素失败: ' + String((e && e.message) || e).slice(0, 240),
                    trigger: triggerRef ? { ref: triggerRef } : { selector: triggerSelector },
                    files: list, fileChooserIntercepted: false
                };
            }
            const deadline = Date.now() + Math.max(300, Number(wait) || 3000);
            let fc = null;
            while (Date.now() < deadline) {
                const ev = pendingFileChoosers.get(tab.id);
                if (ev && ev.backendNodeId && Date.now() - ev.at < 30000) { fc = ev; break; }
                await new Promise(r => setTimeout(r, 50));
            }
            if (!fc) {
                return {
                    success: false, fileChooserIntercepted: false,
                    error: `可信点击已完成，但 ${Math.max(300, Number(wait) || 3000)}ms 内未捕获到文件选择器（Page.fileChooserOpened）——触发元素可能没打开文件选择（不是上传按钮），或页面用纯 JS 构造文件而非 input.click()`,
                    trigger: triggerRef ? { ref: triggerRef } : { selector: triggerSelector },
                    click: clickInfo ? { element: clickInfo.element, actionVerify: clickInfo.actionVerify, warning: clickInfo.warning } : null,
                    files: list,
                    hint: '若页面有隐藏 input[type=file]，改回 selector 模式直接注入（先用 execute_script/快照找 input）'
                };
            }
            await cdpSend(tab.id, 'DOM.setFileInputFiles', { files: list, backendNodeId: fc.backendNodeId });
            await new Promise(r => setTimeout(r, 250));
            // 回读：深度扫描页面（含 open shadow）里 input[type=file] 的 files，核对注入是否落地
            let inputs = [];
            try {
                const r = await cdpSend(tab.id, 'Runtime.evaluate', {
                    expression: `(() => {
                        const out = [], seen = [];
                        const walk = (root, depth) => {
                            if (!root || depth > 8 || seen.indexOf(root) >= 0) return;
                            seen.push(root);
                            let ins = [];
                            try { ins = Array.from(root.querySelectorAll('input[type="file"]')); } catch (e) { ins = []; }
                            for (const i of ins) {
                                const fs = Array.from(i.files || []).map(f => ({ name: f.name, size: f.size }));
                                out.push({ id: i.id || '', name: i.name || '', accept: i.accept || '', count: fs.length, files: fs, hidden: !(i.offsetWidth || i.offsetHeight || i.getClientRects().length) });
                            }
                            let all = [];
                            try { all = Array.from(root.querySelectorAll('*')); } catch (e) { all = []; }
                            for (const host of all) { let sr = null; try { sr = host.shadowRoot; } catch (e) { sr = null; } if (sr) walk(sr, depth + 1); }
                        };
                        walk(document, 0);
                        return out;
                    })()`,
                    returnByValue: true
                });
                inputs = (r && r.result && Array.isArray(r.result.value)) ? r.result.value : [];
            } catch (e) { /* 忽略回读失败 */ }
            const wantNames = list.map(f => String(f).split(/[\\\\/]/).pop());
            const seenNames = inputs.flatMap(i => (i.files || []).map(f => f.name));
            const matched = wantNames.every(n => seenNames.includes(n));
            return {
                success: true,
                method: 'CDP Page.setInterceptFileChooserDialog + fileChooserOpened + DOM.setFileInputFiles（自定义按钮）',
                trigger: triggerRef ? { ref: triggerRef } : { selector: triggerSelector },
                fileChooser: { backendNodeId: fc.backendNodeId, mode: fc.mode || '' },
                files: list,
                inputFiles: inputs,
                verified: matched,
                ...(matched ? {} : { warning: '已注入文件，但未在页面 input[type=file].files 里回读到全部文件名——若组件走内存/DataTransfer 或异步上传，请用 get_network_requests 核对上传请求（真实文件注入已发生）' }),
                click: clickInfo ? { element: clickInfo.element, actionVerify: clickInfo.actionVerify } : null,
                note: '已用可信点击打开文件选择器并注入文件（Chrome 会派发 input/change）；后续上传动作如由页面自动触发请等待/查网络，否则再确认上传按钮'
            };
        } finally {
            try { await cdpSend(tab.id, 'Page.setInterceptFileChooserDialog', { enabled: false }); } catch (e) { /* 忽略 */ }
            pendingFileChoosers.delete(tab.id);
        }
    });
}

// 环境模拟（V4.9.41，对齐 chrome-devtools 的 emulate + resize_page）：视口/设备/UA/时区/地理位置/网络限速。
// 渗透用途：弱网测试、移动端 UA 绕过、响应式布局、地理位置相关逻辑。
// V4.9.42（验收 Y1 补充）：emulate **自己建立**的长驻会话集合。
// `reset` 的语义是"清除模拟并释放"——但只能释放自己建的；如果标签上原有的是 debug_control 的
// 断点会话，释放它会让断点全失效。用归属集合区分，而不是只看"进入时有没有会话"。
const emulateOwnedTabs = new Set();
// V4.9.51c：本工具通过 chrome.contentSettings 授权过 geolocation 的 tabId → Map<origin,{primaryPattern,prior}>
// （reset 时只回滚自己改的 origin 权限，恢复原 setting，不重置全局权限）
// V4.9.51e：按 origin 分别记 prior（原来单条记录：二次 emulate 会把 prior 覆盖成 'allow' → reset 变永久授权；
// 换 origin 还会丢掉前一个 origin 的记录 → 永不回滚）
const geolocationGrants = new Map();
// V4.9.51c：页面级 geolocation shim（真实权限层不可用时的降级方案），tabId → {identifiers:[]}
// V4.9.51e：改存 identifiers 数组——二次 emulate 时旧脚本如果没移除成功也不能丢，否则 reset 只移除最后一个
// → 旧脚本仍注册，reload 后 shim 复活（实测：已有 debug 长驻会话时 reset 不 detach，脚本不会被顺带清掉）
const geolocationShims = new Map();
function buildGeoShimSource(geo) {
    const G = JSON.stringify({ lat: Number(geo.latitude), lng: Number(geo.longitude), acc: Number(geo.accuracy) || 100 });
    return `(() => {
  try {
    const G = ${G};
    window.__adbGeoShim = G;
    const geo = navigator.geolocation;
    const mkPos = () => ({ coords: { latitude: G.lat, longitude: G.lng, accuracy: G.acc, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, timestamp: Date.now() });
    if (geo) {
      geo.getCurrentPosition = function (ok) { const p = mkPos(); setTimeout(function () { try { if (typeof ok === 'function') ok(p); } catch (e) {} }, 0); };
      geo.watchPosition = function (ok) { const p = mkPos(); try { if (typeof ok === 'function') ok(p); } catch (e) {} return 1; };
      geo.clearWatch = function () {};
    }
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      const origQ = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = function (d) {
        if (d && d.name === 'geolocation') return Promise.resolve({ state: 'granted', onchange: null, addEventListener: function () {}, removeEventListener: function () {}, dispatchEvent: function () { return false; } });
        return origQ(d);
      };
    }
  } catch (e) {}
})()`;
}
const GEO_SHIM_RESTORE_SRC = `(() => {
  try {
    const geo = navigator.geolocation;
    if (geo) { try { delete geo.getCurrentPosition; } catch (e) {} try { delete geo.watchPosition; } catch (e) {} try { delete geo.clearWatch; } catch (e) {} }
    try { delete navigator.permissions.query; } catch (e) {}
    try { delete window.__adbGeoShim; } catch (e) {}
  } catch (e) {}
})()`;
async function installGeolocationShim(tabId, geo) {
    await cdpSend(tabId, 'Page.enable').catch(() => { /* 忽略 */ });
    // 先尝试移除之前安装的旧脚本（成功则列表清空；失败则保留在列表里，reset 时再试）
    const prevShim = geolocationShims.get(tabId);
    const prevIds = prevShim ? [...(prevShim.identifiers || []), ...(prevShim.identifier ? [prevShim.identifier] : [])] : [];
    const stillThere = [];
    for (const oldId of prevIds) {
        try { await cdpSend(tabId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: oldId }); }
        catch (e) { stillThere.push(oldId); }
    }
    const src = buildGeoShimSource(geo);
    let identifier = '';
    try {
        const r = await cdpSend(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: src });
        identifier = (r && r.identifier) || '';
    } catch (e) { /* 忽略：当前页仍可注入 */ }
    try { await cdpSend(tabId, 'Runtime.evaluate', { expression: src, returnByValue: true }); } catch (e) { /* 忽略 */ }
    geolocationShims.set(tabId, { identifiers: [...stillThere, ...(identifier ? [identifier] : [])] });
}
async function restoreGeolocationShim(tabId) {
    const shim = geolocationShims.get(tabId);
    if (!shim) return false;
    const ids = [...(shim.identifiers || []), ...(shim.identifier ? [shim.identifier] : [])];
    for (const id of ids) {
        try { if (id) await cdpSend(tabId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: id }); } catch (e) { /* 忽略 */ }
    }
    try { await cdpSend(tabId, 'Runtime.evaluate', { expression: GEO_SHIM_RESTORE_SRC, returnByValue: true }); } catch (e) { /* 忽略 */ }
    geolocationShims.delete(tabId);
    return true;
}

async function emulate({ width, height, deviceScaleFactor, mobile, userAgent, platform, acceptLanguage, timezone, latitude, longitude, accuracy, offline, latency, downloadThroughput, uploadThroughput, reset, tabId, hostname }) {
    const tab = await requireTab({ tabId, hostname });
    // V4.9.41 真机实测：CDP 的 Emulation/Network 覆盖在 **detach 时会被 Chrome 清除**——
    // 用 withDebugger（用完即 detach）会"返回 success 但页面读回原值"（UA/视口/时区全不生效）。
    // 因此改用**长驻调试会话**（与 debug_control 同一机制）：设置保持，直到 reset=true 释放。
    // V4.9.42（独立验收 Y1 🔴）：记录进入前是否**已有**长驻会话——失败分支不能无条件 release，
    // 否则 AI 一个参数写错的 `emulate {}` 就会拆掉别人的断点调试会话（断点全失效、模拟被清，
    // 还会遗留幽灵暂停态）。只释放"自己新建的"会话。
    const hadSession = debugSessionTabs.has(tab.id);
    await ensureDebugSession(tab.id);
    if (!hadSession) emulateOwnedTabs.add(tab.id);   // 本次新建 → 记归属，reset 时可释放
    try {
        if (reset) {
            const cleared = [];
            const resets = [
                ['viewport', 'Emulation.clearDeviceMetricsOverride', {}],
                ['userAgent', 'Emulation.setUserAgentOverride', { userAgent: '' }],
                ['timezone', 'Emulation.setTimezoneOverride', { timezoneId: '' }],
                ['geolocation', 'Emulation.clearGeolocationOverride', {}],
                ['network', 'Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }],
            ];
            for (const [name, method, params] of resets) {
                try { await cdpSend(tab.id, method, params); cleared.push(name); } catch (e) { /* 单项失败不影响其它 */ }
            }
            // V4.9.51c：回滚 geolocation 权限（只恢复本工具改过的 origin，恢复原 setting）
            const grantedGeoMap = geolocationGrants.get(tab.id);
            if (grantedGeoMap && grantedGeoMap.size) {
                // V4.9.51e：按 origin 逐个回滚各自记录的原始 prior（多 origin / 多次 emulate 都不会把 allow 当 prior）
                for (const g of grantedGeoMap.values()) {
                    try {
                        await chrome.contentSettings.geolocation.set({ primaryPattern: g.primaryPattern, setting: g.prior || 'ask', scope: 'regular' });
                        if (!cleared.includes('geolocationPermission')) cleared.push('geolocationPermission');
                    } catch (e) { /* 回滚失败不影响其它清理 */ }
                }
                geolocationGrants.delete(tab.id);
            }
            // V4.9.51c：回滚页面级 geolocation shim（移除新文档脚本 + 恢复当前页原生方法）
            if (await restoreGeolocationShim(tab.id).catch(() => false)) cleared.push('geolocationShim');
            // V4.9.42（验收 Y1）：释放**归属自己的**会话；别人（debug_control）的不动
            const owned = emulateOwnedTabs.has(tab.id);
            if (owned) { await releaseDebugSession(tab.id); emulateOwnedTabs.delete(tab.id); }
            return {
                success: true, reset: true, cleared,
                releasedSession: owned,
                note: owned
                    ? '已清除视口/UA/时区/地理位置/网络模拟，并释放 emulate 建立的调试会话'
                    : '已清除视口/UA/时区/地理位置/网络模拟；该标签**原有长驻调试会话未被释放**（可能仍有断点），需要释放请用 debug_control detach'
            };
        }
        const applied = {};
        const skipped = [];
        // V4.9.51c：视口/移动端参数解耦——mobile/deviceScaleFactor 可单独传（缺失的 width/height 取当前视口）
        if (width !== undefined || height !== undefined || deviceScaleFactor !== undefined || mobile !== undefined) {
            let curW = 0, curH = 0;
            try {
                const r = await cdpSend(tab.id, 'Runtime.evaluate', { expression: '({w: innerWidth, h: innerHeight})', returnByValue: true });
                const v = r && r.result && r.result.value;
                if (v && typeof v === 'object') { curW = Number(v.w) || 0; curH = Number(v.h) || 0; }
            } catch (e) { /* 取不到用兜底 */ }
            const vp = {
                width: Math.max(1, Number(width) || curW || 1280),
                height: Math.max(1, Number(height) || curH || 720),
                deviceScaleFactor: Number(deviceScaleFactor) || 1,
                mobile: !!mobile
            };
            await cdpSend(tab.id, 'Emulation.setDeviceMetricsOverride', vp);
            applied.viewport = vp;
        }
        // V4.9.51c：platform/acceptLanguage 可单独生效（无 userAgent 时沿用当前 UA）
        if (userAgent || platform || acceptLanguage) {
            const p = {};
            if (userAgent) p.userAgent = String(userAgent);
            else {
                try {
                    const r = await cdpSend(tab.id, 'Runtime.evaluate', { expression: 'navigator.userAgent', returnByValue: true });
                    p.userAgent = String((r && r.result && r.result.value) || '');
                } catch (e) { p.userAgent = ''; }
            }
            if (platform) p.platform = String(platform);
            if (acceptLanguage) p.acceptLanguage = String(acceptLanguage);
            await cdpSend(tab.id, 'Emulation.setUserAgentOverride', p);
            applied.userAgent = p;
        }
        if (timezone) {
            try {
                await cdpSend(tab.id, 'Emulation.setTimezoneOverride', { timezoneId: String(timezone) });
                applied.timezone = String(timezone);
            } catch (e) {
                // V4.9.51c：扩展 debugger 会话下 CDP 拒绝时区覆盖（"Timezone override is only available to trusted clients"）
                // → 降级为 skipped，不拖垮其它模拟项；仅传 timezone 时下面按"全部未生效"如实返回 success:false
                const msg = String((e && e.message) || e);
                skipped.push({ name: 'timezone', requested: String(timezone), reason: msg.slice(0, 200), note: '当前 CDP 会话（扩展 debugger）不支持时区覆盖；可用 execute_script 临时覆盖 Date/Intl 作浅层替代（非真实浏览器时区）' });
            }
        }
        if (latitude !== undefined && longitude !== undefined) {
            const geo = { latitude: Number(latitude), longitude: Number(longitude), accuracy: Number(accuracy) || 100 };
            try {
                await cdpSend(tab.id, 'Emulation.setGeolocationOverride', geo);
                applied.geolocation = geo;
                // V4.9.51c：同时授予该 origin 的 geolocation 权限——否则 navigator.geolocation 停在 prompt → getCurrentPosition 超时。
                // ⚠️ 扩展 debugger 会话里没有 Browser 域（实测 Browser.grantPermissions → "'Browser.grantPermissions' wasn't found"），
                // 改走扩展 API chrome.contentSettings.geolocation（需 manifest 的 contentSettings 权限）——Chrome 真实权限层，页面无感。
                try {
                    let origin = '';
                    try {
                        const u = await cdpSend(tab.id, 'Runtime.evaluate', { expression: 'location.origin', returnByValue: true });
                        origin = String((u && u.result && u.result.value) || '');
                    } catch (e) { origin = ''; }
                    if (/^https?:/i.test(origin)) {
                        const cs = (typeof chrome !== 'undefined' && chrome.contentSettings && chrome.contentSettings.geolocation) ? chrome.contentSettings.geolocation : null;
                        if (!cs) {
                            // 真机诊断（2026-12-17）：MV3 Service Worker 里 chrome.contentSettings 存在但 .geolocation 子 API 不可用
                            // （诊断：hasContentSettings=true, hasGeolocation=false，manifest 已含 contentSettings）→ 降级页面级 shim
                            try {
                                await installGeolocationShim(tab.id, geo);
                                applied.geolocationPermission = 'page-shim';
                                applied.geolocationShim = true;
                            } catch (e2) {
                                skipped.push({ name: 'geolocationPermission', reason: '页面级 geolocation shim 注入失败: ' + String((e2 && e2.message) || e2).slice(0, 140), note: '地理坐标覆盖已下，但权限无法授予 → getCurrentPosition 可能停在 prompt/超时' });
                            }
                        } else {
                            const primaryPattern = origin + '/*';
                    let prior = 'ask';
                    // V4.9.51e：同一 origin 已经记过 prior → 沿用最初值（不能再读当前 setting：那已是本工具设的 'allow'）；
                    // 新 origin 才读取当前 setting 并单独记录（多 origin 各自回滚）
                    let grantMap = geolocationGrants.get(tab.id);
                    if (!grantMap) { grantMap = new Map(); geolocationGrants.set(tab.id, grantMap); }
                    if (grantMap.has(origin)) {
                        prior = grantMap.get(origin).prior;
                    } else {
                        try { const cur = await cs.get({ primaryUrl: origin }); prior = (cur && cur.setting) || 'ask'; } catch (e) { prior = 'ask'; }
                        if (!['allow', 'block', 'ask'].includes(prior)) prior = 'ask';
                    }
                    await cs.set({ primaryPattern, setting: 'allow', scope: 'regular' });
                    grantMap.set(origin, { primaryPattern, prior });
                    applied.geolocationPermission = 'granted';
                        }
                    } else {
                        applied.geolocationPermission = 'skipped(non-http origin)';
                    }
                } catch (e) {
                    skipped.push({ name: 'geolocationPermission', reason: String((e && e.message) || e).slice(0, 160), note: '地理坐标覆盖已下，但权限授予失败 → getCurrentPosition 可能停在 prompt/超时' });
                }
            } catch (e) {
                skipped.push({ name: 'geolocation', reason: String((e && e.message) || e).slice(0, 160) });
            }
        }
        if (offline !== undefined || latency !== undefined || downloadThroughput !== undefined || uploadThroughput !== undefined) {
            try {
                await cdpSend(tab.id, 'Network.enable');
                const cond = {
                    offline: !!offline,
                    latency: Number(latency) || 0,
                    downloadThroughput: downloadThroughput !== undefined ? Number(downloadThroughput) : -1,
                    uploadThroughput: uploadThroughput !== undefined ? Number(uploadThroughput) : -1
                };
                await cdpSend(tab.id, 'Network.emulateNetworkConditions', cond);
                applied.network = cond;
            } catch (e) { skipped.push({ name: 'network', reason: String((e && e.message) || e).slice(0, 160) }); }
        }
        const appliedCount = Object.keys(applied).length;
        if (!appliedCount && !skipped.length) {
            // V4.9.42（验收 Y1）：只在**本次调用新建**了会话时才释放——已有会话是别人的（断点调试等）
            if (!hadSession) { await releaseDebugSession(tab.id).catch(() => { /* 释放失败不掩盖原错误 */ }); emulateOwnedTabs.delete(tab.id); }
            throw new Error('没有需要应用的模拟项——提供 width/height/deviceScaleFactor/mobile、userAgent/platform/acceptLanguage、timezone、latitude+longitude、offline/latency/downloadThroughput 之一，或 reset=true 清除'
                + (hadSession ? '（注意：该标签已有长驻调试会话，本次未改动它）' : ''));
        }
        if (!appliedCount && skipped.length) {
            if (!hadSession) { await releaseDebugSession(tab.id).catch(() => { /* 忽略 */ }); emulateOwnedTabs.delete(tab.id); }
            return {
                success: false, applied: {}, skipped,
                error: '请求的模拟项均未生效: ' + skipped.map(s => s.name + '（' + String(s.reason || '').slice(0, 100) + '）').join('; '),
                note: '全部未生效，已释放本次新建的调试会话；未改动页面'
            };
        }
        return {
            success: true, ...(skipped.length ? {
                partial: true, skipped,
            } : {}),
            ...(skipped.length || applied.geolocationPermission === 'page-shim' ? {
                warning: [
                    ...(skipped.length ? ['部分模拟项未生效: ' + skipped.map(s => s.name + '（' + String(s.reason || '').slice(0, 100) + '）').join('; ')] : []),
                    ...(applied.geolocationPermission === 'page-shim' ? ['geolocation 为**页面级 shim**（chrome.contentSettings.geolocation 在 MV3 SW 不可用）：getCurrentPosition/watchPosition/permissions.query 已由注入脚本接管，页面脚本可检测、非真实权限层；坐标值来自 CDP Emulation 覆盖（reset 时移除）'] : [])
                ].join('; ')
            } : {}),
            applied,
            note: '模拟**保持中**（CDP 长驻调试会话，该标签会显示"正在调试"黄条）——用 reset=true 清除并释放，或 debug_control detach'
        };
    } catch (e) {
        throw e;
    }
}

// 获取元素信息
async function getElementInfo({ selector, tabId, hostname }) {
    const tab = await requireTab({ tabId, hostname });
    
    return new Promise((resolve, reject) => {
        adbExecuteScript({
            target: { tabId: tab.id },
            func: (sel) => {
                const element = document.querySelector(sel);
                if (!element) {
                    return { error: `未找到元素: ${sel}` };
                }
                
                const rect = element.getBoundingClientRect();
                const styles = window.getComputedStyle(element);
                
                return {
                    tag: element.tagName.toLowerCase(),
                    id: element.id || null,
                    className: element.className || null,
                    text: element.textContent?.trim().substring(0, 200) || null,
                    value: element.value || null,
                    href: element.href || null,
                    src: element.src || null,
                    type: element.type || null,
                    placeholder: element.placeholder || null,
                    disabled: element.disabled || false,
                    checked: element.checked || false,
                    rect: {
                        x: rect.x,
                        y: rect.y,
                        width: rect.width,
                        height: rect.height,
                        top: rect.top,
                        left: rect.left
                    },
                    visible: rect.width > 0 && rect.height > 0 && 
                        styles.display !== 'none' && styles.visibility !== 'hidden',
                    attributes: Array.from(element.attributes).reduce((acc, attr) => {
                        acc[attr.name] = attr.value;
                        return acc;
                    }, {})
                };
            },
            args: [selector || ''],
            world: 'MAIN'
        }).then(results => {
            resolve(results[0]?.result || { error: '执行失败' });
        }).catch(reject);
    });
}

// 准备路由访问（启用清除路由守卫和清除跳转脚本）
async function prepareRouteAccess({ tabId, hostname } = {}) {
    // V4.9.26（作用域收尾）：同 enableEncryptionHooks——签名不收作用域且没往下传，
    // 于是永远改的是**活动标签页**对应站点的脚本开关
    const scriptsToEnable = [
        'Get_Vue_0',                    // 获取路由
        'Get_Vue_1',                    // 清除跳转
        'Clear_vue_Navigation_Guards'   // 清除路由守卫
    ];

    const results = [];
    for (const scriptId of scriptsToEnable) {
        const result = await toggleScript({ scriptId, enabled: true, tabId, hostname });
        results.push({ scriptId, ...result });
    }
    
    return {
        success: true,
        enabledScripts: scriptsToEnable,
        results,
        message: '已启用路由访问所需脚本，请刷新页面后生效'
    };
}

// 扫描路由收集API
async function scanRouteForAPI({ route, waitTime = 3000, tabId, hostname }) {
    // V4.9.26（作用域收尾）：原签名不收作用域 → 导航落在**活动标签页**上；
    // 且下面按时间窗捞 networkRequests 时**不区分标签**，会把其它标签页这几秒的请求算进来
    const tab = await requireTab({ tabId, hostname });

    // 清空网络请求记录
    // H-逻辑3 修复：时间戳窗口替代下标窗口——networkRequests 是环形缓冲（上限 1000），
    // 缓冲满时下标窗口 slice(length) 恒为空，扫描结果静默作废
    const windowStart = Date.now();

    // 导航到路由（显式带上已解析的 tab.id，不用再让 navigateTo 自己解析一次）
    await navigateTo({ url: route, tabId: tab.id });

    // 等待页面加载和API请求
    await new Promise(resolve => setTimeout(resolve, waitTime));

    // 获取新增的网络请求（时间窗 + **标签页**双过滤）
    const newRequests = networkRequests.filter(r =>
        (r.timestamp || 0) >= windowStart && r.tabId === tab.id);

    // 过滤出API请求（通常是XHR/fetch，且URL包含api关键字或特定模式）
    const apiRequests = newRequests.filter(r => {
        const url = r.url.toLowerCase();
        return r.type === 'xmlhttprequest' || 
               r.type === 'fetch' ||
               url.includes('/api/') ||
               url.includes('/api.') ||
               url.includes('.json') ||
               (r.method === 'POST' && !url.endsWith('.js') && !url.endsWith('.css'));
    });
    
    return {
        route,
        totalRequests: newRequests.length,
        apiRequests: apiRequests.map(r => ({
            url: r.url,
            method: r.method,
            type: r.type,
            statusCode: r.statusCode
        })),
        apiCount: apiRequests.length
    };
}
