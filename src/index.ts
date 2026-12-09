import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyReply } from 'fastify'
import { desc, isNull } from 'drizzle-orm'
import { loadConfig } from './config.js'
import { openDb, schema } from './db/index.js'
import { backupNow } from './backup.js'
import { generatePassword, hashPassword } from './auth/password.js'
import { pruneExpiredSessions } from './auth/session.js'
import { makeRequirePage, makeRequireUser } from './auth/hooks.js'
import { getChat } from './chat/store.js'
import { buildUpstreamClients, closeAllMux } from './upstream/client.js'
import { setMuxLogger } from './upstream/mux.js'
import { reconcileAll, startPeriodicReconcile } from './reconcile/index.js'
import { buildNodeSupervisors } from './nodes/registry.js'
import { DockerRunner } from './nodes/docker-runner.js'
import { recordAudit } from './audit.js'
import { makeCsrfHook } from './routes/auth.js'
import { registerAuditRoutes } from './routes/audit.js'
import { registerApiKeyRoutes } from './routes/keys.js'
import { registerServiceRoutes } from './routes/services.js'
import { registerServiceEditorRoutes } from './routes/config-services.js'
import { registerDispatchPolicyRoutes } from './routes/dispatch-policy.js'
import { registerProjectStatusRoutes } from './routes/project-status.js'
import { registerProjectRoutes } from './routes/projects.js'
import { registerProjectAgentsRoutes } from './routes/project-agents.js'
import { collectNodeHomes, packNodeHomes } from './nodebackup.js'
import { seedEmptyWorkspaces } from './workspace/seed.js'
import { provisionBrainToken, renderFleetDoc } from './workspace/fleet-doc.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerStatusRoutes } from './routes/status.js'
import { registerWorkspaceRoutes } from './routes/workspace.js'
import { registerRunRoutes } from './routes/run.js'
import { closeBoardWatchers, registerBoardRoutes } from './routes/board.js'
import { closeChatRelays, registerChatRoutes } from './routes/chat.js'
import { registerApprovalRoutes } from './routes/approval.js'
import { registerUsageRoutes } from './routes/usage.js'
import { registerHookRoutes } from './routes/hooks.js'
import { registerCronRoutes } from './routes/cron.js'
import { ensurePulses } from './pulse.js'
import { startEventCollector } from './pulse/collector.js'
import { startEventDispatcher } from './pulse/dispatcher.js'
import { startV3Pipeline } from './events/index.js'
import { startDailyNotes } from './notes/daily-note.js'
import { startIdleReaper } from './nodes/idle.js'
import { makePulseGate } from './pulse-gate.js'
import { writeStatusCards } from './status-card.js'
import { sweepCards, findingsLine } from './cards/safety-net.js'
import { makeAgentLifecycle } from './nodes/agent-lifecycle.js'
import { registerInternalRoutes } from './routes/internal.js'
import { registerAgentsRoutes, enqueueAgentCommand, subscribeAgentCommandResults, readAgentLog } from './routes/agents.js'
import { registerNodesRoutes } from './routes/nodes.js'
import { registerSkillsRoutes } from './routes/skills.js'
import { registerNotificationRoutes } from './routes/notifications.js'
import { registerMetricsRoutes } from './metrics.js'
import { registerProvisionRoutes } from './routes/provision.js'
import { createFleetWatchdog } from './fleet/watchdog.js'
import { Scheduler } from './cron/schedule.js'
import { registerI18nRoutes } from './routes/i18n.js'
import { assetCacheHeaders, buildAllPages, buildStandalonePage } from './pages.js'
import { LOCALE_COOKIE, LOCALES, resolveLocale } from './i18n/index.js'
import { switchLocale } from './locale-switch.js'
import { registerSecurityHeaders } from './security.js'
import { startPublicApi } from './public-api/listener.js'

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = join(here, '..', 'public')

const main = async (): Promise<void> => {
  let config = loadConfig()
  const { db, applied } = openDb(config.databasePath)

  const app = Fastify({
    // Debt B6: one requestId per request, so logs and debugging run through by request
    genReqId: (request) =>
      (request.headers['x-request-id'] as string | undefined) ?? randomUUID().slice(0, 8),
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      ...(process.env.NODE_ENV === 'production'
        ? {}
        : { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } } }),
    },
    // P0-4: the reverse-proxy trust boundary is decided by TRUST_PROXY, and by default forwarded headers are not
    // trusted -- login rate limiting keys on request.ip, and trusting everything would let an attacker bypass the only
    // brute-force defence by changing X-Forwarded-For. To get the real client IP behind a proxy, name the trusted hop in .env (e.g. TRUST_PROXY=127.0.0.1).
    trustProxy: config.trustProxy ?? false,
  })

  if (applied.length > 0) app.log.info(`applied database migrations: ${applied.join(', ')}`)
  for (const warning of config.warnings) app.log.warn(warning)
  const pruned = pruneExpiredSessions(db)
  if (pruned > 0) app.log.info(`pruned ${pruned} expired session(s)`)

  // First boot: create the admin account. Without this the instance would come
  // up with no way to log in.
  const existing = db.select({ id: schema.user.id }).from(schema.user).limit(1).all()
  if (existing.length === 0) {
    const password = config.initialUser.password ?? generatePassword()
    const generated = config.initialUser.password === null
    db.insert(schema.user)
      .values({
        username: config.initialUser.username,
        passwordHash: await hashPassword(password),
        createdAt: Date.now(),
        mustChangePassword: 1,
      })
      .run()
    app.log.warn(`created initial user "${config.initialUser.username}"`)
    if (generated) {
      // Printed exactly once, and only because no password was configured.
      app.log.warn(`generated password: ${password}  <-- save it now, it will not be shown again`)
    }
  }

  // Mirror configured agents into the registry so later stages (bootstrap,
  // runner) read one source of truth at runtime.
  // ↓ Converged into src/reconcile (A list #2, the single entry): the DB mirror / stale runs / orphan chats
  //   / the fleet push / node claiming all go through reconcileAll, see the call site below.

  const upstreamClients = buildUpstreamClients(config.endpoints)
  // Debt card chain (2026-09-17): the diagnostic log for dropped mux frames and reconnects goes into app.log --
  // when a question/approval frame is rejected by the discrimination or lost in the outage window, the missing card leaves a trace.
  setMuxLogger((line) => app.log.warn(line))
  // Hive plan 2 P2b: connect docker.sock only when some node uses runner=docker (the bare-metal path has zero dependencies)
  const needsDocker = Object.values(config.endpoints).some((e) => e.spawn?.runner === 'docker')
  const dockerRunner = needsDocker ? new DockerRunner({}) : null
  const nodeSupervisors = buildNodeSupervisors(config, {
    upstream: (id) => upstreamClients.get(id),
    log: (line) => app.log.info(line),
    ...(dockerRunner === null ? {} : { docker: dockerRunner }),
    // Capability four (M1-4): the agent runner trio -- enqueue a command / subscribe to results / read the returned log
    agentCommand: (agentId, type, payload) => enqueueAgentCommand(db, agentId, type as import('./routes/agents.js').AgentCommandType, payload),
    agentResult: (commandId, cb) => subscribeAgentCommandResults((cid, ok) => {
      if (cid === commandId) cb(ok)
    }),
    agentLog: (agentId, nodeId) => readAgentLog(agentId, nodeId),
    // Capability four (M1-6): the fleet.md derived push (the same generator as the bare-metal path)
    fleetDoc: () => renderFleetDoc(config),
  })
  // Hive plan 2 P6: the container path has no setup step -- an empty workspace is seeded with the templates at boot
  // (the brain's AGENTS.md/skill manual, the personal agent's template pages), and a workspace with any existing file is never touched.
  const seededWorkspaces = seedEmptyWorkspaces(
    Object.values(config.agents).map((a) => ({ id: a.id, workspacePath: a.workspacePath })),
    (line) => app.log.info(line),
  )
  if (seededWorkspaces.length > 0) app.log.info(`workspaces seeded: ${seededWorkspaces.join(', ')}`)
  // Bare-metal form: the brain token is written into the node user's HOME (the container form derives it in the node entrypoint).
  // The DSH tool sandbox strips env vars containing TOKEN (DSH-FACTS §2), so the skill manual reads $HOME/.brain-auth.
  const brainAgent = config.agents['brain']
  const brainSpawn = brainAgent === undefined ? undefined : config.endpoints[brainAgent.endpoint]?.spawn
  if (brainSpawn !== undefined && brainSpawn !== null && brainSpawn.runner === 'process') {
    provisionBrainToken(undefined, (line) => app.log.info(line))
  }

  // One reconcile entry (A list #2): the DB registry mirror, stale-run convergence, orphan-chat archiving,
  // the fleet.md derived push and managed-node claiming (docker reconcile / process spawn) --
  // boot and config changes (the provision route) share this one entry, and runHygiene is on for boot only.
  const reconcileDeps = { db, config, supervisors: nodeSupervisors, docker: dockerRunner, log: (line: string) => app.log.info(line) }
  await reconcileAll(reconcileDeps, { runHygiene: true })
  // Road work A2: periodic reconcile (the interval is reconcile_interval_minutes, 0 = off).
  // healOnly: a cold node a person stopped by hand is left alone, and a node that fell offline on failure heals itself.
  const stopPeriodicReconcile = startPeriodicReconcile(
    reconcileDeps,
    config.reconcileIntervalMs ?? 10 * 60_000,
  )
  app.addHook('onClose', async () => { stopPeriodicReconcile() })
  const requireUser = makeRequireUser(db)
  const requirePage = makeRequirePage(db)
  // Secure cookies require HTTPS; on plain-HTTP localhost dev they would simply
  // never be sent back, making login appear broken.
  const secureCookies = process.env.NODE_ENV === 'production'

  // P1-1: security response headers (CSP and friends) -- registered before any route, covering pages and APIs alike.
  // secure also decides whether HSTS goes out: sending HSTS over plain HTTP would pin the site shut.
  await registerSecurityHeaders(app, secureCookies)
  await app.register(cookie, { secret: config.sessionSecret })
  await app.register(rateLimit, { global: false })
  // Hive plan 2 P3: CSRF -- a non-GET API request must carry an X-CSRF-Token matching the cookie
  // (double submit). Exempt: /api/login (no chat yet) and /api/internal/* (brain-token auth).
  // P6 self-heal: an old chat from before the upgrade lacks the csrf cookie -> the server reissues it and the frontend retries the 403 once.
  app.addHook('onRequest', makeCsrfHook(secureCookies))
  // `no-cache` means "you may keep it, but ask before using it" -- a conditional
  // request answered by a 304, not a re-download. The page URLs carry a content
  // hash so they rarely even get here; this covers what a hash cannot reach,
  // namely one module importing another by a bare path. Anything is better than
  // the default, under which an edited stylesheet may simply never arrive and the
  // symptom looks like a CSS bug rather than a cached file.
  await app.register(fastifyStatic, {
    root: join(publicDir, 'assets'),
    prefix: '/assets/',
    cacheControl: false,
    setHeaders: assetCacheHeaders,
  })

  // Composed once at boot, so a missing fragment (or a missing i18n key) fails
  // here rather than in somebody's browser. One set of HTML per locale.
  const pages = buildAllPages(publicDir, LOCALES)
  // The login page sits outside the shell and is pre-rendered per locale on its own (see buildStandalonePage in pages.ts).
  const loginPages = new Map(LOCALES.map((locale) => [locale, buildStandalonePage(publicDir, 'login.html', locale)]))
  // HTML documents carry no version of their own: stale-proofing them is one
  // header. (Assets are the opposite -- hash-versioned URLs plus must-revalidate
  // -- so a restart changes their URL, but a document URL never does.)
  const noCache = (reply: FastifyReply): FastifyReply => reply.header('cache-control', 'no-store')

  /**
   * Locale resolution and switching: when `?lang=` matches, write the cookie and 302 back to the clean URL (lang removed),
   * so the language preference is shareable and bookmarkable and the lang parameter never stays in the address bar.
   */
  const localeOf = (request: {
    query?: unknown
    cookies?: Record<string, string | undefined>
    headers?: Record<string, unknown>
  }) =>
    resolveLocale({
      query: (request.query as { lang?: unknown } | undefined)?.lang,
      cookie: request.cookies?.[LOCALE_COOKIE],
      accept: typeof request.headers?.['accept-language'] === 'string' ? (request.headers['accept-language'] as string) : undefined,
    })

  /**
   * The locale switch hangs on the **global onRequest**: ahead of every preHandler / route handler.
   *
   * The measured scene (2026-09-25, a user reported "clicking the language switch does nothing"):
   *   GET /login?lang=zh-CN  -> 302 /login with Set-Cookie: dac_lang=zh-CN  OK
   *   GET /nodes?lang=zh-CN  -> 302 /login with **no cookie**              FAIL
   * Protected pages hang `{ preHandler: requirePage }`, and preHandler runs before the route handler, so with no chat the
   * guard 302s first and the switchLocale written inside the handler never gets a chance to run.
   * Hung on a hook instead, every page (public/protected/added later) gets the switch for free.
   */
  app.addHook('onRequest', async (request, reply) => {
    const switched = switchLocale(request, reply)
    if (switched !== null) return reply
  })

  const page =
    (name: string) =>
    async (request: { cookies?: Record<string, string | undefined>; headers?: Record<string, unknown> }, reply: FastifyReply): Promise<FastifyReply> => {
      // `?lang=` is already handled by the onRequest hook above (it runs ahead of the auth guard);
      // this only picks the pre-rendered page for the locale from the cookie/Accept-Language.
      const html = pages.get(localeOf(request))?.get(name)
      return noCache(reply.type('text/html').send(html))
    }

  // Hive Q5: the home page is gone. / and /app both go straight to the most recent chat -- redirecting was all the home
  // page had left to do, so let it be nothing but a redirect. With no chat at all it lands on the /chat empty state
  // (chat.js prompts you to pick a chat in the sidebar), and a GET never has a creation side effect.
  const landing = async (_request: unknown, reply: FastifyReply): Promise<FastifyReply> => {
    const rows = db
      .select()
      .from(schema.chat)
      .where(isNull(schema.chat.removedAt))
      .orderBy(desc(schema.chat.lastActiveAt))
      .all()
    const latest = rows.find((row) => config.agents[row.agentId] !== undefined)
    return reply.redirect(latest === undefined ? '/chat' : `/chat/${encodeURIComponent(latest.id)}`, 302)
  }
  app.get('/', landing)
  app.get('/app', landing)
  // The only page outside the shell, on purpose: the sidebar is agent data, and
  // there is no session yet to fetch it with. The locale is resolved from the cookie/Accept-Language the same way
  // (the login page has to offer a language choice too, DAC v1.0.0).
  app.get(
    '/login',
    async (request: { cookies?: Record<string, string | undefined>; headers?: Record<string, unknown> }, reply: FastifyReply) => {
      // `?lang=` is handled by the onRequest hook here too; this picks the page from the cookie/Accept-Language.
      return noCache(reply.type('text/html').send(loginPages.get(localeOf(request))))
    },
  )
  // One page for every agent, and which conversation to draw comes from the
  // path. `/chat` without an id is the empty state, which is what the "new
  // conversation" action navigates to before a chat row exists.
  //
  // Public-edition trim (DAC v1.0.0): the /board/:id and /crons pages are retired; both of their
  // backend APIs (/api/board/*, /api/crons/*, /api/internal/*) are all kept -- the brain still produces from
  // the dashboard files and the scheduler engine still runs, so only the outward pages went.
  app.get('/chat', { preHandler: requirePage }, page('chat'))
  app.get<{ Params: { id: string } }>('/chat/:id', { preHandler: requirePage }, page('chat'))
  app.get('/archive', { preHandler: requirePage }, page('archive'))
  app.get('/spend', { preHandler: requirePage }, page('spend'))
  app.get('/policy', { preHandler: requirePage }, page('policy'))
  app.get('/nodes', { preHandler: requirePage }, page('nodes'))
  // Fleet P5-5: the projects page. Same trap as /keys below: the page needs its own route line or it 404s.
  app.get('/projects', { preHandler: requirePage }, page('projects'))
  app.get('/runs', { preHandler: requirePage }, page('runs'))
  // Fleet R11: the read-only transcript of one background run (the page reads the id from the URL).
  app.get('/run/:id', { preHandler: requirePage }, page('run'))
  app.get('/skills', { preHandler: requirePage }, page('skills'))
  // Hive plan 2 P3: the password-change page (where a forced change lands) and the audit page
  app.get('/password', { preHandler: requirePage }, page('password'))
  app.get('/audit', { preHandler: requirePage }, page('audit'))
  app.get('/approvals', { preHandler: requirePage }, page('approvals'))
  app.get('/crons', { preHandler: requirePage }, page('crons'))
  // Public API: the key management page (the back-office face; the customer face is /v1 on 8081, and the two doors do
  // not recognise each other). Miss this line and /keys 404s while /api/keys works -- pages-routes.test.ts now guards that.
  app.get('/keys', { preHandler: requirePage }, page('keys'))
  // P2.5: the outward-service overview. Same trap as /keys above: the page needs its own route line.
  app.get('/services', { preHandler: requirePage }, page('services'))

  // P1-5: wipe the initial password from .env once the password change succeeds.
  // Debt R6: the path now comes from config.envPath (derived from the single source of truth; the old dist/../.env
  // reached the wrong file under a non-default deployment layout).
  // The client dictionary/brand endpoint (the CSP forbids inline scripts, so the client fetches it once at start).
  registerI18nRoutes(app)
  registerAuthRoutes(app, db, secureCookies, config.envPath ?? join(here, '..', '.env'))
  registerAuditRoutes(app, db, requireUser)
  // The key management face of the public API (back office; the customer face is in public-api/)
  registerApiKeyRoutes(app, config, db, requireUser)
  // P2.5: the outward-service overview (read-only; liveness comes from the same supervisor state dispatch reads).
  registerServiceRoutes(app, {
    db,
    config,
    requireUser,
    isOnline: (agentId) => {
      const agent = config.agents[agentId]
      if (agent === undefined) return false
      return nodeSupervisors.get(agent.endpoint)?.current.state === 'live'
    },
  })
  // The service declaration editor: preview + validated write of manager.config.yaml, so "create a
  // service" stops being "SSH in and edit YAML". Membership changes converge through the same
  // reconcile entry as every other config change.
  registerServiceEditorRoutes(app, { config, db, requireUser, reconcile: reconcileDeps })
  // Fleet P5-3: the runtime project API -- create a project, write the source of truth, converge the
  // mirror, hot-swap the in-memory config (no restart). Same single reconcile entry as every other change.
  // The gate audits a denied attempt before it sends the 401/403 (越权拒绝留痕, acceptance ④).
  registerProjectRoutes(app, {
    config,
    db,
    requireUser: makeRequireUser(db, (reason, user) =>
      recordAudit(db, {
        actor: user?.username ?? 'unauthorized',
        kind: 'project_create_denied',
        detail:
          reason === 'unauthorized'
            ? 'POST /api/projects without a valid session'
            : 'POST /api/projects blocked: password change required',
      }),
    ),
    reconcile: reconcileDeps,
  })
  // Fleet P5-4: spawn a project team from a template -- write the truth source, converge the mirror
  // and fleet, and start the new nodes, all through the same single reconcile entry. The gate audits
  // a denied attempt before it sends the 401/403 (越权拒绝留痕, acceptance ④).
  // Fleet R9: per-project live status (in flight / blocked / done today / stalled).
  registerProjectStatusRoutes(app, { config, requireUser })

  registerProjectAgentsRoutes(app, {
    config,
    db,
    requireUser: makeRequireUser(db, (reason, user) =>
      recordAudit(db, {
        actor: user?.username ?? 'unauthorized',
        kind: 'project_agents_denied',
        detail:
          reason === 'unauthorized'
            ? 'POST /api/projects/:id/agents without a valid session'
            : 'POST /api/projects/:id/agents blocked: password change required',
      }),
    ),
    reconcile: reconcileDeps,
    supervisors: nodeSupervisors,
    upstreamClients,
    ...(dockerRunner === null ? {} : { docker: dockerRunner }),
    agentCommand: (agentId, type, payload) => enqueueAgentCommand(db, agentId, type as import('./routes/agents.js').AgentCommandType, payload),
    agentResult: (commandId, cb) => subscribeAgentCommandResults((cid, ok) => {
      if (cid === commandId) cb(ok)
    }),
    agentLog: (agentId, nodeId) => readAgentLog(agentId, nodeId),
    fleetDoc: () => renderFleetDoc(config),
  })
  registerStatusRoutes(app, config, db, requireUser, upstreamClients, nodeSupervisors)
  registerWorkspaceRoutes(app, config, requireUser)
  registerRunRoutes(app, config, db, requireUser, upstreamClients)
  registerBoardRoutes(app, config, requireUser)
  registerApprovalRoutes(app, config, db, requireUser, upstreamClients)
  // The public chat face reuses the same turn runner as the back office (one instance = one copy of the "this chat is running" state).
  const chatTurns = registerChatRoutes(app, config, db, requireUser, upstreamClients, (actor, kind, detail) =>
    recordAudit(db, { actor, kind, detail }))
  registerUsageRoutes(app, config, db, requireUser)
  const agentLifecycle = makeAgentLifecycle(nodeSupervisors, config)

  const scheduler = new Scheduler({
    db,
    config,
    upstreamClients,
    lifecycle: agentLifecycle,
    gate: makePulseGate(),
    onIdlePulse: (agentId: string) => {
      const agent = config.agents[agentId]
      if (agent === undefined || agent.role !== 'worker') return
      const state = agentLifecycle.stateOf(agentId)
      if (state?.state === 'live') agentLifecycle.sleep(agentId)
    },
    statusCards: async () => {
      const boards: Record<string, string> = {}
      for (const [project, spec] of Object.entries(config.projects ?? {})) boards[project] = spec.boardId
      const baseUrl = process.env.KANBAN_BASE_URL ?? ''
      const apiKey = process.env.KANBAN_API_KEY ?? ''
      let note: string | null = null
      try {
        const findings = await sweepCards({ baseUrl, apiKey, boards, log: (m) => app.log.warn(m) })
        note = findingsLine(findings)
        if (findings.length > 0) app.log.warn(`card safety net: ${findings.map((f) => `${f.kind}=${f.cardIds.length}`).join(' ')}`)
      } catch (error) {
        app.log.warn(`card safety net failed: ${String(error)}`)
      }
      const pending = db
        .select()
        .from(schema.notificationOutbox)
        .all()
        .filter((row) => row.sentAt === null).length
      const noteWithOutbox = [note, pending > 0 ? `待人工 ${pending} 张` : null].filter(Boolean).join(' / ') || null
      return writeStatusCards({ baseUrl, apiKey, boards, noteFor: () => noteWithOutbox })
    },
    log: {
      info: (m) => app.log.info(m),
      warn: (m) => app.log.warn(m),
      error: (m) => app.log.error(m),
    },
  })
  registerCronRoutes(app, config, db, scheduler, requireUser)
  // Hive P2: the brain-side internal API (127.0.0.1 only, plus X-Brain-Token).
  // Fleet R4: signed inbound hooks (gitea events → role-targeted dispatch).
  registerHookRoutes(app, { config, db, upstreamClients })
  registerInternalRoutes(app, config, db, upstreamClients, scheduler, agentLifecycle)
  // P10 v3: the dispatch policy API (switch + time windows per project×role, hot-reloaded).
  registerDispatchPolicyRoutes(app, { configPath: 'manager.config.yaml', getConfig: () => config, setConfig: (next) => { config = next }, db, requireUser })
  // Hive P3: the node (fleet) view. Audit callback: every node operation leaves a trace.
  registerNodesRoutes(app, config, nodeSupervisors, upstreamClients, requireUser, (actor, kind, detail) =>
    recordAudit(db, { actor, kind, detail }),
  )
  registerProvisionRoutes(app, config, requireUser, {
    db,
    supervisors: nodeSupervisors,
    upstreamClients,
    ...(dockerRunner === null ? {} : { docker: dockerRunner }),
    // Capability four (M1-7): needed to create an agent node (makeSupervisor's agent trio plus fleet)
    agentCommand: (agentId, type, payload) => enqueueAgentCommand(db, agentId, type as import('./routes/agents.js').AgentCommandType, payload),
    agentResult: (commandId, cb) => subscribeAgentCommandResults((cid, ok) => {
      if (cid === commandId) cb(ok)
    }),
    agentLog: (agentId, nodeId) => readAgentLog(agentId, nodeId),
    fleetDoc: () => renderFleetDoc(config),
  })
  // Capability four (Fleet M1-2): the node-agent registration chain (join issuance / register exchange / revocation).
  registerAgentsRoutes(
    app,
    db,
    requireUser,
    (actor, kind, detail) => recordAudit(db, { actor, kind, detail }),
    // Incident regression (2026-09-25, ubuntu-focal went missing): a machine coming back online = its nodes most
    // likely need pulling up again (after a restart the agent returns first and the nodes are not up yet). This goes
    // through supervisor.resume rather than a healOnly reconcile -- after a restart the nodes are cold, and healOnly
    // deliberately skips cold (to protect nodes a person stopped by hand), so following it they would never come up.
    // resume's semantics: start a cold one, leave a live one alone, and do not touch one stopped by hand.
    (agentId) => {
      const hosted = Object.entries(config.endpoints)
        .filter(([, ep]) => ep.spawn?.runner === 'agent' && ep.spawn.host === agentId)
      if (hosted.length === 0) return
      app.log.info(`agent ${agentId} came back online → resuming its nodes: ${hosted.map(([id]) => id).join(', ')}`)
      for (const [id, ep] of hosted) {
        const supervisor = nodeSupervisors.get(id)
        if (supervisor === undefined || ep.spawn === null) continue
        supervisor.resume(ep.spawn)
      }
    },
  )
  registerSkillsRoutes(app, config, requireUser)
  registerNotificationRoutes(app, db, requireUser)
  // Debt B6: the /metrics snapshot endpoint (protected)
  registerMetricsRoutes(app, db, requireUser)

  // The public facade (design doc manager/topics/public-api.md §3): its own listener, its own auth.
  // Failing to start does not drag the main service down (the listener records state + an error log internally), so only a nullable handle is kept here.
  let publicApiHandle: { close: () => Promise<void> } | null = null

  const close = async (signal: string): Promise<void> => {
    app.log.info(`${signal} received, shutting down`)
    // Close the public face first: a customer request still being handled should not be left hanging after the main service packs up.
    await publicApiHandle?.close().catch((error: unknown) => app.log.warn(`public API close failed: ${String(error)}`))
    // Open SSE streams and filesystem watchers would otherwise keep the event
    // loop alive and turn a clean stop into a hang.
    closeBoardWatchers()
    closeChatRelays()
    closeAllMux()
    scheduler.stop()
    // Docker nodes are NOT killed on shutdown: their state lives in volumes and the next manager adopts
    // them, so a deploy or a restart does not empty the fleet (stopping them here removed every node
    // container -- the "nodes disappear" outage). Process-runner nodes still go with the manager.
    for (const [nodeId, endpoint] of Object.entries(config.endpoints)) {
      const spawn = endpoint.spawn
      if (spawn === undefined || spawn === null || spawn.runner === 'docker') continue
      nodeSupervisors.get(nodeId)?.stop()
    }
    await app.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void close('SIGINT'))
  process.on('SIGTERM', () => void close('SIGTERM'))

  await app.listen({ host: config.listen.host, port: config.listen.port })
  // The public face opens only after the back office is up: what customers get is "an API that works", not "the API is
  // there but the back office is not ready". It deliberately sits after listen and before scheduler -- a facade failure affects no later startup step.
  publicApiHandle = await startPublicApi({
    config,
    db,
    log: (line, level) => (level === 'error' ? app.log.error(line) : app.log.info(line)),
    ports: {
      // The liveness rule matches the back office: read the supervisor's state machine rather than sending another liveness
      // request (two liveness rules = two truths, and "the UI says online while dispatch says offline" is the hardest kind to debug).
      isOnline: (agentId) => {
        const agent = config.agents[agentId]
        if (agent === undefined) return false
        return nodeSupervisors.get(agent.endpoint)?.current.state === 'live'
      },
      runTurn: async ({ chatId, agentId, text, apiKeyId }) => {
        const chat = getChat(db, chatId)
        if (chat === null) throw new Error(`unknown conversation ${chatId}`)
        const agent = config.agents[agentId]
        if (agent === undefined) throw new Error(`agent ${agentId} is not in the config`)
        const upstream = upstreamClients.get(agent.endpoint)
        if (upstream === undefined) throw new Error(`endpoint ${agent.endpoint} has no upstream client`)
        return await chatTurns.startChatTurn(chat, agent, upstream, text, { apiKeyId })
      },
    },
  })
  // Started only once the process is fully up: the stale-run sweep above has to
  // have cleared the previous process's locks, or the first fire would collide
  // with a run that no longer exists.
  // P1: worker/reviewer 自领卡脉冲（按项目生成，带稳定抖动偏移）
  const pulses = ensurePulses(db, config)
  if (pulses.created.length > 0 || pulses.updated.length > 0) {
    app.log.info(`pulses: ${pulses.created.length} created, ${pulses.updated.length} refreshed`)
  }

  // P10: wait for the managed nodes to be live before the first schedule fires. A restart used to
  // burn the first pulses on connection errors (and, before the exemption, disable them).
  {
    const managed = Object.keys(config.endpoints).filter((id) => config.endpoints[id]?.spawn !== undefined)
    if (managed.length > 0) {
      const deadline = Date.now() + 60_000
      const results = await Promise.all(
        managed.map(async (id) => {
          // A sleeping (idle) node stays asleep across a restart: waking it here would make every
          // deploy look "active" and quietly undo the sleep policy.
          if (agentLifecycle.stateOf(id)?.state === 'asleep') return [id, 'asleep'] as const
          const budget = Math.max(deadline - Date.now(), 1_000)
          const result = await Promise.race([
            agentLifecycle.ensureLive(id),
            new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), budget)),
          ])
          return [id, result] as const
        }),
      )
      for (const [id, result] of results) {
        if (result !== 'live') app.log.warn(`startup: node ${id} is ${result} -- scheduling anyway`)
      }
      app.log.info(`startup: waited for ${managed.length} managed node(s)`)
    }
  }

  scheduler.start()

  // Pulse v3 legacy: op stream -> event queue -> immediate dispatch. In dispatch mode the v3
  // pipeline (events/index.ts) is the single driver — the legacy collector/dispatcher only
  // duplicate its dispatches (observed: three reviewer turns for one card, 2026-11-25).
  if (process.env.FLEET_V3_MODE !== 'dispatch') {
    app.log.info('pulse: wiring collector + dispatcher')
    startEventCollector({ db, config, log: app.log })
    startEventDispatcher({ db, config, scheduler, log: app.log })
  } else {
    app.log.info('pulse: legacy collector + dispatcher disabled (v3 dispatch is the driver)')
  }

  // P10 v3 (PLAN-20261123-02): event-driven pipeline. record = run alongside the legacy pulse
  // layer and log decisions only (no dispatch); dispatch drives every AI turn through
  // requestAiTurn's eight gates.
  const v3Mode = process.env.FLEET_V3_MODE ?? 'off'
  if (v3Mode === 'record' || v3Mode === 'dispatch') {
    const v3Boards: Record<string, string> = {}
    for (const [projectId, spec] of Object.entries(config.projects ?? {})) {
      const boardId = spec.boardId
      if (boardId !== undefined && boardId !== '') v3Boards[projectId] = boardId
    }
    const v3Base = process.env.KANBAN_BASE_URL ?? ''
    const v3Key = process.env.KANBAN_API_KEY ?? ''
    if (v3Base !== '' && v3Key !== '' && Object.keys(v3Boards).length > 0) {
      const roleName: Record<string, string> = { worker: 'dev', reviewer: 'reviewer', manager: 'brain' }
      const agentFor = (project: string, role: string): string | null => {
        const want = roleName[role] ?? role
        for (const [agentId, spec] of Object.entries(config.agents)) {
          if (spec.projectId === project && spec.role === want) return agentId
        }
        return null
      }
      const budgetUsd = (name: string, fallback: number): number => {
        const raw = Number(process.env[name])
        return Number.isFinite(raw) && raw > 0 ? raw : fallback
      }
      // P10 v3: the dispatch policy lives in manager.config.yaml (projects.<id>.policy.<role>),
      // NOT in cron rows — a switch is a policy, a schedule is a schedule.
      const policyFor = (project: string, role: string): { enabled: boolean; windows: Array<{ from: string; to: string }> } => {
        // pulse v3 §3.3: the manager is the blocked column's first responder and is always available.
        if (role === 'manager') return { enabled: true, windows: [] }
        const p = (config.projects ?? {})[project]?.policy
        const rp = role === 'worker' ? p?.worker : role === 'reviewer' ? p?.reviewer : undefined
        return { enabled: rp?.enabled ?? false, windows: rp?.windows ?? [] }
      }
      app.log.info(`v3: starting ${v3Mode} pipeline on ${Object.keys(v3Boards).length} board(s)`)
      startV3Pipeline({
        db,
        baseUrl: v3Base,
        apiKey: v3Key,
        boards: v3Boards,
        mode: v3Mode,
        log: (m: string) => app.log.info(`v3: ${m}`),
        scheduler: v3Mode === 'dispatch' ? scheduler : undefined,
        context: v3Mode === 'dispatch'
          ? {
              budgets: {
                globalDailyUsd: budgetUsd('FLEET_V3_GLOBAL_USD', 20),
                projectDailyUsd: budgetUsd('FLEET_V3_PROJECT_USD', 5),
                hourlyUsd: budgetUsd('FLEET_V3_HOURLY_USD', 1),
              },
              cooldownMs: budgetUsd('FLEET_V3_COOLDOWN_MS', 600_000),
              maxInflight: 2,
              maxPerAgentInflight: 2,
              maxNoProgress: 3,
              agentFor,
              enabled: (project: string, role: string) => policyFor(project, role).enabled,
              windowsFor: (project: string, role: string) => policyFor(project, role).windows,
              mineFor: (row, task) => {
                const agentId = agentFor(row.project, 'worker')
                return agentId !== null && task.assignee_id === agentId
              },
            }
          : undefined,
      })
    } else {
      app.log.warn(`v3: FLEET_V3_MODE=${v3Mode} but base/boards missing (boards=${Object.keys(v3Boards).length}, base=${v3Base !== ''}, key=${v3Key !== ''})`)
    }
  }

  // P4: workers idle for 60 minutes are stopped (volume kept) and started again on demand.
  startIdleReaper({
    db,
    config,
    log: (m: string) => app.log.info(m),
    stateOf: (id: string) => agentLifecycle.stateOf(id),
    nextRunAt: (id: string) => scheduler.nextRunAtForAgent(id),
    sleep: async (id: string) => agentLifecycle.sleep(id),
    remove: async (id: string) => agentLifecycle.removeSleeping(id),
  })
  app.log.info(
    `agents: ${Object.keys(config.agents).join(', ') || '(none)'} | endpoints: ${Object.keys(config.endpoints).join(', ')}`,
  )

  // kb 数字分身：零 token 心跳（PLAN-20261126 kb 恢复）。数据投影笔记器，不走模型；默认关。
  if (process.env.FLEET_DAILY_NOTES === '1') {
    const giteaTokenFile = process.env.GITEA_DAILY_TOKEN_FILE ?? ''
    const giteaToken = giteaTokenFile !== '' ? readFileSync(giteaTokenFile, 'utf-8').trim() : ''
    if (giteaToken === '') {
      app.log.warn('daily-note: FLEET_DAILY_NOTES=1 but GITEA_DAILY_TOKEN_FILE is empty — heartbeat stays off')
    } else {
      startDailyNotes({
        db,
        baseUrl: process.env.KANBAN_BASE_URL ?? '',
        apiKey: process.env.KANBAN_API_KEY ?? '',
        giteaToken,
        log: (m: string) => app.log.info(m),
      })
    }
  }

  // Hive P6: a 15-minute database snapshot (RPO), with the retention policy in backup.ts. A failed backup only logs
  // and does not exit -- the manager is worth more than the backup, but a failure has to be visible.
  // A production disk lesson (2026-09-20): a small production disk was eaten up by snapshots plus home-directory packing --
  // off by default, turned on explicitly with backup.auto: true; a manual npm run backup and the pre-update backup are unaffected.
  const backupDir = join(dirname(config.databasePath), 'backups')
  const autoBackup = async (): Promise<void> => {
    try {
      // Debt A5: source-of-truth paths come only from what loadConfig resolved (a single source, no more dist/../ derivation)
      const result = await backupNow(
        config.databasePath,
        config.configPath ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'manager.config.yaml'),
        config.envPath ?? join(dirname(fileURLToPath(import.meta.url)), '..', '.env'),
        backupDir,
        config.sessionSecret,
      )
      app.log.info(`backup: ${result.snapshot.file} (${result.snapshot.bytes} bytes)${result.pruned.length > 0 ? `, pruned ${result.pruned.length}` : ''}`)
      // Hive plan 2 P3: audit trace (the automatic backup, actor = system)
      recordAudit(db, { actor: 'system', kind: 'backup', detail: `snapshot ${result.snapshot.file}` })
      // Hive plan 2 P4: pack and encrypt the node homes as well (skipped when an archive from the last 6 hours already exists)
      const nodeEntries = collectNodeHomes(config)
      if (nodeEntries.length > 0) {
        try {
          const packed = await packNodeHomes(nodeEntries, backupDir, config.sessionSecret, dockerRunner ?? undefined)
          if (packed.length > 0) app.log.info(`backup: node homes → ${packed.join(', ')}`)
        } catch (error) {
          app.log.error(`node home backup failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } catch (error) {
      app.log.error(`backup failed: ${(error as Error).message}`)
    }
  }
  if (config.backupAuto === true) {
    const intervalMs = config.backupIntervalMs ?? 15 * 60_000
    setInterval(() => void autoBackup(), intervalMs)
    app.log.info(`auto backup: on (every ${Math.round(intervalMs / 60_000)} minutes)`)
  } else {
    app.log.info('auto backup: off (backup.auto=false) — run npm run backup by hand, or turn it on via backup.auto in manager.config.yaml')
  }

  // Capability four (Fleet M3-3, the §13 patch brought forward): the fleet watchdog -- an agent going offline / an
  // abnormal agent node is edge-triggered into the bell (one sweep every 30s, unread dedupe keeps restarts from flooding it). A failure only leaves a trace, never exits.
  const fleetWatchdog = createFleetWatchdog({
    db,
    nodeStates: () =>
      Object.keys(config.endpoints).map((id) => {
        const ep = config.endpoints[id]
        const sup = nodeSupervisors.get(id)
        return sup === undefined || ep === undefined
          ? { id, state: 'unknown', runner: 'process', host: null, lastError: null }
          : { id, state: sup.current.state, runner: ep.spawn?.runner ?? 'process', host: ep.spawn?.host ?? null, lastError: sup.current.lastError }
      }),
  })
  const watchdogTimer = setInterval(() => {
    try {
      const result = fleetWatchdog()
      if (result.alerts > 0) app.log.info(`fleet watchdog: ${result.alerts} alerts sent to the bell`)
    } catch (error) {
      app.log.warn(`fleet watchdog failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }, 30_000)
  watchdogTimer.unref()
  app.log.info('fleet watchdog: started (agent offline / node abnormal → in-app bell, one sweep every 30s)')
}

main().catch((error: unknown) => {
  // Config and migration failures land here. Print plainly -- the logger may not
  // exist yet, and a stack trace for "SESSION_SECRET is empty" only obscures it.
  console.error(`startup failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
