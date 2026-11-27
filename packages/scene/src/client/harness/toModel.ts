/**
 * Adapter: live dsh sessions → the model the vendored Harness stages read.
 *
 * The harness builder walks its own Electron state (agents, todos, runs,
 * terminals, approvals). Here the same shape is projected from what this
 * deployment actually knows:
 *
 * - an agent with an open turn → `run`, tone `run`, zone `desk`
 * - a task holder between turns → tone `wait`, zone `standby`
 * - a fact blocked on a dependency → tone `fail`, zone `approval`
 * - someone with nothing queued → zone `tea`
 * - the first cast member drives the lead desk (zone `lead`)
 *
 * Everything the scenes can draw but this deployment cannot know (threads,
 * terminals, approvals, delegations) stays `null`, so the stages render their
 * own empty variants instead of fabricating events.
 */

import type {
  OfficeActor, OfficeBoard, OfficeModel, OfficeTone, OfficeZone, OfficePose, OfficePrimary, OfficeTask,
} from './model.js'
import type { StageActivity, StageAgent } from '../roster.js'

export interface SceneInput {
  agents: readonly StageAgent[]
  onlyRunning?: boolean
  template: 'office' | 'warroom' | 'carrier'
}

const TONE_OF: Record<StageActivity, OfficeTone> = {
  working: 'run',
  waiting: 'wait',
  blocked: 'fail',
  idle: 'neutral',
  away: 'neutral',
}

const POSE_OF: Record<StageActivity, OfficePose> = {
  working: 'working',
  waiting: 'waiting',
  blocked: 'failed',
  idle: 'idle',
  away: 'idle',
}

const STATUS_OF: Record<StageActivity, string> = {
  working: '运行中',
  waiting: '待办',
  blocked: '被阻塞',
  idle: '空闲',
  away: '已离开',
}

const ACCENT_OF: Record<string, string> = { lead: 'brand', worker: 'teal', reviewer: 'purple' }

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/** The six desk seats the office stage draws; extra agents fall back to zones. */
function zoneFor(agent: StageAgent, index: number, hasLead: boolean): OfficeZone {
  if (agent.activity === 'away') return 'meeting'
  if (agent.activity === 'blocked') return 'approval'
  if (agent.activity === 'waiting') return hasLead && index === 0 ? 'lead' : 'standby'
  if (agent.activity === 'idle') return agent.seat === null ? 'tea' : 'desk'
  if (hasLead && index === 0) return 'lead'
  if (agent.seat !== null && agent.seat < 6) return 'desk'
  return 'standby'
}

function taskOf(agent: StageAgent): OfficeTask | null {
  if (!agent.taskText) return null
  return {
    id: `${agent.id}:task`,
    key: agent.taskBlocked ? 'BLOCKED' : 'TASK',
    title: agent.taskText,
    status: agent.activity === 'blocked' ? 'waiting_input' : agent.activity === 'working' ? 'in_progress' : 'todo',
  }
}

function actorOf(agent: StageAgent, index: number, hasLead: boolean, now: number): OfficeActor {
  const zone = zoneFor(agent, index, hasLead)
  const tone: OfficeTone = hasLead && index === 0 && agent.activity !== 'blocked' ? 'lead' : TONE_OF[agent.activity]
  const task = taskOf(agent)
  const name = agent.label || agent.id.slice(-6)
  return {
    agent: { id: agent.id, name },
    displayName: name,
    hostName: 'local',
    accent: ACCENT_OF[agent.role] ?? 'slate',
    role: agent.role === 'lead' || agent.role === 'reviewer' ? agent.role : 'worker',
    zone,
    seat: agent.seat,
    slot: null,
    pose: hasLead && index === 0 ? 'lead' : POSE_OF[agent.activity],
    tone,
    statusLabel: STATUS_OF[agent.activity],
    title: task?.title ?? name,
    detail: agent.taskText ?? '',
    elapsed: agent.activity === 'working' ? '进行中' : '—',
    screen: {
      key: task?.key ?? (agent.activity === 'working' ? 'WORK' : 'IDLE'),
      tone,
      lines: task ? [70, 52, 64] : [56, 40, 62],
    },
    task,
    run: agent.activity === 'working' ? { status: 'running', startedAt: now } : null,
    thread: null,
    terminal: null,
    approval: null,
    delegations: [],
    events: [{ time: clock(now), text: `${name} · ${STATUS_OF[agent.activity]}` }],
    activity: agent.taskText ? { tool: 'task', status: agent.activity, target: agent.taskText, at: now } : null,
    progress: { tools: 0, thoughts: 0, replies: 0 },
    feed: agent.taskText ? [{ at: now, kind: 'tool', text: agent.taskText }] : [],
    primary: agent.taskText ? ('task' as OfficePrimary) : ('none' as OfficePrimary),
  }
}

function boardOf(agents: readonly StageAgent[]): OfficeBoard {
  const withTasks = agents.filter((agent) => agent.taskText)
  const done = agents.reduce((sum, agent) => sum + (agent.taskCounts?.done ?? 0), 0)
  const pending = agents.reduce((sum, agent) => sum + (agent.taskCounts?.pending ?? 0), 0)
  const rows = withTasks.slice(0, 3).map((agent, index) => ({
    key: `t${index + 1}`,
    title: agent.taskText ?? '',
    state: agent.activity === 'working' ? ('doing' as const) : ('todo' as const),
    tag: agent.activity === 'working' ? '进行' : '待办',
  }))
  return {
    key: 'TODAY',
    title: '今日任务',
    progress: `${done} / ${done + pending || 0}`,
    percent: done + pending > 0 ? Math.round((done / (done + pending)) * 100) : 0,
    rows,
  }
}

/** Project the live cast into the model the three stages render. */
export function toModel(input: SceneInput, now = Date.now()): OfficeModel {
  const agents = input.agents.filter((agent) => (input.onlyRunning ? agent.activity !== 'away' : true))
  const hasLead = agents.length > 0
  const actors = agents.map((agent, index) => actorOf(agent, index, hasLead, now))
  const lead = actors.find((actor) => actor.zone === 'lead' && actor.role === 'lead') ?? actors.find((actor) => actor.zone === 'lead') ?? null
  const board = boardOf(agents)
  const running = agents.filter((agent) => agent.activity === 'working').length
  const waiting = agents.filter((agent) => agent.activity === 'waiting').length
  const blocked = agents.filter((agent) => agent.activity === 'blocked').length
  const idle = agents.filter((agent) => agent.activity === 'idle' || agent.activity === 'away').length
  return {
    actors,
    standby: actors.filter((actor) => actor.zone === 'standby'),
    lead,
    board,
    coordination: {
      active: actors.some((actor) => actor.zone === 'meeting'),
      stage: blocked > 0 ? 'blocked' : running > 0 ? 'running' : 'idle',
      missionKey: board.key,
      title: board.title,
      done: board.percent,
      total: agents.length,
      members: actors.slice(0, 4).map((actor) => ({
        agentId: actor.agent.id,
        name: actor.displayName,
        accent: actor.accent,
        tone: actor.tone,
        status: actor.statusLabel,
      })),
    },
    approval: {
      count: blocked,
      title: actors.find((actor) => actor.zone === 'approval')?.detail ?? '',
      actor: actors.find((actor) => actor.zone === 'approval') ?? null,
    },
    review: {
      count: waiting,
      title: actors.find((actor) => actor.zone === 'standby')?.detail ?? '',
      actor: actors.find((actor) => actor.zone === 'standby') ?? null,
    },
    terminals: { running: 0, total: 0 },
    zones: {
      waiting: waiting > 0,
      review: false,
      idle: idle > 0,
      planning: false,
      failed: blocked > 0,
      running: running > 0,
    },
    stats: { agents: agents.length, running, waiting, queued: 0, review: 0, failed: blocked, idle },
    projectName: 'cockpit',
    projectAlias: input.template,
  }
}
