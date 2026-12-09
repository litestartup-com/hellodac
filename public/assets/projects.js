// Fleet P5-5: the projects page (项目页) -- create a project + its team, list each project's worker
// nodes with status + cost, and add worker nodes to an existing project.
//
// Two truths, like the services page: the projects come from /api/status (the live config), node status
// from /api/nodes (the supervisor state), and cost from /api/usage (month-to-date per agent). The create
// form drives POST /api/projects (P5-3) then POST /api/projects/:id/agents with inline roles (P5-4/P5-5).
import { $, esc, setHtml, apiJson, poll, t, loadI18n, money, banner, showError } from './ui.js'

await loadI18n()

const state = {
  status: null, // { endpoints, agents, projects, warnings, managerVersion }
  nodes: [], // /api/nodes -> { nodes: [...] }
  byAgent: new Map(), // agentId -> /api/usage byAgent row
  statusByProject: new Map(), // Fleet R9: projectId -> /api/projects/:id/status payload
}

let refreshStamp = null
let editingProjectId = null

const show = (id) => {
  const el = $(id)
  if (el !== null) el.hidden = false
}
const hide = (id) => {
  const el = $(id)
  if (el !== null) el.hidden = true
}

// Same status-dot vocabulary as the nodes page (live/offline are bare protocol words, not translated).
const NODE_DOT = { live: 'ok', cold: 'muted', starting: 'warn', restarting: 'warn', offline: 'bad' }

// Role labels looked up explicitly (a built key would escape the i18n key guard).
const ROLE_LABEL = {
  brain: () => t('projects.role.brain'),
  dev: () => t('projects.role.dev'),
  reviewer: () => t('projects.role.reviewer'),
}

const nodeStateOf = (agent) => state.nodes.find((n) => n.id === agent.endpoint)?.state ?? 'offline'

const costOf = (agentId) => state.byAgent.get(agentId)?.costMicroUsd ?? 0

const boardLink = (project) => {
  if (project.boardUrl === null || project.boardUrl === undefined || project.boardUrl === '') return ''
  return `<a class="btn-quiet btn-sm" href="${esc(project.boardUrl)}" target="_blank" rel="noopener">${esc(t('projects.board'))}</a>`
}

const agentRow = (agent) => {
  const nodeState = nodeStateOf(agent)
  const dot = NODE_DOT[nodeState] ?? 'muted'
  const role =
    agent.role !== null && agent.role !== undefined
      ? `<span class="pill-mini">${esc((ROLE_LABEL[agent.role]?.() ?? agent.role))}</span>`
      : ''
  const cost = costOf(agent.id)
  return `<div class="project-agent">
    <span class="dot ${dot}" title="${esc(nodeState)}"></span>
    <span class="project-agent-name">${esc(agent.name)}</span>
    ${role}
    <span class="project-agent-cost">${esc(money(cost))}</span>
  </div>`
}

// Fleet R9: the four numbers the board cannot answer at a glance. Rendered from the cached payload so
// a re-render never flickers; a failed read degrades to "状态不可用" instead of hiding the card.
const projectStatusBand = (projectId) => {
  const s = state.statusByProject.get(projectId)
  if (s === 'error' || s === undefined) return `<div class="project-status muted small" data-status-for="${esc(projectId)}">状态不可用</div>`
  if (s === 'loading') return `<div class="project-status muted small" data-status-for="${esc(projectId)}">读取状态…</div>`
  const c = s.counts ?? {}
  const stalled = Array.isArray(s.stalled) ? s.stalled : []
  const stalledHtml = stalled.length === 0 ? '' : `<div class="project-status-stalled small">停滞：${stalled.map((card) => `${esc(card.id)}（${esc(String(card.ageMinutes ?? '?'))} 分钟）`).join(' · ')}</div>`
  const idle = s.idle === true ? ' <span class="pill-mini warn">空闲</span>' : ''
  return `<div class="project-status small" data-status-for="${esc(projectId)}">在飞 <b>${esc(String(c.inFlight ?? 0))}</b> · 阻塞 <b>${esc(String(c.blocked ?? 0))}</b> · 今日完成 <b>${esc(String(c.todayDone ?? 0))}</b> · 停滞 <b>${esc(String(c.stalled ?? 0))}</b>${idle}${stalledHtml}</div>`
}

const projectCard = (project) => {
  const agents = (state.status?.agents ?? []).filter((a) => a.project === project.id)
  const archived = project.archived === true ? `<span class="pill-mini warn">${esc(t('projects.archived'))}</span>` : ''
  const agentsHtml =
    agents.length === 0
      ? `<p class="muted small">${esc(t('projects.noAgents'))}</p>`
      : agents.map(agentRow).join('')
  return `<div class="project-card" data-project="${esc(project.id)}">
    <div class="project-card-head">
      <div class="project-card-title grow">
        <span class="project-name">${esc(project.name)}</span>
        <span class="project-id muted">${esc(project.id)}</span>
        ${archived}
      </div>
      ${boardLink(project)}
      <button class="btn-quiet btn-sm" type="button" data-add-node="${esc(project.id)}"${archived === '' ? '' : ' disabled'}>${esc(t('projects.addNode'))}</button>
    </div>
    ${projectStatusBand(project.id)}
    <div class="project-agents">${agentsHtml}</div>
  </div>`
}

const render = () => {
  const projects = state.status?.projects ?? []
  const count = $('projects-count')
  if (count !== null) count.textContent = t('projects.count', { count: projects.length })
  if (projects.length === 0) {
    setHtml('projects-list', `<p class="muted small">${esc(t('projects.empty'))}</p>`)
  } else {
    setHtml('projects-list', projects.map(projectCard).join(''))
  }
  if (refreshStamp !== null) {
    const stamp = $('projects-refresh')
    if (stamp !== null) stamp.textContent = t('projects.refreshAt', { time: refreshStamp })
  }
}

// Fleet R9: fetch each project's live status; the board read is per project and independent, so one
// failure never blocks the others.
const loadProjectStatuses = async (projects) => {
  await Promise.all(
    projects.map(async (project) => {
      if (!state.statusByProject.has(project.id)) state.statusByProject.set(project.id, 'loading')
      const res = await apiJson(`/api/projects/${encodeURIComponent(project.id)}/status`)
      state.statusByProject.set(project.id, res.ok ? res.data : 'error')
    }),
  )
  render()
}

const load = async () => {
  const [statusR, nodesR, usageR] = await Promise.all([
    apiJson('/api/status'),
    apiJson('/api/nodes'),
    apiJson('/api/usage'),
  ])
  const banners = []
  if (!statusR.ok) {
    state.status = null
    banners.push(showError(statusR, t('projects.readFailed')))
  } else {
    state.status = statusR.data
  }
  state.nodes = nodesR.ok && Array.isArray(nodesR.data?.nodes) ? nodesR.data.nodes : []
  state.byAgent = usageR.ok && Array.isArray(usageR.data?.byAgent) ? new Map(usageR.data.byAgent.map((r) => [r.agentId, r])) : new Map()
  const bannerBox = $('banners')
  if (bannerBox !== null) bannerBox.innerHTML = banners.join('')
  refreshStamp = new Date().toLocaleTimeString()
  render()
  await loadProjectStatuses(state.status?.projects ?? [])
}

// ---------------------------------------------------------------------------
// Create project drawer
// ---------------------------------------------------------------------------
const slugify = (value) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

const closeCreate = () => hide('project-editor')
const closeAddNode = () => hide('project-add-node')

const wireClose = (panelId) => {
  const panel = $(panelId)
  if (panel === null) return
  for (const el of panel.querySelectorAll('[data-close]')) el.addEventListener('click', () => hide(panelId))
}

$('new-project')?.addEventListener('click', () => {
  $('project-form')?.reset()
  setHtml('f-project-warn', '')
  show('project-editor')
})
$('f-project-cancel')?.addEventListener('click', closeCreate)
$('f-add-cancel')?.addEventListener('click', closeAddNode)
wireClose('project-editor')
wireClose('project-add-node')

$('project-form')?.addEventListener('submit', async (event) => {
  event.preventDefault()
  const name = $('f-project-name')?.value.trim() ?? ''
  const nick = $('f-project-nick')?.value.trim() ?? ''
  const workers = Number.parseInt($('f-project-workers')?.value ?? '1', 10) || 0
  const boardUrl = $('f-project-board-url')?.value.trim() ?? ''
  const org = $('f-project-org')?.value.trim() ?? ''
  const dir = $('f-project-dir')?.value.trim() ?? ''
  if (name === '' || nick === '') {
    setHtml('f-project-warn', banner('bad', t('projects.form.title'), t('projects.form.fillAll')))
    return
  }
  const id = slugify(nick)
  const save = $('f-project-save')
  save.disabled = true
  save.textContent = t('projects.form.creating')
  const body = {
    id,
    name,
    board_id: id,
    gitea_org: org === '' ? id : org,
    program_dir: dir === '' ? `/srv/fleet/programs/${id}` : dir,
  }
  if (boardUrl !== '') body.board_url = boardUrl
  const created = await apiJson('/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!created.ok) {
    setHtml('f-project-warn', showError(created, t('projects.form.createFailed')))
    save.disabled = false
    save.textContent = t('common.create')
    return
  }
  // Spawn the canonical team (one brain + N workers + one reviewer) via the inline-roles spawn.
  if (workers > 0) {
    const spawn = await apiJson(`/api/projects/${encodeURIComponent(id)}/agents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roles: { brain: 1, dev: workers, reviewer: 1 } }),
    })
    if (!spawn.ok) {
      setHtml('f-project-warn', showError(spawn, t('projects.form.spawnFailed')))
      save.disabled = false
      save.textContent = t('common.create')
      return
    }
  }
  hide('project-editor')
  save.disabled = false
  save.textContent = t('common.create')
  await load()
})

// ---------------------------------------------------------------------------
// Add-node drawer
// ---------------------------------------------------------------------------
$('projects-list')?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-add-node]')
  if (btn === null) return
  editingProjectId = btn.dataset.addNode
  const project = (state.status?.projects ?? []).find((p) => p.id === editingProjectId)
  const label = $('add-node-project-name')
  if (label !== null) label.textContent = project !== undefined ? `${project.name} (${project.id})` : (editingProjectId ?? '')
  $('add-node-form')?.reset()
  const workersField = $('f-add-workers')
  if (workersField !== null) workersField.value = '1'
  setHtml('f-add-warn', '')
  show('project-add-node')
})

$('add-node-form')?.addEventListener('submit', async (event) => {
  event.preventDefault()
  const workers = Number.parseInt($('f-add-workers')?.value ?? '1', 10) || 0
  if (workers < 1) {
    setHtml('f-add-warn', banner('bad', t('projects.addNodeForm.spawnFailed'), t('projects.addNodeForm.workersHint')))
    return
  }
  const save = $('f-add-save')
  save.disabled = true
  save.textContent = t('projects.addNodeForm.spawning')
  const spawn = await apiJson(`/api/projects/${encodeURIComponent(editingProjectId ?? '')}/agents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roles: { dev: workers } }),
  })
  if (!spawn.ok) {
    setHtml('f-add-warn', showError(spawn, t('projects.addNodeForm.spawnFailed')))
    save.disabled = false
    save.textContent = t('projects.addNodeForm.spawn')
    return
  }
  hide('project-add-node')
  save.disabled = false
  save.textContent = t('projects.addNodeForm.spawn')
  await load()
})

await load()
poll(load, 15000)
