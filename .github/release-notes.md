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

### 🛠 2026-12-17 同版本重打包（下载包已更新）

> 版本号仍为 **v4.9.51**（不另发新版）；下方两个 zip 已原地替换为修复后的构建，下载地址不变。

- **导航后不再二次点击**：`click_element` 点击即导航且新页面也有同 selector 时，旧包会在新文档重放点击（双副作用）；现检测到导航变化即停止重放，并提示先核对页面状态。
- **geolocation 清理修复**：已有 debug 长驻会话时，多次 `emulate` 后 `reset` 不再残留页面级 shim；权限 prior 按 origin 正确回滚。
- **右键 / 中键拖拽**：`buttons` 位掩码按 left=1 / right=2 / middle=4 发送（旧包右键会变成 3、中键会变成 5）。
- **iframe 合成点击**：`click_element` 的 selector / ref 两条路径改用帧内事件构造器与文档（`instanceof MouseEvent`、`domMutations`、`strict` 恢复正常）。
- **real_drag 起点**：中心被遮挡时尊重候选点（altPoint），不再强行点中心落到遮罩上。
- 另含上一轮 7 项修复：`real_click(ref)` 的 `dialog_prompt_text` / `observe_timeout` 透传、`real_hover(ref)` smooth 滚动、`real_type` 键码、同 tab 并行点击、iframe padding 等。

### 🛠 2026-12-18 同版本补充修复（下载包已更新）

> 版本号仍为 **v4.9.51**（不另发新版）；下方两个 zip 已再次原地替换为修复后的构建，下载地址不变。

- **`execute_script` 超时**：修正 `withDebugger` 外层 20s 先于内层 25s 触发的问题——旧包会让 21s 脚本在 20s 被报错截断，且之后脚本继续执行；现在 25s 内层先到，21s 脚本可成功。Chrome 扩展 debugger 无权 `Runtime.terminateExecution`（-32000 untrusted），超时无法强杀 await 中的脚本；文案如实说明“脚本可能仍在继续、副作用未知、不要自动重试”，并建议长任务改用 `script_job`。
- **`doctor`**：新增 `node-version`（>=18）与 `native-host`（HKCU Edge/Chrome 2/2 注册 + manifest path 校验；PowerShell 读取避免中文路径乱码），`server.node` 回显。
- **`get_page_info`**：新增 `windowId` / `windowFocused`（与 `tab_manage` 同口径）。
- **文档**：README 工具徽章 100→104；`docs/codex安装教程.md` 更新为 4.9.51 / 104 个工具；trae / qoder 补上 Release 下载说明。
- **`install-native-launcher.bat`**：修 `--generate-only` 的 `: was unexpected at this time.`（exit 255）；新增 `--quiet`、`--uninstall` 与注册后回读校验。

### 🛠 2026-12-18 同版本补充修复（续：慢路径 + 鉴权姿态）

版本号仍为 **v4.9.51**；下载包已再次原地替换、下载地址不变。

- **内部 CDP 慢路径超时**：`adbExecuteScript` 慢路径的 25s 内层超时撞 20s 外层 → 改为内层 18s / 外层 20s（总预算不增、仍低于服务端默认 30s）；不再调用已被 Chrome 拒绝的 `Runtime.terminateExecution`，超时文案如实说明“脚本可能仍在继续、副作用未知、不要自动重试”。
- **`doctor` 鉴权姿态**：新增 `auth` 检查（warn，不阻断）——提示 `ADB_HTTP_TOKEN` / `ADB_WS_TOKEN` 是否启用；默认匿名时明确“仅本机回环 + Host/Origin 校验，本机其他进程可直连”。
- **`SECURITY.md`**：新增“本地信任模型与可选鉴权”一节，说明 HTTP Bearer Token / WS Token 的可选启用方式（默认保持匿名以兼容旧客户端）；README 注意事项同步提示。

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
