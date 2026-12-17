// ==UserScript==
// @name         Hook_fetch
// @namespace    https://github.com/0xsdeo/Hook_JS
// @version      2025-01-16
// @description  当通过fetch请求时会打印出传进的参数以及堆栈信息。
// @author       0xsdeo
// @match        http://*/*
// @icon         data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const SCRIPT_ID = 'hook_fetch';

    function clear_Antidebug(id) {
        localStorage.removeItem("Antidebug_breaker_" + id + "_flag");
        localStorage.removeItem("Antidebug_breaker_" + id + "_debugger");
        localStorage.removeItem("Antidebug_breaker_" + id + "_stack");
    }

    function initHook() {
        let flag = localStorage.getItem("Antidebug_breaker_" + SCRIPT_ID + "_flag");
        let is_debugger = localStorage.getItem("Antidebug_breaker_" + SCRIPT_ID + "_debugger");
        let is_stack = localStorage.getItem("Antidebug_breaker_" + SCRIPT_ID + "_stack");

        let temp_fetch = window.fetch;

        window.fetch = function () {
            // 审计 P1：原实现只 console.log(arguments[i])。当首个参数是 `new Request(...)` 时
            // （axios 的 fetch 适配层、很多 SDK 走这个形态），Request 没有自有可枚举属性，
            // 桥那边 JSON.stringify 得到 "{}" → 不含任何关键词 → **整条被丢弃**：
            // URL / method / body / headers 全瞎，且不是"没抓到"而是"抓到了被扔掉"。
            // 这里显式解包 Request，并异步补读 body（clone 避免消费原请求体）。
            const logFetch = (label, detail) => {
                try {
                    console.log("捕获到fetch请求：" + label + "\n", detail);
                    if (is_debugger === "1") { debugger; }
                    if (is_stack === "1") { console.log(new Error().stack); }
                } catch (e) { /* 日志失败不影响请求 */ }
            };
            try {
                const a0 = arguments[0];
                if (flag === "0") {
                    if (typeof Request !== 'undefined' && a0 instanceof Request) {
                        const info = {
                            url: a0.url,
                            method: a0.method,
                            credentials: a0.credentials,
                            headers: (() => { const h = {}; try { a0.headers.forEach((v, k) => { h[k] = v; }); } catch (e) { } return h; })(),
                            body: '(异步读取中——见紧随其后的 fetch body 输出)'
                        };
                        logFetch('[Request 对象]', info);
                        // clone().text() 不消费原体；二进制/流会抛，静默跳过
                        try {
                            a0.clone().text().then(t => {
                                if (!t) return;
                                logFetch('[Request body]', t.length > 4096 ? t.slice(0, 4096) + "\n...[ADB 截断: 原 " + t.length + " 字符]" : t);
                            }).catch(() => { });
                        } catch (e) { /* clone 不可用 */ }
                    } else {
                        for (let i = 0; i < arguments.length; i++) {
                            console.log(arguments[i]);
                        }
                        if (is_debugger === "1") { debugger; }
                        if (is_stack === "1") { console.log(new Error().stack); }
                    }
                }
            } catch (e) {
                // 诊断环节异常绝不影响真实请求
            }
            // 审计 P2：原实现 temp_fetch(...arguments) 丢 this 并展开 arguments——
            // 页面用 fetch.call(obj, ...) 时语义会变；apply 保留 this 与类数组
            return temp_fetch.apply(this, arguments);
        }

        window.fetch.__proto__ = temp_fetch.__proto__;
        clear_Antidebug(SCRIPT_ID);
    }

    function setupConfigListener() {
        window.addEventListener('message', function(event) {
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