/**
 * Live roster: who exists right now, straight from the host's session list.
 *
 * A scene never persists agents, so this module is the only place that decides
 * who is on stage. Root sessions come first, then their subagents in catalog
 * order, which keeps seat assignment stable across renders.
 */

/** What the panel needs to know about one agent on stage. */
export type StageStatus = 'running' | 'idle' | 'away'
export type StageActivity = 'working' | 'waiting' | 'blocked' | 'idle' | 'away'

export interface StageTaskCounts {
  pending: number
  done: number
  blocked: number
}

export interface StageAgent {
  id: string
  label: string
  role: string
  seat: number | null
  status: StageStatus
  activity: StageActivity
  taskText?: string | undefined
  taskBlocked?: boolean | undefined
  taskCounts?: StageTaskCounts | undefined
  parentId?: string | undefined
}

/** What an agent is doing right now, derived from the team board and timing. */
export type Activity = 'working' | 'waiting' | 'blocked' | 'idle' | 'away'

export interface TaskLite {
  id: string
  subject: string
  status: 'pending' | 'in_progress' | 'completed'
  ready: boolean
  blockedBy: string[]
  ownerId?: string
  ownerName?: string
}

export interface RosterMember {
  /** Session id, the identity a scene cast stores. */
  id: string
  name: string
  running: boolean
  origin: string | undefined
  parentId: string | undefined
  /** `subagent` catalog fields, when this member is a child session. */
  mode?: string
  label?: string
  /** Active-turn timing from the `subagentTiming` projection. */
  activeMs?: number
  /** Tasks the team board assigned to this agent. */
  tasks: TaskLite[]
}

interface SessionSummaryLike {
  sessionId?: string
  title?: string
  running?: boolean
  origin?: string
  parentSessionId?: string
  blank?: boolean
  updatedAt?: number
}

interface SessionListLike {
  ids?: string[]
  byId?: Record<string, SessionSummaryLike>
  projectionsBySession?: Record<string, { values?: Record<string, unknown> }>
}

interface TeamTaskLike {
  id?: string
  subject?: string
  status?: string
  ready?: boolean
  blockedBy?: string[]
  ownerId?: string
  ownerName?: string
}

interface TimingLike {
  settledMs?: number
  active?: { since?: number; through?: number }
}

interface CatalogEntry {
  id?: string
  name?: string
  label?: string
  mode?: string
}

function short(id: string): string {
  return id.length > 8 ? id.slice(-6) : id
}

/** Build the roster from a `SessionListState` snapshot (any shape tolerated). */
export function buildRoster(state: SessionListLike | undefined | null): RosterMember[] {
  const ids = Array.isArray(state?.ids) ? state.ids : []
  if (ids.length === 0) return []
  const byId = state?.byId ?? {}
  const projections = state?.projectionsBySession ?? {}
  const children = new Map<string, CatalogEntry>()
  for (const projection of Object.values(projections)) {
    const catalog = projection?.values?.subagentCatalog
    if (!Array.isArray(catalog)) continue
    for (const entry of catalog as CatalogEntry[]) {
      if (entry && typeof entry.id === 'string') children.set(entry.id, entry)
    }
  }

  const summary = (id: string): SessionSummaryLike => byId[id] ?? {}
  /** Titles can arrive as session metadata or as the `title` projection. */
  const titleOf = (id: string): string => {
    const meta = typeof summary(id).title === 'string' ? (summary(id).title as string).trim() : ''
    if (meta) return meta
    const projection = projections[id]?.values?.title
    return typeof projection === 'string' ? projection.trim() : ''
  }
  /** The team board lives on the root session that owns the task list. */
  const tasksByOwner = new Map<string, TaskLite[]>()
  for (const projection of Object.values(projections)) {
    const team = projection?.values?.agentTeam as { tasks?: TeamTaskLike[] } | undefined
    if (!team || !Array.isArray(team.tasks)) continue
    for (const task of team.tasks) {
      if (!task || task.status === 'deleted') continue
      const owner = String(task.ownerId ?? '')
      if (!owner) continue
      const list = tasksByOwner.get(owner) ?? []
      list.push({
        id: String(task.id ?? ''),
        subject: String(task.subject ?? ''),
        status: (task.status === 'in_progress' || task.status === 'completed' ? task.status : 'pending'),
        ready: task.ready !== false,
        blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.map(String) : [],
        ...(task.ownerId ? { ownerId: String(task.ownerId) } : {}),
        ...(task.ownerName ? { ownerName: String(task.ownerName) } : {}),
      })
      tasksByOwner.set(owner, list)
    }
  }
  const roots = ids.filter((id) => summary(id).origin !== 'subagent')
  // A session whose parent is not in the list is treated as a root: it still
  // has to appear somewhere on stage.
  for (const id of ids) {
    const summaryValue = summary(id)
    if (summaryValue.origin !== 'subagent') continue
    const parent = summaryValue.parentSessionId
    if (parent && !ids.includes(parent)) roots.push(id)
  }
  const ordered: string[] = []
  const push = (id: string): void => {
    if (ordered.includes(id)) return
    ordered.push(id)
    for (const childId of ids) {
      if (summary(childId).parentSessionId === id) push(childId)
    }
  }
  for (const id of roots) push(id)
  for (const id of ids) push(id)

  return ordered.map((id) => {
    const summaryValue = summary(id)
    const catalog = children.get(id)
    const timing = projections[id]?.values?.subagentTiming as TimingLike | undefined
    const active = timing?.active
    const activeMs = active && typeof active.since === 'number' && typeof active.through === 'number'
      ? Math.max(0, active.through - active.since)
      : undefined
    return {
      id,
      name: titleOf(id) || catalog?.name || catalog?.label || short(id),
      running: summaryValue.running === true,
      origin: summaryValue.origin,
      parentId: summaryValue.parentSessionId,
      ...(catalog?.mode ? { mode: catalog.mode } : {}),
      ...(catalog?.label ? { label: catalog.label } : {}),
      ...(activeMs === undefined ? {} : { activeMs }),
      tasks: tasksByOwner.get(id) ?? [],
    }
  })
}

/** Turn one cast member plus its live session into a stage agent. */
/** What this agent is doing: task board first, then liveness, then timing. */
export function activityOf(live: RosterMember | undefined): { activity: Activity; task?: TaskLite; pending: number; blocked: number; done: number } {
  if (!live) return { activity: 'away', pending: 0, blocked: 0, done: 0 }
  const tasks = live.tasks
  const pending = tasks.filter((task) => task.status === 'pending').length
  const blockedList = tasks.filter((task) => task.status === 'pending' && (!task.ready || task.blockedBy.length > 0))
  const done = tasks.filter((task) => task.status === 'completed').length
  const current = tasks.find((task) => task.status === 'in_progress')
  if (current) return { activity: 'working', task: current, pending, blocked: blockedList.length, done }
  if (blockedList[0]) return { activity: 'blocked', task: blockedList[0], pending, blocked: blockedList.length, done }
  if (live.running || live.activeMs !== undefined) return { activity: 'working', pending, blocked: 0, done }
  if (tasks.some((task) => task.status === 'pending')) return { activity: 'waiting', pending, blocked: 0, done }
  return { activity: 'idle', pending, blocked: 0, done }
}

export function stageAgent(
  member: { agentId: string; role: string; seat: number | null; displayName?: string },
  roster: readonly RosterMember[],
): StageAgent {
  const live = roster.find((entry) => entry.id === member.agentId)
  const status: StageStatus = !live ? 'away' : live.running ? 'running' : 'idle'
  const detail = activityOf(live)
  return {
    id: member.agentId,
    label: (member.displayName || live?.name || short(member.agentId)).slice(0, 18),
    role: member.role,
    seat: member.seat,
    status,
    activity: detail.activity,
    ...(detail.task ? { taskText: detail.task.subject.slice(0, 40), taskBlocked: detail.activity === 'blocked' } : {}),
    ...(detail.pending || detail.done || detail.blocked ? { taskCounts: { pending: detail.pending, done: detail.done, blocked: detail.blocked } } : {}),
    ...(live?.parentId ? { parentId: live.parentId } : {}),
  }
}

/** Counts for the page header. */
export function summarize(cast: readonly { agentId: string }[], roster: readonly RosterMember[]): { members: number; running: number } {
  const running = cast.filter((member) => roster.find((entry) => entry.id === member.agentId)?.running).length
  return { members: cast.length, running }
}
