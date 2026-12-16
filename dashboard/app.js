// 看板前端：无依赖、零框架。所有数据走同源 /api/*。

const $ = (id) => document.getElementById(id)
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

let state = null

function renderAccounts(accounts) {
  const el = $("accounts")
  if (!accounts?.length) {
    el.innerHTML = `<p class="muted">没有找到 agentscope* 账号。请先在 magpie 里登录 AgentScope 账号（plugin-auth.json）。</p>`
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
      const detail = t ? `<div class="muted small">${esc(t.message || "")}</div>` : ""
      const bal =
        t && (t.balance != null || t.redeemable != null)
          ? `<div class="small">Credits 余额 <b>${esc(t.balance ?? "?")}</b> · 可兑换贡献值 <b>${esc(t.redeemable ?? "?")}</b></div>`
          : ""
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
    el.innerHTML = `<p class="muted">还没有签到记录。</p>`
    return
  }
  el.innerHTML = `<table>
    <thead><tr><th>时间</th><th>账号</th><th>结果</th><th>说明</th></tr></thead>
    <tbody>${rows
      .slice(0, 30)
      .map(
        (r) =>
          `<tr><td class="small">${esc(r.at)}</td><td class="small">${esc(r.accountId || r.acctKey)}</td><td class="small">${esc(r.outcome)}</td><td class="small">${esc(r.message || "")}</td></tr>`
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

async function refresh() {
  const res = await fetch("/api/state")
  state = await res.json()
  $("subtitle").textContent = `北京时间 ${state.beijingTime} · 账号 ${state.accounts.length} 个 · 排程 ${state.settings.enabled ? "开启" : "关闭"}（每天 ${state.settings.at}）`
  renderAccounts(state.accounts)
  renderSettings(state.settings)
  renderHistory(state.history)
}

$("runBtn").addEventListener("click", async () => {
  const btn = $("runBtn")
  btn.disabled = true
  btn.textContent = "签到中…"
  try {
    await fetch("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  } finally {
    btn.disabled = false
    btn.textContent = "立即签到"
    await refresh()
  }
})

$("settingsForm").addEventListener("submit", async (e) => {
  e.preventDefault()
  const body = {
    enabled: $("enabled").checked,
    at: $("at").value.trim(),
    redeemThreshold: Number($("redeemThreshold").value),
    autoRedeem: $("autoRedeem").checked,
    autoClaimCampaigns: $("autoClaimCampaigns").checked,
  }
  const res = await fetch("/api/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  $("saveMsg").textContent = res.ok ? "已保存" : `保存失败：${data.error || res.status}`
  await refresh()
})

refresh().catch((e) => {
  $("subtitle").textContent = `加载失败：${e?.message ?? e}`
})
