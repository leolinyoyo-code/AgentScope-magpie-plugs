// 设置与「是否到点」的判断（北京时间）。

export const DEFAULT_SETTINGS = {
  enabled: true,
  at: "09:00", // 北京时间
  redeemThreshold: 10,
  autoRedeem: true,
  autoClaimCampaigns: true,
  gapMs: 1500,
}

export function normalizeAt(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? "").trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null
  return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`
}

export function normalizeSettings(raw) {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const n = Number(o.redeemThreshold)
  const gap = Number(o.gapMs)
  return {
    enabled: o.enabled !== false,
    at: normalizeAt(o.at) ?? DEFAULT_SETTINGS.at,
    redeemThreshold: Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SETTINGS.redeemThreshold,
    autoRedeem: o.autoRedeem !== false,
    autoClaimCampaigns: o.autoClaimCampaigns !== false,
    gapMs: Number.isFinite(gap) && gap >= 200 ? Math.floor(gap) : DEFAULT_SETTINGS.gapMs,
  }
}

export function isDue(settings, nowMs, lastRunDay) {
  if (!settings.enabled) return false
  const bj = new Date(nowMs + 8 * 3600 * 1000)
  const dayKey = bj.toISOString().slice(0, 10)
  if (lastRunDay === dayKey) return false
  const [h, m] = settings.at.split(":").map(Number)
  const mins = bj.getUTCHours() * 60 + bj.getUTCMinutes()
  return mins >= h * 60 + m
}
