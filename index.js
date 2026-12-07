/**
 * dsh-auto-todos — long-conversation task ledger for DeepSeek Harness.
 *
 * The agent registers an item with the `auto_todo` tool whenever work in a long
 * conversation needs a confirmation, a decision, missing information or a
 * follow-up that cannot be finished right now. The Client shows the shared
 * ledger in a button next to the composer; "execute" only pre-fills the prompt
 * with an explicit instruction, which the user sends by hand.
 *
 * Storage is a plain JSON file the plugin owns under $DSH_HOME. No extra DSH
 * service (storage-domain, session projection, ...) is required, so the bundle
 * is self-contained. The same operation methods back both the agent tool and
 * the Client RPC, so there is only one place that mutates state.
 *
 * @module dsh-auto-todos
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Services this plugin needs: tool registry, prompt registry, Host RPC. */
export const inject = ['tools', 'systemPrompt', 'connection']

/** Host RPC endpoint the Client panel calls over the shared /api carrier. */
const RPC_ENDPOINT = 'dsh-auto-todos-todos'

/** Valid item status values. */
const STATUSES = ['pending', 'done']

/** Where the shared ledger lives. DSH_HOME is set in every profile shell. */
function ledgerPath() {
  const home = process.env.DSH_HOME || join(process.env.HOME || '.', '.dsh')
  return join(home, 'auto-todos', 'todos.json')
}

/** Write one diagnostic line without ever breaking an agent turn. */
function log(ctx, message) {
  try { ctx.logger?.info?.(`dsh-auto-todos: ${message}`) } catch { /* logging is best-effort */ }
}

/** Trim and bound a free-text field so one item cannot flood the prompt. */
function cleanText(value, max = 2000) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, max)
}

/**
 * Read the whole ledger. A missing or corrupt file is treated as an empty
 * ledger rather than an error — a broken cache must never stop a turn.
 * @returns {object[]} the items, oldest first.
 */
function readAll() {
  const file = ledgerPath()
  try {
    if (!existsSync(file)) return []
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * Atomically replace the whole ledger: write a sibling temp file, then rename.
 * A crash mid-write leaves either the old file or the new one, never a half.
 */
function writeAll(items) {
  const file = ledgerPath()
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8')
  renameSync(tmp, file)
}

/**
 * One normalised item. `status` defaults to pending; `sessionId` is preserved
 * from whichever agent created the item so the UI can mark its origin.
 */
function makeItem(raw, sessionId) {
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : randomUUID(),
    text: cleanText(raw.text),
    context: cleanText(raw.context),
    status: STATUSES.includes(raw.status) ? raw.status : 'pending',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : (sessionId || ''),
  }
}

/**
 * The single set of operations shared by the agent tool and the Client RPC.
 * Every method returns a plain object; failures carry `{ ok: false, error }`.
 */
function operations(ctx) {
  return {
    /** Full ledger, both pending and done, oldest first. */
    list() {
      const items = readAll()
      return { ok: true, value: { items, path: ledgerPath() } }
    },

    /** Create one item. `sessionId` comes from the calling agent when present. */
    add(payload, sessionId) {
      const text = cleanText(payload?.text)
      if (!text) return { ok: false, error: { code: 'empty-text', message: 'Todo text is required.', details: {} } }
      const item = makeItem({ text, context: payload?.context, sessionId: payload?.sessionId }, sessionId)
      const items = readAll()
      items.push(item)
      try {
        writeAll(items)
        log(ctx, `add id=${item.id} session=${item.sessionId || '-'} text=${text.slice(0, 60)}`)
        return { ok: true, value: { item, items } }
      } catch (error) {
        return { ok: false, error: { code: 'write-failed', message: String(error?.message ?? error), details: {} } }
      }
    },

    /** Patch an existing item's text, context and/or status. */
    update(payload) {
      const id = typeof payload?.id === 'string' ? payload.id : ''
      const items = readAll()
      const index = items.findIndex(item => item.id === id)
      if (index < 0) return { ok: false, error: { code: 'not-found', message: 'Todo not found.', details: {} } }
      const current = items[index]
      const next = {
        ...current,
        text: payload?.text === undefined ? current.text : cleanText(payload.text) || current.text,
        context: payload?.context === undefined ? current.context : cleanText(payload.context),
        status: payload?.status === undefined ? current.status : (STATUSES.includes(payload.status) ? payload.status : current.status),
      }
      items[index] = next
      try {
        writeAll(items)
        log(ctx, `update id=${id} status=${next.status}`)
        return { ok: true, value: { item: next, items } }
      } catch (error) {
        return { ok: false, error: { code: 'write-failed', message: String(error?.message ?? error), details: {} } }
      }
    },

    /** Remove one item by id. */
    remove(payload) {
      const id = typeof payload?.id === 'string' ? payload.id : ''
      const items = readAll()
      const next = items.filter(item => item.id !== id)
      if (next.length === items.length) {
        return { ok: false, error: { code: 'not-found', message: 'Todo not found.', details: {} } }
      }
      try {
        writeAll(next)
        log(ctx, `remove id=${id}`)
        return { ok: true, value: { items: next } }
      } catch (error) {
        return { ok: false, error: { code: 'write-failed', message: String(error?.message ?? error), details: {} } }
      }
    },
  }
}

/**
 * Minimal local stand-in for @deepseek-ai/dsh-tools' defineTool. That package is
 * a DSH-internal dependency a locally linked bundle cannot resolve, so this
 * plugin stays self-contained: the definitions below are already raw JSON
 * Schema in the enforced subset, and we wrap execute with argument validation
 * so malformed model calls are rejected before touching the ledger.
 */
function defineTool(options) {
  const userExecute = options.execute
  const tool = {
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    output: { schema: options.output.schema, render: options.output.render },
    presentCall: options.presentCall,
    async execute(args, exec) {
      const violation = validateToolArgs(options.parameters, args)
      if (violation) throw new Error(`invalid arguments: ${violation}`)
      return userExecute(args, exec)
    },
  }
  return tool
}

/** Validate a tool call against the raw JSON Schema subset this tool uses. */
function validateToolArgs(schema, args) {
  const props = schema.properties || {}
  const required = schema.required || []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object'
  for (const key of required) if (!(key in args)) return `missing required property "${key}"`
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key]
    if (!spec) return `"${key}" is not a declared property`
    if (spec.type === 'string') {
      if (typeof value !== 'string') return `"${key}" must be a string`
      if (Array.isArray(spec.enum) && !spec.enum.includes(value)) return `"${key}" must be one of ${JSON.stringify(spec.enum)}`
    } else if (spec.type === 'boolean' && typeof value !== 'boolean') {
      return `"${key}" must be a boolean`
    }
  }
  return null
}

/** Guidance injected into every agent turn, telling it what to register. */
const TODO_PROMPT = [
  'You have an `auto_todo` tool backed by a shared, persistent task ledger that spans all sessions.',
  'REGISTRATION CALIBER (wide): in a long or multi-step conversation, register EVERY follow-up that is still unresolved when the turn ends — not only items waiting on the user. This includes:',
  '(a) items waiting on the user: a confirmation, a decision, missing information, or an action you asked the user to take that they have not answered;',
  '(b) items waiting on you (the agent): work you committed to but have not finished — for example "not restarted / not verified", "version not bumped", "not published to GitHub / npm / market", or any step left open.',
  'If a follow-up is genuinely finished in this turn, do not register it. Do not log trivia you are about to finish in the same turn.',
  'Each item must carry a concrete `text` (one unresolved action, one sentence) and, when useful, a short `context` (why it is still open).',
  'The live pending list below is injected every turn so you can avoid duplicates and notice items that are still open. Before the turn ends, re-check that anything still unresolved is in the ledger.',
  'When you actually finish a previously logged item, call `auto_todo` with action `done` (or `remove`) and its id so the ledger stays accurate.',
  'Never overwrite an existing item to mean something new — add a NEW item instead, so open work is not silently destroyed.',
  'The user completes items by confirming a pre-filled prompt; you still own marking them done after the work is really finished.',
].join('\n')

/**
 * Bounded, deterministic digest of the still-open items, resolved fresh at
 * every system-prompt assembly. Pure LLM judgment alone missed open work in
 * long conversations; seeing the real list each turn lets the model avoid
 * duplicates and close finished items. Returns '' when nothing is pending so
 * an empty ledger costs no prompt tokens.
 */
function pendingDigest() {
  const pending = readAll().filter(item => item.status === 'pending')
  if (pending.length === 0) return ''
  const CAP = 20
  const shown = pending.slice(0, CAP)
  const lines = shown.map((item, index) => `${index + 1}. ${item.text.slice(0, 160)}`)
  let text = `[Auto-todo] ${pending.length} pending item(s) still open (oldest first):\n${lines.join('\n')}`
  if (pending.length > CAP) text += `\n…and ${pending.length - CAP} more (call auto_todo action=list to see all).`
  return text
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  const ops = operations(ctx)

  // Prompt guidance: when to register a todo and how to close it.
  // `text` is a function so the live pending list is recomputed at every
  // system-prompt assembly (weakest mechanism; no agent/pre-step waterfall).
  ctx.systemPrompt.section({
    name: 'tool:auto-todos',
    // Tool guidance band is 100-199; 155 keeps clear of the common 110/120/150
    // sections so ordering does not depend on plugin load sequence.
    order: 155,
    text: () => {
      const digest = pendingDigest()
      return digest ? `${TODO_PROMPT}\n\n${digest}` : TODO_PROMPT
    },
  })

  // The agent-facing tool. One tool with an `action` discriminator keeps the
  // surface small; add/done are the common calls, update/remove/list support
  // the rest. Client-side "execute" never marks done — only the agent does,
  // after the work is genuinely finished.
  ctx.tools.register(defineTool({
    name: 'auto_todo',
    description: 'Record, update or close a persistent cross-session task in the shared todo ledger. Register ANY still-unresolved follow-up — both items waiting on the user (confirmation, decision, missing info) and your own unfinished work (not verified, not released, etc.). Close with action done only once you actually finish it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'done', 'update', 'remove', 'list'],
          description: 'add = create an item; done = mark it done by id; update = patch text/context/status by id; remove = delete by id; list = show all items.',
        },
        text: {
          type: 'string',
          description: 'For add: what still needs doing, one concrete sentence.',
        },
        context: {
          type: 'string',
          description: 'For add/update: short background or why it is pending.',
        },
        id: {
          type: 'string',
          description: 'For done/update/remove: the id of the item to change.',
        },
        status: {
          type: 'string',
          enum: STATUSES,
          description: 'For update: new status (pending or done).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'message', 'items'],
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              required: ['id', 'text', 'status'],
              properties: {
                id: { type: 'string' },
                text: { type: 'string' },
                status: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value?.message || 'Todo ledger updated.' }],
    },
    execute(args, exec) {
      const action = args?.action
      const sessionId = exec?.agent?.session?.id || ''
      let result
      switch (action) {
        case 'add':
          result = ops.add({ text: args.text, context: args.context }, sessionId)
          break
        case 'done':
          result = ops.update({ id: args.id, status: 'done' })
          break
        case 'update':
          result = ops.update({ id: args.id, text: args.text, context: args.context, status: args.status })
          break
        case 'remove':
          result = ops.remove({ id: args.id })
          break
        case 'list':
          result = ops.list()
          break
        default:
          result = { ok: false, error: { code: 'bad-action', message: 'Unknown action.', details: {} } }
      }
      const items = result.ok === true ? (result.value?.items ?? readAll()) : readAll()
      const message = result.ok === true
        ? `Todo ledger OK (${action}): ${items.filter(i => i.status === 'pending').length} pending, ${items.filter(i => i.status === 'done').length} done.`
        : `Todo ledger failed: ${result.error?.message ?? 'unknown error'}`
      return Promise.resolve({
        ok: result.ok === true,
        message,
        items: items.map(item => ({ id: item.id, text: item.text, status: item.status, context: item.context, createdAt: item.createdAt, sessionId: item.sessionId })),
      })
    },
    presentCall: args => ({ card: 'generic', title: 'Update todo ledger', kind: 'other', rawInput: args }),
  }))

  // Host RPC endpoint for the Client button/panel. Only the fixed methods
  // below are dispatched; the handler never evaluates client-supplied code.
  ctx.inject(['connection'], (scoped) => {
    const connection = scoped.get('connection')
    if (typeof connection?.fetch?.register !== 'function') {
      ctx.logger?.warn?.('[dsh-auto-todos] connection.fetch unavailable; UI button disabled')
      return
    }
    const actions = {
      list: () => ops.list(),
      remove: (payload) => ops.remove(payload),
    }
    let disposer
    try {
      disposer = connection.fetch.register({
        path: `/api/${RPC_ENDPOINT}`,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
          if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
            return new Response('content type must be application/json', { status: 415 })
          }
          let message
          try { message = await request.json() } catch { return new Response('body is not JSON', { status: 400 }) }
          const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request'
          const call = message?.payload
          const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
          const reply = (result) => Response.json({ type: 'server-response', rpcId, result })
          if (message?.type !== 'client-request' || typeof message.rpcId !== 'string'
            || message.method !== RPC_ENDPOINT || !isObj(call) || typeof call.method !== 'string'
            || !Object.hasOwn(call, 'payload')) {
            return reply({ ok: false, error: { code: 'bad-request', message: 'Invalid request.', details: {} } })
          }
          const run = actions[call.method]
          if (run === undefined) {
            return reply({ ok: false, error: { code: 'unknown-method', message: 'Unknown method.', details: {} } })
          }
          try {
            return reply(await run(call.payload))
          } catch (error) {
            return reply({ ok: false, error: { code: 'handler-error', message: String(error?.message ?? error), details: {} } })
          }
        },
      })
      ctx.effect(() => () => {
        try { disposer?.() } catch { /* already released */ }
      }, 'dsh-auto-todos: ledger rpc')
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-auto-todos] could not register the ledger RPC: ${String(error?.message ?? error)}`)
    }
  })

  log(ctx, `activate: ledger=${ledgerPath()}`)
}
