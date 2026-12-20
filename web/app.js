"use strict"
const $ = (id) => document.getElementById(id)
const icon = (name) => {
  const el = lucide.createElement(lucide.icons[name])
  el.classList.add("lucide")
  el.setAttribute("aria-hidden", "true")
  return el.outerHTML
}
lucide.createIcons()
const md = window.markdownit({ html: false, breaks: true }).disable("image")
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  )
const time = (ms) => (ms < 1 ? "< 1 ms" : ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s")
const statusText = { working: "运行中", done: "已完成", stopped: "已停止", failed: "失败", detached: "等待重连" }
const narrow = matchMedia("(max-width: 820px)")
const drawer = matchMedia("(max-width: 1030px)")
const storageKey = "beehive.tab.v1"
const settingsKey = "beehive.settings.v1"
const cc06Names = new Set()
const historyNames = new Set()
const connections = new Map()
let persistentEnabled = false
let webTools = []
let searchDefault = "none"
const toolSource = name => ["web_search", "web_fetch"].includes(name) ? "exa" :
  cc06Names.has(name) ? "cc06" : historyNames.has(name) ? "history" : "native"
let chats = [],
  current = null,
  selected = -1,
  expanded = new Set()
let models = {}, efforts = {}, model, effort, configured = new Set()
let live = true,
  running = null,
  toastTimer,
  autoscroll = true
let tracePreference = null
let sop06
let stateVersion = 0
const turns = () => current?.turns ?? []
const visibleTrace = () => !$("inspector").hidden
function toast(text) {
  $("toast").textContent = text
  $("toast").hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => ($("toast").hidden = true), 2300)
}
function persist() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ chats, id: current?.id, live, model, effort }))
  } catch {
    toast("浏览器存储已满，本次更新仅保留在内存中")
  }
}
function restore() {
  try {
    const data = JSON.parse(sessionStorage.getItem(storageKey))
    if (data) {
      chats = data.chats
      if (typeof data.live === "boolean") live = data.live
      model = data.model
      effort = data.effort
      current = chats.find((c) => c.id === data.id) ?? null
    }
  } catch {
    chats = []
  }
}
// 联网与后台偏好跨标签页保存。模型、强度、对话和凭证仅保留在当前标签页。
function loadSettings() {
  try {
    const prefs = JSON.parse(localStorage.getItem(settingsKey))
    $("webSearch").checked = prefs?.webSearch !== false
    $("background").checked = prefs?.background !== false
    const saved = prefs?.toolSearchFlash
    $("toolSearchFlash").value = searchDefault !== "off" && ["none", "low", "off"].includes(saved) ? saved : searchDefault
  } catch {
    $("settingsStatus").textContent = "无法读取浏览器设置，本页使用默认值。"
  }
}
function saveSettings() {
  try {
    localStorage.setItem(settingsKey, JSON.stringify({
      webSearch: $("webSearch").checked,
      background: $("background").checked,
      toolSearchFlash: $("toolSearchFlash").value,
    }))
    $("settingsStatus").textContent = "已保存在此浏览器，从下一条消息起生效。"
  } catch {
    $("settingsStatus").textContent = "无法保存到浏览器，本次修改仅在当前页面生效。"
  }
}
function closeMenus() {
  for (const [button, menu] of [
    ["modeButton", "modeMenu"],
    ["think", "effortMenu"],
    ["toolButton", "toolMenu"],
  ]) {
    $(menu).hidden = true
    $(button).setAttribute("aria-expanded", "false")
  }
}
function toggleMenu(button, menu) {
  const open = $(menu).hidden
  closeMenus()
  $(menu).hidden = !open
  $(button).setAttribute("aria-expanded", String(open))
}
// 只从服务端刷新授权状态。刷新、断流、切换会话时不信任旧的候选按钮。
async function refreshSop06() {
  const version = ++stateVersion
  sop06 = undefined
  updateMode()
  if (!current || !cc06Names.size || !hasBusinessHistory()) return
  const auth = runClient.session(current, !live)
  if (!auth) return
  try {
    const state = await runClient.state(auth)
    if (stateVersion !== version || running) return
    sop06 = state
    updateMode()
    renderChat()
  } catch {
    if (stateVersion === version) toast("客服状态暂时无法刷新，请重新打开对话")
  }
}
function hasBusinessHistory() {
  return turns().some(t => t.mock === !live && t.tools?.some(n => cc06Names.has(n)))
}
function menuTools() {
  return Array.from($("toolList").querySelectorAll("input:checked:enabled"), input => input.value)
}
function webRestriction(names) {
  if (!webTools.length) return "当前服务未提供联网工具。"
  if (names.some(n => cc06Names.has(n)) || hasBusinessHistory()) return "当前对话涉及 CC06 客服数据，联网搜索已暂停。"
  return ""
}
function selectedTools() {
  const names = menuTools()
  return $("webSearch").checked && !webRestriction(names) ? [...names, ...webTools] : names
}
function resetToolInputs(all = false) {
  $("idNumber").value = $("otp").value = $("backupAnswer").value = ""
  for (const box of $("toolList").querySelectorAll("[data-cc06]")) {
    if (all || ["send_otp", "request_human_handoff"].includes(box.value)) box.checked = false
  }
  updateMode()
}
function shortVersion(version) {
  if (version && !version.startsWith("DeepSeek-")) return version.match(/\d{4}-\d\d-\d\d$/)?.[0] ?? ""
  return version?.replace(/^DeepSeek-/, "").replace(/-(Flash|Pro)-/, " · ") ?? ""
}
function setModelOptions(status) {
  models = status.models
  efforts = status.efforts
  if (!Object.hasOwn(efforts, effort)) effort = status.defaultEffort
  if (!Object.hasOwn(models, model)) {
    const available = status.providers.filter(p => p.configured).map(p => p.id)
    model = Object.keys(models).find(id => available.includes(models[id].provider)) ?? status.defaultModel
  }
  setProviderOptions(status.providers)
}
function setProviderOptions(providers) {
  providerPanel.set(providers)
  configured = new Set(providers.filter(p => p.configured).map(p => p.id))
  $("health").textContent = configured.size ? configured.size + " 家模型服务已配置" : "尚未配置密钥"
  $("healthDot").classList.toggle("ok", configured.size > 0)
  $("onlineModels").innerHTML = providers.map(p => {
    if (!p.configured) return `<button data-configure="${p.id}"><b>${esc(p.label)}</b><small>配置密钥 ${icon("ChevronRight")}</small></button>`
    const items = Object.entries(models).filter(([, m]) => m.provider === p.id)
    return `<span class="menuLabel">${esc(p.label)}</span>` + items.map(([id, info]) =>
      `<button data-model="${esc(id)}"><b>${esc(info.label)}</b><small>${esc(info.version)}</small></button>`).join("")
  }).join("")
  if (!configured.has(models[model]?.provider) && !running) live = false
  updateEfforts()
}
function updateEfforts() {
  const supported = models[model]?.efforts || []
  if (!supported.includes(effort)) effort = supported.includes("low") ? "low" : supported[0]
  $("effortOptions").innerHTML = supported.map(value =>
    `<button type="button" data-effort="${value}"><b>${esc(efforts[value])}</b><small>${value}</small></button>`).join("")
}
function updateMode() {
  const id = live ? running?.turn.model ?? model : "mock"
  const info = models[id]
  const level = live ? running?.turn.reasoningEffort ?? effort : "none"
  $("modeButton").disabled = !model || Boolean(running)
  $("mode").textContent = live ? info?.label ?? "DeepSeek" : "模拟模型"
  $("modeVersion").hidden = !shortVersion(info?.version)
  $("modeVersion").textContent = shortVersion(info?.version)
  $("modeButton").title = info ? info.version + " · " + id +
    (info.contextWindow && !hasBusinessHistory() ? " · 工作窗口 " + info.contextWindow.toLocaleString() + " tokens" : "") : "选择模型"
  $("think").disabled = !live || !effort || Boolean(running)
  $("think").classList.toggle("enabled", live && level !== "none")
  $("effortLabel").textContent = "思考 · " + (efforts[level] ?? "关闭")
  $("think").title = live ? "思考强度 · " + (efforts[level] ?? "") : "模拟模型不提供深度思考"
  for (const el of document.querySelectorAll("[data-model], [data-effort]")) {
    const chosen = el.dataset.model ? el.dataset.model === id : el.dataset.effort === level
    el.classList.toggle("selected", chosen)
    el.setAttribute("aria-pressed", String(chosen))
  }
  const view = sop06
  $("sopHint").hidden = !view
  $("sopHint").textContent = view?.hint ?? ""
  for (const box of $("toolList").querySelectorAll("[data-cc06]")) {
    box.disabled = (!live && box.value === "request_human_handoff") ||
      (view ? !view.allowed.includes(box.value) : box.value !== "identify_customer")
    if (box.disabled) box.checked = false
    box.closest("label").classList.toggle("unavailable", box.disabled)
  }
  const privateMode = !live || hasBusinessHistory() || menuTools().some(name => cc06Names.has(name))
  for (const box of $("toolList").querySelectorAll("[data-history]")) {
    box.disabled = privateMode
    box.closest("label").classList.toggle("unavailable", privateMode)
  }
  const names = menuTools()
  const notice = $("webSearch").checked ? webRestriction(names) : ""
  $("webNotice").textContent = notice
  $("webNotice").hidden = !notice
  const webEnabled = $("webSearch").checked && !notice
  $("webToolStatus").hidden = !webEnabled
  $("webToolStatus").textContent = webEnabled ? "联网 · " + webTools.join("、") + "（按需提供）" : ""
  $("toolCount").textContent = "工具 " + (names.length + (webEnabled ? webTools.length : 0))
  $("toolCount").title = "已启用的工具总数（含联网）。每步提供给模型的工具见执行轨迹。"
  $("idRow").hidden = !names.includes("identify_customer")
  $("otpRow").hidden = !names.includes("verify_otp")
  $("backupRow").hidden = !names.includes("backup_verification") || view?.phase !== "backup"
  $("submitCredential").hidden = $("idRow").hidden && $("otpRow").hidden && $("backupRow").hidden
  $("approveSms").hidden = !names.includes("send_otp")
  $("startBackup").hidden = !names.includes("backup_verification") || view?.phase === "backup"
  $("startBackup").textContent = view?.phase === "fallback" ? "开始备用核验" : "收不到短信，开始备用核验"
  $("approveHandoff").hidden = !names.includes("request_human_handoff") || !live
  $("cc06Inputs").hidden = ["submitCredential", "approveSms", "startBackup", "approveHandoff"].every(k => $(k).hidden)
  for (const input of $("cc06Inputs").querySelectorAll("input")) {
    input.disabled = input.closest("label").hidden
    if (input.disabled) input.value = ""
  }
}
function updateShade() {
  $("shade").hidden = !(
    (narrow.matches && document.body.classList.contains("navOpen")) ||
    (drawer.matches && visibleTrace())
  )
}
function closeNav() {
  document.body.classList.remove("navOpen")
  updateShade()
}
function showTrace(open, remember = false) {
  if (remember) tracePreference = open
  $("inspector").hidden = !open
  $("toggleTrace").setAttribute("aria-expanded", String(open))
  if (open) {
    closeNav()
    renderTrace()
  }
  updateShade()
  if (autoscroll) scrollEnd()
}
function scrollEnd() {
  $("log").scrollTop = $("log").scrollHeight
}
function selectTrace(index) {
  selected = index
  expanded = new Set()
  const t = turns()[index]
  t?.events.forEach((e, i) => {
    if (e.kind === "tool") expanded.add(i)
  })
  $("trace").scrollTop = 0
  if (visibleTrace()) renderTrace()
}
function renderNav() {
  const query = $("search").value.trim().toLowerCase()
  const results = chats.filter((c) =>
    c.turns.some((t) => (t.question + " " + t.answer).toLowerCase().includes(query)),
  )
  $("history").innerHTML =
    results
      .map(
        (c) => `
    <div class="historyItem ${c === current ? "active" : ""}">
      <button data-chat="${c.id}" title="${esc(c.title)}">${icon("MessageSquare")}<span>${connections.has(c) ? "运行中 · " : ""}${esc(c.title)}</span></button>
      <button data-delete="${c.id}" class="del" aria-label="删除对话" title="删除对话">${icon("Trash2")}</button>
    </div>`,
      )
      .join("") || `<div class="none">${query ? "未找到匹配的对话" : "暂无历史对话"}</div>`
}
function goTo(chat) {
  if (running && running.turn.mode !== "background") return toast("请先停止前台回答")
  current = chat
  running = connections.get(chat) ?? null
  if (running) live = !running.turn.mock
  lock(!!running)
  refreshSop06()
  resetToolInputs(true)
  closeMenus()
  closeNav()
  autoSize("")
  autoscroll = true
  $("search").value = ""
  renderNav()
  $("main").classList.toggle("empty", !current)
  renderChat()
  selectTrace(turns().length - 1)
  showTrace(!!current && (tracePreference ?? !drawer.matches))
  persist()
  if (!narrow.matches && !current) $("question").focus()
}
function dialog(title, lines, action) {
  $("dialogText").innerHTML =
    "<h2>" + esc(title) + "</h2>" + lines.map((l) => "<p>" + esc(l) + "</p>").join("")
  $("cancel").hidden = !action
  $("confirm").textContent = action ? "删除" : "知道了"
  $("confirm").classList.toggle("danger", !!action)
  $("confirm").onclick = () => {
    $("dialog").close()
    action?.()
  }
  $("dialog").showModal()
}
function autoSize(value) {
  const input = $("question")
  if (value !== undefined) input.value = value
  input.style.height = "auto"
  input.style.height = input.scrollHeight + "px"
  $("send").disabled = !running && !input.value.trim()
}
function lock(active) {
  $("send").classList.toggle("busy", active)
  $("send").innerHTML = icon(active ? "Square" : "ArrowUp")
  $("send").title = active ? "停止生成" : "发送 (Enter)"
  $("send").setAttribute("aria-label", active ? "停止生成" : "发送")
  $("toolButton").disabled = active
  updateMode()
  autoSize()
}
function renderChat() {
  $("messages").innerHTML = turns()
    .map((_, i) => `<article class="exchange" id="turn${i}"></article>`)
    .join("")
  turns().forEach((t, i) => renderTurn(t, i))
  scrollEnd()
}
function webResult(value) {
  try { return JSON.parse(value) } catch { return null }
}
function searchSources(value) {
  try {
    return JSON.parse(value).results.filter(r => /^https?:\/\//i.test(r.url)).map(r =>
      `<a href="${esc(r.url)}">${esc(r.title)} · ${esc(new URL(r.url).hostname)}${r.publishedAt ? " · " + esc(r.publishedAt) : ""}${r.truncated ? " · 摘要已裁剪" : ""}</a>`)
  } catch { return [] }
}
function turnModel(t) {
  if (t.mock) return "模拟模型"
  const label = models[t.model]?.label ?? "DeepSeek Flash"
  return [label, shortVersion(t.modelVersion)].filter(Boolean).join(" ")
}
function renderTurn(t, i) {
  const node = $("turn" + i)
  const events = t.events
  const last = events[events.length - 1]
  const active = t.status === "working"
  const steps = events.filter((e) => e.kind === "model")
  const lines = []
  if (t.recovered) lines.push(`<div class="runNote recovered">${icon("History")}已从检查点恢复 · 沿用已保存的工具结果</div>`)
  if (t.freshContext) lines.push('<div class="runNote">本轮开始使用新的服务端上下文，之前的记录仅供查看。</div>')
  if (t.mode === "background" && active) {
    lines.push(`<div class="runNote">${icon("Layers")}后台运行中 · 可切换对话或刷新页面</div>`)
  }
  if (t.status === "detached") {
    lines.push(`<div class="runNote"><button data-reconnect="${i}">重新连接原任务</button></div>`)
  }
  for (const [index, e] of events.entries()) {
    if (e.kind === "tool") {
      const sources = e.name === "web_search" && e.value && !e.error ? searchSources(e.value) : null
      const args = Object.keys(e.args ?? {}).length ? JSON.stringify(e.args) : ""
      const status = e.error ? (e.started ? "调用失败" : "未执行") + " · " + e.error.code
        : e.reused ? "复用本轮结果" : sources ? (e.collected ? "保留 " : "找到 ") + sources.length + " 条来源" :
          e.name === "web_fetch" && e.value ? (webResult(e.value)?.truncated ? "已读取部分正文" : "已读取正文") :
          e.value ?? (active ? (e.retries ? "重试中" : "执行中") : "未完成")
      lines.push(
        `<button class="inlineTool" data-trace="${i}" data-event="${index}">${icon("Wrench")}<code>${esc(e.name)}(${esc(args)})</code> <span class="${e.error ? "toolWarning" : ""}">${esc(status)}</span>${e.ms == null || e.error ? "" : '<span class="good">✓</span>'}${icon("ChevronRight")}</button>`,
      )
      if (sources?.length && !t.mock && !e.reused && t.outcome !== "degraded")
        lines.push(`<details class="searchSources"><summary>查看搜索来源 · Exa</summary>${sources.join("")}</details>`)
    } else {
      if (e.reasoning) {
        const open = e.open ?? (active && e === last && !e.text && !e.action)
        lines.push(`<details class="thought" data-event="${index}" ${open ? "open" : ""}>
          <summary>${icon("Brain")}${e.ms == null && active ? "思考中…" : "思考过程 · 第 " + e.step + " 步"}${icon("ChevronRight")}</summary>
          <div class="reason">${esc(e.reasoning)}</div></details>`)
      }
      if (e.text) lines.push('<div class="markdown">' + md.render(e.text) + "</div>")
    }
  }
  if (active && (!last || (!last.text && !last.reasoning && last.kind === "model"))) {
    lines.push(`<div class="waiting">${t.thinking ? "思考中…" : "正在生成…"}</div>`)
  }
  if (sop06 && !active && i === turns().length - 1 && (sop06.choices.length ||
      (t.mock === !live && t.tools?.some(n => cc06Names.has(n))))) {
    const buttons = sop06.choices.map((c, index) =>
      `<button type="button" data-choice="${index}">${icon("ReceiptText")}<span>${esc(c.label)}</span>${icon("ChevronRight")}</button>`).join("")
    lines.push(`<div class="sopPanel"><strong>CC06</strong> ${esc(sop06.hint)}${buttons}</div>`)
  }
  if (t.answer && last?.kind !== "model") lines.push('<div class="markdown">' + md.render(t.answer) + "</div>")
  if (t.error) lines.push(`<div class="failure">${esc(t.error)}</div>`)
  node.innerHTML = `<div class="ask">${esc(t.question)}</div>
    <div class="bot"><img src="/bee.svg" alt="">BeeHive <small>${esc(turnModel(t))}</small></div>
    <div class="response">${lines.join("")}
      <div class="rowActions">
        ${t.answer ? `<button aria-label="复制回答" title="复制回答" data-copy="${i}">${icon("Copy")}</button>` : ""}
        <button data-trace="${i}" title="查看本轮执行轨迹">${icon("Activity")}${steps.length} 步 · ${esc(active ? "运行中" : time(t.ms))}</button>
        ${!active && t.status !== "detached" && i === turns().length - 1 ? `<button title="再次发送这个问题" aria-label="再次发送" data-retry="${i}">${icon("RotateCcw")}</button>` : ""}
      </div>
    </div>`
  node.querySelectorAll("a").forEach((a) => {
    a.target = "_blank"
    a.rel = "noopener noreferrer"
  })
  node.querySelectorAll("details.thought").forEach((d) => {
    const ev = events[d.dataset.event]
    const reason = d.querySelector(".reason")
    reason.scrollTop = ev.scroll ?? (active && !ev.open ? reason.scrollHeight : 0)
    reason.onscroll = () => {
      if (ev.open) ev.scroll = reason.scrollTop
    }
    d.querySelector("summary").onclick = () => {
      ev.open = !d.open
      ev.scroll = 0
      reason.scrollTop = 0
    }
  })
  if (autoscroll) scrollEnd()
}
const line = (k, v) => `<div class="eventLine"><span>${esc(k)}</span><div>${esc(v)}</div></div>`
function block(k, v) {
  return `<div class="dataLabel">${k}<button data-code title="复制" aria-label="复制${k}">${icon("Copy")}</button></div><pre>${esc(v)}</pre>`
}
const rejectedReasons = {
  MODEL_LENGTH: "达到生成上限", MODEL_STREAM_SIZE_LIMIT: "流累计传输超限",
  MODEL_STREAM_LINE_LIMIT: "流单行过大", MODEL_STREAM_EVENT_LIMIT: "单个事件过大",
  MODEL_PAYLOAD_LIMIT: "有效内容超限", MODEL_TOOL_ARGS_LIMIT: "工具参数超限",
  STREAM_INTERRUPTED: "响应中断", MODEL_STREAM_IDLE: "没有事件或心跳", MODEL_STREAM_STALLED: "生成停滞",
  MODEL_HEADER_TIMEOUT: "等待响应头超时", MODEL_TIMEOUT: "模型超时", RESEARCH_TIMEOUT: "检索时间用尽",
  source_cap: "来源已满", fetch_cap: "请求的正文页数超出额度", batch_cap: "本步调用过多",
  turn_call_cap: "超出本轮剩余调用额度", protocol_batch_cap: "超出协议批次上限",
  empty_text: "回答为空", markup_in_text: "正文含工具标记", markup_in_reasoning: "思考中含工具标记",
  tool_scope_conflict: "请求了本步未提供的工具，整批未执行",
  tool_call_in_answer_only: "仅回答阶段仍在请求工具",
}
const recoveryActions = {
  correct_request: "调整工具请求", finalize: "结束检索并作答", regenerate: "重新生成回答",
  retry: "等待后重试模型请求", fallback: "保留来源", fail: "结束本轮", compact: "压缩上下文后重试",
}
function renderEvent(e, i, t) {
  const tool = e.kind === "tool"
  const open = expanded.has(i)
  const incomplete = e.ms == null
  const active = incomplete && t.status === "working"
  const duration = e.interrupted ? "服务中断" : active ? "运行中" : incomplete ? "未完成" : time(e.ms)
  const label = tool ? e.name : "模型调用 · 第 " + e.step + " 步"
  let detail = line("开始偏移", "+" + Math.round(e.offset) + " ms")
  let sub
  if (tool) {
    const outcome = e.reused ? "复用本轮结果" : e.error ? (e.started ? "调用失败" : "未执行") : incomplete ? (active ? "调用中" : "未完成") : "调用成功"
    sub = (e.source === "cc06" ? "MCP · CC06" : e.source === "exa" ? "MCP · Exa" :
      e.source === "history" ? "历史查询" : e.name === "tool_search" ? "工具检索" : "本地工具") + " · " + outcome + (e.retries ? " · 重试 " + e.retries + " 次" : "")
    detail += line("调用 ID", e.callId)
    if (e.args && e.name !== "tool_search") detail += block("输入参数", JSON.stringify(e.args, null, 2))
    if (e.discovery) {
      const d = e.discovery, flash = d.flash
      const method = { exact: "精确匹配", bm25: "本地 BM25", flash: "Flash 语义选择", fallback: "回退本地检索", empty: "未命中" }
      detail += line("检索方式", method[d.method] || d.method) + line("待选工具", d.candidates + " 个") +
        line("本次加载", d.loaded.join(", ") || "无") + line("新增声明估算", d.schemaTokens + " tokens")
      if (flash) detail += line("DeepSeek Flash", (flash.effort === "none" ? "关闭思考" : "低思考") +
        " · " + ({ ok: "成功", invalid: "输出无效", timeout: "超时", error: "请求失败" })[flash.outcome] +
        " · " + (flash.usage ? (flash.usage.input + flash.usage.output) + " tokens" : "用量未知"))
    }
    if (e.error) detail += line("错误码", e.error.code) + line("反馈给模型", e.error.message)
    if (e.value !== undefined && !e.discovery) {
      let result = e.value
      if (e.source === "cc06" || e.source === "exa") {
        try { result = JSON.stringify(JSON.parse(e.value), null, 2) } catch { /* 保留文本 */ }
      }
      detail += block(e.collected ? "回传模型的结果" : "返回结果", result)
    }
  } else {
    const usage = e.usage
    sub =
      e.action === "rejected" ? [rejectedReasons[e.reason] || rejectedReasons[e.code] || e.code, recoveryActions[e.nextAction]].filter(Boolean).join(" · ") :
      e.action === "answer"
        ? "生成最终回答"
        : e.action === "tool_calls"
          ? "同一步请求 " + e.count + " 次工具调用"
          : e.action === "tool_call"
          ? "请求工具 " + (t.events[i + 1]?.name || "")
          : active
            ? e.text
              ? "生成回答"
              : "等待模型响应"
            : "调用中断"
    detail +=
      line("模型", t.mock ? "本地规则" : t.model ?? "deepseek-flash") +
      (t.modelVersion ? line("版本", t.modelVersion) : "") +
      (t.reasoningEffort ? line("思考强度", e.plainTextRepair ? (efforts[models[t.model]?.efforts[0]] ?? "关闭") + "（纯文本补答）" : efforts[t.reasoningEffort] ?? t.reasoningEffort) : "") +
      line("阶段", ({ normal: "可调用工具", correct: "调整工具请求", final: "仅回答", repair: "关闭工具后补答" })[e.phase] || "常规") +
      line("输入消息", e.messages + " 条") +
      (e.disclosure ? line("本轮范围", ({ public: "公开检索 · 隐藏历史查询", local: "本地工具", history: "历史查询 · 暂停联网",
        history_unavailable: "历史查询未启用 · 暂停联网" })[e.disclosure]) : "") +
      line("本步可用工具", e.tools.join(", ") || "无") +
      (e.deferred ? line("暂缓加载", e.deferred + " 个工具") : "") +
      line("结束原因", e.finishReason || e.action || duration)
    if (e.stream) {
      const stream = e.stream
      detail += line("流式传输", stream.bytes.toLocaleString() + " 字节 · " + stream.frames.toLocaleString() + " 帧") +
        line("正文 / 推理 / 工具", [stream.textBytes, stream.reasoningBytes, stream.toolBytes].map(n => n.toLocaleString()).join(" / ") + " 字节") +
        line("首个增量", stream.firstDeltaMs == null ? "未收到" : time(stream.firstDeltaMs)) +
        line("最长无进展间隔", time(stream.maxGapMs))
    }
    if (e.context) {
      const c = e.context
      detail += line("预估输入", c.estimated.toLocaleString() + " / " + c.budget.toLocaleString() + " tokens") +
        line("计量方式", c.meter === "usage" ? "上一请求用量校准 · +" + (c.adjustment || 0).toLocaleString() + " tokens" : "本地估算") +
        (usage?.input > 0 ? line("实际输入 − 预估", (usage.input - c.estimated).toLocaleString(undefined, { signDisplay: "exceptZero" }) + " tokens") : "") +
        line("工作窗口", c.window.toLocaleString() + " tokens") +
        line("输出预留", (c.reserve ?? c.output).toLocaleString() + " tokens") +
        line("单次生成上限", c.output.toLocaleString() + " tokens") +
        (c.headroom != null ? line("安全余量", c.headroom.toLocaleString() + " tokens") : "") +
        (c.keep != null ? line("近期保留目标", c.keep.toLocaleString() + " tokens") : "") +
        line("历史摘要", c.archived + " 轮已存档 · 本步压缩 " + c.condensed + " 轮") +
        line("工具结果剪枝", c.pruned + " 条") + line("个人记忆", "召回 " + c.recalled + " 条")
      if (c.before > c.estimated) detail += line("预计节省", (c.before - c.estimated).toLocaleString() + " tokens")
      if (c.overflow) detail += line("上下文溢出", "已收紧预算")
      if (c.auto) {
        const usage = c.auto.usage
        const reason = { timeout: "剩余时间不足", error: "提炼失败", no_savings: "未减少输入" }[c.auto.stopped]
        detail += line("自动提炼", (c.auto.outcome === "model" ? c.auto.turns + " 轮" : "已使用本地策略") +
          " · " + (c.auto.attempts || 1) + " 次" + (c.auto.trigger === "storage" ? " · 接近工作历史上限" : "") +
          (reason ? " · " + reason : "") +
          " · " + time(c.auto.ms) + (usage ? " · " + (usage.input + usage.output) + " tokens" : ""))
      }
    }
    if (e.action === "rejected") {
      detail += line("拒绝原因", [e.code, e.reason].filter(Boolean).join(" / "))
      if (e.requestedCalls != null) detail += line("请求 / 本步额度", e.requestedCalls + " / " + e.batchCapacity + " 次")
      if (e.remainingSources != null) {
        detail += line("可新增来源", e.remainingSources + " 条")
        if (e.requestedFetches != null) detail += line("请求正文 / 剩余", e.requestedFetches + " / " + e.remainingFetches + " 页")
      }
    }
    if (usage)
      detail +=
        line("输入 / 输出", usage.input + " / " + usage.output + " tokens") +
        line("思考 tokens", usage.reasoning) +
        line("模型请求 ID", usage.requestId)
    if (e.reasoning)
      detail += '<span class="dataLabel">思考过程</span><div class="reason">' + esc(e.reasoning) + "</div>"
    if (e.text) detail += block("模型输出", e.text)
  }
  return `<div class="event ${open ? "expanded" : ""}"><span class="marker ${e.error ? "err" : tool ? "tool" : ""}">${icon(tool ? "Wrench" : "Brain")}</span>
    <div class="eventBody"><button data-expand="${i}" class="eventTitle" aria-expanded="${open}">${esc(label)}<small>${esc(duration)}</small><span class="chev">${icon("ChevronRight")}</span></button>
      <div class="eventSub">${esc(sub)}</div>${open ? '<div class="eventDetails">' + detail + "</div>" : ""}
    </div></div>`
}
function renderTrace() {
  if (!visibleTrace()) return
  const t = turns()[selected]
  $("download").disabled = !t || t.status === "working"
  if (!t) {
    $("trace").innerHTML =
      `<div class="blank">${icon("ListTree")}<b>等待第一条消息</b>模型步骤与工具调用会显示在这里。<br><button data-prompt="现在几点了？">试试查询时间 ${icon("ArrowUpRight")}</button></div>`
    return
  }
  const models = t.events.filter((e) => e.kind === "model")
  const executions = t.events.filter(e => e.kind === "tool" && e.started !== false).length
  const issues = t.events.filter(e => e.error).length
  const discoveryTokens = t.events.reduce((sum, e) => sum + (e.discovery?.flash?.usage?.input || 0) + (e.discovery?.flash?.usage?.output || 0), 0)
  const tokens = discoveryTokens + models.reduce((sum, e) => sum + (e.usage?.input || 0) + (e.usage?.output || 0)
    + (e.context?.auto?.usage?.input || 0) + (e.context?.auto?.usage?.output || 0), 0)
  const context = models[models.length - 1]?.context
  const complete = t.status === "done"
  const meta = t.metrics
  const degraded = t.outcome === "degraded"
  const missingDiscovery = t.events.some(e => e.name === "tool_search" && e.started &&
    (!e.discovery || (e.discovery.flash && !e.discovery.flash.usage)))
  const partialUsage = !t.mock && t.status !== "working" &&
    (meta ? !meta.usageComplete : missingDiscovery || models.some(e => !e.usage))
  const oldTop = $("trace").scrollTop
  $("trace").innerHTML = `<div class="traceNav">
    <button class="icon" aria-label="上一轮" data-select="-1" ${selected === 0 ? "disabled" : ""}>${icon("ChevronLeft")}</button>
    第 ${selected + 1} 轮
    <button class="icon" aria-label="下一轮" data-select="1" ${selected === turns().length - 1 ? "disabled" : ""}>${icon("ChevronRight")}</button>
    <span class="badge ${degraded ? "stopped" : t.status}">${degraded ? "仅返回来源" : statusText[t.status]}</span></div>
    <div class="traceLabel" title="${esc(t.question)}">${esc(t.question)}</div>
    ${t.traceId ? `<button class="traceId" data-log-id="${esc(t.traceId)}" aria-label="复制完整日志 ID" title="复制日志 ID · ${esc(t.traceId)}">日志 ID <code>${esc(t.traceId.slice(0, 8))}…${esc(t.traceId.slice(-4))}</code>${icon("Copy")}</button>` : ""}
    ${t.runId ? line(t.mode === "background" ? "后台执行" : "前台执行", t.runId.slice(0, 8) + "… · 序号 " + t.seq) : ""}
    <div class="metrics">
      <div><small>总耗时</small><b id="duration">${esc(time(t.ms))}</b></div>
      <div><small>工具调用</small><b>${executions} 次</b></div>
      <div><small>${partialUsage ? "已知 Tokens" : "Tokens"}</small><b>${tokens || "—"}</b></div>
    </div>
    ${partialUsage ? '<div class="toolWarning">用量不完整，合计仅含已上报的步骤。</div>' : ""}
    ${t.checkpointSkipped ? '<div class="toolWarning">检查点过大，本批无法在重启后续答。</div>' : ""}
    ${context ? `<div class="contextMeter">
      <div><span>本步上下文估算</span><span>${context.estimated.toLocaleString()} / ${context.budget.toLocaleString()}</span></div>
      <meter aria-label="本步输入占压缩阈值" value="${Number(context.estimated)}" max="${Number(context.budget)}"></meter>
      <small>压缩 ${context.archived + context.condensed} 轮 · 剪枝 ${context.pruned} 条 · 记忆 ${context.recalled} 条</small>
    </div>` : ""}
    ${meta?.profile === "web" ? line("检索 / 读正文", meta.searches + " / " + meta.fetches + " 次") +
      line("去重后来源", meta.sources + " 条 · " + meta.clippedSnippets + " 条摘要已裁剪") +
      (meta.clippedPages ? line("正文已裁剪", meta.clippedPages + " 页") : "") : ""}
    ${meta && !t.mock ? line("模型费用估算", !meta.usageComplete ? "用量不完整" : meta.costCny == null ?
      "缺少单价或缓存用量" : "¥" + Number(meta.costCny).toFixed(6)) : ""}
    ${meta?.rejected ? `<div class="toolWarning">有 ${esc(meta.rejected)} 次模型输出未被采纳</div>` : ""}
    ${issues ? `<div class="toolWarning">工具异常 ${issues} 次 · 详见调用明细</div>` : ""}
    <div class="sectionName">调用明细<button id="expandAll">${expanded.size === t.events.length ? "全部收起" : "全部展开"}</button></div>
    <div>${t.events.map((e, i) => renderEvent(e, i, t)).join("")}
      ${t.status === "working" ? "" : `<div class="event"><span class="marker ${complete ? "end" : "err"}">${icon(complete ? "CircleCheck" : "CircleX")}</span><div class="eventBody"><div class="eventTitle">${degraded ? "未生成综合回答，已保留来源" : complete ? "回答完成" : statusText[t.status]}</div><div class="eventSub">${esc(t.error || "本轮共 " + models.length + " 次模型调用")}</div></div></div>`}
    </div>`
  $("trace").scrollTop = oldTop
}

function receive(t, data) {
  const last = t.events[t.events.length - 1]
  t.ms = data.offset ?? t.ms
  switch (data.type) {
    case "checkpoint_skipped":
      t.checkpointSkipped = true
      break
    case "run_recovered":
      t.recovered = true
      if (last?.kind === "model" && !last.action) {
        last.text = last.reasoning = ""
        last.interrupted = true
      }
      break
    case "model_start":
      t.events.push({
        kind: "model",
        step: data.step,
        offset: data.offset,
        phase: data.phase,
        disclosure: data.disclosure,
        deferred: data.deferred,
        context: data.context,
        plainTextRepair: data.plainTextRepair,
        messages: data.messages,
        tools: data.tools,
        text: "",
        reasoning: "",
      })
      break
    case "delta":
      if (last?.kind !== "model" || last.action || (data.attemptId != null && data.attemptId !== last.step)) break
      if (data.field === "reasoning" && last.reasoning.length > 32768) break
      if (data.field === "text" || data.field === "reasoning") last[data.field] += data.value
      if (last.reasoning.length > 32768) last.reasoning = last.reasoning.slice(0, 32768) + "…（仅展示部分思考过程）"
      break
    case "usage":
      last.usage = data
      break
    case "model_end":
      Object.assign(last, { stream: data.stream, ms: data.ms, action: data.action, count: data.count, code: data.code,
        reason: data.reason, nextAction: data.nextAction, finishReason: data.finishReason,
        requestedCalls: data.requestedCalls, batchCapacity: data.batchCapacity, remainingSources: data.remainingSources,
        requestedFetches: data.requestedFetches, remainingFetches: data.remainingFetches })
      if (data.action === "rejected") last.text = last.reasoning = ""
      break
    case "tool_reused":
      t.events.push({ kind: "tool", name: data.name, step: data.step, args: data.args,
        source: toolSource(data.name), callId: data.callId,
        started: false, reused: true, value: data.value, ms: 0, offset: data.offset })
      break
    case "tool_start":
    case "tool_error":
      if (data.type === "tool_error" && data.started) {
        Object.assign(toolEvent(t, data), { ms: data.ms, error: data.error })
        break
      }
      if (t === turns()[selected]) expanded.add(t.events.length)
      t.events.push({
        kind: "tool",
        source: toolSource(data.name),
        step: data.step,
        name: data.name,
        callId: data.callId,
        started: data.type === "tool_start",
        error: data.error,
        ms: data.ms,
        args: data.args,
        offset: data.offset,
      })
      break
    case "tool_retry": {
      const event = toolEvent(t, data)
      event.retries = (event.retries || 0) + 1
      break
    }
    case "tool_end":
      Object.assign(toolEvent(t, data), { ms: data.ms, value: data.value, discovery: data.discovery })
      break
    case "done":
      if (data.sop06 && t === turns()[turns().length - 1] && t.mock === !live) sop06 = data.sop06
      t.outcome = data.outcome
      t.metrics = data.metrics
      if (!t.mock && data.metrics?.modelVersion) {
        t.model = data.metrics.model
        t.modelVersion = data.metrics.modelVersion
        t.reasoningEffort = data.metrics.reasoningEffort
      }
      // 流中的 tool_end 仍是单个查询的候选集。结算时改用实际进入模型历史的去重结果。
      const searches = data.messages.filter(m => m.type === "tool_result" && m.name === "web_search" && !m.error)
      for (const event of t.events) {
        if (event.name !== "web_search" || event.error) continue
        const index = searches.findIndex(m => m.callId === event.callId)
        if (index >= 0) Object.assign(event, { value: searches.splice(index, 1)[0].value, collected: true })
      }
      t.answer = data.messages[data.messages.length - 1].text
      if (last?.kind === "model") last.text = t.answer
      t.status = "done"
      break
    case "cancelled":
    case "error":
      if (last?.kind === "model" && !last.action) last.text = last.reasoning = ""
      t.status = data.type === "cancelled" ? "stopped" : "failed"
      t.error = data.message
      break
  }
}

function toolEvent(turn, data) {
  const event = turn.events.find(e => e.kind === "tool" && e.step === data.step && e.callId === data.callId)
  if (!event || event.ms != null) throw new Error("工具事件与调用记录不匹配")
  return event
}

async function submit(question, { tool, ...input } = {}) {
  question = question.trim()
  if (!question || running) return
  const command = question.match(/^\/(memory|remember|compact)(?:\s+([\s\S]*))?$/i)
  if (command) {
    const name = command[1].toLowerCase()
    memoryPanel.open(name, name === "remember" ? command[2] : undefined)
    autoSize("")
    return
  }
  if (live && (!models[model] || !efforts[effort])) return toast("模型配置尚未加载，请检查服务连接")
  if (live && !configured.has(models[model].provider)) return providerPanel.open(true, models[model].provider)
  if (sop06?.phase === "backup" && !input.backupAnswer) return toast("请在工具面板提交本题答案")
  if (tool && !selectedTools().includes(tool)) return toast("请先在工具面板启用 " + tool)
  stateVersion++
  closeMenus()
  closeNav()
  if (!current) current = { id: crypto.randomUUID(), title: question.slice(0, 64), turns: [] }
  chats = [current, ...chats.filter((c) => c !== current)]
  const t = {
    freshContext: !runClient.session(current, !live) && turns().some(t => t.mock === !live && t.status === "done"),
    mode: $("background").checked ? "background" : "foreground",
    messageId: crypto.randomUUID(),
    question,
    events: [],
    status: "working",
    answer: "",
    ms: 0,
    startedAt: new Date().toISOString(),
    mock: !live,
    thinking: live && effort !== "none",
    ...(live && models[model].provider === "deepseek" && { toolSearchFlash: $("toolSearchFlash").value }),
    ...(live ? { model, modelVersion: models[model].version, reasoningEffort: effort } : {}),
    tools: tool ? [tool] : selectedTools(),
  }
  // 一次性客服凭据只用于首次提交。恢复只查询原来的执行，不能重发操作。
  resetToolInputs()
  turns().push(t)
  $("main").classList.remove("empty")
  $("search").value = ""
  autoSize("")
  autoscroll = true
  renderChat()
  selectTrace(turns().length - 1)
  showTrace(!drawer.matches && (tracePreference ?? true))
  watch(current, t, input)
}

async function watch(chat, t, input) {
  if (connections.has(chat)) return
  const i = chat.turns.indexOf(t)
  t.status = "working"
  delete t.error
  delete t.checkpointSkipped
  let redraw
  const visible = () => current === chat && running === connection && chat.turns[i] === t
  const connection = runClient.connect(chat, t, {
    receive, persist, notify: toast,
    redraw() {
      if (!visible() || redraw) return
      redraw = setTimeout(() => {
        redraw = null
        if (!visible()) return
        renderTurn(t, i)
        if (selected === i) renderTrace()
      }, 66)
    },
  })
  connections.set(chat, connection)
  if (current === chat) {
    running = connection
    live = !t.mock
    lock(true)
    renderTurn(t, i)
  }
  renderNav()
  persist()
  const timer = setInterval(() => {
    if (visible() && selected === i && $("duration")) $("duration").textContent = time(Date.now() - Date.parse(t.startedAt))
  }, 250)
  try {
    await connection.follow(input)
  } catch (error) {
    t.status = "failed"
    t.error = error.message
  } finally {
    clearInterval(timer)
    clearTimeout(redraw)
    if (connections.get(chat) !== connection) return
    connections.delete(chat)
    if (t.status !== "done" && t.events.some(e => e.kind === "tool" && e.source === "cc06" && e.started && e.ms == null)) {
      t.error += "。客服操作可能已生效，请核对状态后再决定是否重新提交。"
    }
    if (visible()) {
      running = null
      renderTurn(t, i)
      renderTrace()
      lock(false)
      if (t.tools.some(n => cc06Names.has(n))) refreshSop06()
      if (!narrow.matches && !document.querySelector("dialog[open]")) $("question").focus()
    }
    renderNav()
    persist()
  }
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text)
    toast("已复制")
  } catch {
    toast("复制失败，请手动选择内容")
  }
}
$("download").onclick = () => {
  const t = turns()[selected]
  const link = document.createElement("a")
  // 只导出当前轮次，排除旧版模型历史和界面状态，会话访问凭证留在 chat 上。
  const { messages, events, ...trace } = t
  trace.events = events.map(({ open, scroll, ...event }) => event)
  const url = URL.createObjectURL(new Blob([JSON.stringify(trace, null, 2)], { type: "application/json" }))
  link.href = url
  link.download = "beehive-trace-" + (selected + 1) + ".json"
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
$("composer").onsubmit = (e) => {
  e.preventDefault()
  if (running) running.cancel()
  else submit($("question").value)
}
$("question").oninput = () => autoSize()
$("question").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault()
    if (!running) submit(e.target.value)
  }
}
$("search").oninput = renderNav
$("log").onscroll = (e) => {
  const log = e.target
  autoscroll = log.scrollHeight - log.clientHeight - log.scrollTop < 80
}
$("think").onclick = () => toggleMenu("think", "effortMenu")
$("openSettings").onclick = () => {
  updateMode()
  providerPanel.open()
}
$("closeSettings").onclick = () => $("settings").close()
$("generalSettings").onchange = () => {
  saveSettings()
  updateMode()
}
window.addEventListener("storage", e => {
  if (e.key !== settingsKey && e.key !== null) return
  loadSettings()
  updateMode()
})
$("toolList").onchange = updateMode
$("cc06Inputs").onkeydown = e => {
  // 凭证框与聊天框共用表单，避免按回车时误发聊天草稿。
  if (e.key === "Enter" && e.target.tagName === "INPUT" && !e.isComposing) e.preventDefault()
}
$("submitCredential").onclick = () => {
  // 只有显式提交才读取当前核验项。隐藏字段可能被自动填充，不能用字段值推断操作。
  if ($("toolMenu").hidden || $("submitCredential").hidden) return
  if (!$("idRow").hidden) {
    const idNumber = $("idNumber").value
    if (!/^\d{16}$/.test(idNumber)) return toast("请输入 16 位模拟证件号")
    submit("识别测试客户", { tool: "identify_customer", idNumber })
  } else if (!$("otpRow").hidden) {
    const otp = $("otp").value
    if (!/^\d{6}$/.test(otp)) return toast("请输入 6 位模拟验证码")
    submit("提交模拟验证码", { tool: "verify_otp", otp })
  } else if (!$("backupRow").hidden) {
    const backupAnswer = $("backupAnswer").value
    if (!backupAnswer.trim()) return toast("请先填写备用核验答案")
    submit("提交备用核验答案", { tool: "backup_verification", backupAnswer })
  }
}
$("approveSms").onclick = () => submit("发送模拟验证码", { tool: "send_otp", approvedAction: "send_otp" })
$("startBackup").onclick = () => submit("开始备用核验", { tool: "backup_verification", smsUnavailable: true })
$("approveHandoff").onclick = () => submit("我确认申请转人工处理本次业务。", {
  tool: "request_human_handoff", approvedAction: "request_human_handoff",
})
$("modeButton").onclick = () => {
  toggleMenu("modeButton", "modeMenu")
  if (!$("modeMenu").hidden) $("modeMenu").querySelector(".selected")?.scrollIntoView({ block: "nearest" })
}
$("toolButton").onclick = () => toggleMenu("toolButton", "toolMenu")
$("newChat").onclick = () => goTo(null)
$("hideNav").onclick = () => (narrow.matches ? closeNav() : document.body.classList.add("collapsed"))
$("openNav").onclick = () => {
  document.body.classList.remove("collapsed")
  if (narrow.matches) document.body.classList.add("navOpen")
  updateShade()
}
$("toggleTrace").onclick = () => showTrace(!visibleTrace(), true)
$("closeTrace").onclick = () => showTrace(false, true)
$("shade").onclick = () => {
  closeNav()
  if (drawer.matches) showTrace(false)
}
drawer.onchange = () => showTrace(!drawer.matches && !!current && tracePreference !== false)
narrow.onchange = closeNav
$("help").onclick = () =>
  dialog("使用指南", [
    "在设置的「模型服务」中配置密钥，左上角选择模型。输入框内可以选择当前模型支持的思考强度。模拟模型不会请求在线模型，启用 CC06 后仍会调用本机服务。请只使用合成数据。",
    "试试「洛杉矶和纽约现在几点？」或「2026/01/15 是星期几？」。在模拟模式下，展开「执行轨迹」可查看同一步的两次查询，或日期格式修正过程。",
    "对话记录和访问凭证保存在当前标签页。服务端普通在线会话最多保留 128 轮、512 条消息、约 120 万字符，模拟和客服会话最多 12 轮。切换在线模型后，按所选模型的预算发送对话上下文、工具结果和召回的记忆。",
    "在侧栏「设置」中管理联网搜索和后台运行，两项默认开启。联网搜索会向 Exa 发送检索词和网页链接。客服对话自动暂停联网。模拟模型可用「搜索」加公开关键词进行检索。",
    "普通在线对话通过 tool_search 按需加载工具，工具搜索只在本轮生效。DeepSeek 可使用 Flash 区分本地难以判断的候选。",
    "工具数量含设置中启用的联网工具。展开执行轨迹可查看每一步实际提供的工具。要找旧对话，可输入「/history 上次约定的端口」。查询历史的这一轮不会联网。",
    "后台运行允许切换对话或刷新页面，停止按钮会主动取消任务。恢复时只使用已完整保存的工具结果。缺少回执时，请先核对执行轨迹。",
    "在「记忆与上下文」里保存跨会话偏好，输入 /memory 可直接打开。输入 /compact 管理本对话摘要。客服会话不使用个人记忆。",
    "按 ⌘ / Ctrl + K 新建对话，Enter 发送，Shift + Enter 换行。",
  ])
$("cancel").onclick = () => $("dialog").close()
document.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]")) return
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault()
    goTo(null)
  }
  if (e.key === "Escape") {
    closeMenus()
    closeNav()
    if (drawer.matches) showTrace(false)
  }
})
document.addEventListener("click", (e) => {
  if (!e.target.closest(".control")) closeMenus()
  const button = e.target.closest("button")
  if (!button) return
  const d = button.dataset
  if (!running && (d.model || d.effort)) {
    const wasLive = live
    if (d.model) {
      live = d.model !== "mock"
      if (live) {
        model = d.model
        updateEfforts()
      }
    }
    if (d.effort) effort = d.effort
    if (wasLive !== live) {
      refreshSop06()
      resetToolInputs(true)
      renderChat()
    } else updateMode()
    persist()
    closeMenus()
    $("question").focus()
  }
  if (d.chat) goTo(chats.find((c) => c.id === d.chat))
  if (d.delete) {
    const target = chats.find(c => c.id === d.delete)
    if (!target || connections.has(target)) return toast("请先停止这段对话中正在执行的任务")
    dialog("删除这段对话？", ["这会移除标签页中的对话、执行轨迹和对应的服务端会话。"], async () => {
      try { await runClient.remove(target) } catch (err) { return toast("删除失败，" + err.message) }
      chats = chats.filter((c) => c.id !== d.delete)
      if (current?.id === d.delete) goTo(null)
      else {
        renderNav()
        persist()
      }
    })
  }
  if (d.prompt) {
    autoSize(d.prompt)
    $("question").focus()
  }
  if (d.choice !== undefined) {
    const entry = sop06?.choices[Number(d.choice)]
    if (entry) submit("确认并查询 " + entry.label, { tool: "query_transactions", transactionChoice: entry.choice })
  }
  if (d.reconnect !== undefined && current && !running) watch(current, turns()[Number(d.reconnect)])
  if (d.retry !== undefined) submit(turns()[Number(d.retry)].question)
  if (d.copy !== undefined) copy(turns()[Number(d.copy)].answer)
  if (d.logId) copy(d.logId)
  if (d.code !== undefined) copy(button.parentElement.nextElementSibling.textContent)
  if (d.trace !== undefined) {
    selectTrace(Number(d.trace))
    showTrace(true, true)
    if (d.event !== undefined)
      $("trace").querySelectorAll(".event")[Number(d.event)]?.scrollIntoView({ block: "nearest" })
  }
  if (d.select) selectTrace(selected + Number(d.select))
  if (d.expand !== undefined) {
    const index = Number(d.expand)
    if (expanded.has(index)) expanded.delete(index)
    else expanded.add(index)
    renderTrace()
  }
  if (button.id === "expandAll") {
    const all = turns()[selected].events.map((_, i) => i)
    expanded = new Set(expanded.size === all.length ? [] : all)
    renderTrace()
  }
})

providerPanel.init()
loadSettings()
restore()
goTo(current)
for (const chat of chats) {
  const t = chat.turns[chat.turns.length - 1]
  if (t?.messageId && ["working", "detached"].includes(t.status)) watch(chat, t)
}
updateMode()
fetch("/api/status")
  .then((r) => r.json())
  .then((status) => {
    setModelOptions(status)
    persistentEnabled = !!status.persistent
    searchDefault = status.toolSearch?.flash ?? "off"
    $("toolSearchFlash").disabled = searchDefault === "off"
    if (searchDefault === "off") $("toolSearchHelp").textContent = "服务端已关闭 Flash 辅助选择，仅使用本地检索。"
    loadSettings()
    $("storageInfo").hidden = false
    $("storageInfo").textContent = status.persistent
      ? "普通会话与工具结果在本机保存 7 天（按最后访问计）。保留当前标签页，重启后可继续对话。启用客服工具后，该会话改为仅内存保存。"
      : "当前仅在内存中保存会话，服务重启后上下文将失效。"
    const row = tool => `
      <label><span><b>${esc(tool.name)}</b>${tool.deferred ? " · 按需加载" : ""}<small>${esc(tool.description)}</small></span>
        <input type="checkbox" value="${esc(tool.name)}" ${tool.source === "cc06" ? "data-cc06" : tool.source === "history" ? "data-history checked" : "checked"}>
      </label>`
    const cc06 = status.tools.filter(t => t.source === "cc06")
    const historyTools = status.tools.filter(t => t.source === "history")
    historyTools.forEach(tool => historyNames.add(tool.name))
    cc06.forEach(tool => cc06Names.add(tool.name))
    webTools = status.tools.filter(t => t.source === "exa" && ["web_search", "web_fetch"].includes(t.name)).map(t => t.name)
    if (!webTools.includes("web_search")) webTools = []
    $("toolList").innerHTML = status.tools.filter(t => t.source === "native").map(row).join("") +
      (historyTools.length ? '<span class="menuLabel">历史查询 · 只读<small>问旧对话时按需提供，暂停本轮联网。可用 /history 明确指定。命中内容会发送给当前模型。</small></span>' + historyTools.map(row).join("") : "") +
      (cc06.length ? `<span class="menuLabel cc06Header">BumbleBee · CC06（${cc06.length}）<small>仅限模拟客户。灰色工具在当前阶段不可用，转人工仅支持在线模式。</small></span>` + cc06.map(row).join("") :
        status.cc06Unavailable ? '<span class="menuLabel cc06Header">CC06 连接失败，请检查 Hub 后重启 BeeHive。</span>' : "")
    refreshSop06()
    renderChat()
    renderTrace()
  })
  .catch(() => {
    $("health").textContent = "本地服务不可用"
  })
