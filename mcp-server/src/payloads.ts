// 由 temp/tool_extract_payloads.js --ts 生成 —— 字段来源是**客户端 handler 的解构参数**
// （不是工具层 schema：工具层传了客户端不认的字段 = 静默 no-op，那正是要拦的）。
// 全字段可选 —— 靠 TS 的多余属性检查抓拼写错误，零误报。改字段前先跑那个脚本。

/** `ANALYZE_API_SIGNATURE` → `analyzeAPISignature()` */
export interface AnalyzeApiSignaturePayload {
    // 只吃作用域，无其它字段
}

/** `ANALYZE_AUTHENTICATION` → `analyzeAuthentication()` */
export interface AnalyzeAuthenticationPayload {
    // 只吃作用域，无其它字段
}

/** `ANALYZE_PAGE_ENCRYPTION` → `analyzePageEncryption()` */
export interface AnalyzePageEncryptionPayload {
    // 只吃作用域，无其它字段
}

/** `ANON_FETCH` → `anonFetch()` */
export interface AnonFetchPayload {
    url?: string;
    method?: string;
    body?: string | Record<string, any> | null;
    timeout?: number;
    authHeaders?: Record<string, string> | null;
}

/** `AUTO_BYPASS_ANTI_DEBUG` → `autoBypassAntiDebug()` */
export interface AutoBypassAntiDebugPayload {
    // 只吃作用域，无其它字段
}

/** `AUTO_FILL_FORM` → `autoFillForm()` */
export interface AutoFillFormPayload {
    formIndex?: number;
    values?: Record<string, any>;
}

/** `AUTO_LOGIN_AND_CAPTURE` → `autoLoginAndCapture()` */
export interface AutoLoginAndCapturePayload {
    username?: string;
    password?: string;
    usernameSelector?: string;
    passwordSelector?: string;
    submitSelector?: string;
    waitTime?: number;
}

/** `BATCH_ENABLE_SCRIPTS` → `batchEnableScripts()` */
export interface BatchEnableScriptsPayload {
    scriptIds?: string[];
    enabled?: boolean;
    autoRefresh?: boolean;
}

/** `CLICK_ELEMENT` → `clickElement()` */
export interface ClickElementPayload {
  selector?: string;
  x?: number;
  y?: number;
  ref?: string;
  dblClick?: boolean;
  index?: number;
  onDialog?: string;
  /** V4.9.51c：on_dialog=accept 且为 prompt 时填入的文本（省略=保留页面默认值；空串=清空后确认） */
  dialogPromptText?: string;
  /** V4.9.50：动作后观察（compact/full）——等 DOM 静默并返回 observed */
  observe?: boolean | string;
  /** V4.9.51：observe 观察窗毫秒（默认 900；300–5000；长窗可捕捉 >900ms 延迟导航/异步渲染） */
  observeTimeout?: number;
  /** V4.9.51：strict fail-closed——元素不可见/尺寸为 0/中心被遮挡时拒绝派发合成点击（返回 isError + strictBlocked） */
  strict?: boolean;
  /** V4.9.51d：selector 路径先等元素出现的最长毫秒（默认 1500；0=不等待） */
  wait?: number;
  /** V4.9.51d：合成点击的修饰键（仅让 MouseEvent 的 ctrlKey/shiftKey/metaKey/altKey 生效） */
  modifiers?: string[];
  }

/** `DEBUG_CONTROL` → `debugControl()` */
export interface DebugControlPayload {
    action?: string;
    urlRegex?: string;
    lineNumber?: number;
    columnNumber?: number;
    breakpointId?: string;
}

/** `DECRYPT_RSA` → `decryptRSA()` */
export interface DecryptRsaPayload {
    encryptedData?: string;
    privateKey?: string;
}

/** `DEEP_LINK_PROBE` → `deepLinkProbe()` */
export interface DeepLinkProbePayload {
    targetPath?: string;
    wait?: number;
    patchBounce?: boolean;
}

/** `DETECT_ANTI_DEBUG` → `detectAntiDebug()` */
export interface DetectAntiDebugPayload {
    // 只吃作用域，无其它字段
}

/** `DISABLE_ALL_SCRIPTS` → `disableAllScripts()` */
export interface DisableAllScriptsPayload {
    autoRefresh?: boolean;
}

/** `ENABLE_ENCRYPTION_HOOKS` → `enableEncryptionHooks()` */
export interface EnableEncryptionHooksPayload {
    // 只吃作用域，无其它字段
}

/** `EXECUTE_SCRIPT` → `executeScript()` */
export interface ExecuteScriptPayload {
    code?: string;
    world?: string;
    /** V4.9.49：为 true 时回包带 executedOn（实际执行页面的 URL/readyState），供 execute_script 工具展示 */
    withMeta?: boolean;
}

/** `GET_COOKIES` → `getCookies()` */
export interface GetCookiesPayload {
    name?: string;
    httpOnly?: boolean;
}

/** `GET_ENABLED_SCRIPTS` → `getEnabledScripts()` */
export interface GetEnabledScriptsPayload {
    // 只吃作用域，无其它字段
}

/** `GET_LOCAL_STORAGE` → `getLocalStorage()` */
export interface GetLocalStoragePayload {
    key?: string;
}

/** `GET_SESSION_STORAGE` → `getSessionStorage()` */
export interface GetSessionStoragePayload {
    key?: string;
}

/** `EXTRACT_PAGE_DATA` → `extractPageData()` */
export interface ExtractPageDataPayload {
    selectors?: Record<string, string>;
}

/** `EXTRACT_REACT_DATA` → `extractReactData()` */
export interface ExtractReactDataPayload {
    selector?: string;
}

/** `EXTRACT_VUE_DATA` → `extractVueData()` */
export interface ExtractVueDataPayload {
    selector?: string;
}

/** `FILL_INPUT` → `fillInput()` */
export interface FillInputPayload {
    selector?: string;
    value?: string;
    clear?: boolean;
    /** V4.9.50：a11y 快照 ref（与 selector 二选一；先 trusted 点击聚焦再填值） */
    ref?: string;
    /** V4.9.51d：selector 路径先等输入框出现的最长毫秒（默认 1500；0=不等待） */
    wait?: number;
    observe?: boolean | string;
  /** V4.9.51：observe 观察窗毫秒（默认 900；300–5000；长窗可捕捉 >900ms 延迟导航/异步渲染） */
  observeTimeout?: number;
}

/** `GET_CAPTURED_ENCRYPTION` → `getCapturedEncryption()` */
export interface GetCapturedEncryptionPayload {
    // 只吃作用域，无其它字段
}

/** `GET_CONSOLE_MESSAGES` → `getConsoleMessages()` */
export interface GetConsoleMessagesPayload {
    limit?: number;
    types?: any[];
}

/** `GET_CRYPTO_REGISTRY` → `getCryptoRegistry()` */
export interface GetCryptoRegistryPayload {
    // 只吃作用域，无其它字段
}

/** `GET_DEBUG_STATE` → `getDebugState()` */
export interface GetDebugStatePayload {
    callFrameIndex?: number;
    scopeIndex?: number;
    maxVars?: number;
}

/** `GET_DECRYPTED_RESPONSES` → `getDecryptedResponses()` */
export interface GetDecryptedResponsesPayload {
    limit?: number;
}

/** `GET_DOM_INFO` → `getDOMInfo()` */
export interface GetDomInfoPayload {
    selector?: string;
    depth?: number;
}

/** `GET_ELEMENT_INFO` → `getElementInfo()` */
export interface GetElementInfoPayload {
    selector?: string;
}

/** `GET_JS_CHUNKS` → `getJSChunks()` */
export interface GetJsChunksPayload {
    maxChunks?: number;
}

/** `GET_NETWORK_REQUESTS` → `getNetworkRequests()` */
export interface GetNetworkRequestsPayload {
    limit?: number;
    filter?: string;
    method?: string;
    includeBody?: boolean;
    detail?: boolean;
    /** V4.9.46：默认只返回活动标签的请求；true 才跨标签查看全部 */
    allTabs?: boolean;
}

/** `GET_NETWORK_REQUESTS_BURP` → `getNetworkRequestsBurp()` */
export interface GetNetworkRequestsBurpPayload {
    filter?: string;
    limit?: number;
}

/** `GET_NETWORK_REQUESTS_WITH_BODY` → `getNetworkRequestsWithBody()` */
export interface GetNetworkRequestsWithBodyPayload {
    filter?: string;
    limit?: number;
}

/** `GET_NETWORK_REQUEST_DETAIL` → `getNetworkRequestDetail()` */
export interface GetNetworkRequestDetailPayload {
    requestId?: string;
}

/** `GET_PAGE_INFO` → `getPageInfo()` */
export interface GetPageInfoPayload {
    /** V4.9.46：true 才返回 webRequestDiag 诊断（默认不返回——否则每次调用都被 5 个诊断字段稀释 main 字段） */
    debug?: boolean;
}

/** `GET_SEMANTIC_DOM` → `getSemanticDom()` */
export interface GetSemanticDomPayload {
    filter?: string;
    limit?: number;
    includeFrames?: boolean;
}

/** `GET_SENSITIVE_ALERTS` → `getSensitiveAlerts()` */
export interface GetSensitiveAlertsPayload {
    limit?: number;
    severityFilter?: string;
}

/** `GET_STORE_DUMP` → `getStoreDump()` */
export interface GetStoreDumpPayload {
    // 只吃作用域，无其它字段
}

/** `GET_VUE_ROUTER_DATA` → `getVueRouterData()` */
export interface GetVueRouterDataPayload {
    timeoutMs?: number;
}

/** `GET_WS_FRAMES` → `getWSFrames()` */
export interface GetWsFramesPayload {
    limit?: number;
    filter?: string;
}

/** `GET_HOOK_DATA` → `getHookData()`（本轮从 Unscoped 移入 Scoped：handler 按 tabId 过滤/清理） */
export interface GetHookDataPayload {
    scriptId?: string;
    limit?: number;
    clear?: boolean;
}

/** `HANDLE_DIALOG` → `handleDialog()` */
export interface HandleDialogPayload {
    accept?: boolean;
    promptText?: string;
}

/** `HOOK_ROUTE_ARRAY` → `hookRouteArray()` */
export interface HookRouteArrayPayload {
    urlKeyword?: string;
    fromStr?: string;
    toStr?: string;
    once?: boolean;
    reload?: boolean;
}

/** V4.9.46：`SET_INTERCEPT_RULE` → `setInterceptRule()` —— 规则式改包 / mock / 阻断 */
export interface SetInterceptRulePayload {
    urlPattern: string;
    method?: string;
    action?: 'continue' | 'fulfill' | 'fail';
    headers?: Record<string, string | null>;
    body?: string;
    status?: number;
    responseHeaders?: Record<string, string>;
    responseBody?: string;
    errorReason?: string;
    /** CDP resourceType 收窄（XHR/Fetch/Document/Script/...），避免暂停全部子资源 */
    resourceType?: string;
    once?: boolean;
}

/** `LIST_INTERCEPT_RULES` → `listInterceptRules()` */
export interface ListInterceptRulesPayload {
    // 只吃作用域
}

/** `CLEAR_INTERCEPT_RULES` → `clearInterceptRules()` */
export interface ClearInterceptRulesPayload {
    // 只吃作用域
}

/** `INJECT_ENCRYPTION_CAPTURE` → `injectEncryptionCapture()` */
export interface InjectEncryptionCapturePayload {
    // 只吃作用域，无其它字段
}

/** `NAVIGATE_TO` → `navigateTo()` */
export interface NavigateToPayload {
    url?: string;
    /** V4.9.41：url / back / forward / reload（对齐 chrome-devtools 的 navigate_page） */
    action?: string;
}

/** `NUXT_PAYLOAD_PROBE` → `nuxtPayloadProbe()` */
export interface NuxtPayloadProbePayload {
    paths?: any[];
    waitMs?: number;
}

/** `PRESS_KEY` → `pressKey()` */
export interface PressKeyPayload {
    key?: string;
    modifiers?: any[];
}

/** `TAB_MANAGE` → `tabManage()`（V4.9.41：标签列表/切换/关闭，对齐 chrome-devtools 的 list/select/close_page） */
export interface TabManagePayload {
    action?: string;
    tabId?: number;
    index?: number;
}

/** `UPLOAD_FILE` → `uploadFile()`（V4.9.41：CDP DOM.setFileInputFiles 真实文件注入） */
export interface UploadFilePayload {
  selector?: string;
  /** V4.9.51c：自定义上传按钮触发（与 selector 二选一） */
  triggerSelector?: string;
  triggerRef?: string;
  /** V4.9.51c：触发模式等待文件选择器打开的毫秒数（默认 3000） */
  wait?: number;
  files?: string[] | string;
  }

/** `EMULATE` → `emulate()`（V4.9.41：视口/设备/UA/时区/地理位置/网络限速） */
export interface EmulatePayload {
    width?: number;
    height?: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    userAgent?: string;
    platform?: string;
    acceptLanguage?: string;
    timezone?: string;
    latitude?: number;
    longitude?: number;
    accuracy?: number;
    offline?: boolean;
    latency?: number;
    downloadThroughput?: number;
    uploadThroughput?: number;
    reset?: boolean;
}

/** `CONSOLE_LOG` → `consoleLog()`（V4.9.41：页面 console 全量捕获 start/read/clear） */
export interface ConsoleLogPayload {
    action?: string;
    limit?: number;
}

/** `REAL_CLICK` → `realClick()` */
export interface RealClickPayload {
  selector?: string;
  x?: number;
  y?: number;
  ref?: string;
  dblClick?: boolean;
  /** V4.9.51d：指针修饰键（Control/Ctrl、Shift、Alt、Meta/Command） */
  modifiers?: string[];
  wait?: number;
  index?: number;
  onDialog?: string;
  /** V4.9.51c：on_dialog=accept 且为 prompt 时填入的文本（省略=保留页面默认值；空串=清空后确认） */
  dialogPromptText?: string;
  /** V4.9.50：动作后观察（compact/full）——等 DOM 静默并返回 observed */
  observe?: boolean | string;
  /** V4.9.51：observe 观察窗毫秒（默认 900；300–5000；长窗可捕捉 >900ms 延迟导航/异步渲染） */
  observeTimeout?: number;
  /** V4.9.51：strict fail-closed——目标隐藏/视口外/候选点全被遮挡时拒绝派发真实鼠标事件（返回 isError + strictBlocked） */
  strict?: boolean;
  }

/** `REAL_DRAG` → `realDrag()`（V4.9.39：鼠标级拖拽，滑块验证码/rc-slider） */
export interface RealDragPayload {
    selector?: string;
    x?: number;
    y?: number;
    toSelector?: string;
    toX?: number;
    toY?: number;
    dx?: number;
    dy?: number;
    steps?: number;
    durationMs?: number;
    easing?: string;
    jitter?: number;
    button?: string;
    /** V4.9.51d：指针修饰键（CDP Input.dispatchMouseEvent modifiers） */
    modifiers?: string[];
    observe?: boolean | string;
  /** V4.9.51：observe 观察窗毫秒（默认 900；300–5000；长窗可捕捉 >900ms 延迟导航/异步渲染） */
  observeTimeout?: number;
    wait?: number;
    index?: number;
    holdBeforeReleaseMs?: number;
    onDialog?: string;
    /** V4.9.51c：on_dialog=accept 且为 prompt 时填入的文本（省略=保留页面默认值；空串=清空后确认） */
    dialogPromptText?: string;
}

/** `MOUSE_CONTROL` → `mouseControl()`（V4.9.39：低层鼠标原语，滑块分步调试） */
export interface MouseControlPayload {
    action?: string;
    x?: number;
    y?: number;
    toX?: number;
    toY?: number;
    steps?: number;
    durationMs?: number;
    easing?: string;
    jitter?: number;
    button?: string;
    /** V4.9.51d：指针修饰键（CDP Input.dispatchMouseEvent modifiers） */
    modifiers?: string[];
    clickCount?: number;
}

/** `REAL_HOVER` → `realHover()` */
export interface RealHoverPayload {
  selector?: string;
  x?: number;
  y?: number;
  wait?: number;
  index?: number;
  /** V4.9.51：a11y 快照 ref（与 selector/x+y 二选一；优先） */
  ref?: string;
  }

/** `REAL_KEY` → `realKey()` */
export interface RealKeyPayload {
  key?: string;
  /** V4.9.51c：修饰键（Control/Ctrl、Shift、Alt、Meta/Command）——与 key 组合成可信快捷键 */
  modifiers?: string[];
  selector?: string;
    /** V4.9.50：a11y 快照 ref（与 selector 二选一） */
    ref?: string;
    wait?: number;
    index?: number;
    observe?: boolean | string;
  /** V4.9.51：observe 观察窗毫秒（默认 900；300–5000；长窗可捕捉 >900ms 延迟导航/异步渲染） */
  observeTimeout?: number;
}

/** `REAL_TYPE` → `realType()` */
export interface RealTypePayload {
    selector?: string;
    /** V4.9.50：a11y 快照 ref（与 selector 二选一） */
    ref?: string;
    text?: string;
    delay?: number;
    submit?: boolean;
    clear?: boolean;
    wait?: number;
    index?: number;
    observe?: boolean | string;
  /** V4.9.51：observe 观察窗毫秒（默认 900；300–5000；长窗可捕捉 >900ms 延迟导航/异步渲染） */
  observeTimeout?: number;
}

/** `REFRESH_PAGE` → `refreshPage()` */
export interface RefreshPagePayload {
    hardRefresh?: boolean;
    /** V4.9.51d：刷新后等待加载完成的最长毫秒（默认 10000；0=不等） */
    wait?: number;
}

/** `SCROLL_PAGE` → `scrollPage()` */
export interface ScrollPagePayload {
    x?: number;
    y?: number;
    selector?: string;
    behavior?: string;
}

/** `SIGN_PAYLOAD` → `signPayload()` */
export interface SignPayloadPayload {
    payload?: string;
    capabilityId?: string;
    operation?: string;
}

/** `START_SENSITIVE_MONITOR` → `startSensitiveMonitor()` */
export interface StartSensitiveMonitorPayload {
    patterns?: string[];
    alertOnCritical?: boolean;
}

/** `TAKE_A11Y_SNAPSHOT` → `takeA11ySnapshot()` */
export interface TakeA11ySnapshotPayload {
    filter?: string;
    limit?: number;
    /** V4.9.50：叠加 cursor-interactive/onclick/shadow 可点击元素（默认 true；只读扫描） */
    includeClickable?: boolean;
    clickableLimit?: number;
    /** V4.9.50：相对同一标签页上一份快照做增量 diff（只回增删）；true 时不再回完整 tree */
    diff?: boolean;
    /** V4.9.50：按文本/正则检索（`/re/flags` 或子串），返回上下文 + 祖先路径 */
    query?: string;
    context?: number;
    maxMatches?: number;
}

/** `TAKE_SCREENSHOT` → `takeScreenshot()` */
export interface TakeScreenshotPayload {
    fullPage?: boolean;
    selector?: string;
}

/** `TOGGLE_SCRIPT` → `toggleScript()` */
export interface ToggleScriptPayload {
    scriptId?: string;
    enabled?: boolean;
}

/** `WAIT_FOR_SELECTOR` → `waitForSelector()` */
export interface WaitForSelectorPayload {
    selector?: string;
    /** V4.9.41：与 selector 二选一——等页面 innerText 出现该文本（对齐 chrome-devtools 的 wait_for） */
    text?: string;
    timeout?: number;
    visible?: boolean;
    /** V4.9.50：visible / hidden / detached（text 模式下 hidden/detached = 等文本消失） */
    state?: string;
}

/** `SELECT_OPTION` → `selectOption()`（V4.9.50：原生 select 按 value/label 选择） */
export interface SelectOptionPayload {
    selector?: string;
    ref?: string;
  value?: string;
  label?: string;
  /** V4.9.51c：多选（原生 <select multiple> / ARIA 多选）——按 value 列表选择；与 value/label 互斥 */
  values?: string[];
  /** V4.9.51c：多选——按显示文本列表选择；与 value/label 互斥 */
  labels?: string[];
  /** V4.9.51d：selector 路径先等下拉控件出现的最长毫秒（默认 1500；0=不等待） */
  wait?: number;
  observe?: boolean | string;
  /** V4.9.51：observe 观察窗毫秒（默认 900；300–5000；长窗可捕捉 >900ms 延迟导航/异步渲染） */
  observeTimeout?: number;
}

/** `EXPORT_STORAGE_STATE` → `exportStorageState()`（V4.9.50：cookies + localStorage + sessionStorage） */
export interface ExportStorageStatePayload {
    includeSession?: boolean;
    includeCookies?: boolean;
}

/** `IMPORT_STORAGE_STATE` → `importStorageState()`（V4.9.50：先清后恢复 + 可选刷新） */
export interface ImportStorageStatePayload {
    state?: any;
    clear?: boolean;
    reload?: boolean;
}

/** `EXPORT_HAR` → `exportHar()`（V4.9.51：HAR 1.2 导出；复用 getNetworkRequests 的 body 归并） */
export interface ExportHarPayload {
    filter?: string;
    method?: string;
    limit?: number;
    includeBody?: boolean;
    allTabs?: boolean;
}

/** `SCRIPT_JOB` → `scriptJob()`（V4.9.51：长任务 start/get/cancel；页面后台异步执行） */
export interface ScriptJobPayload {
    action?: string;
    jobId?: string;
    code?: string;
    waitMs?: number;
}
