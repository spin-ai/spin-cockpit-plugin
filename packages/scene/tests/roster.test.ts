/**
 * Roster derivation: the scene never stores agents, so this pure function is
 * the whole contract between the host's session list and the stage.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { activityOf, buildRoster, stageAgent, summarize } from '../src/client/roster.js'

const state = {
  ids: ['root-1', 'child-1', 'root-2', 'child-2'],
  byId: {
    'root-1': { sessionId: 'root-1', title: '设计评审', running: true },
    'child-1': { sessionId: 'child-1', origin: 'subagent', parentSessionId: 'root-1', running: true },
    'root-2': { sessionId: 'root-2', title: '写周报', running: false },
    'child-2': { sessionId: 'child-2', origin: 'subagent', parentSessionId: 'root-1', running: false },
  },
  projectionsBySession: {
    'root-1': { values: { subagentCatalog: [{ id: 'child-1', name: 'reviewer/checker', mode: 'continuable' }, { id: 'child-2', name: 'writer' }] } },
  },
}

test('roots come first, then their subagents, with catalog names', () => {
  const roster = buildRoster(state)
  assert.deepEqual(roster.map((entry) => entry.id), ['root-1', 'child-1', 'child-2', 'root-2'])
  assert.equal(roster[0]?.name, '设计评审')
  assert.equal(roster[1]?.name, 'reviewer/checker')
  assert.equal(roster[1]?.parentId, 'root-1')
  assert.equal(roster[1]?.mode, 'continuable')
  assert.equal(roster[3]?.name, '写周报')
})

test('a session whose parent is missing still appears on stage', () => {
  const orphan = {
    ids: ['child-x'],
    byId: { 'child-x': { sessionId: 'child-x', origin: 'subagent', parentSessionId: 'gone', running: false } },
  }
  assert.deepEqual(buildRoster(orphan).map((entry) => entry.id), ['child-x'])
})

test('unusable snapshots yield an empty roster instead of throwing', () => {
  assert.deepEqual(buildRoster(undefined), [])
  assert.deepEqual(buildRoster(null), [])
  assert.deepEqual(buildRoster({}), [])
  assert.deepEqual(buildRoster({ ids: [] }), [])
})

test('stage agents carry status from the live session and label from the cast', () => {
  const roster = buildRoster(state)
  const running = stageAgent({ agentId: 'child-1', role: 'worker', seat: 2, displayName: '' }, roster)
  assert.equal(running.status, 'running')
  assert.equal(running.label, 'reviewer/checker')
  assert.equal(running.parentId, 'root-1')

  const gone = stageAgent({ agentId: 'missing', role: 'lead', seat: null, displayName: '外部评审' }, roster)
  assert.equal(gone.status, 'away')
  assert.equal(gone.label, '外部评审')
  assert.equal(gone.seat, null)
})

test('summary counts members and running ones', () => {
  const roster = buildRoster(state)
  assert.deepEqual(summarize([{ agentId: 'root-1' }, { agentId: 'child-2' }, { agentId: 'ghost' }], roster), { members: 3, running: 1 })
})

const withTasks = (tasks: unknown[], extra: Record<string, unknown> = {}) => ({
  ids: ['root-1'],
  byId: { 'root-1': { sessionId: 'root-1', title: '团队', running: false } },
  projectionsBySession: {
    'root-1': { values: { agentTeam: { enabled: true, tasks }, ...extra } },
  },
})

test('activity follows the task board before liveness', () => {
  const working = buildRoster(withTasks([
    { id: 't1', subject: '写接口', status: 'in_progress', ready: true, blockedBy: [], ownerId: 'root-1' },
  ]))
  const detail = activityOf(working[0])
  assert.equal(detail.activity, 'working')
  assert.equal(detail.task?.subject, '写接口')

  const blocked = buildRoster(withTasks([
    { id: 't1', subject: '等设计稿', status: 'pending', ready: false, blockedBy: ['t0'], ownerId: 'root-1' },
  ]))
  assert.equal(activityOf(blocked[0]).activity, 'blocked')
  assert.equal(activityOf(blocked[0]).blocked, 1)

  const waiting = buildRoster(withTasks([
    { id: 't1', subject: '待认领', status: 'pending', ready: true, blockedBy: [], ownerId: 'root-1' },
  ]))
  assert.equal(activityOf(waiting[0]).activity, 'waiting')
  assert.equal(activityOf(waiting[0]).pending, 1)

  const idle = buildRoster(withTasks([
    { id: 't1', subject: '已完成', status: 'completed', ready: true, blockedBy: [], ownerId: 'root-1' },
  ]))
  assert.equal(activityOf(idle[0]).activity, 'idle')
  assert.equal(activityOf(idle[0]).done, 1)
})

test('a running session with no tasks still reads as working, and unknown ids as away', () => {
  const running = buildRoster({
    ids: ['s1'],
    byId: { 's1': { sessionId: 's1', title: '跑', running: true } },
  })
  assert.equal(activityOf(running[0]).activity, 'working')
  assert.equal(activityOf(undefined).activity, 'away')

  const agent = stageAgent({ agentId: 's1', role: 'lead', seat: 0, displayName: '' }, running)
  assert.equal(agent.activity, 'working')
})

test('the active turn timing is enough to read as working', () => {
  const withTiming = buildRoster({
    ids: ['s1'],
    byId: { 's1': { sessionId: 's1', title: '跑', running: false } },
    projectionsBySession: { 's1': { values: { subagentTiming: { settledMs: 1200, active: { since: 100, through: 900 } } } } },
  })
  assert.equal(withTiming[0]?.activeMs, 800)
  assert.equal(activityOf(withTiming[0]).activity, 'working')
})
