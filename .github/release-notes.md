# Fush Vue MCP v4.9.51

> 发布日期：2026-12-17 ｜ 工具数：104 ｜ 适用：Chrome / Edge ≥ 116

> 本版合并了工作区 4.9.49–4.9.51c 的全部改动：工具数 **100 → 104**，重点补强交互层与操作面。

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

## 📦 下载与安装

| 资产 | 说明 |
|---|---|
| `fush-extension-v4.9.51.zip` | 浏览器扩展（Chrome / Edge「加载已解压的扩展程序」；**不含** MCP 服务端） |
| `fush-source-v4.9.51.zip` | 完整公开源码（含 `mcp-server/`，解压后 `cd mcp-server && npm install` 自动构建） |

### ① 安装扩展

1. 下载 `fush-extension-v4.9.51.zip` 并解压
2. 打开 `edge://extensions`（Chrome 是 `chrome://extensions`）→ 开启「开发者模式」
3. 点「加载已解压的扩展程序」→ 选择解压出来的目录（含 `manifest.json` 的那一层）
4. 扩展 ID 由 `manifest.key` 固定：`gehffcnnfpebmbemfnkoflchkobghjeh`（可据此确认加载的是本项目）

### ② 配置 MCP（可选，但推荐）

1. 下载 `fush-source-v4.9.51.zip` 并解压
2. `cd <解压目录>/mcp-server && npm install`（会自动构建）
3. 按 README / SKILL.md 配置 MCP 客户端（HTTP 模式默认 `http://127.0.0.1:18080/mcp`）

> 升级提示：新增 `downloads` 权限（用于下载记录），无其它新增权限；更新插件请先移除旧版本再加载新版。
