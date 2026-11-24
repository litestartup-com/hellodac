/**
 * 调度策略页客户端：开关 + 时间段（Asia/Shanghai）。产品规则：拨片即语义、状态用文字、
 * 数值即时校验、无表情、无 JSON 直出。Pure helpers are exported for the web tests.
 */
import { $, t, loadI18n, apiJson } from './ui.js'

export const windowInputsHtml = (windows, idxBase) =>
  (windows.length === 0 ? [{ from: '', to: '' }] : windows)
    .map((w, i) => {
      const idx = idxBase + i
      return `<span class="window-row">
        <input type="time" value="${w.from}" data-wfrom="${idx}" aria-label="${t('policy.windowFrom')}" />
        <span class="muted">–</span>
        <input type="time" value="${w.to}" data-wto="${idx}" aria-label="${t('policy.windowTo')}" />
        <button type="button" class="btn tiny" data-wdel="${idx}" aria-label="${t('policy.windowRemove')}">×</button>
      </span>`
    })
    .join('')

export const roleRowHtml = (project, role, rp) => `
  <div class="policy-row" data-project="${project}" data-role="${role}">
    <div class="policy-row-head">
      <label class="switch-row">
        <input type="checkbox" data-enabled ${rp.enabled ? 'checked' : ''} />
        <span>${t(`policy.${role}`)}</span>
      </label>
      <span class="small ${rp.inWindow ? 'ok' : 'muted'}">${rp.inWindow ? t('policy.inWindow') : t('policy.outWindow')}</span>
    </div>
    <div class="policy-row-body">
      <label class="small">${t('policy.windows')} <span class="windows" data-windows>${windowInputsHtml(rp.windows, 0)}</span>
        <button type="button" class="btn tiny" data-wadd>${t('policy.windowAdd')}</button>
      </label>
      <label class="small">${t('policy.cooldown')} <input type="number" data-cooldown value="${rp.cooldownMin}" min="1" max="1440" step="1" /></label>
      <label class="small">${t('policy.dailyCap')} <input type="number" data-dailycap value="${rp.dailyCap ?? ''}" min="1" step="1" placeholder="—" /></label>
    </div>
  </div>`

export const historyRowHtml = (c) => {
  const at = new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')
  return `<p class="small"><span class="mono">${at}</span> <span class="muted">${c.path}</span></p>`
}

let dirty = new Set()

const render = (s) => {
  $('policy-mode').textContent = `${t('policy.mode')}: ${s.mode}`
  $('policy-global-daily').value = s.budgets.globalDailyUsd
  $('policy-project-daily').value = s.budgets.projectDailyUsd
  $('policy-hourly').value = s.budgets.hourlyUsd
  $('policy-now').textContent = `${t('policy.tz')}: ${s.tz} · ${s.now}`
  $('policy-projects').innerHTML = Object.entries(s.projects)
    .map(([project, roles]) => roleRowHtml(project, 'worker', roles.worker) + roleRowHtml(project, 'reviewer', roles.reviewer))
    .join('')
  bind()
}

const roleOf = (row) => ({ project: row.dataset.project, role: row.dataset.role })

const collect = (row) => {
  const windows = [...row.querySelectorAll('[data-wfrom]')]
    .map((f) => ({ from: f.value, to: row.querySelector(`[data-wto="${f.dataset.wfrom}"]`)?.value ?? '' }))
    .filter((w) => w.from !== '' && w.to !== '' && w.from !== w.to)
  return {
    enabled: row.querySelector('[data-enabled]').checked,
    windows,
    cooldown_min: Number(row.querySelector('[data-cooldown]').value) || 10,
    ...(row.querySelector('[data-dailycap]').value !== '' ? { daily_cap: Number(row.querySelector('[data-dailycap]').value) } : {}),
  }
}

const bind = () => {
  for (const row of document.querySelectorAll('.policy-row')) {
    for (const el of row.querySelectorAll('input,button')) {
      el.addEventListener('input', () => dirty.add(roleOf(row)))
      el.addEventListener('change', () => dirty.add(roleOf(row)))
    }
    row.querySelector('[data-wadd]')?.addEventListener('click', () => {
      row.querySelector('[data-windows]').insertAdjacentHTML('beforeend', windowInputsHtml([{ from: '', to: '' }], row.querySelectorAll('[data-wfrom]').length))
      dirty.add(roleOf(row))
      bind()
    })
    for (const btn of row.querySelectorAll('[data-wdel]')) {
      btn.addEventListener('click', () => {
        const idx = btn.dataset.wdel
        row.querySelectorAll(`[data-wfrom="${idx}"],[data-wto="${idx}"]`).forEach((el) => el.closest('.window-row')?.remove())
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
    const row = document.querySelector(`.policy-row[data-project="${project}"][data-role="${role}"]`)
    if (row === null) continue
    const res = await apiJson('/api/internal/dispatch-policy', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project, role, policy: collect(row) }),
    })
    if (!res.ok) {
      msg(`${t('policy.saveFailed')}: ${res.status === 422 ? t('policy.invalid') : res.status}`)
      return
    }
    dirty.delete({ project, role })
  }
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
