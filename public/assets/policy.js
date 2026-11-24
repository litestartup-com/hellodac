/**
 * 调度策略页客户端：项目卡片 + 角色行（拨片开关 / 时间段 / 冷却 / 每日上限）+ 变更历史。
 * 产品规则：状态用文字、语义在 label、数值即时校验、无表情、无 JSON 直出。
 */
import { $, t, loadI18n, apiJson } from './ui.js'
import { displayWindow, editToStorage, parseHHMM } from './policy-format.js'

// Windows are stored in UTC; the page shows and edits them in the browser's local timezone.
export const browserOffsetMinutes = () => -new Date().getTimezoneOffset()
export const offsetLabel = () => {
  const m = browserOffsetMinutes()
  const sign = m >= 0 ? '+' : '−'
  return `UTC${sign}${String(Math.abs(m) / 60).replace('.5', ':30')}`
}
export const shiftWindow = (w, offsetMin) => {
  const shift = (min) => ((min + offsetMin) % 1440 + 1440) % 1440
  const parse = (s) => {
    const [h, m] = s.split(':').map(Number)
    return h * 60 + m
  }
  const pad = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`
  return { from: pad(shift(parse(w.from))), to: pad(shift(parse(w.to))) }
}
const toLocal = (w) => shiftWindow(w, browserOffsetMinutes())
const toUtc = (w) => shiftWindow(w, -browserOffsetMinutes())

export const windowChipHtml = (w, idx) => {
  const d = displayWindow(w)
  return `
  <span class="window-chip">
    <input class="text-input time24" data-wfrom="${idx}" value="${d.from}" maxlength="5" inputmode="numeric" placeholder="HH:MM" aria-label="${t('policy.windowFrom')}" />
    <span class="sep">–</span>
    <input class="text-input time24" data-wto="${idx}" value="${d.to}" maxlength="5" inputmode="numeric" placeholder="HH:MM" aria-label="${t('policy.windowTo')}" />
    ${d.badge === 'next-day' ? `<span class="window-badge">${t('policy.nextDay')}</span>` : ''}
    <button type="button" class="icon-btn" data-wdel="${idx}" aria-label="${t('policy.windowRemove')}">
      <svg width="12" height="12" aria-hidden="true"><use href="#i-close" /></svg>
    </button>
  </span>`
}

export const roleRowHtml = (project, role, rp) => `
  <div class="policy-role" data-project="${project}" data-role="${role}">
    <div class="policy-role-head">
      <div class="policy-role-name">
        <label class="switch">
          <input type="checkbox" data-enabled ${rp.enabled ? 'checked' : ''} aria-label="${t(`policy.${role}`)}" />
          <span class="track"></span><span class="thumb"></span>
        </label>
        <span>${t(`policy.${role}`)}</span>
      </div>
      <span class="policy-role-status small ${rp.inWindow ? 'in' : ''}">
        <span class="dot" aria-hidden="true"></span>${rp.inWindow ? t('policy.inWindow') : t('policy.outWindow')}
      </span>
    </div>
    <div class="policy-role-fields">
      <span class="muted small">${t('policy.windows')}</span>
      <span class="window-list" data-windows>${(rp.windows.length === 0 ? [{ from: '', to: '' }] : rp.windows.map(toLocal)).map((w, i) => windowChipHtml(w, i)).join('')}</span>
      <button type="button" class="btn btn-sm" data-wadd>
        <svg width="14" height="14" aria-hidden="true"><use href="#i-add" /></svg>${t('policy.windowAdd')}
      </button>
      <span class="policy-fields-row">
        <label class="policy-field"><span class="muted small">${t('policy.cooldown')}</span>
          <input type="number" class="text-input" data-cooldown value="${rp.cooldownMin}" min="1" max="1440" step="1" /></label>
        <label class="policy-field"><span class="muted small">${t('policy.dailyCap')}</span>
          <input type="number" class="text-input" data-dailycap value="${rp.dailyCap ?? ''}" min="1" step="1" placeholder="—" /></label>
      </span>
    </div>
  </div>`

export const projectCardHtml = (project, roles) => `
  <div class="policy-card">
    <div class="policy-card-head"><span class="policy-card-title">${project}</span></div>
    ${roleRowHtml(project, 'worker', roles.worker)}
    ${roleRowHtml(project, 'reviewer', roles.reviewer)}
  </div>`

export const historyRowHtml = (c) => {
  const at = new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')
  return `<p class="policy-history-row"><span class="mono">${at}</span><span class="muted">${c.path}</span></p>`
}

let dirty = new Set()

const render = (s) => {
  $('policy-mode').textContent = `${t('policy.mode')}: ${s.mode}`
  $('policy-global-daily').textContent = `$${s.budgets.globalDailyUsd}`
  $('policy-project-daily').textContent = `$${s.budgets.projectDailyUsd}`
  $('policy-hourly').textContent = `$${s.budgets.hourlyUsd}`
  $('policy-now').textContent = `${t('policy.tz')}: ${t('policy.tzUtc')} · ${t('policy.tzLocal', { offset: offsetLabel() })} · ${s.now}`
  $('policy-projects').innerHTML = Object.entries(s.projects).map(([p, r]) => projectCardHtml(p, r)).join('')
  bind()
}

const roleOf = (row) => ({ project: row.dataset.project, role: row.dataset.role })

const collect = (row) => {
  const windows = []
  for (const f of row.querySelectorAll('[data-wfrom]')) {
    const toEl = row.querySelector(`[data-wto="${f.dataset.wfrom}"]`)
    const from = (f.value ?? '').trim()
    const to = (toEl?.value ?? '').trim()
    if (from === '' && to === '') continue
    const fromOk = parseHHMM(from) !== null
    const toOk = to === '24:00' || parseHHMM(to) !== null
    if (!fromOk || !toOk || from === to) throw new Error('bad-window')
    windows.push(toUtc(editToStorage({ from, to })))
  }
  return {
    enabled: row.querySelector('[data-enabled]').checked,
    windows,
    cooldown_min: Number(row.querySelector('[data-cooldown]').value) || 10,
    ...(row.querySelector('[data-dailycap]').value !== '' ? { daily_cap: Number(row.querySelector('[data-dailycap]').value) } : {}),
  }
}

const reindex = (row) => {
  row.querySelectorAll('[data-wfrom]').forEach((el, i) => { el.dataset.wfrom = String(i) })
  row.querySelectorAll('[data-wto]').forEach((el, i) => { el.dataset.wto = String(i) })
}

const bind = () => {
  for (const row of document.querySelectorAll('.policy-role')) {
    for (const el of row.querySelectorAll('input')) {
      el.addEventListener('input', () => dirty.add(roleOf(row)))
      el.addEventListener('change', () => dirty.add(roleOf(row)))
    }
    row.querySelector('[data-wadd]')?.addEventListener('click', () => {
      const list = row.querySelector('[data-windows]')
      list.insertAdjacentHTML('beforeend', windowChipHtml({ from: '', to: '' }, row.querySelectorAll('[data-wfrom]').length))
      dirty.add(roleOf(row))
      bind()
    })
    for (const btn of row.querySelectorAll('[data-wdel]')) {
      btn.addEventListener('click', () => {
        btn.closest('.window-chip')?.remove()
        reindex(row)
        dirty.add(roleOf(row))
        bind()
      })
    }
  }
}

const save = async () => {
  const msg = (text) => { $('policy-save-msg').textContent = text }
  const targets = [...dirty]
  for (const { project, role } of targets) {
    const row = document.querySelector(`.policy-role[data-project="${project}"][data-role="${role}"]`)
    if (row === null) continue
    let policy
    try {
      policy = collect(row)
    } catch {
      msg(t('policy.invalid'))
      return
    }
    const res = await apiJson('/api/internal/dispatch-policy', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project, role, policy }),
    })
    if (!res.ok) {
      msg(`${t('policy.saveFailed')}: ${res.status === 422 ? t('policy.invalid') : res.status}`)
      return
    }
  }
  dirty = new Set()
  msg(t('policy.saved'))
  await refresh()
}

const refresh = async () => {
  const res = await apiJson('/api/internal/dispatch-policy')
  if (!res.ok) return
  render(res.data)
  const hist = await apiJson('/api/internal/dispatch-policy/changes')
  if (hist.ok && (hist.data.changes ?? []).length > 0) {
    $('policy-history').hidden = false
    $('policy-history-list').innerHTML = hist.data.changes.map(historyRowHtml).join('')
  }
}

const init = () => {
  $('policy-save').addEventListener('click', save)
  refresh().catch(() => {})
}

await loadI18n()
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
else init()
