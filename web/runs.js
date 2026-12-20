"use strict"

// 会话凭证只用于同源请求头，不进入执行事件、下载文件或 URL。
const runClient = (() => {
  const key = mock => mock ? "mock" : "live"
  const session = (chat, mock) => chat?.sessions?.[key(mock)]

  async function post(path, auth, data = {}, signal) {
    const memory = path === "/api/runs" ? memoryPanel.header() : undefined
    const history = path === "/api/runs" && data.tools?.some(name => historyNames.has(name))
      ? chats.filter(chat => !chat.turns?.some(t => !t.mock && t.tools?.some(name => cc06Names.has(name))))
        .map(chat => session(chat, false)).filter(item => item && item.sessionId !== auth.sessionId)
        .slice(0, 63).map(item => item.sessionId + "." + item.token).join(",") : ""
    const response = await fetch(path, {
      method: "POST", signal, redirect: "error",
      headers: { "Content-Type": "application/json", "X-BeeHive": "chat",
        ...(memory && { "X-BeeHive-Memory": memory }),
        ...(history && { "X-BeeHive-History": history }),
        ...(auth && { Authorization: "Bearer " + auth.token }) },
      body: JSON.stringify({ ...data, sessionId: auth?.sessionId }),
    })
    if (!response.ok) {
      const issue = await response.json().catch(() => ({}))
      throw Object.assign(new Error(issue.message || "本地服务请求失败"), { status: response.status, code: issue.code })
    }
    return response
  }

  async function read(response, consume) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder("utf-8", { fatal: true })
    // 只缓存尚未闭合的一行。断流从浏览器原有的快照路径恢复，不能重新提交用户问题。
    let rowBytes = 0, pending = ""
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          if (pending || decoder.decode()) throw new Error("执行流在事件中途断开")
          break
        }
        for (const byte of value) {
          if (byte === 10) rowBytes = 0
          else if (++rowBytes > 4_000_000) throw new Error("执行事件超过浏览器单行容量")
        }
        const lines = (pending + decoder.decode(value, { stream: true })).split("\n")
        pending = lines.pop()
        for (const line of lines) if (line.trim()) consume(JSON.parse(line))
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  function connect(chat, turn, { receive, persist, redraw, notify }) {
    const controller = new AbortController()
    const { signal } = controller
    let auth = session(chat, turn.mock)
    let stopping = false
    const active = () => turn.status === "working"
    const ids = () => ({ runId: turn.runId, messageId: turn.messageId })

    function consume(event, replay = false) {
      if (!active()) return
      if (!turn.runId && event.type === "run_start") {
        turn.runId = event.runId
        persist()
        if (stopping) void cancel()
      }
      if (!turn.runId || turn.runId !== event.runId) throw new Error("执行 ID 不匹配")
      if (event.seq <= turn.seq) return
      if (!replay && turn.seq && event.seq !== turn.seq + 1) throw new Error("执行事件不连续")
      receive(turn, event)
      turn.seq = event.seq
      redraw()
    }

    function restore(snapshot) {
      if (!active() || snapshot.messageId !== turn.messageId ||
          (turn.runId && snapshot.runId !== turn.runId) || snapshot.seq < (turn.seq || 0)) return
      turn.traceId = snapshot.traceId
      turn.runId = snapshot.runId
      turn.events = []
      turn.seq = 0
      for (const event of snapshot.events) consume(event, true)
      if (turn.seq !== snapshot.seq) throw new Error("快照序号不完整")
      persist()
    }

    async function cancel() {
      if (!active()) return
      stopping = true
      // 发送后尚未收到 run_start 时先记住停止意图，收到确切执行 ID 后定向取消。
      if (!turn.runId) return
      try {
        const response = await post("/api/runs/cancel", auth, ids())
        restore(await response.json())
        if (!active()) controller.abort()
      } catch {
        stopping = false
        if (active()) notify("未确认任务已停止，请检查连接后重试")
      }
    }

    async function follow(input) {
      if (!auth) {
        if (!input) throw new Error("本地缺少会话凭证，无法恢复这次执行")
        auth = await (await post("/api/sessions", null, { mock: turn.mock })).json()
        chat.sessions ??= {}
        chat.sessions[key(turn.mock)] = auth
        persist()
      }
      if (stopping && input) {
        receive(turn, { type: "cancelled", message: "已停止生成" })
        return
      }
      // 只提交一次，连接异常后按消息 ID 或执行 ID 查询状态，绝不重发输入或一次性凭证。
      let initial = Boolean(input)
      for (let retry = 0; active(); retry++) {
        const submitting = initial
        initial = false
        try {
          let response
          if (submitting) {
            response = await post("/api/runs", auth, { ...input, mode: turn.mode, messageId: turn.messageId,
              question: turn.question, tools: turn.tools, thinking: turn.thinking,
              ...(!turn.mock && { autoCompact: memoryPanel.autoCompact() }),
              model: turn.model, reasoningEffort: turn.reasoningEffort, toolSearchFlash: turn.toolSearchFlash }, signal)
            turn.traceId = response.headers.get("X-Trace-Id")
          } else {
            const snapshot = await (await post("/api/runs/snapshot", auth, ids(), signal)).json()
            restore(snapshot)
            if (!active()) return
            if (stopping) await cancel()
            if (!active()) return
            response = await post("/api/runs/events", auth, { ...ids(), after: turn.seq }, signal)
          }
          await read(response, consume)
          if (active()) throw new Error("连接中断")
        } catch (err) {
          if (!active()) return
          if (err.status === 404 && submitting) {
            delete chat.sessions[key(turn.mock)]
            throw new Error("服务端会话已过期。下次发送会建立空白上下文，客服需重新核验。")
          }
          const retryable = !err.status || err.status >= 500 || err.code === "SNAPSHOT_REQUIRED" ||
            err.code === "DUPLICATE_MESSAGE" || (err.status === 404 && !turn.runId && retry < 2)
          if (!retryable) throw err
          if (retry >= 4) {
            turn.status = "detached"
            turn.error = "暂时无法确认执行状态。可重新连接查看原任务。"
            return
          }
          await new Promise(resolve => setTimeout(resolve, 250 * 2 ** retry))
        }
      }
    }
    return { turn, follow, cancel }
  }

  async function remove(chat) {
    for (const auth of Object.values(chat.sessions || {})) {
      try { await post("/api/sessions/delete", auth) }
      catch (err) { if (err.status !== 404) throw err }
    }
  }

  async function state(auth) {
    return (await post("/api/cc06/state", auth)).json()
  }

  async function context(auth, action, model, signal) {
    return (await post("/api/sessions/context", auth, { action, model }, signal)).json()
  }

  return { session, connect, remove, state, context }
})()
