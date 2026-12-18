---
name: fush-vue-mcp
description: 用 Fush Vue MCP 在真实 Edge 浏览器里做 Web 安全测试 / Vue 前端逆向：工具面裁剪（--caps/--slim）、快照→ref→动作→observe 工作流、同源 iframe 与 open shadow DOM 一致化、ARIA 下拉/多选、可信键盘组合键、弹窗与文件选择器、strict 点击、HAR/下载/会话取证、长任务 job 与 doctor 诊断。
---

# Fush Vue MCP 使用指南（AI Skill）

> 这份 `SKILL.md` 解决两个问题：**① 工具太多时怎么按需暴露（省 token）**；**② 拿到工具后按什么顺序用、哪些字段该信/不该信**。
> 完整工具清单以服务端 `tools/list` 为准（V4.9.51c：104 个）；调研与审计依据见 `docs/research-browser-mcp-2026-12.md`。

## 1. 什么时候用本 Skill

- 在**真实 Edge（带登录态）**里测 Web 应用：点击/填表/上传/拖拽、抓包、读 Vue 路由、扫未授权、分析加密与反调试。
- 想减少 MCP 固定开销：本服务支持 `--caps` / `--slim`（**可选**，默认全量、兼容旧客户端）。
- 需要留证据：截图落盘、HAR 导出、下载记录、storage state、长任务脚本结果。

## 2. 工具面：按需暴露（可选，默认全量）

服务端启动方式不变；用环境变量或 CLI 参数裁剪 `tools/list`：

| 方式 | 示例 | 效果 |
|---|---|---|
| 分组裁剪 | `ADB_CAPS=core,network` 或 `--caps=core,network` | 只暴露所选分组的并集（其余工具不可调用） |
| 描述压缩 | `ADB_SLIM=1` 或 `--slim` | 工具数量不变；工具 description 压到首句（≤110 字符）+ 过长参数 describe 压到 ≤56 字符（校验语义不变）；实测全量 85,385→69,673 字符（-18%），`core+slim` 24,972 字符（-71%） |
| 两者叠加 | `ADB_CAPS=core ADB_SLIM=1` | 最省 token 的常用组合 |
| 全量（默认） | 不设置 | 104 个工具全量暴露 |

分组表在 `mcp-server/tool-caps-data.json`（新增工具必须补入至少一个分组，测试会校验并集覆盖）：

- `core`（33）：导航/快照/点击/输入/下拉/等待/主网络/存储状态/`script_job` 等日常主力
- `network`（21）：网络请求/详情/Burp/HAR/下载/console/请求头组/拦截规则
- `interaction` / `snapshot` / `storage` / `analysis` / `vue` / `scan` / `scripts` / `debug` / `admin`
- `all` 或 `*` = 全量；未知分组告警并忽略

选型建议：
- 只做页面操作 + 抓包：`--caps=core,network`
- 做 Vue 路由 / 未授权扫描：`--caps=core,network,scan,vue`
- 做加密 / 反调试：`--caps=core,analysis,scripts`（需要时再补 `debug`）
- 不确定或要完整能力：不裁剪（默认）；或一开始 `--caps=core`，按需重启服务加分组
- `doctor` 会回显当前 `caps` / `slim` / 工具数 / 压缩条数（`slimmed`+`paramsSlimmed`），先调用确认生效

## 3. 首选工作流：快照 → ref → 动作 → observe

1. **确认目标**：`get_page_info`（看 URL/title/活动页；多标签时显式传 `tab_id` 或 `hostname`）。
2. **拿 ref**：`take_a11y_snapshot`（默认带 clickable 段：cursor:pointer/onclick 的 div 卡片也有 uid；同源 iframe 行尾 `frame="#fr"`）。
   - 大页面用 `filter` / `query`（文本或 `/正则/i`）缩小范围；`diff:true` 看变化。
   - ref 失效（页面重渲染/导航后）就重新快照——**不要拿旧 ref 反复点**。
3. **动作**：优先 `real_click(ref=...)` / `real_type(ref=...)` / `fill_input(ref=...)` / `select_option(ref=...)` / `real_hover(ref=...)`。
   - 选择器有歧义时看返回 `matchedCount` + `warning`，必要时用 `index` 或改 ref。
   - 合成点击（`click_element`）能穿透遮挡；真实点击（`real_click`）是 isTrusted；反作弊页面优先 real_*。
   - 需要"宁可不动也不能点错"时：`strict:true`（遮挡/隐藏/视口外 → 拒绝派发，isError + `strictBlocked`）。
   - **open shadow DOM（V4.9.51c）**：snapshot 可见 shadow 内节点的 ref；`real_click/click_element/real_type/real_key/fill_input/real_hover` 的 ref 路径可用；selector/text= 已深度穿透 open shadow（`real_click`/`click_element`/`real_hover`/`real_type`/`real_key`/`fill_input`/`wait_for_selector`/`scroll_page` 可直接 `#sbtn`、`text=影子按钮` 命中；`select_option` 的 selector 未做 shadow 深度查询，shadow 内下拉请用 ref）；`wait_for_selector` 命中 shadow 时返回 `inShadow:true`。closed shadow root 仍不可见。
   - **快捷键/组合键（V4.9.51c）**：`real_key(key="a", modifiers:["Control"])` 或 `real_key(key="ctrl+a")` / `"ctrl+shift+tab"` / `"meta+k"`——CDP 可信 modifiers，Ctrl+A 全选、Ctrl+C/V/X、Ctrl+Z、Ctrl+Enter 等浏览器默认行为生效。`press_key` 是 legacy 合成事件（isTrusted=false，仅触发页面 JS 监听器，不执行全选/复制等默认行为）。
- **指针动作修饰键（V4.9.51d）**：`real_click` / `click_element` / `real_drag` / `mouse_control` 支持 `modifiers:["Control"|"Shift"|"Alt"|"Meta"|"Command"]`——Ctrl+click 开新标签、Shift+click 选区、Shift/Ctrl+drag 等；`real_*` 走 CDP modifiers（isTrusted），`click_element` 是合成事件（仅让 ctrlKey/shiftKey/metaKey/altKey 生效，不触发浏览器默认行为）。
4. **观察**：动作工具传 `observe:"compact"`（或 `full`）→ 返回 `observed`：
   - `textDelta`（可见文本增删）、`requests`（新请求摘要）、`pageErrors` / `consoleErrors`（含同源 iframe，带 `frame` 路径）、URL/title、`settled`/`domMutations`。
   - 持续变更时 `settled:false` 且 `waitedMs≈900`——**不要假称页面已稳定**。
   - 聚焦点击也计入观察窗：`real_type` / `real_key` / `fill_input(ref)` 的聚焦点击触发的变化/请求会出现在 `observed` 里。
   - **延迟动作**：默认窗 900ms；要捕捉 >900ms 的延迟导航/异步渲染，传 **`observe_timeout`（300–5000ms）**（7 个 observe 工具均支持；显式长窗会等满该时长，返回 `observeWindowMs`/`waitedMs`，`settled` 按"距上次 DOM 变更≥200ms"判定）。
   - 导航类验证看 `actionVerify.navigated` / `navigatedToUrl` / `sameDocumentNav`；SPA 路由也能识别。
   - **新标签回执（V4.9.51d）**：动作打开新标签（`target=_blank` / `window.open` / Ctrl+click）→ `actionVerify.newTabs`（`tabId/url/title/windowId/active`）+ `newTabWarning`；下一步不传 `tab_id` 可能落到新标签，显式指定或先 `tab_manage(list)`。
5. **失败时**：读 `error` / `note` / `warning` / `actionVerify` / `clickHint`，不要盲目重试有副作用的动作（超时提示会说明 `mayHaveExecuted`）。

## 4. 常用场景速查

### 4.1 同源 iframe
- `real_click` / `click_element` / `real_type` / `fill_input` / `select_option` / `real_hover(ref)` / `scroll_page(selector)` / `wait_for_selector` 均自动跨同源 iframe（≤3 层）；回包含 `inFrame` + `framePath`（如 `#fr`）。
- 跨域 iframe 读不到 → 会明确警告（`frameWarning` / `crossOrigin`），不要当成功。
- `wait_for_selector`：`state: visible|hidden|detached`；`text=` 模式也覆盖同源 iframe（`textGone` 表示文本消失）。 V4.9.51d：`timeout` 最大 **15000ms**（超出被 schema 拒绝；更长请循环调用 / 用 wait_for_response / observe）。

### 4.2 下拉选择
- 原生 `<select>`：`select_option(selector/ref, value|label)`——精确 → 忽略大小写精确 → label 包含唯一；触发 `input`/`change` 兼容 Vue v-model。
- **ARIA combobox/listbox**（已在 **Element Plus 2.7.8 / Ant Design Vue 4.2.3** 真组件验证）：`select_option` 自动展开 → 匹配选项 → 点击 → 回读校验；返回 `mode:"aria-combobox"`、`verified`、`selected`、`matchedBy`。
  - **选择器可直接指向组件外壳**（`.el-select` / `.ant-select`）或内部 input；会自动找内部 combobox、`aria-controls` 作用域（AntD 隐藏 `role=option` 无障碍节点 + 可见 `.ant-select-item-option` 类名项）、并回读外壳文本，所以真实组件不会误判 `verified:false`。
  - **真实框架优先用 `label`**：Element Plus/AntD 的 option value 只在组件状态里、DOM 无 `data-value` → 传 `value` 会明确报"未匹配"并返回 options（不猜测）；自定义组件若带 `data-value`/`value`/`data-key` 等属性才用 `value`。
  - 歧义/无匹配/禁用会带回 `options` 并自动收起（Escape + 点击触发层，等收起动画）；`verified:false` 时按 `warning` 复核页面（或改 `click_element(text=选项)` 两步点）。
  - 都不是（普通 div/按钮）→ 明确报错并提示改用 `click_element`。虚拟滚动/仅 `aria-activedescendant` 的组件仍未专门适配，失败时按 `cannotOpen`/`verified:false` 如实回报。
- **多选（V4.9.51c）**：传 `values:["a","c"]` 或 `labels:["B选项","D选项"]`（与 `value`/`label` 互斥，混用会报错）。
  - 原生 `<select multiple>`：按列表**替换**选中集（一次 `input`/`change`，`mode:"native-select-multiple"`，返回 `values[]`/`selectedAfter`）；非 multiple 传多值会明确报"不是 multiple"。
  - ARIA 多选组件：逐项打开/匹配/点击/回读（`aria-selected`/selected class/外壳文本），**追加式**（不清空原选中；要清空可先点掉已选项或重置组件）；返回 `mode:"aria-combobox-multiple"`、`selected[]`、`results[]`（每项 `marked`）、`verified`；下拉结束会尝试收起。实测自建 ARIA 多选页通过；Element Plus/AntD 多选未真机验证，失败按 `error`/`verified:false` 如实回报。

### 4.3 登录态 / A-B 对比
- `export_storage_state` → 落盘（含 cookies + localStorage + sessionStorage，含父域 cookie）；`import_storage_state` 先清后恢复，可 `reload:false` 避免刷新。
- 跨子域 cookie 导入会被拦截（只允许当前 host 或父域）；登录态文件属于敏感凭据，自己保管。

### 4.4 证据留存
- 截图：`take_screenshot(file_path="temp/evidence/xxx.png")`（只回路径+字节数，不内联 base64）。
- HAR：`export_har(file_path="temp/evidence/api.har", filter="/api/")`：
  - **不传 `file_path` 时内联返回，但超过 200KB 自动不内联**（返回 `inlineOmitted:true` + `chars` + 摘要 + `hint` 提示落盘）；大导出请直接传 `file_path`。
  - `time` 来自 `completedAt - timestamp`（无完成时间时 `_adb.durationUnknown:true`、`time:0`）；
  - 响应体只有页面 hook 注入后才拿得到，缺失会记 `bodiesMissing` / warnings，**不要把缺 body 当"本来没有"**；
  - `_adb` 里保留 tabId/requestId/completed/bodyMatched 等溯源字段。
- 下载：点下载后 `get_downloads(wait_ms=3000)` → `filename`/`url`/`state`/`totalBytes`；`state:in_progress` 可再查；`interrupted` 看 `error`。
- 会话状态：`export_storage_state(file_path=...)`。

### 4.5 长任务 / 异步脚本
- `execute_script` 有 25s 硬超时；**超时后扩展无权强制终止页面内 await 脚本，脚本可能仍在后台继续、副作用未知** → 不要自动重试，先检查页面状态（必要时 refresh_page/关闭标签）；长任务用 **`script_job`**：
  - `action:"start", code:"... await ...; return {...}"` → 立即返回 `jobId`；
  - `action:"get", job_id, wait_ms:5000` → 轮询到结束（`state: done|error` + `result`/`error`）；
  - `action:"cancel"` 仅置取消标志（JS 无法强杀 Promise）：脚本里用 `window.__ADB_JOB_CANCELLED(__JOB_ID__)` 轮询自行退出（`__JOB_ID__` 会被替换成真实 id）；
  - job 存在页面 `window.__ADB_JOBS`：**页面刷新/导航即丢**；**最多保留最近 20 个**（优先淘汰已结束的旧 job）；结果 >200KB 在**完成时即截断**并标 `resultTruncated`（页面存储也截断，不常驻大对象）。
- 短脚本仍用 `execute_script`；需要执行证据时用带 `withMeta` 语义的返回（`executedOn`）。

### 4.6 诊断与排障
- 先 `doctor`：服务版本/pid/工具面（caps/slim）、Node 版本、浏览器 WS、扩展版本与权限（含 `downloads`）、标签页、`ADB_FILE_ROOT`、native host 注册状态、`auth` 鉴权姿态（默认匿名 warn，可选 `ADB_HTTP_TOKEN`/`ADB_WS_TOKEN` 收紧，见 SECURITY.md）、problems/warnings/hints。
- 常见：版本不一致 → build → 重启服务 → `reload_extension`；`get_downloads` 报缺权限 → 重载扩展并确认 `manifest.permissions` 含 `downloads`；文件被 `ADB_FILE_ROOT 拒绝` → 改写到允许根目录内。
- `console_log`：`action=start` 同时注入同源 iframe；`read` 聚合并给 iframe 日志标 `frame`；`clear` 一起清。

### 4.7 文件路径护栏
- 默认：`file_path` 相对路径按**项目根**解析，绝对路径放行（兼容旧行为）。
- 设置 `ADB_FILE_ROOT=<目录>` 后：截图 / state 导出 / state 导入 / HAR 落盘**只允许该根目录内**；**以 realpath 为主校验**——根是目录联接/符号链接时，经别名路径或真实路径访问**同一真实目录**都放行；根内联接指向根外、悬空符号链接会被拒绝；相对根按**项目根**解析（`doctor` 同口径）；越界返回 `ADB_FILE_ROOT 拒绝`。面向不可信页面/提示注入时建议设置。

### 4.8 弹窗（alert / confirm / prompt）
- **动作直接触发的弹窗**：在 `real_click` / `click_element` / `real_drag` 上传 `on_dialog:"accept"|"dismiss"`，在动作会话内处理；返回 `actionVerify.dialogOpened`（含 `type/message`，prompt 还带 `defaultPrompt`）与 `dialogHandled`。
  - **省略 `on_dialog` 的默认行为 = 自动 dismiss**（安全侧；alert 等效确认、confirm 返回 false、prompt 返回 null）→ 页面不会死锁；`dialogHandled:"dismissed-by-default"`。
  - **prompt 文本**：`on_dialog:"accept"` 不传 `dialog_prompt_text` → 保留页面 `defaultPrompt`（V4.9.51c 修；旧版会得到空串）；传 `dialog_prompt_text:"xxx"` → 用自定义文本；传空串 `""` → 清空后确认；`dismiss` 返回 null。
- **异步/定时器弹窗**（动作返回之后才弹）：动作会话已结束，默认不会自动处理，页面会被阻塞。需要先让标签有**长驻调试会话**（如 `emulate({width,height})` 或 `debug_control`）→ 触发 → 等弹框 → `handle_dialog({accept, promptText?})`；省略 `promptText` 会复用弹窗事件缓存的 `defaultPrompt`（返回 `usedDefaultPrompt:true`）。
- **边界**：`handle_dialog` 只对"弹框时仍活着的会话"有效——无长驻会话时必报 `No dialog is showing`（事后新 attach 接管不了）；动作触发且会话已结束的弹窗（含默认已 dismiss 的）同样接管不了。要确定性处理 → **动作触发用 on_dialog；异步弹窗先建长驻会话再 handle_dialog**。

### 4.9 文件上传与自定义上传按钮
- 标准 `input[type=file]`：`upload_file(selector, files)`（`files` 单字符串或数组都正确；V4.9.51c 修了单字符串被逐字符校验的旧 bug）。隐藏 input 也能注入。
- **自定义上传按钮**（非原生 input，按钮内部 `input.click()` / `showPicker()`）：`upload_file(trigger_selector|trigger_ref, files)` → 可信点击触发 → `Page.setInterceptFileChooserDialog` 拦截系统选择器 → `Page.fileChooserOpened.backendNodeId` → `DOM.setFileInputFiles` 注入；返回 `fileChooser:{backendNodeId,mode}`、`inputFiles[]`（深度扫描含 shadow）、`verified`（回读到文件名）。
  - `mode:"selectSingle"|"selectMultiple"` 取决于 input 是否 `multiple`；多文件需目标 input 带 `multiple`。
  - 负例：点击后未捕获到选择器 → `isError` + 原因（不假成功）；`selector` 与 `trigger_selector/trigger_ref` 二选一。
  - 边界：页面用纯 JS 构造 `File`/`DataTransfer`（不经 `input.click()`）无法拦截；此时用 `execute_script` 自行 `new File`/`DataTransfer`；文件选择器不会真的弹出（被拦截）。

### 4.10 环境模拟语义（emulate，V4.9.51c 修订）
- **解耦**：`platform` / `acceptLanguage` 可单独传（无 `userAgent` 时自动沿用当前 UA）；`mobile` / `deviceScaleFactor` 可单独传（缺失宽高取当前视口）；`reset:true` 清除全部并释放自建会话。
- **timezone 不可用**：扩展 debugger 会话下 CDP 拒绝（`Timezone override is only available to trusted clients`）。现在**不整体失败**：返回 `applied` + `skipped:[{name:"timezone",reason}]` + `partial:true`/`warning`；仅传 timezone 时返回 `success:false` + isError（如实）。需要时用 `execute_script` 临时覆盖 `Date`/`Intl`（浅层替代、非真实时区）。
- **geolocation**：`latitude+longitude` 下 `Emulation.setGeolocationOverride` 生效；权限层真实授权路径在当前架构不可用（扩展 debugger 无 Browser 域 → `Browser.grantPermissions` 不存在；MV3 SW 里 `chrome.contentSettings.geolocation` 不存在）→ **降级为页面级 shim**（`applied.geolocationPermission:"page-shim"`）：注入脚本接管 `getCurrentPosition`/`watchPosition`/`permissions.query`（返回模拟坐标与 granted），`reset` 移除并恢复原生方法。**页面可检测、非真实权限层**——报告里不要写成真实定位权限/真实 IP 定位；仅用于驱动依赖定位的业务逻辑测试。
- 其余：`offline/latency/downloadThroughput/uploadThroughput`、`userAgent`、视口均实测可用；返回 `applied`/`skipped`/`warning` 明确区分生效与未生效。

### 4.11 键盘：可信按键与组合键
- `real_key({key, modifiers?})`：支持命名键、单字母/数字、以及组合键——`modifiers:["Control","Shift"]` 或 `key:"ctrl+a"`/`"ctrl+shift+tab"`/`"meta+k"`。Ctrl/Alt/Meta 组合下只发 `rawKeyDown`（不插入字符），浏览器默认快捷键生效（实测 Ctrl+A 全选→Backspace 清空、Shift+B 大写、Ctrl+Enter）；返回 `combo`/`modifiers`。
- 连续文本/中文/粘贴文本仍用 `real_type`（`Input.insertText` 支持非 ASCII）；IME 组合输入、F1–F12 等未适配。
- `press_key` 是 **legacy 合成 KeyboardEvent**（isTrusted=false）：只触发页面 JS 监听器，不执行全选/复制等默认行为；新代码一律用 `real_key`。

### 4.12 等待 / 就绪 / 修饰键（V4.9.51d）

- **`wait_for_response`**：默认回看调用前 **3s**（`lookback_ms` 默认 3000；显式 `since_ms` 优先，`lookback_ms:0` 严格调用时刻）；回 `sinceUsed` / `matchedBeforeCall`。命中未完成时 `next` 会给出 `wait_completed:true` 或 `since_ms`；`wait_completed:true` 盯同一 `requestId` 等到 `completed:true`（到 timeout 仍返回 `matched:true` + `completed:false` + `timedOutOnCompleted`）。推荐「`real_click` → `wait_for_response`」直接连用，不再需要 sleep/手动 since。
- **等元素**：`click_element` / `fill_input` / `select_option` 的 selector 路径新增 `wait`（默认 1500ms，0=不等待）——SPA 晚出现的弹层/输入框/下拉不必先手工 wait_for_selector；ref/坐标路径不等待。`wait_for_selector.timeout` 最大 15000ms。
- **就绪信号**：`new_tab` 新增 `wait`（默认 0 异步；推荐 5000–10000，回 `status`/`loaded`/`stillLoading`/`waitedMs`）；`refresh_page` 默认等加载完成（`wait` 默认 10000），回 `loaded`/`stillLoading`/`status`/`waitedMs`；`get_page_info` 回 `status`（loading/complete）与 `pendingUrl`（显式 tab_id 的 pending 标签也给最小就绪信息）。
- **`auto_fill_form` 为 legacy**：新代码用 `fill_input` / `select_option`；现实现 native setter + input/change + 逐项回读，回 `filled`/`failed`/`notFound`（password 仅 `valueMasked`/`valueLength`），有未命中/回读不一致/非 input 时 `success:false`。
## 5. 安全边界与证据纪律

- 工具返回值里的 `warning` / `clickWillMissWarning` / `occlusionWarning` / `outOfViewportWarning` / `frameWarning` / `note` 是**证据**，不是噪音——出报告前逐条核对。
- `observed` 是"有界观察"（默认等待 ≤900ms，DOM 静默；持续变更标 `settled:false`），**不是**页面完整状态；关键结论请用快照/请求/响应或再次动作复核。
- 延迟导航超过观察窗（>900ms）默认不在本次 `observed` 里：传 `observe_timeout` 显式加长（会多等），或用 `wait_for_selector` / `wait_for_response` / 再查 `get_page_info` 复核。
- 超时 ≠ 未执行：有副作用命令超时会标 `mayHaveExecuted`；先核对页面状态再决定是否重试。
- 合成点击 isTrusted=false（个别反作弊页面忽略）；真实点击/输入/按键才是 CDP 级 isTrusted。
- 弹窗：`on_dialog` 默认自动 dismiss；prompt 省略文本 = 页面默认值、空串 = 清空；`handle_dialog` 仅长驻会话下有效；异步弹窗无会话会阻塞页面（先 `emulate` 建会话）。
- 环境模拟：timezone 是 `skipped`（不是已生效）；geolocation 是**页面级 shim**（`applied.geolocationPermission:"page-shim"`，页面可检测，非真实权限层）；报告与判断不要把 shim 当真实权限。
- shadow DOM：仅 **open** shadow 可见/可操作；`select_option` 的 selector 不穿透 shadow（用 ref）；ARIA 多选是追加式点击（原生 multiple 是替换选中集）；深度选择器命中顺序 = 主文档 → 各 shadow root（跨 shadow 多命中时用 `index`/`ref` 核对）。
- 不把"没报错"当成功：看 `isError`、`success`、`verified`、`strictBlocked`、`actionVerify`。

## 6. 已知限制（V4.9.51c）

- 跨域 iframe 不可读（只能坐标/合成点击或另行处理）；`frameWarning` 会提示。
- `observe` 无跨动作状态机：>900ms 的延迟导航/异步渲染需显式 `observe_timeout`（默认 900 不变）；`observe:"full"` 只影响文本截断，不延长等待。
- `script_job` 不落盘、刷新即丢；取消为协作式；保留最近 20 个、完成时截断 >200KB 结果。
- HAR 的响应体依赖页面 hook；`time` 在缺完成时间时为 0（标 `durationUnknown`）。
- `get_downloads` 依赖扩展 `downloads` 权限；只读下载记录，不控制下载行为。
- `--caps` 只裁 `tools/list` 可见面与描述，不改变命令派发链；被裁掉的工具调用会按未知工具报错（预期）。
- **emulate 时区**：扩展 debugger 会话下 CDP 拒绝（trusted clients only）→ `skipped`；没有真实时区模拟。**geolocation**：真实权限层不可用 → 页面级 shim（`page-shim`，可检测），不能用于证明"目标按真实定位授权工作"。
- **弹窗**：`handle_dialog` 仅长驻会话有效；动作触发弹窗请用 `on_dialog`；prompt 之外的自定义对话框（HTML modal / `showModal`）不是 JS 对话框，按普通 DOM 处理；`beforeunload` 未专门验证。
- **文件选择器**：仅拦截 `input.click()`/`showPicker()` 型选择器；纯 JS 构造 `File` 的上传组件不支持；`get_downloads` 仍只读。
- **键盘**：`real_key` 不覆盖 IME 组合、F1–F12、多媒体键；`press_key` 为合成 legacy（无浏览器默认行为）。**多选**：ARIA 多选追加式、未在 Element Plus/AntD 多选真机验证；原生 multiple 一次替换选中集。**shadow**：closed shadow root 不可见；`select_option(selector)` 不穿透；`take_a11y_snapshot` 可见 open shadow 节点但 clickable 扫描段可能不列 shadow 元素（用 ref）。
- 更多未做项与后续触发条件见 `docs/research-browser-mcp-2026-12.md` §4.11 / §4.12 / §4.13 / §7。
