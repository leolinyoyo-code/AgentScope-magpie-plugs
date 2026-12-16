// 插件页面（沙盒 iframe：没有 fetch / WebSocket，只能读自己的文件 + magpie bridge）。
//
// 状态：宿主把快照写到 page/state.js（window.__AGENTSCOPE_TASKS_STATE__ = {...}），
// 这里用 <script src="state.js?t=..."> 轮询读取。
// 操作：通过 magpie.options.set 写入 options.cmd（{id, action}），宿主 2 秒轮询一次
// plugins.json 就会执行（并写回状态）。

const $ = (id) => document.getElementById(id)
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

let current = null

function renderAccounts(accounts) {
  const el = $("accounts")
  if (!accounts?.length) {
    el.innerHTML = `<p class="muted small">没有找到 agentscope* 账号。请先在 magpie 里登录 AgentScope 账号（plugin-auth.json）。</p>`
    return
  }
  el.innerHTML = accounts
    .map((a) => {
      const t = a.today
      const badge = !t
        ? `<span class="badge gray">今天还没跑</span>`
        : t.outcome === "claimed"
          ? `<span class="badge green">今天已签到</span>`
          : t.outcome === "done"
            ? `<span class="badge blue">今天已签过</span>`
            : `<span class="badge red">今天失败</span>`
      const bal =
        t && (t.balance != null || t.redeemable != null)
          ? `<div class="small">Credits 余额 <b>${esc(t.balance ?? "?")}</b> · 可兑换贡献值 <b>${esc(t.redeemable ?? "?")}</b></div>`
          : ""
      const detail = t && t.message ? `<div class="muted small">${esc(t.message)}</div>` : ""
      return `<div class="acct">
        <div class="row-between"><div><b>${esc(a.accountId)}</b> <span class="muted small">${esc(a.acctKey)}</span></div>${badge}</div>
        ${bal}${detail}
      </div>`
    })
    .join("")
}

function renderHistory(rows) {
  const el = $("history")
  if (!rows?.length) {
    el.innerHTML = `<p class="muted small">还没有签到记录。</p>`
    return
  }
  el.innerHTML = `<table>
    <thead><tr><th>时间</th><th>账号</th><th>结果</th><th>说明</th></tr></thead>
    <tbody>${rows
      .slice(0, 20)
      .map(
        (r) =>
          `<tr><td class="small">${esc(String(r.at || "").replace("T", " ").slice(0, 19))}</td><td class="small">${esc(r.accountId || r.acctKey)}</td><td class="small">${esc(r.outcome)}</td><td class="small">${esc(r.message || "")}</td></tr>`
      )
      .join("")}</tbody></table>`
}

function renderSettings(s) {
  if (!s) return
  $("enabled").checked = s.enabled !== false
  $("at").value = s.at || "09:00"
  $("redeemThreshold").value = s.redeemThreshold ?? 10
  $("autoRedeem").checked = s.autoRedeem !== false
  $("autoClaimCampaigns").checked = s.autoClaimCampaigns !== false
}

function render(state) {
  if (!state) return
  current = state
  const accts = state.accounts ?? []
  $("subtitle").textContent = `北京时间 ${state.beijingTime || ""} · 账号 ${accts.length} 个 · 排程 ${
    state.settings?.enabled ? "开启" : "关闭"
  }（每天 ${state.settings?.at || "?"}）${state.running ? " · 正在签到…" : ""}`
  renderAccounts(accts)
  renderSettings(state.settings)
  renderHistory(state.history)
}

// 通过 script 标签读取 state.js（沙盒内唯一能拿到宿主状态的方式）
let stateSeq = 0
function loadState() {
  const s = document.createElement("script")
  s.src = `state.js?t=${Date.now()}-${stateSeq++}`
  s.onload = () => {
    if (window.__AGENTSCOPE_TASKS_STATE__) render(window.__AGENTSCOPE_TASKS_STATE__)
    s.remove()
  }
  s.onerror = () => s.remove()
  document.head.appendChild(s)
}

// 写入命令：options.cmd（宿主轮询 plugins.json 后执行）
async function sendCmd(extra) {
  if (!window.magpie || typeof window.magpie.options?.set !== "function") {
    $("msg").textContent = "当前页面没有 magpie bridge，无法发送命令"
    return
  }
  try {
    const opts = (await window.magpie.options.get()) || {}
    const cmd = { id: Date.now(), ...extra }
    await window.magpie.options.set({ ...opts, cmd })
    $("msg").textContent = "已发送，稍候刷新…"
    setTimeout(loadState, 1500)
    setTimeout(loadState, 3500)
  } catch (e) {
    $("msg").textContent = `发送失败：${e?.message ?? e}`
  }
}

$("runBtn").addEventListener("click", () => {
  $("msg").textContent = "已请求签到…"
  sendCmd({ action: "run" })
})

$("settingsForm").addEventListener("submit", (e) => {
  e.preventDefault()
  sendCmd({
    action: "settings",
    settings: {
      enabled: $("enabled").checked,
      at: $("at").value.trim(),
      redeemThreshold: Number($("redeemThreshold").value),
      autoRedeem: $("autoRedeem").checked,
      autoClaimCampaigns: $("autoClaimCampaigns").checked,
    },
  })
  $("msg").textContent = "设置已发送"
})

// 初始加载 + 每 3 秒刷新状态
loadState()
setInterval(loadState, 3000)

// 等 bridge 就绪（可选）
if (window.magpie && window.magpie.ready) {
  Promise.resolve(window.magpie.ready).catch(() => {})
}
