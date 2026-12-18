# 更新日志（对外精简版）

> 本文件**面向使用者**，只列主要更新。
> 多个小版本的主要成果会合并进一个条目——你不需要知道我们打了多少个补丁。
> 完整开发记录（含逐版本修复细节）见私有仓库的 `CHANGELOG.md`。

---

## v4.9.51（2026-12-17）

> 本版合并了工作区 4.9.49–4.9.51c 的全部改动：工具数 **100 → 104**，重点补强交互层与操作面。

### 🛠 2026-12-18 同版本修复（下载包已更新）

> 仍为 **v4.9.51**；下载包已原地替换，下载地址不变。

- **超时**：`execute_script` 25s 内层 / 29s 外层 / 服务端 60s（修 20s 外层抢先截断 21s 脚本）；`adbExecuteScript` 慢路径 18s 内层 / 20s 外层（原 25s 撞 20s）；不再调用被 Chrome 拒绝的 `Runtime.terminateExecution`，超时如实说明“脚本可能仍在继续、不要自动重试”，长任务用 `script_job`。
- **点击 / 拖拽**：导航后不再二次点击；右键/中键 `buttons` 位掩码正确；iframe 合成点击与 `real_drag` 遮挡候选点、`real_click(ref)` 透传、`real_hover(ref)` smooth 滚动、`real_type` 键码、同 tab 并行点击等修复。
- **emulate**：`geolocation reset` 不再残留 page-shim，权限按 origin 回滚。
- **doctor / get_page_info**：doctor 新增 `node-version`、`native-host`（2/2 + manifest path，PowerShell 避免中文路径乱码）、`auth` 鉴权姿态（默认匿名 warn，可选 `ADB_HTTP_TOKEN` / `ADB_WS_TOKEN`）；`get_page_info` 新增 `windowId` / `windowFocused`。
- **安装与文档**：修 `install-native-launcher.bat --generate-only` 的 `: was unexpected at this time.`，新增 `--quiet` / `--uninstall` / 回读；README 徽章 104、教程与 Release 下载说明、`SECURITY.md` 可选鉴权。

### 🛠 2026-12-18 同版本修复 · 浏览器操作实用性（下载包已更新）

> 仍为 **v4.9.51**；下载包已原地替换，下载地址不变。

- **等待**：`wait_for_response` 默认回看 3 秒（`lookback_ms`）；未完成可 `wait_completed:true` 等它完成；`next` 给出正确复调参数。`click_element`/`fill_input`/`select_option` 新增 `wait`（默认 2 秒）等晚出现的元素；`wait_for_selector` timeout 上限 15000ms。
- **就绪信号**：`new_tab` 可传 `wait` 等加载完成；`refresh_page` 默认等加载完成；`get_page_info` 新增 `status`（loading/complete），pending 标签也能读最小就绪信息。
- **动作回执**：`real_click`/`click_element`/`real_drag`/`mouse_control` 支持 `modifiers`（Ctrl+click 开新标签等）；动作打开新标签会回 `actionVerify.newTabs` / `newTabWarning`。
- **`auto_fill_form` 标 legacy**：请用 `fill_input`/`select_option`；旧入口已改用 native setter + 逐项回读，未命中/回读不一致如实失败，密码不回显。
### 🧭 交互层大补全

- **快照**：a11y 快照补全 clickable（cursor:pointer / onclick / shadow 卡片也能拿到 ref），新增 `diff` 增量与 `query` 检索
- **动作后观察 `observe`**：一次动作直接带回文本变化、新请求、页面异常/console error、URL 与 DOM 抖动；支持 `observe_timeout`（最长 5s）捕捉延迟渲染；聚焦点击也计入观察窗
- **同源 iframe**：点击 / 输入 / 下拉 / 悬停 / 滚动 / 等待支持 ≤3 层同源 iframe，坐标自动换算
- **下拉**：`select_option` 新增，支持原生 `<select>` 与 **ARIA 下拉**（已在 Element Plus / Ant Design Vue 真实组件验证）；**多选**（`values[]`/`labels[]`）支持原生 multiple 与 ARIA 多选
- **弹窗**：`on_dialog` 支持 `dialog_prompt_text`，prompt 默认值不再丢失；`handle_dialog` 可复用默认值
- **键盘**：`real_key` 支持可信组合键（`modifiers` / `"ctrl+a"` / `"ctrl+shift+tab"` / `"meta+k"`），Ctrl+A 全选、Ctrl+Z、Ctrl+Enter 等浏览器默认行为生效
- **shadow DOM**：open shadow 内元素可快照、可定位、可点击/输入/悬停（selector 与 `text=` 都可穿透）
- **文件上传**：自定义上传按钮也能用——`trigger_selector`/`trigger_ref` 拦截文件选择器并注入文件

### 🧰 工具面与效率

- 新增 **`--caps` / `--slim`**：按分组只暴露需要的工具、压缩 schema 描述（`core+slim` 体积约 -71%），配套 **`SKILL.md`** 渐进式使用指南
- 新增 **`export_har`**（HAR 1.2，大响应自动提示落盘）、**`get_downloads`**（下载记录）、**`script_job`**（长任务后台执行/续取/取消）、**`doctor`**（一键诊断）
- `take_screenshot(file_path=...)` 落盘、`export_storage_state` / `import_storage_state` 会话迁移、`wait_for_selector` 支持等待隐藏/移除
- `real_click` / `click_element` 新增 **`strict`** fail-closed 模式（遮挡/隐藏时拒绝点击，避免点错）；新增 `ADB_FILE_ROOT` 文件落盘白名单

### 🛠️ 修复与稳健性

- 修掉独立审计发现的 26 项边界缺陷 + 自评 8 项（坏输入/假成功/超时/截图/状态导入/长任务上限等）
- **操作面 P0/P1**：修复 shadow 输入与遮挡误报、Ctrl+A 误插字符、prompt 默认值丢失、`upload_file` 单文件路径 bug 等；`emulate` 的时区/地理/平台参数语义更诚实（不再整体失败或静默失效）

### ⚠️ 说明与已知边界

- **权限**：新增 `downloads` 权限（用于下载记录；升级时浏览器会提示"管理下载"）；无其它新增权限
- **环境模拟**：时区覆盖受浏览器协议限制（会如实返回 `skipped`）；地理定位为**页面级模拟**（`page-shim`，可被页面检测，不代表真实定位权限）
- ARIA 多选目前仅在自建页验证；closed shadow、纯 JS 构造文件的上传、跨域 iframe 读取仍未支持；`press_key` 为兼容保留的合成按键（新代码请用 `real_key`）

---

## v4.9.48（2026-12-10）

### 🔒 全仓审计修复（8 个 P0 + 一批高危 P1）

用 7 路并行审计重审整个项目，修掉全部 P0：

- **安全**：网页内容无法再借 `localStorage` 积压队列向扩展下达特权命令（写请求头 / 清 hook / 伪造捕获数据）；请求拦截的防白屏闸不再被 `**`、`?*` 等等价写法绕过
- **输出诚实**：相对 URL 不再导出 `Host: localhost` 的假包；二进制/multipart body 不再被当文本写 `Content-Length`；sourcemap 还原不再对空 `sources` 报"还原成功"
- **落盘安全**：sourcemap 还原修复了 chunk 名导致的目录逃逸（`...js` → `..` 曾可覆盖项目文件）
- **作用域**：`clear_intercept_rules` 传 `tab_id` 现在真的只清该标签，不再误清其他标签的规则与调试会话
- **可用性**：「清除跳转」不再永不执行（Get_Vue_0/1 共用执行锁）；`Hook_cookie` 二次注入不再抛 TypeError；`Hook_CryptoJS` 在封 console 的站点上不再把页面加密搞崩；console 桥不再丢弃超大日志；捕获的密钥不再暴露为可枚举全局对象

完整清单（含每处改动的"为什么"与仍未修的登记项）见仓库内 `CHANGELOG.md`。

---

## v4.9.47（2026-12-09）

### 🆕 sourcemap 源码还原 + 前端路由编码分裂扫描（新增 2 工具，94 → 96）

- **`restore_sourcemap`** —— 把可访问的 sourcemap **还原成可读源码树**（不再只是"探测泄露"）：
  压缩产物里已经丢失的注释、原始变量名、**被注释掉的调试接口**、隐藏/未注册路由定义，在还原出的
  `.vue` / `.ts` 里全都在，AI 可以直接读原始源码找漏洞。
  - 无 `sourcesContent` 时**如实降级**为只列文件清单，不假装还原成功
  - `sources` 路径经 sanitize + 二次校验，目标站无法借 `../../` 做目录穿越；落盘目录限定在项目内
- **`scan_cspt`** —— Vue Router v4 的**编码分裂**静态扫描：
  `route.params` / `route.query` 被 `decodeURIComponent` 解码（`..%2F..%2F` 变成真实 `../`），
  而 `route.path` 保持编码。参数拼进 fetch URL 再经 `v-html` 渲染 = 客户端路径穿越 → XSS；
  拼进 `router.push` / `location.href` = 开放重定向；`pathMatch` catch-all = 路径穿越。
  - 建议工作流：`restore_sourcemap` → `scan_cspt(source_dir=还原目录)` → 按返回的 `verify` 做动态验证
  - 只出静态靶点，**不是漏洞结论**——改参数后抓实际请求 URL 才算实锤

### 🔧 修正

- README 排障条目「V4.9.48 起已自动降级」→ 修正为 **V4.9.46**（该功能实际在 4.9.46 进入）
- 工具总数 94 → 96：文档、徽章、测试断言全位同步

---

## v4.9.46（2026-11-18）

### 🆕 请求拦截改包（新功能）

新增 3 个工具，基于 CDP Fetch 域按 URL 匹配拦截请求：

- **`set_intercept_rule`** —— 三种动作：
  - `continue`：**改请求头 / 请求体**后放行（改参试越权、换鉴权头）
  - `fulfill`：**直接返回 mock 响应**（不发服务器，验证前端逻辑）
  - `fail`：**阻断指定请求**（观察前端容错）
- **`list_intercept_rules`** / **`clear_intercept_rules`** —— 列出 / 清除规则
- 支持按 HTTP 方法、资源类型（XHR / Fetch）精确匹配；`once` 可只生效一次

### ✨ 主要增强

- **请求体全程采集**：`get_network_requests` 的请求体改由 webRequest 采集——
  页面加载前 / 登录跳转前发生的 POST 体也能拿到（此前依赖页面 hook，注入前的请求 body 为空）
- **作用域安全**：写操作回包统一带 `actualTabId` / `actualUrl`，未指定 `tab_id` 时显式提示；
  `get_network_requests` 默认只返回**活动标签**的记录（跨标签需 `all_tabs=true`）
- **可诊断性**：`get_page_info` 的 `webRequestDiag` 改为 `debug=true` 按需返回；
  storage 读取失败会区分「页面读不到」与「本来没有数据」

### 🔧 稳定性

- CDP 链路加硬超时（attach 10s / 命令 20s）：后台标签被节流时给出明确原因与解法，不再"无响应"挂到客户端超时
- 点击失败可自动回退 DOM 合成点击（仅在连接阶段失败时；超时不回退，避免重复点击）
- MCP 服务端重启后客户端**无需重连**：会话失效自动降级为无状态处理（实测额外开销约 19ms/次）

### 📝 文档

- README 补充服务端重启行为说明与排障条目

---
## v4.9.45（2026-11-02）

### 抓包增强
- `get_network_requests(include_body=true)` 的**请求体**改由 webRequest 全程采集：
  页面加载前 / 登录跳转前发生的 POST 体也能拿到（此前依赖页面 hook 注入，注入前的 body 为空）
- 出参新增 `bodySource`：`webRequest`（仅请求体）/ `webRequest+page-hook`（请求体 + 响应体）

---
## v4.9.44（2026-10-27）

### 界面
- 全新 UI：**顶部横向导航**（原左侧栏）、**青色主题**（原紫色）、紧凑卡片、底部状态栏
- 导航调整：**MCP 提到第一位**并设为默认；`AntiDebug` → `Debug`
- MCP 面板说明纠错：明确区分「连接端口（WS 桥，默认 9527）」与「HTTP 端点（默认 18080）」——**两者不是同一个端口**；配置示例补 **HTTP 模式**（推荐）

### 工具面
- 工具数量 107 → **91**：删除 20 个冗余/包装类工具，新增 4 个浏览器能力
  （`tab_manage` / `upload_file` / `emulate` / `console_log`）
- 新增**鼠标级拖拽**：`real_drag` / `mouse_control`（滑块验证码、拖拽排序）

### 品牌
- 项目更名 **Fush Vue MCP** + 新图标
- MCP 服务自报身份、npm 包名、仓库名统一为 `fush-vue-mcp`

### 质量
- **21 套回归测试** + 变异自证（证明测试不是"空护栏"）
- **CI（GitHub Actions）**：版本一致性 → 语法检查 → 类型检查 → 构建 → 回归

---

## v4.9.x 系列（2026-09 ~ 2026-10）

> 这一阶段以**实战驱动加固**为主，成果合并如下。

### Vue 逆向能力
- 路由获取 / 路由守卫清除 / **动态路由攻击面发现**
- Store 全量 dump（Pinia / Vuex）、**权限矩阵**、深链绕过探测
- Nuxt payload 探测（CVE-2026-71316 类）

### MCP 工具面
- 91 个工具：浏览器操作 / 抓包 / 反调试 / Hook / Vue 分析 / 越权扫描 / 加密参数分析
- **多标签作用域**：`tab_id` / `hostname` 三级解析（显式 → 域名匹配 → 活动页）
- **多客户端共享**：HTTP 模式下一个服务实例可服务多个 AI 会话

### 诚实性与稳定性
- 统一**三态判定**（`BYPASSED` / `ENFORCED` / `UNCLEAR`）——不再把"没测成"报成"没问题"
- 系统性清理**静默降级**：参数在链上丢失、作用域悄悄回退到活动标签、假成功
- **类型契约**：参数在链路上丢失会在编译期报错，而不是运行时静默降级

---

## v4.0 ~ v4.8（2026-08 ~ 2026-09）

### 反调试
- 绕过无限 Debugger、Hook `eval` / `Function`、时间差检测、窗口尺寸检测、`console` 重写、`close` / `history` 劫持
- 反反调试（AntiAnti-Hook）、页面跳转定位

### Hook
- XHR / Fetch / WebSocket / CryptoJS / JSEncrypt / WebCrypto
- localStorage / sessionStorage / Cookie / JSON / Promise / Performance
- 加密参数捕获（请求/响应自动对照）

### 请求头改包
- ModHeader 式能力：新增 / 修改 / 删除 / 分组 / 导入导出 / 作用域控制

### MCP 集成
- 把浏览器的「看」与「发请求」交给 AI：页面信息、DOM/Storage、网络请求、Cookie、脚本注入
- 从"手动点插件"升级为"AI 直接操作浏览器"

---

> 更早版本与完整技术细节不在此列出。
