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
const statusText = { working: "运行中", done: "已完成", stopped: "已停止", failed: "失败" }
const narrow = matchMedia("(max-width: 820px)")
const drawer = matchMedia("(max-width: 1030px)")
const storageKey = "beehive.tab.v1"
const cc06Names = new Set()
let chats = [],
  current = null,
  selected = -1,
  expanded = new Set()
let live = true,
  thinking = true,
  running = null,
  toastTimer,
  autoscroll = true
let tracePreference = null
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
    sessionStorage.setItem(storageKey, JSON.stringify({ chats, id: current?.id }))
  } catch {
    toast("浏览器存储已满，本次更新仅保留在内存中")
  }
}
function restore() {
  try {
    const data = JSON.parse(sessionStorage.getItem(storageKey))
    if (data) {
      chats = data.chats
      current = chats.find((c) => c.id === data.id) ?? null
    }
  } catch {
    chats = []
  }
}
function closeMenus() {
  for (const [button, menu] of [
    ["modeButton", "modeMenu"],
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
function selectedTools() {
  return Array.from($("toolList").querySelectorAll("input:checked"), input => input.value)
}
function resetCc06(all = false) {
  $("idNumber").value = $("otp").value = ""
  for (const box of $("toolList").querySelectorAll("[data-cc06]")) {
    if (all || ["send_otp", "request_human_handoff"].includes(box.value)) box.checked = false
  }
  updateMode()
}
function updateMode() {
  $("mode").textContent = live ? "DeepSeek Flash" : "模拟模型"
  $("think").disabled = !live || Boolean(running)
  $("think").setAttribute("aria-pressed", String(thinking && live))
  $("think").title = live ? "显示 DeepSeek 返回的思考内容" : "模拟模型不提供深度思考"
  const names = selectedTools()
  $("toolCount").textContent = "工具 " + names.length
  $("idRow").hidden = !names.includes("identify_customer")
  $("otpRow").hidden = !names.includes("verify_otp")
  $("cc06Inputs").hidden = $("idRow").hidden && $("otpRow").hidden
  if ($("idRow").hidden) $("idNumber").value = ""
  if ($("otpRow").hidden) $("otp").value = ""
  document
    .querySelectorAll("[data-mode]")
    .forEach((el) => el.classList.toggle("selected", (el.dataset.mode === "live") === live))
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
      <button data-chat="${c.id}" title="${esc(c.title)}">${icon("MessageSquare")}<span>${esc(c.title)}</span></button>
      <button data-delete="${c.id}" class="del" aria-label="删除对话" title="删除对话">${icon("Trash2")}</button>
    </div>`,
      )
      .join("") || `<div class="none">${query ? "未找到匹配的对话" : "暂无历史对话"}</div>`
}
function goTo(chat) {
  if (running) return toast("请先停止当前回答")
  current = chat
  resetCc06(true)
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
  $("modeButton").disabled = $("toolButton").disabled = active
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
function renderTurn(t, i) {
  const node = $("turn" + i)
  const events = t.events
  const last = events[events.length - 1]
  const active = t.status === "working"
  const steps = events.filter((e) => e.kind === "model")
  const lines = []
  for (const [index, e] of events.entries()) {
    if (e.kind === "tool") {
      const args = Object.keys(e.args ?? {}).length ? JSON.stringify(e.args) : ""
      const status = e.error ? (e.started ? "调用失败" : "未执行") + " · " + e.error.code
        : e.value ?? (active ? (e.retries ? "重试中" : "执行中") : "未完成")
      lines.push(
        `<button class="inlineTool" data-trace="${i}" data-event="${index}">${icon("Wrench")}<code>${esc(e.name)}(${esc(args)})</code> <span class="${e.error ? "toolWarning" : ""}">${esc(status)}</span>${e.ms == null || e.error ? "" : '<span class="good">✓</span>'}${icon("ChevronRight")}</button>`,
      )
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
  if (t.error) lines.push(`<div class="failure">${esc(t.error)}</div>`)
  node.innerHTML = `<div class="ask">${esc(t.question)}</div>
    <div class="bot"><img src="/bee.svg" alt="">BeeHive <small>${t.mock ? "模拟模型" : "DeepSeek Flash"}</small></div>
    <div class="response">${lines.join("")}
      <div class="rowActions">
        ${t.answer ? `<button aria-label="复制回答" title="复制回答" data-copy="${i}">${icon("Copy")}</button>` : ""}
        <button data-trace="${i}" title="查看本轮执行轨迹">${icon("Activity")}${steps.length} 步 · ${esc(active ? "运行中" : time(t.ms))}</button>
        ${!active && i === turns().length - 1 ? `<button title="再次发送这个问题" aria-label="再次发送" data-retry="${i}">${icon("RotateCcw")}</button>` : ""}
      </div>
    </div>`
  node.querySelectorAll("a").forEach((a) => {
    a.target = "_blank"
    a.rel = "noopener noreferrer"
  })
  node.querySelectorAll("details").forEach((d) => {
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
function renderEvent(e, i, t) {
  const tool = e.kind === "tool"
  const open = expanded.has(i)
  const incomplete = e.ms == null
  const active = incomplete && t.status === "working"
  const duration = active ? "运行中" : incomplete ? "未完成" : time(e.ms)
  const label = tool ? e.name : "模型调用 · 第 " + e.step + " 步"
  let detail = line("开始偏移", "+" + Math.round(e.offset) + " ms")
  let sub
  if (tool) {
    const outcome = e.error ? (e.started ? "调用失败" : "未执行") : incomplete ? (active ? "调用中" : "未完成") : "调用成功"
    sub = (e.source === "cc06" ? "MCP · CC06" : "本地工具") + " · " + outcome + (e.retries ? " · 重试 " + e.retries + " 次" : "")
    detail += line("调用 ID", e.callId)
    if (e.args) detail += block("输入参数", JSON.stringify(e.args, null, 2))
    if (e.error) detail += line("错误码", e.error.code) + line("反馈给模型", e.error.message)
    if (e.value !== undefined) {
      let result = e.value
      if (e.source === "cc06") {
        try { result = JSON.stringify(JSON.parse(e.value), null, 2) } catch { /* 保留文本 */ }
      }
      detail += block("返回结果", result)
    }
  } else {
    const usage = e.usage
    sub =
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
      line("模型", t.mock ? "本地规则" : "deepseek-flash") +
      line("输入消息", e.messages + " 条") +
      line("可用工具", e.tools.join(", ") || "无") +
      line("结束原因", e.action || duration)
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
  const tokens = models.reduce((sum, e) => sum + (e.usage?.input || 0) + (e.usage?.output || 0), 0)
  const complete = t.status === "done"
  const oldTop = $("trace").scrollTop
  $("trace").innerHTML = `<div class="traceNav">
    <button class="icon" aria-label="上一轮" data-select="-1" ${selected === 0 ? "disabled" : ""}>${icon("ChevronLeft")}</button>
    第 ${selected + 1} 轮
    <button class="icon" aria-label="下一轮" data-select="1" ${selected === turns().length - 1 ? "disabled" : ""}>${icon("ChevronRight")}</button>
    <span class="badge ${t.status}">${statusText[t.status]}</span></div>
    <div class="traceLabel" title="${esc(t.question)}">${esc(t.question)}</div>
    ${t.traceId ? `<button class="traceId" data-log-id="${esc(t.traceId)}" aria-label="复制完整日志 ID" title="复制日志 ID · ${esc(t.traceId)}">日志 ID <code>${esc(t.traceId.slice(0, 8))}…${esc(t.traceId.slice(-4))}</code>${icon("Copy")}</button>` : ""}
    <div class="metrics">
      <div><small>总耗时</small><b id="duration">${esc(time(t.ms))}</b></div>
      <div><small>工具调用</small><b>${executions} 次</b></div>
      <div><small>Tokens</small><b>${tokens || "—"}</b></div>
    </div>
    ${issues ? `<div class="toolWarning">工具异常 ${issues} 次 · 详见调用明细</div>` : ""}
    <div class="sectionName">调用明细<button id="expandAll">${expanded.size === t.events.length ? "全部收起" : "全部展开"}</button></div>
    <div>${t.events.map((e, i) => renderEvent(e, i, t)).join("")}
      ${t.status === "working" ? "" : `<div class="event"><span class="marker ${complete ? "end" : "err"}">${icon(complete ? "CircleCheck" : "CircleX")}</span><div class="eventBody"><div class="eventTitle">${complete ? "回答完成" : statusText[t.status]}</div><div class="eventSub">${esc(t.error || "本轮共 " + models.length + " 次模型调用")}</div></div></div>`}
    </div>`
  $("trace").scrollTop = oldTop
}

function receive(t, data) {
  const last = t.events[t.events.length - 1]
  t.ms = data.offset ?? t.ms
  switch (data.type) {
    case "model_start":
      t.events.push({
        kind: "model",
        step: data.step,
        offset: data.offset,
        messages: data.messages,
        tools: data.tools,
        text: "",
        reasoning: "",
      })
      break
    case "delta":
      last[data.field] += data.value
      break
    case "usage":
      last.usage = data
      break
    case "model_end":
      Object.assign(last, { ms: data.ms, action: data.action, count: data.count })
      break
    case "tool_start":
    case "tool_error":
      if (data.type === "tool_error" && data.started) {
        Object.assign(toolEvent(t, data), { ms: data.ms, error: data.error })
        break
      }
      if (selected === turns().length - 1) expanded.add(t.events.length)
      t.events.push({
        kind: "tool",
        source: cc06Names.has(data.name) ? "cc06" : "native",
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
      Object.assign(toolEvent(t, data), { ms: data.ms, value: data.value })
      break
    case "done":
      t.messages = data.messages
      t.answer = t.messages[t.messages.length - 1].text
      last.text = t.answer
      t.status = "done"
      break
    case "error":
      throw new Error(data.message)
  }
}

function toolEvent(turn, data) {
  const event = turn.events.find(e => e.kind === "tool" && e.step === data.step && e.callId === data.callId)
  if (!event || event.ms != null) throw new Error("工具事件与调用记录不匹配")
  return event
}

async function submit(question) {
  question = question.trim()
  if (!question || running) return
  closeMenus()
  closeNav()
  if (!current) current = { id: crypto.randomUUID(), title: question.slice(0, 64), turns: [] }
  chats = [current, ...chats.filter((c) => c !== current)]
  // 按完整轮次裁剪，不能将同一次模型回复的多条工具结果截断。
  const prior = []
  for (const t of turns().filter(t => t.status === "done" && t.mock === !live).slice(-12).reverse()) {
    if (prior.length + t.messages.length > 120) break
    prior.unshift(...t.messages)
  }
  const i = turns().length
  const t = {
    question,
    events: [],
    status: "working",
    answer: "",
    ms: 0,
    startedAt: new Date().toISOString(),
    mock: !live,
    thinking: live && thinking,
    tools: selectedTools(),
  }
  // 单独发送，不写入 t、sessionStorage 或下载的执行轨迹。
  const idNumber = $("idNumber").value || undefined
  const otp = $("otp").value || undefined
  resetCc06()
  const controller = new AbortController()
  running = controller
  turns().push(t)
  $("main").classList.remove("empty")
  $("search").value = ""
  autoSize("")
  lock(true)
  renderNav()
  autoscroll = true
  renderChat()
  selectTrace(i)
  showTrace(!drawer.matches && (tracePreference ?? true))
  const start = performance.now()
  const timer = setInterval(() => {
    if (selected === i && $("duration")) $("duration").textContent = time(performance.now() - start)
  }, 150)
  let redraw = 0
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-BeeHive": "chat" },
      body: JSON.stringify({ question, prior, mock: t.mock, thinking: t.thinking, tools: t.tools, chatId: current.id, idNumber, otp }),
      signal: controller.signal,
    })
    t.traceId = response.headers.get("X-Trace-Id")
    if (!response.body || !response.headers.get("Content-Type")?.includes("ndjson"))
      throw new Error("本地服务未响应，请检查服务连接")
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let pending = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n")
      pending = lines.pop()
      for (const line of lines) if (line.trim()) receive(t, JSON.parse(line))
      if (!redraw)
        redraw = setTimeout(() => {
          renderTurn(t, i)
          if (selected === i) renderTrace()
          redraw = 0
        }, 66)
    }
    if (t.status !== "done") throw new Error("连接中断，未收到完整回答")
  } catch (error) {
    t.status = controller.signal.aborted ? "stopped" : "failed"
    t.error = controller.signal.aborted ? "已停止生成" : error.message
    if (t.events.some(e => e.kind === "tool" && e.source === "cc06" && e.started && e.ms == null)) {
      t.error += "。客服操作可能已生效，请核对状态后再决定是否重新提交。"
    }
    t.ms = performance.now() - start
  } finally {
    clearInterval(timer)
    clearTimeout(redraw)
    running = null
    renderTurn(t, i)
    renderTrace()
    renderNav()
    lock(false)
    persist()
    if (!narrow.matches && !$("dialog").open) $("question").focus()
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
  // 保留实际调用数据，排除重复的模型历史和仅用于界面显示的状态。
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
  if (running) running.abort()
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
$("think").onclick = () => {
  thinking = !thinking
  updateMode()
}
$("toolList").onchange = updateMode
$("modeButton").onclick = () => toggleMenu("modeButton", "modeMenu")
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
    "选择 DeepSeek Flash 可在线对话。模拟模型不会请求 DeepSeek，启用 CC06 后仍会调用本机服务。请只使用合成数据。",
    "试试「洛杉矶和纽约现在几点？」或「2026/01/15 是星期几？」。在模拟模式下，展开「执行轨迹」可查看同一步的两次查询，或日期格式修正过程。",
    "对话保存在当前标签页，刷新可恢复。每次发送会带上同一模型最近的完整对话，最多 12 轮、120 条消息。在线模式会将上下文发送至 DeepSeek。",
    "按 ⌘ / Ctrl + K 新建对话，Enter 发送，Shift + Enter 换行。",
  ])
$("cancel").onclick = () => $("dialog").close()
document.addEventListener("keydown", (e) => {
  if ($("dialog").open) return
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
  if (d.mode) {
    live = d.mode === "live"
    resetCc06(true)
    closeMenus()
    $("question").focus()
  }
  if (d.chat) goTo(chats.find((c) => c.id === d.chat))
  if (d.delete) {
    if (running) return toast("请先停止当前回答")
    dialog("删除这段对话？", ["这会移除当前标签页中的对话和全部执行轨迹。"], () => {
      chats = chats.filter((c) => c.id !== d.delete)
      if (current?.id === d.delete) goTo(null)
      else {
        renderNav()
        persist()
      }
    })
  }
  if (d.prompt) submit(d.prompt)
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

restore()
goTo(current)
updateMode()
fetch("/api/status")
  .then((r) => r.json())
  .then((status) => {
    const row = tool => `
      <label><span><b>${esc(tool.name)}</b><small>${esc(tool.description)}</small></span>
        <input type="checkbox" value="${esc(tool.name)}" ${tool.source === "cc06" ? "data-cc06" : "checked"}>
      </label>`
    const cc06 = status.tools.filter(t => t.source === "cc06")
    cc06.forEach(tool => cc06Names.add(tool.name))
    $("toolList").innerHTML = status.tools.filter(t => t.source !== "cc06").map(row).join("") +
      (cc06.length ? `<span class="menuLabel cc06Header">BumbleBee · CC06（${cc06.length}）<small>仅限模拟客户。发送验证码、转人工仅启用一轮。</small></span>` + cc06.map(row).join("") :
        status.cc06Unavailable ? '<span class="menuLabel cc06Header">CC06 连接失败，请检查 Hub 后重启 BeeHive。</span>' : "")
    $("health").textContent = status.online ? "服务已连接" : "尚未配置密钥"
    $("healthDot").classList.toggle("ok", status.online)
    if (!status.online) live = false
    updateMode()
  })
  .catch(() => {
    $("health").textContent = "本地服务不可用"
  })
