# 安全策略

## 报告安全问题

如果你发现**本项目自身**的安全问题（例如：扩展权限滥用、MCP 服务端可被远程利用、凭据/隐私泄露、发布资产被篡改），请**私下**报告：

- **GitHub Security Advisories（推荐）**：仓库 → `Security` → `Report a vulnerability`
- 或通过 GitHub Issue 先联系维护者（不要贴利用细节）

请**不要**在公开 Issue 中披露未修复的安全问题。

## 在范围内

- 扩展本体：`background.js` / `content.js` / `mcp-client-*.js` / `popup/`
- MCP 服务端：`mcp-server/`（含 HTTP / WS 端点、工具实现）
- 发布资产：GitHub Release 里的 zip

## 不在范围内

- **第三方依赖库**自身的漏洞 → 请向对应上游报告
- **使用本工具对其它系统测试得到的"发现"** → 那是使用场景，不是本项目漏洞
- 本项目**设计上就存在**的能力（扩展会 Hook 页面、MCP 会让 AI 操作浏览器、服务端在本机执行工具）——这些是功能不是漏洞；但**越权/逃逸出设计边界**的情况算漏洞

## 安全设计说明

- MCP 服务端默认**只监听 `127.0.0.1`**（不对外网开放）；HTTP 端口 `18080`、WS 桥 `9527`
- 扩展与 MCP 服务端**全部本地运行，不收集、不上报任何用户数据**
- 扩展权限遵循最小化原则（见 `manifest.json` 的 `permissions`）
- 扩展 ID 由 `manifest.key` 固定，`native messaging` 的 `allowed_origins` 只允许本扩展

## 本地信任模型与可选鉴权

MCP 服务端默认只监听 `127.0.0.1`，并校验 `Host` 必须是本机、`Origin`（若存在）必须是本机来源——挡的是外部网络与恶意网页（DNS rebinding）。**它不隔离同机其他进程**：默认匿名模式下，本机任意进程都能直连 `18080` 调用工具（包括 `execute_script`）。

默认匿名是为了兼容现有客户端配置；要收紧可同时启用两端 token（**不设 = 旧行为，不会断现有客户端**）：

- **HTTP Bearer Token**：启动 MCP 服务前设 `ADB_HTTP_TOKEN=<随机串>`；`/mcp` 要求 `Authorization: Bearer <随机串>`，`/health` 与 `OPTIONS` 预检豁免。客户端配置里加对应 header（不同客户端字段名以各自文档为准）。
- **WS 桥 Token**：服务端设 `ADB_WS_TOKEN=<随机串>`；扩展的 `chrome.storage.local.adb_ws_token` 必须是同值。该 key 由扩展后台首次运行自动生成，可在扩展 Service Worker 控制台用 `chrome.storage.local.get('adb_ws_token')` 读取。设了服务端 `ADB_WS_TOKEN` 而未配置扩展同值 → 扩展会被拒绝连接。
- 两者都设才是完整收紧；只设其一时 `doctor` 的 `auth` 检查会给出 **warn**（不阻断 `ok`）并说明哪一端仍是匿名。`doctor` 在默认匿名模式下也会显示 `auth` warn——这是提醒，不是故障。
- 不要把 `18080` / `9527` 暴露到不可信网络；本工具不是多用户/多租户服务。若在共享机器/多用户主机上使用，请启用上述 token，或限制本机访问（防火墙/单独用户账户）。

## 维护者自查

版本发布前会执行（见 `RELEASE.md`）：隐私审计（真实域名/本机路径/凭据零残留）、21 套回归、CI 全绿。

## 联系方式

- GitHub：[@fush520](https://github.com/fush520)
- 邮箱：3079047615@qq.com
- 项目：<https://github.com/fush520/fush-vue-mcp>
