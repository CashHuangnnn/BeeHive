"use strict"

// 与当前标签页的会话凭证分离。只在主动保存第一条记忆时创建，绝不进入对话记录或导出文件。
const memoryPanel = (() => {
  const key = "beehive.memory.key.v1"
  const disabled = "beehive.memory.disabled.v1"
  const automatic = "beehive.context.auto.v1"
  const panel = $("memoryDialog")
  const status = $("memoryStatus")
  let auth, controller, editing, items = [], mode, selectedModel, busy = false

  function header() {
    try {
      return localStorage.getItem(disabled) === "1" ? null : localStorage.getItem(key)
    } catch { return null }
  }

  function autoCompact() {
    try {
      const saved = localStorage.getItem(automatic)
      return saved === null || saved === "1"
    } catch { return false } // 无法确认偏好时避免额外的付费请求。
  }

  function tab(personal) {
    $("personalTab").setAttribute("aria-pressed", String(personal))
    $("contextTab").setAttribute("aria-pressed", String(!personal))
    $("personalPane").hidden = !personal
    $("contextPane").hidden = personal
  }

  function edit(item) {
    editing = item?.id
    $("memoryText").value = item?.text ?? ""
    $("memoryPin").checked = !!item?.pinned
    $("cancelEdit").hidden = !editing
    $("saveMemory").textContent = editing ? "保存修改" : "保存记忆"
    if (item) $("memoryText").focus()
  }

  function render() {
    $("memoryCount").textContent = "已保存 " + items.length + " / 64"
    $("clearMemories").hidden = !items.length
    $("memoryList").innerHTML = items.map((item, i) => `<div class="memoryItem">
      <span><small>${item.pinned ? "置顶" : "按相关性"}</small>${esc(item.text)}</span>
      <button class="icon" aria-label="编辑记忆" data-edit-memory="${i}">${icon("Pencil")}</button>
      <button class="icon" aria-label="删除记忆" data-remove-memory="${i}">${icon("Trash2")}</button>
    </div>`).join("") || "<p>还没有保存记忆。也可以在聊天框输入 /remember 加上内容。</p>"
  }

  async function task(work) {
    if (busy || !panel.open) return
    const signal = controller.signal
    busy = true
    panel.setAttribute("aria-busy", "true")
    status.textContent = "正在处理…"
    try {
      const message = await work(signal)
      if (!signal.aborted) status.textContent = message || ""
    } catch (e) {
      if (!signal.aborted) status.textContent = e.message
    } finally {
      if (!signal.aborted) {
        busy = false
        panel.removeAttribute("aria-busy")
      }
    }
  }

  function personal(action = "list", data = {}) {
    tab(true)
    return task(async signal => {
      let token = localStorage.getItem(key)
      $("useMemory").checked = localStorage.getItem(disabled) !== "1"
      if (!persistentEnabled) return "服务端未开启持久化，个人记忆当前不可用。"
      if (!token && action === "save") {
        token = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join("")
        localStorage.setItem(key, token)
      }
      if (!token && action === "list") { items = []; render(); return }
      if (!token) throw new Error("记忆凭证已失效，请重新打开面板")
      const response = await fetch("/api/memories", { method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json", "X-BeeHive": "chat", "X-BeeHive-Memory": token },
        body: JSON.stringify({ action, ...data }) })
      const result = await response.json()
      if (signal.aborted) return
      if (!response.ok) throw new Error(result.message || "记忆更新失败")
      items = result.items
      render()
      if (action !== "list") edit()
      return action === "list" ? "" : "已更新，下次发送消息时生效。"
    })
  }

  function context(action = "inspect") {
    tab(false)
    $("autoCompactSettings").hidden = !mode
    $("autoCompact").checked = autoCompact()
    return task(async signal => {
      $("compactActions").hidden = true
      $("summaryText").textContent = ""
      $("compactHint").textContent = ""
      $("contextCount").textContent = auth ? "读取中…" : "当前模式还没有对话"
      if (!auth) return
      const info = await runClient.context(auth, action, selectedModel, signal)
      if (signal.aborted) return
      if (info.business) {
        $("autoCompactSettings").hidden = true
        $("contextCount").textContent = "客服会话已隔离，不使用摘要或个人记忆"
        return
      }
      const n = info.digest?.turns || 0
      $("contextCount").textContent = "保留原文 " + info.retained + " 轮 · 已压缩 " + n + " 轮"
      $("compactActions").hidden = false
      $("localCompact").disabled = $("modelCompact").disabled = info.retained <= 2 || !!running
      $("modelCompact").hidden = !mode
      $("clearDigest").hidden = !n
      $("compactHint").textContent = running ? "请等待当前任务结束。" : info.retained <= 2 ? "至少三轮完整问答才能压缩。" :
        "本地压缩不调用模型。" + (mode ? "模型提炼会额外调用一次 " + (models[selectedModel]?.label || "DeepSeek") + "，发送已有摘要和较早问答。长上下文可能增加费用。" : "")
      $("summaryText").textContent = [info.digest?.summary, ...(info.digest?.excerpts || [])].filter(Boolean).join("\n\n")
      if (info.usage) return "本次提炼用量 " + (info.usage.input + info.usage.output) + " tokens"
      return action === "inspect" ? "" : "对话上下文已更新。"
    })
  }

  function open(command, draft) {
    if (panel.open) return
    closeMenus()
    closeNav()
    mode = live
    selectedModel = model
    auth = runClient.session(current, !live)
    controller = new AbortController()
    busy = false
    panel.showModal()
    items = []
    edit()
    render()
    if (command === "compact") return context()
    void personal()
    if (draft) edit({ text: draft })
  }

  $("openMemory").onclick = () => open()
  $("settingsMemory").onclick = () => { $("settings").close(); open() }
  $("closeMemory").onclick = () => panel.close()
  panel.onclose = () => {
    controller.abort()
    items = []
    edit()
    $("memoryList").replaceChildren()
    $("summaryText").textContent = ""
    panel.removeAttribute("aria-busy")
  }
  $("personalTab").onclick = () => { if (!busy) void personal() }
  $("contextTab").onclick = () => { if (!busy) void context() }
  $("localCompact").onclick = () => context("compact")
  $("modelCompact").onclick = () => context("summarize")
  $("clearDigest").onclick = () => {
    if (confirm("清除当前对话摘要？将不再自动引用摘要。持久化的历史原文仍可通过历史工具查询。")) void context("clear")
  }
  $("useMemory").onchange = e => {
    try { localStorage.setItem(disabled, e.target.checked ? "0" : "1") }
    catch { e.target.checked = !e.target.checked; status.textContent = "浏览器无法保存偏好" }
  }
  $("autoCompact").onchange = e => {
    try { localStorage.setItem(automatic, e.target.checked ? "1" : "0") }
    catch { e.target.checked = !e.target.checked; status.textContent = "浏览器无法保存偏好" }
  }
  window.addEventListener("storage", e => {
    if (e.key === automatic || e.key === null) $("autoCompact").checked = autoCompact()
  })
  $("memoryForm").onsubmit = e => {
    e.preventDefault()
    void personal("save", { id: editing, text: $("memoryText").value, pinned: $("memoryPin").checked })
  }
  $("cancelEdit").onclick = () => edit()
  $("clearMemories").onclick = () => {
    if (confirm("删除所有个人记忆？已有对话不会被删除。")) void personal("clear")
  }
  $("memoryList").onclick = e => {
    const b = e.target.closest("button")
    if (!b || busy) return
    const item = items[b.dataset.editMemory ?? b.dataset.removeMemory]
    if (!item) return
    if (b.dataset.editMemory !== undefined) edit(item)
    else if (confirm("删除这条个人记忆？")) void personal("delete", { id: item.id })
  }
  return { open, header, autoCompact }
})()
