import { convexTest } from 'convex-test'
import { invariant } from 'es-toolkit'
import { daysAgoIso10 } from 'shuutils'
import { api } from './_generated/api'
import { dateIso10 } from './recurrence'
import schema from './schema'

const modules = import.meta.glob('./**/*.ts')

type TaskArgFields = Partial<{ completedOn: string; createdOn: string; deletedOn: string; id: string; isDone: boolean; minutes: number; name: string; once: string; reason: string; syncedAt: string; updatedOn: string }>

/**
 * Build full `upsertTask` args, defaulting every field so each test only states what it cares about.
 * @param fields - fields to override on top of the defaults
 * @returns a complete set of `upsertTask` mutation args
 */
function taskArgs(fields: TaskArgFields = {}) {
  return { completedOn: '', createdOn: '', deletedOn: '', id: 'task-1', isDone: false, minutes: 0, name: 'a task', once: 'day', syncedAt: '', updatedOn: '', ...fields }
}

/**
 * POST one JSON-RPC request at the MCP endpoint.
 * @param t - the convex-test harness
 * @param method - the JSON-RPC method
 * @param params - the JSON-RPC params, defaults to empty
 * @param accept - the Accept header to send, defaults to plain JSON
 * @returns the raw HTTP response
 */
function rpc(t: ReturnType<typeof convexTest>, method: string, params: Record<string, unknown> = {}, accept = 'application/json') {
  return t.fetch('/mcp', { body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }), headers: { Accept: accept, 'Content-Type': 'application/json' }, method: 'POST' })
}

/**
 * Call one MCP tool and parse the JSON payload it answered with.
 * @param t - the convex-test harness
 * @param name - the tool name
 * @param args - the tool arguments, defaults to empty
 * @returns the parsed tool result, plus whether the tool reported an error
 */
async function callTool(t: ReturnType<typeof convexTest>, name: string, args: Record<string, unknown> = {}) {
  const response = await rpc(t, 'tools/call', { arguments: args, name })
  const body = (await response.json()) as { result: { content: { text: string }[]; isError: boolean } }
  const text = body.result.content[0]?.text ?? ''
  return { isError: body.result.isError, text, value: body.result.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) }
}

describe('protocol', () => {
  it('A negotiates a known protocol version and identifies the server', async () => {
    const t = convexTest(schema, modules)
    const response = await rpc(t, 'initialize', { protocolVersion: '2025-03-26' })
    const body = (await response.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } }
    expect(body.result.protocolVersion).toBe('2025-03-26')
    expect(body.result.serverInfo.name).toBe('what-now-coach')
  })

  it('B falls back to its newest revision for an unknown one', async () => {
    const t = convexTest(schema, modules)
    const response = await rpc(t, 'initialize', { protocolVersion: '1999-01-01' })
    const body = (await response.json()) as { result: { protocolVersion: string } }
    expect(body.result.protocolVersion).toBe('2025-06-18')
  })

  it('C lists every coaching tool', async () => {
    const t = convexTest(schema, modules)
    const response = await rpc(t, 'tools/list')
    const body = (await response.json()) as { result: { tools: { name: string }[] } }
    const names = body.result.tools.map(tool => tool.name)
    expect(names).toStrictEqual(['get_today', 'find_task', 'add_task', 'complete_task', 'set_completion_date', 'uncomplete_task', 'defer_task', 'set_reason', 'update_task', 'delete_task', 'restore_task'])
  })

  it('D answers a notification with 202 and no body', async () => {
    const t = convexTest(schema, modules)
    const response = await t.fetch('/mcp', { body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), headers: { 'Content-Type': 'application/json' }, method: 'POST' })
    expect(response.status).toBe(202)
  })

  it('E answers ping', async () => {
    const t = convexTest(schema, modules)
    const response = await rpc(t, 'ping')
    const body = (await response.json()) as { result: Record<string, unknown> }
    expect(body.result).toStrictEqual({})
  })

  it('F rejects an unknown method', async () => {
    const t = convexTest(schema, modules)
    const response = await rpc(t, 'tools/teleport')
    const body = (await response.json()) as { error: { code: number } }
    expect(body.error.code).toBe(-32_601)
  })

  it('G rejects a body that is not JSON', async () => {
    const t = convexTest(schema, modules)
    const response = await t.fetch('/mcp', { body: 'not json', headers: { 'Content-Type': 'application/json' }, method: 'POST' })
    const body = (await response.json()) as { error: { code: number } }
    expect(body.error.code).toBe(-32_700)
  })

  it('H rejects a request with no method', async () => {
    const t = convexTest(schema, modules)
    const response = await t.fetch('/mcp', { body: JSON.stringify({ id: 1, jsonrpc: '2.0' }), headers: { 'Content-Type': 'application/json' }, method: 'POST' })
    const body = (await response.json()) as { error: { code: number } }
    expect(body.error.code).toBe(-32_600)
  })

  it('I frames the answer as an event stream when the client asks for one', async () => {
    const t = convexTest(schema, modules)
    const response = await rpc(t, 'ping', {}, 'application/json, text/event-stream')
    expect(response.headers.get('Content-Type')).toBe('text/event-stream')
    await expect(response.text()).resolves.toContain('event: message\ndata: {')
  })

  it('J declines a server-initiated stream', async () => {
    const t = convexTest(schema, modules)
    const response = await t.fetch('/mcp', { method: 'GET' })
    expect(response.status).toBe(405)
  })

  it('K answers a CORS preflight', async () => {
    const t = convexTest(schema, modules)
    const response = await t.fetch('/mcp', { method: 'OPTIONS' })
    expect(response.status).toBe(204)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
  })
})

describe('get_today', () => {
  it('A returns only the due tasks, most overdue first', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(0), id: 'done-today', name: 'already done', once: 'day' }))
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(8), id: 'mild', name: 'mildly late', once: 'week' }))
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(20), id: 'severe', name: 'very late', once: 'week' }))
    const { value } = await callTool(t, 'get_today')
    invariant(value, 'get_today should answer with a payload')
    expect(value.dueCount).toBe(2)
    expect((value.dueTasks as { id: string }[]).map(task => task.id)).toStrictEqual(['severe', 'mild'])
    expect(value.today).toBe(dateIso10())
  })

  it('B reports the progress percent and remaining minutes', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(0), id: 'done', once: 'day' }))
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(2), id: 'todo', minutes: 15, once: 'day' }))
    const { value } = await callTool(t, 'get_today')
    expect(value?.progressPercent).toBe(50)
    expect(value?.totalMinutes).toBe(15)
  })

  it('C counts the tasks still missing a reason', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'bare' }))
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'motivated', reason: 'it matters' }))
    const { value } = await callTool(t, 'get_today')
    expect(value?.tasksMissingAReason).toBe(1)
  })

  it('D hides deleted and finished tasks', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ deletedOn: '2025-01-01T00:00:00.000Z', id: 'gone' }))
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'finished', isDone: true }))
    const { value } = await callTool(t, 'get_today')
    expect(value?.dueCount).toBe(0)
  })
})

describe('find_task', () => {
  it('A matches on name, ignoring accents and case', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'tidy', name: 'ranger un truc qui traîne' }))
    const { value } = await callTool(t, 'find_task', { query: 'TRAINE' })
    expect(value?.matchCount).toBe(1)
  })

  it('B matches on the reason too', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'kitchen', name: 'cuisine', reason: 'je dors mal quand c est le bazar' }))
    const { value } = await callTool(t, 'find_task', { query: 'bazar' })
    expect(value?.matchCount).toBe(1)
  })

  it('C skips deleted tasks', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ deletedOn: '2025-01-01T00:00:00.000Z', id: 'gone', name: 'cuisine' }))
    const { value } = await callTool(t, 'find_task', { query: 'cuisine' })
    expect(value?.matchCount).toBe(0)
  })

  it('D refuses an empty query', async () => {
    const t = convexTest(schema, modules)
    const result = await callTool(t, 'find_task', { query: '  ' })
    expect(result.isError).toBe(true)
  })
})

describe('add_task', () => {
  it('A echoes back the task it created', async () => {
    const t = convexTest(schema, modules)
    const { value } = await callTool(t, 'add_task', { name: 'sortir le verre', once: '2-weeks', reason: 'sinon ca deborde' })
    invariant(value, 'add_task should answer with a payload')
    const added = value.added as { id: string; name: string; reason: string; rhythm: string }
    expect(added.name).toBe('sortir le verre')
    expect(added.rhythm).toBe('2-weeks')
    expect(added.reason).toBe('sinon ca deborde')
    expect(added.id.length).toBeGreaterThan(0)
  })

  it('B stores it with a stamped sync clock', async () => {
    const t = convexTest(schema, modules)
    await callTool(t, 'add_task', { name: 'sortir le verre', once: '2-weeks' })
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored).toHaveLength(1)
    expect(stored[0]?.syncedAt).not.toBe('')
  })

  it('C defaults to a daily rhythm', async () => {
    const t = convexTest(schema, modules)
    const { value } = await callTool(t, 'add_task', { name: 'vaisselle' })
    invariant(value, 'add_task should answer with a payload')
    expect((value.added as { rhythm: string }).rhythm).toBe('day')
  })

  it('D refuses an empty name', async () => {
    const t = convexTest(schema, modules)
    const result = await callTool(t, 'add_task', { name: '   ' })
    expect(result.isError).toBe(true)
  })

  it('E caps an over-long name at the app own limit', async () => {
    const t = convexTest(schema, modules)
    const { value } = await callTool(t, 'add_task', { name: 'x'.repeat(300) })
    invariant(value, 'add_task should answer with a payload')
    expect((value.added as { name: string }).name).toHaveLength(150)
  })
})

describe('rhythm validation', () => {
  it('A add_task refuses a rhythm the app cannot parse', async () => {
    const t = convexTest(schema, modules)
    const result = await callTool(t, 'add_task', { name: 'vaisselle', once: 'weekly' })
    expect(result.isError).toBe(true)
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored).toHaveLength(0)
  })

  it('B update_task refuses a rhythm the app cannot parse and keeps the old one', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', once: 'week' }))
    const result = await callTool(t, 'update_task', { id: 'task-1', once: 'every 2 days' })
    expect(result.isError).toBe(true)
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.once).toBe('week')
  })

  it('C accepts the documented forms', async () => {
    const t = convexTest(schema, modules)
    const results = await Promise.all(['day', 'yes', '2-weeks', '3-months', 'year'].map(once => callTool(t, 'add_task', { name: `tache ${once}`, once })))
    expect(results.every(result => !result.isError)).toBe(true)
  })
})

describe('complete_task', () => {
  it('A stamps today and bumps the sync clock', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(3), id: 'task-1' }))
    await callTool(t, 'complete_task', { id: 'task-1' })
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.completedOn).toBe(dateIso10())
    expect(stored[0]?.syncedAt).not.toBe('')
  })

  it('B finishes a one-time task for good', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', once: 'yes' }))
    await callTool(t, 'complete_task', { id: 'task-1' })
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.isDone).toBe(true)
  })

  it('C leaves a recurring task un-finished', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', once: 'week' }))
    await callTool(t, 'complete_task', { id: 'task-1' })
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.isDone).toBe(false)
  })

  it('D reports a helpful error for an unknown id', async () => {
    const t = convexTest(schema, modules)
    const result = await callTool(t, 'complete_task', { id: 'nope' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('no task found')
  })
})

describe('set_completion_date', () => {
  it('A stores the given day and recomputes the due state from it', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(10), id: 'task-1', once: 'week' }))
    await callTool(t, 'set_completion_date', { date: daysAgoIso10(2), id: 'task-1' })
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.completedOn).toBe(daysAgoIso10(2))
    const { value } = await callTool(t, 'get_today')
    expect(value?.dueCount).toBe(0)
  })

  it('B finishes a one-time task', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', once: 'yes' }))
    await callTool(t, 'set_completion_date', { date: daysAgoIso10(1), id: 'task-1' })
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.isDone).toBe(true)
  })

  it('C refuses a date in the future', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', once: 'week' }))
    const { isError, text } = await callTool(t, 'set_completion_date', { date: '2999-01-01', id: 'task-1' })
    expect(isError).toBe(true)
    expect(text).toContain('in the future')
  })

  it('D refuses a malformed or impossible date', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', once: 'week' }))
    const bad = await callTool(t, 'set_completion_date', { date: 'yesterday', id: 'task-1' })
    const impossible = await callTool(t, 'set_completion_date', { date: '2025-02-30', id: 'task-1' })
    expect(bad.isError).toBe(true)
    expect(impossible.isError).toBe(true)
    expect(bad.text).toContain('not a valid date')
  })

  it('E reports a helpful error for an unknown id', async () => {
    const t = convexTest(schema, modules)
    const result = await callTool(t, 'set_completion_date', { date: dateIso10(), id: 'nope' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('no task found')
  })
})

describe('uncomplete_task', () => {
  it('A makes the task due again right now', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: dateIso10(), id: 'task-1', once: 'week' }))
    await callTool(t, 'uncomplete_task', { id: 'task-1' })
    const { value } = await callTool(t, 'get_today')
    expect(value?.dueCount).toBe(1)
  })
})

describe('defer_task', () => {
  it('A refuses a daily task instead of faking a completion', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', once: 'day' }))
    const { value } = await callTool(t, 'defer_task', { id: 'task-1' })
    expect(value?.refused).toBe(true)
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.completedOn).toBe('')
  })

  it('B refuses a one-time task', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', once: 'yes' }))
    const { value } = await callTool(t, 'defer_task', { id: 'task-1' })
    expect(value?.refused).toBe(true)
    expect(value?.why).toContain('one-time')
  })

  it('C pushes a weekly task out of today and warns about the cost', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(9), id: 'task-1', once: 'week' }))
    const { value } = await callTool(t, 'defer_task', { id: 'task-1' })
    expect(value?.warning).toContain('rhythm has shifted')
    const today = await callTool(t, 'get_today')
    expect(today.value?.dueCount).toBe(0)
  })
})

describe('set_reason', () => {
  it('A saves the reason and stamps the edit clock', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1' }))
    await callTool(t, 'set_reason', { id: 'task-1', reason: 'je dors mal quand la cuisine est en bazar' })
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.reason).toBe('je dors mal quand la cuisine est en bazar')
    expect(stored[0]?.updatedOn).not.toBe('')
  })

  it('B refuses an empty reason', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1' }))
    const result = await callTool(t, 'set_reason', { id: 'task-1', reason: '  ' })
    expect(result.isError).toBe(true)
  })
})

describe('update_task', () => {
  it('A changes only the fields provided', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', minutes: 20, name: 'cuisine', once: 'day', reason: 'garder' }))
    await callTool(t, 'update_task', { id: 'task-1', once: '2-weeks' })
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.once).toBe('2-weeks')
    expect(stored[0]?.name).toBe('cuisine')
    expect(stored[0]?.minutes).toBe(20)
    expect(stored[0]?.reason).toBe('garder')
  })

  it('B refuses an empty name and leaves the task untouched', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1', name: 'cuisine' }))
    const result = await callTool(t, 'update_task', { id: 'task-1', name: '   ' })
    expect(result.isError).toBe(true)
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored[0]?.name).toBe('cuisine')
  })
})

describe('delete_task', () => {
  it('A soft-deletes, keeping the row recoverable', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1' }))
    const { value } = await callTool(t, 'delete_task', { id: 'task-1' })
    expect(value?.recoverable).toBe(true)
    const stored = await t.query(api.tasks.getAllTasks, {})
    expect(stored).toHaveLength(1)
    expect(stored[0]?.deletedOn).not.toBe('')
  })
})

describe('restore_task', () => {
  it('A brings a deleted task back, due again and with its data kept', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: daysAgoIso10(30), id: 'task-1', name: 'cuisine', once: 'week' }))
    await callTool(t, 'delete_task', { id: 'task-1' })
    const { value } = await callTool(t, 'restore_task', { id: 'task-1' })
    expect(value?.restored).toBeDefined()
    const [stored] = await t.query(api.tasks.getAllTasks, {})
    expect(stored?.deletedOn).toBe('')
    expect(stored?.name).toBe('cuisine')
    expect(stored?.completedOn).toBe(daysAgoIso10(30))
    const today = await callTool(t, 'get_today')
    expect(today.value?.dueCount).toBe(1)
  })

  it('B stamps the sync clock after the stored one', async () => {
    const t = convexTest(schema, modules)
    const syncedAt = '2999-01-01T00:00:00.000Z'
    await t.mutation(api.tasks.upsertTask, taskArgs({ deletedOn: '2025-01-01T00:00:00.000Z', id: 'gone', syncedAt }))
    await callTool(t, 'restore_task', { id: 'gone' })
    const [stored] = await t.query(api.tasks.getAllTasks, {})
    expect(stored?.syncedAt).not.toBe(syncedAt)
    expect(Date.parse(stored?.syncedAt ?? '')).toBeGreaterThan(Date.parse(syncedAt))
  })

  it('C refuses a task that is not deleted', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'task-1' }))
    const { isError, text } = await callTool(t, 'restore_task', { id: 'task-1' })
    expect(isError).toBe(true)
    expect(text).toContain('no deleted task found')
  })

  it('D is found through find_task with includeDeleted', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ deletedOn: '2025-01-01T00:00:00.000Z', id: 'gone', name: 'cuisine' }))
    const { value } = await callTool(t, 'find_task', { includeDeleted: true, query: 'cuisine' })
    expect(value?.matchCount).toBe(1)
  })
})

describe('update_task state', () => {
  it('A makes a finished one-time task due again once it becomes recurring', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: dateIso10(), id: 'once', isDone: true, once: 'yes' }))
    await callTool(t, 'update_task', { id: 'once', once: 'week' })
    const [stored] = await t.query(api.tasks.getAllTasks, {})
    expect(stored?.isDone).toBe(false)
    expect(stored?.once).toBe('week')
  })

  it('B leaves a recurring task done state alone when only its name changes', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ completedOn: dateIso10(), id: 'weekly', once: 'week' }))
    await callTool(t, 'update_task', { id: 'weekly', name: 'renamed' })
    const [stored] = await t.query(api.tasks.getAllTasks, {})
    expect(stored?.completedOn).toBe(dateIso10())
    expect(stored?.name).toBe('renamed')
  })

  it('C still edits a task whose stored rhythm the coach could not have written', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'legacy', once: 'weekly-ish' }))
    const { isError } = await callTool(t, 'update_task', { id: 'legacy', minutes: 5 })
    expect(isError).toBe(false)
  })

  it('D refuses a rhythm with a zero quantity', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'zero' }))
    const { isError, text } = await callTool(t, 'update_task', { id: 'zero', once: '0-days' })
    expect(isError).toBe(true)
    expect(text).toContain('not a valid rhythm')
  })
})

describe('deleted tasks', () => {
  it('A are not found by id, so a retried call cannot touch them', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ deletedOn: '2025-01-01T00:00:00.000Z', id: 'gone' }))
    const { isError, text } = await callTool(t, 'complete_task', { id: 'gone' })
    expect(isError).toBe(true)
    expect(text).toContain('no task found')
  })
})

describe('patchTask', () => {
  it('A writes only the fields it was given, keeping a concurrent edit', async () => {
    const t = convexTest(schema, modules)
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'shared', syncedAt: '2025-01-01T00:00:00.000Z' }))
    await t.mutation(api.tasks.patchTask, { changes: { name: 'renamed in the app' }, id: 'shared' })
    await t.mutation(api.tasks.patchTask, { changes: { reason: 'from the coach' }, id: 'shared' })
    const [stored] = await t.query(api.tasks.getAllTasks, {})
    expect(stored?.name).toBe('renamed in the app')
    expect(stored?.reason).toBe('from the coach')
  })

  it('B always stamps a sync clock later than the stored one, even when the stored one is in the future', async () => {
    const t = convexTest(schema, modules)
    const future = '2999-01-01T00:00:00.000Z'
    await t.mutation(api.tasks.upsertTask, taskArgs({ id: 'skewed', syncedAt: future }))
    await t.mutation(api.tasks.patchTask, { changes: { minutes: 3 }, id: 'skewed' })
    const [stored] = await t.query(api.tasks.getAllTasks, {})
    expect(Date.parse(stored?.syncedAt ?? '')).toBeGreaterThan(Date.parse(future))
  })
})

describe('malformed input', () => {
  it('A answers an unknown tool name with a tool error', async () => {
    const t = convexTest(schema, modules)
    const { isError, text } = await callTool(t, 'nope')
    expect(isError).toBe(true)
    expect(text).toContain('unknown tool')
  })

  it('B does not dispatch an inherited Object.prototype member as a tool', async () => {
    const t = convexTest(schema, modules)
    const { isError, text } = await callTool(t, 'constructor')
    expect(isError).toBe(true)
    expect(text).toContain('unknown tool')
  })

  it('C treats null params as absent instead of crashing', async () => {
    const t = convexTest(schema, modules)
    const response = await t.fetch('/mcp', { body: '{"id":7,"jsonrpc":"2.0","method":"tools/call","params":null}', headers: { 'Content-Type': 'application/json' }, method: 'POST' })
    const body = (await response.json()) as { id: number; result: { isError: boolean } }
    expect(body.id).toBe(7)
    expect(body.result.isError).toBe(true)
  })

  it('D caps find_task results while reporting the full match count', async () => {
    const t = convexTest(schema, modules)
    await Promise.all(Array.from({ length: 9 }, (_, index) => t.mutation(api.tasks.upsertTask, taskArgs({ id: `task-${index}`, name: 'tidy desk' }))))
    const { value } = await callTool(t, 'find_task', { query: 'tidy' })
    expect(value?.matchCount).toBe(9)
    expect(value?.matches).toHaveLength(8)
  })

  it('E clamps a negative duration to zero', async () => {
    const t = convexTest(schema, modules)
    const { value } = await callTool(t, 'add_task', { minutes: -5, name: 'x' })
    invariant(value, 'add_task should answer with a payload')
    expect((value.added as { minutes: number }).minutes).toBe(0)
  })
})
