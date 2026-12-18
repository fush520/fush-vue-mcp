### Fush Vue MCP v4.9.51

Vue 前端逆向 + Web 安全测试工具（Chrome 扩展 + MCP 服务端，104 个工具）。本版合并工作区 4.9.49–4.9.51c 的改动，重点补强交互层与操作面。

### ✨ 交互层大补全（V4.9.50）

- **a11y 快照增强**：clickable 补全（cursor:pointer / onclick / shadow 卡片也有 ref，含同源 iframe）、`diff` 增量、`query` 检索，长页面不必整份重读
- **动作后观察 `observe`**：点 / 输入 / 按键后一次返回文本变化、新请求、页面异常与 console error、URL 与 DOM 抖动，支持 `compact` / `full`
- **`observe_timeout`（300–5000ms）**：7 个 observe 工具可调，能捕捉 >900ms 的延迟导航 / 异步渲染
- **同源 iframe（≤3 层）**：点击 / 输入 / 下拉 / 悬停 / 滚动 / 等待自动跨帧并换算坐标；返回 `inFrame` / `framePath`，跨域明确提示
- **`select_option`**：原生 `<select>` + ARIA combobox/listbox（在 Element Plus 2.7.8 / Ant Design Vue 4.2.3 真实组件验证）；歧义 / 无匹配返回可选 `options`，不猜
- **会话与文件**：`export_storage_state` / `import_storage_state`（cookies + localStorage + sessionStorage）；`take_screenshot(file_path=...)` 落盘；`wait_for_selector` 支持 `visible | hidden | detached`
- **`real_key` 扩充**：支持单个字母 / 数字；`wait_for_selector` / `scroll_page` / `real_hover(ref)` 支持 iframe

### 🧰 工具面瘦身 + 新工具（V4.9.51）

- **`--caps=core,network,...` / `--slim`**（可选，默认全量兼容）：按分组裁剪工具面、压缩描述；实测全量降 18%、core 降 61%、core+slim 降 71%
- **`SKILL.md`**：给 AI 的渐进式使用指南（快照→ref→动作→observe 工作流、场景速查、证据口径、已知限制）
- **4 个新工具（100 → 104）**：`export_har`（HAR 1.2，>200KB 不内联）、`get_downloads`（下载记录 / 等待）、`script_job`（长任务后台续取，最近 20 个、200KB 截断）、`doctor`（服务 / 扩展 / 权限 / 工具面一次诊断）
- **安全护栏**：`real_click` / `click_element` 新增 `strict` fail-closed（隐藏 / 视口外 / 全遮挡拒绝点击）；`ADB_FILE_ROOT` 落盘白名单（realpath 校验，防止越界写文件）

### 🔧 操作面 P0/P1 修复（V4.9.51c）

- **shadow DOM**：open shadow 内元素可快照、定位、点击、输入、悬停；`selector` / `text=` 可穿透，修 `fill_input(ref)` 深 `activeElement` 与遮挡误报
- **可信组合键**：`real_key` 支持 `modifiers[]` 与 `"ctrl+a"` / `"ctrl+shift+tab"` / `"meta+k"`；修 Ctrl+A 误插字符；Ctrl+A / Backspace / Shift+字母 / Ctrl+Enter 真机通过
- **多选**：`select_option` 新增 `values[]` / `labels[]`（原生 multiple 替换选中集 + ARIA 多选逐项点击并回读）
- **弹窗**：`dialog_prompt_text` 可保留 / 清空 / 自定义 prompt 默认值，`handle_dialog` 复用缓存 defaultPrompt
- **文件上传**：`upload_file` 新增 `trigger_selector` / `trigger_ref`（可信点击 → 拦截文件选择器 → 注入文件并回读验证）；修 `files` 单字符串被逐字符拆开的旧 bug
- **`emulate` 修订**：时区被拒降级 `skipped` / `partial`，不再拖垮视口；geolocation 改用页面级 `page-shim`；`platform` / `mobile` 可单独传

### 🛡️ 稳定性与体验

- 独立审计 26 项 + 自评 8 项修复：`include_*` 开关失效、password 明文回显、observe 漏 iframe / 长行、`select_option` 假成功、父域 cookie 漏导漏清、HAR / 脚本超时等
- 不抢焦点：`real_drag` / `mouse_control` 不再无条件 `Page.bringToFront`（仅窗口最小化才前置）
- 大响应 / 长任务有上限：HAR 200KB 不内联、`script_job` 结果 200KB 截断、observe 长行保护

### ⚠️ 说明与已知边界

- **新增 `downloads` 权限**（用于下载记录；升级会提示「管理下载」），无其它新增权限
- 时区覆盖受浏览器协议限制（返回 `skipped`）；地理定位为页面级 `page-shim`（可被页面检测，不代表真实定位权限）
- ARIA 多选目前仅在自建页验证；closed shadow、纯 JS 构造文件的上传、跨域 iframe 读取未支持；`press_key` 为兼容保留的合成按键（新代码请用 `real_key`）

### 🛠 2026-12-18 同版本修复（下载包已更新）

> 仍为 **v4.9.51**；下载包已原地替换，下载地址不变。

- **超时**：`execute_script` 25s 内层 / 29s 外层 / 服务端 60s（修 20s 外层抢先截断 21s 脚本）；`adbExecuteScript` 慢路径 18s 内层 / 20s 外层（原 25s 撞 20s）；不再调用被 Chrome 拒绝的 `Runtime.terminateExecution`，超时如实说明“脚本可能仍在继续、不要自动重试”，长任务用 `script_job`。
- **点击 / 拖拽**：导航后不再二次点击；右键/中键 `buttons` 位掩码正确；iframe 合成点击与 `real_drag` 遮挡候选点、`real_click(ref)` 透传、`real_hover(ref)` smooth 滚动、`real_type` 键码、同 tab 并行点击等修复。
- **emulate**：`geolocation reset` 不再残留 page-shim，权限按 origin 回滚。
- **doctor / get_page_info**：doctor 新增 `node-version`、`native-host`（2/2 + manifest path，PowerShell 避免中文路径乱码）、`auth` 鉴权姿态（默认匿名 warn，可选 `ADB_HTTP_TOKEN` / `ADB_WS_TOKEN`）；`get_page_info` 新增 `windowId` / `windowFocused`。
- **安装与文档**：修 `install-native-launcher.bat --generate-only` 的 `: was unexpected at this time.`，新增 `--quiet` / `--uninstall` / 回读；README 徽章 104、教程与 Release 下载说明、`SECURITY.md` 可选鉴权。

- **等待更省心（V4.9.51d）**：`wait_for_response` 默认回看 3 秒（`lookback_ms`），命中未完成可 `wait_completed:true` 等它完成；`click_element`/`fill_input`/`select_option` 新增 `wait`（默认 1.5 秒）等晚出现的元素；`wait_for_selector` 超时上限 15000ms。
- **就绪信号**：`new_tab` 可传 `wait` 等加载完成；`refresh_page` 默认等加载完成；`get_page_info` 新增 `status`（loading/complete），pending 标签也能读最小就绪信息。
- **更顺手的回执**：`real_click`/`click_element`/`real_drag`/`mouse_control` 支持 `modifiers`（Ctrl+click 开新标签等）；动作打开新标签会回 `actionVerify.newTabs` / `newTabWarning`。
- **`auto_fill_form` 标 legacy**：请用 `fill_input`/`select_option`；旧入口改用 native setter + 逐项回读，未命中/回读不一致如实失败，密码不回显。

### 下载

文件 | 用途
--- | ---
fush-extension-v4.9.51.zip | 扩展本体（解压后「加载已解压的扩展程序」）
fush-source-v4.9.51.zip | 完整公开源码（含 MCP 服务端，需 npm install 构建）

### 安装（三步）

- 解压 fush-extension-v4.9.51.zip
- 打开 edge://extensions（Chrome 是 chrome://extensions）→ 开发者模式 → 加载已解压的扩展程序
- 需要 AI 集成时：解压源码包 → cd mcp-server && npm install → 在 MCP 客户端里配 http://127.0.0.1:18080/mcp

详见 README / SKILL.md。

### 校验

- 扩展 ID（manifest.key 固定）：gehffcnnfpebmbemfnkoflchkobghjeh
- 版本：4.9.51
- 工具数：104

⚠️ 仅限已授权的安全测试使用。
