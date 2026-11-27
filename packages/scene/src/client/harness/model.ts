/**
 * The model the vendored Harness scenes read.
 *
 * Types are copied from `spin-cockpit-harness/src/office/model.ts` and trimmed
 * to what the three stages actually touch. The original builder walks the
 * harness' Electron state (agents / todos / runs / terminals); here the same
 * model is projected from live dsh sessions by `toModel.ts`, and every field
 * this deployment cannot know (runs, threads, terminals, approvals) stays
 * `null` so the scenes render their empty variants instead of inventing data.
 */

export type OfficeTone = 'neutral' | 'run' | 'wait' | 'review' | 'fail' | 'lead'
export type OfficePose = 'idle' | 'working' | 'waiting' | 'reviewing' | 'failed' | 'lead'
export type OfficeZone = 'lead' | 'desk' | 'approval' | 'review' | 'tea' | 'standby' | 'meeting'
export type OfficeSlot = 'a' | 'b' | null
export type OfficePrimary = 'task' | 'approval' | 'review' | 'retry' | 'mission' | 'session' | 'none'
export type OfficeCastRole = 'lead' | 'worker' | 'reviewer'

/** The agent identity the stage needs; a dsh session id is enough. */
export interface OfficeAgent {
  id: string
  name?: string
  alias?: string
}

export interface OfficeActivity {
  tool: string
  status: string
  target: string
  at: number
}

export interface OfficeProgress {
  tools: number
  thoughts: number
  replies: number
}

export interface OfficeFeedItem {
  at: number
  kind: 'tool' | 'thought' | 'text' | 'system'
  text: string
}

export interface OfficeEventLine {
  time: string
  text: string
  bad?: boolean
}

export interface OfficeBoardRow {
  key: string
  title: string
  state: 'done' | 'doing' | 'todo'
  tag: string
}

export interface OfficeBoard {
  key: string
  title: string
  progress: string
  percent: number
  rows: OfficeBoardRow[]
}

/** A task as the stages print it. Trimmed from the harness' `Todo`. */
export interface OfficeTask {
  id: string
  key: string
  title: string
  status?: string
  missionState?: string
}

/** A run as the stages inspect it (status + timing only). */
export interface OfficeRun {
  status?: string
  startedAt?: number
  endedAt?: number
}

export interface OfficeActor {
  agent: OfficeAgent
  displayName: string
  hostName: string
  accent: string
  role: OfficeCastRole
  zone: OfficeZone
  seat: number | null
  slot: OfficeSlot
  pose: OfficePose
  tone: OfficeTone
  statusLabel: string
  title: string
  detail: string
  elapsed: string
  screen: { key: string; tone: OfficeTone; lines: number[] }
  task: OfficeTask | null
  run: OfficeRun | null
  thread: unknown
  terminal: unknown
  approval: unknown
  delegations: unknown[]
  events: OfficeEventLine[]
  activity: OfficeActivity | null
  progress: OfficeProgress
  feed: OfficeFeedItem[]
  primary: OfficePrimary
}

export interface OfficeCoordination {
  active: boolean
  stage: string
  missionKey: string
  title: string
  done: number
  total: number
  members: { agentId: string; name: string; accent: string; tone: OfficeTone; status: string }[]
}

export interface OfficeModel {
  actors: OfficeActor[]
  standby: OfficeActor[]
  lead: OfficeActor | null
  board: OfficeBoard
  coordination: OfficeCoordination
  approval: { count: number; title: string; actor: OfficeActor | null }
  review: { count: number; title: string; actor: OfficeActor | null }
  terminals: { running: number; total: number }
  zones: { waiting: boolean; review: boolean; idle: boolean; planning: boolean; failed: boolean; running: boolean }
  stats: { agents: number; running: number; waiting: number; queued: number; review: number; failed: number; idle: number }
  projectName: string
  projectAlias: string
}
