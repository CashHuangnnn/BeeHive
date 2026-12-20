"use strict"

// 新密钥只存在于当前输入框和一次保存请求中。配置列表和聊天请求仅使用服务商标识。
const providerPanel = (() => {
  let entries = [], active, controller
  const names = { settings: "已配置", environment: "环境配置", none: "未配置", error: "配置异常" }
  const badge = { deepseek: "D", openai: "O", kimi: "K", minimax: "M" }
  function editor(p) {
    const sites = Object.entries(p.hosts)
    const modelsForProvider = Object.entries(models).filter(([, m]) => m.provider === p.id)
    return `<form id="keyForm" autocomplete="off">
      <div class="keyFields">
        <label for="providerRegion">服务站点</label>
        <select id="providerRegion" ${sites.length === 1 ? "disabled" : ""}>
          ${sites.map(([region, host]) => `<option value="${region}" ${region === p.region ? "selected" : ""}>${sites.length > 1 ? region === "cn" ? "国内 · " : "国际 · " : ""}${esc(host)}</option>`).join("")}
        </select>
        <label for="providerKey">API Key</label>
        <input type="password" id="providerKey" spellcheck="false" autocomplete="off" autocapitalize="off"
          placeholder="${p.configured ? "输入新密钥以替换" : "粘贴 API Key"}" maxlength="4096" required>
      </div>
      <div class="keyActions">
        ${p.source === "settings" || p.source === "error" ? '<button type="button" id="removeKey">删除本地配置</button>' : ""}
        <button id="saveKey" type="submit" disabled>${p.configured ? "更新密钥" : "保存密钥"}</button>
      </div>
      ${p.source === "environment" ? "<small>当前由环境变量或 .env.local 提供。保存后优先使用这里的配置。</small>" : ""}
      ${p.configured ? `<div class="providerTest">
        <select id="probeModel" aria-label="测试模型">${modelsForProvider.map(([id, m]) =>
          `<option value="${esc(id)}" ${id === model ? "selected" : ""}>${esc(m.label)}</option>`).join("")}</select>
        <button type="button" id="testKey">测试连接</button>
      </div><small>使用已保存的配置发送一次简短请求，可能产生费用。不会发送对话记录。</small>` :
      `<small>支持 ${modelsForProvider.map(([, m]) => esc(m.label)).join("、")}</small>`}
    </form>`
  }
  function draw() {
    $("providerList").innerHTML = entries.map(p => `<div class="providerCard">
      <button class="providerRow" data-provider="${p.id}" aria-expanded="${p.id === active}">
        <span class="providerBadge ${p.id}">${badge[p.id]}</span>
        <span><b>${esc(p.label)}</b><small>${esc(p.hosts[p.region])}</small></span>
        <span class="providerState ${p.configured ? "ready" : ""}">${names[p.source]}</span>
        ${icon(p.id === active ? "ChevronUp" : "ChevronDown")}
      </button>
      ${p.id === active ? editor(p) : ""}
    </div>`).join("") || "<p>无法读取模型服务，请刷新页面。</p>"
    if (!$("keyForm")) return
    const current = entries.find(p => p.id === active)
    const update = () => {
      $("saveKey").disabled = !$("providerKey").value.trim()
      if ($("testKey")) $("testKey").disabled = !!$("providerKey").value || $("providerRegion").value !== current.region
      feedback("")
    }
    $("providerKey").oninput = update
    $("providerRegion").onchange = update
    $("keyForm").onsubmit = event => {
      event.preventDefault()
      if (!$("saveKey").disabled) void submit("save")
    }
    if ($("testKey")) $("testKey").onclick = () => submit("test")
    if ($("removeKey")) $("removeKey").onclick = () => {
      if (confirm("删除 " + current.label + " 的本地密钥配置？已有环境配置将重新生效。")) void submit("delete")
    }
  }
  function feedback(message, error = false) {
    const el = $("providerFeedback")
    el.classList.toggle("problem", error)
    el.textContent = message
    if (message) el.scrollIntoView({ block: "nearest" })
  }
  async function submit(action) {
    if (controller) return
    const provider = active
    const probe = action === "test" ? $("probeModel").value : undefined
    const task = controller = new AbortController()
    const body = JSON.stringify({ provider, action,
      ...(action === "save" && { apiKey: $("providerKey").value.trim(), region: $("providerRegion").value }),
      ...(probe && { model: probe }) })
    $("providerKey").value = ""
    $("providerList").inert = true
    feedback(action === "test" ? "正在测试连接…" : "正在更新…")
    try {
      const response = await fetch("/api/providers", { method: "POST", signal: task.signal, redirect: "error",
        headers: { "Content-Type": "application/json", "X-BeeHive": "chat" }, body })
      const result = await response.json()
      if (task.signal.aborted) return
      if (!response.ok) throw new Error(result.message || "操作失败")
      setProviderOptions(result.providers)
      updateMode()
      persist()
      draw()
      const p = entries.find(p => p.id === provider)
      if (probe) $("probeModel").value = probe
      feedback(probe ? models[probe].label + " 连接成功，模型已返回回答。" : action === "save" ?
        "已保存，可在聊天窗口选择 " + p.label + " 的模型。" :
        p.configured ? "已删除本地密钥，正在使用环境配置。" : "本地配置已删除。")
    } catch (err) {
      if (!task.signal.aborted) {
        draw()
        if (probe) $("probeModel").value = probe
        feedback(err.message || "无法连接本地服务", true)
      }
    } finally {
      if (controller === task) reset()
    }
  }
  function reset() {
    controller?.abort()
    controller = undefined
    $("providerList").inert = false
  }
  function tab(providers, id) {
    reset()
    active = id
    $("generalTab").setAttribute("aria-pressed", String(!providers))
    $("providersTab").setAttribute("aria-pressed", String(providers))
    $("generalSettings").hidden = providers
    $("providerSettings").hidden = !providers
    $("providerList").replaceChildren()
    feedback("")
    if (providers) draw()
  }
  function open(providers = false, id) {
    closeMenus()
    closeNav()
    tab(providers, id)
    $("settings").showModal()
    if (id) $("providerKey")?.focus()
  }
  function init() {
    $("generalTab").onclick = () => tab(false)
    $("providersTab").onclick = () => tab(true)
    $("configureModels").onclick = () => open(true)
    $("settings").addEventListener("close", () => tab(false))
    $("providerList").onclick = e => {
      const row = e.target.closest("[data-provider]")
      if (!row || controller) return
      active = row.dataset.provider === active ? undefined : row.dataset.provider
      feedback("")
      draw()
      if (active) $("providerKey")?.focus()
    }
    $("onlineModels").onclick = e => {
      const id = e.target.closest("[data-configure]")?.dataset.configure
      if (id) open(true, id)
    }
  }
  return { init, open, set: list => { entries = list } }
})()
