// ==UserScript==
// @name         Hook_xhr
// @namespace    https://github.com/0xsdeo/Hook_JS
// @version      2024-11-30
// @description  set RequestHeader -> log stack and RequestHeader info && send Request -> log stack and request info
// @attention    当打印的request内容为[object Blob]时，则表示请求内容为二进制流。
// @author       0xsdeo
// @match        http://*/*
// @icon         data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const SCRIPT_ID = 'hook_xhr_open';

    function clear_Antidebug(id) {
        localStorage.removeItem("Antidebug_breaker_" + id + "_flag");
        localStorage.removeItem("Antidebug_breaker_" + id + "_param");
        localStorage.removeItem("Antidebug_breaker_" + id + "_debugger");
        localStorage.removeItem("Antidebug_breaker_" + id + "_stack");
    }

    function initHook() {
        let flag = localStorage.getItem("Antidebug_breaker_" + SCRIPT_ID + "_flag");
        let param = JSON.parse(localStorage.getItem("Antidebug_breaker_" + SCRIPT_ID + "_param"));
        let is_debugger = localStorage.getItem("Antidebug_breaker_" + SCRIPT_ID + "_debugger");
        let is_stack = localStorage.getItem("Antidebug_breaker_" + SCRIPT_ID + "_stack");

        let hook_open = XMLHttpRequest.prototype.open;

        // 审计 P1：原脚本**只 hook 了 open**，POST 的 body —— 渗透最关心的参数 —— 完全没抓到，
        // 而文件头 @description 却写着 "send Request -> log stack and request info"（承诺与实现不符）。
        // 这里补上 send；请求体按类型分类，二进制只报类型与大小（不塞乱码）。
        let hook_send = XMLHttpRequest.prototype.send;

        const hasParamFilter = () => Array.isArray(param) && param.length > 0;
        const matches = (s) => hasParamFilter() && param.some(item => String(s).includes(item));

        XMLHttpRequest.prototype.send = function () {
            try {
                const body = arguments[0];
                let desc;
                let kind = 'text';
                if (body == null) { kind = 'empty'; desc = '(无 body)'; }
                else if (typeof body === 'string') {
                    desc = body.length > 4096 ? body.slice(0, 4096) + `\n...[ADB 截断: 原 ${body.length} 字符]` : body;
                } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
                    kind = 'form-data';
                    const kv = [];
                    try {
                        for (const [k, v] of body.entries()) {
                            kv.push(k + '=' + (typeof v === 'string' ? v : `[File/Blob ${v && v.size}B]`));
                        }
                    } catch (e) { /* entries 不可用则只报类型 */ }
                    desc = kv.length ? kv.join('&') : '[FormData]';
                } else if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
                    kind = 'urlencoded';
                    desc = body.toString();
                } else if (typeof Blob !== 'undefined' && body instanceof Blob) {
                    kind = 'blob';
                    desc = `[Blob ${body.size}B ${body.type || ''}]`;
                } else if (body instanceof ArrayBuffer) {
                    kind = 'arraybuffer';
                    desc = `[ArrayBuffer ${body.byteLength}B]`;
                } else {
                    kind = typeof body;
                    desc = String(body);
                }

                if (flag === "0") {
                    console.log("xhr send body (%s):\n%s", kind, desc);
                    if (is_debugger === "1") {
                        debugger;
                    }
                    if (is_stack === "1") {
                        console.log(new Error().stack);
                    }
                } else if (matches(desc)) {
                    console.log("捕获到 xhr send body (%s):\n%s", kind, desc);
                    if (is_debugger === "1") {
                        debugger;
                    }
                    if (is_stack === "1") {
                        console.log(new Error().stack);
                    }
                }
            } catch (e) {
                // 日志环节的任何异常都绝不影响真实请求发出
            }
            return hook_send.apply(this, arguments);
        };

        XMLHttpRequest.prototype.open = function () {
            if (flag === "0") {
                console.log("初始化xhr请求：method ---> %s, url ---> %s", arguments[0], arguments[1]);
                if (is_debugger === "1") {
                    debugger;
                }
                if (is_stack === "1") {
                    console.log(new Error().stack);
                }
            } else {
                // 审计补强：原实现直接 param.some(...)——param 为 null（未配置/JSON 解析失败）
                // 时抛 TypeError，中断页面真实的 xhr.open
                if (arguments[1] && matches(arguments[1])) {
                    console.log("捕获到初始化xhr请求设置 url ---> %s method ---> %s", arguments[1], arguments[0]);
                    if (is_debugger === "1") {
                        debugger;
                    }
                    if (is_stack === "1") {
                        console.log(new Error().stack);
                    }
                }
            }
            return hook_open.call(this, ...arguments);
        }
        clear_Antidebug(SCRIPT_ID);
    }

    function setupConfigListener() {
        window.addEventListener('message', function (event) {
            // 只接受来自扩展的消息
            if (event.source !== window ||
                !event.data ||
                event.data.source !== 'antidebug-extension' ||
                event.data.type !== 'HOOK_CONFIG_READY') {
                return;
            }

            // 检查是否包含当前脚本ID
            const scriptIds = event.data.scriptIds || [];
            if (scriptIds.includes(SCRIPT_ID)) {
                // 配置已就绪，初始化Hook
                initHook();
            }
        });
    }

    // 立即设置监听器
    setupConfigListener();
})();