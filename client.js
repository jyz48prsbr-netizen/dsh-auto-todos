window.__ModuleLoader__.load({
  id: 'dsh-auto-todos',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const NS = 'dsh-auto-todos'
    const RPC_ENDPOINT = 'dsh-auto-todos-todos'

    const DICT = {
      zh: {
        button: '待办',
        none: '暂无待办事项',
        title: '跨会话待办',
        pending: '待处理',
        done: '已完成',
        execute: '执行完成',
        continue: '继续执行',
        remove: '删除事项',
        confirmRemove: '确定删除这条待办？',
        executeDone: '已删除该待办。',
        fromSession: '来源会话',
        created: '创建于',
        context: '背景',
        close: '收起',
        prefillDone: '已把任务填入输入框，请确认后发送。',
        prefillFail: '无法填入输入框（输入框可能正忙），请重试。',
        loadFail: '读取待办失败：',
        busy: '处理中…',
      },
      en: {
        button: 'Todos',
        none: 'No pending items',
        title: 'Cross-session todos',
        pending: 'Pending',
        done: 'Done',
        execute: 'Complete',
        continue: 'Continue',
        remove: 'Remove',
        confirmRemove: 'Remove this todo?',
        executeDone: 'Todo removed.',
        fromSession: 'From session',
        created: 'Created',
        context: 'Background',
        close: 'Close',
        prefillDone: 'Task inserted into the composer — confirm and send it.',
        prefillFail: 'Could not fill the composer (it may be busy). Try again.',
        loadFail: 'Failed to load todos: ',
        busy: 'Working…',
      },
    }

    /** Build the explicit instruction pre-filled into the composer. */
    function completionPrompt(item) {
      const lines = [
        '请完成以下待办事项（记录自之前的会话）：',
        '',
        `事项：${item.text}`,
      ]
      if (item.context) lines.push(`背景：${item.context}`)
      lines.push('')
      lines.push(`请实际完成它。完成后用 auto_todo 工具（action: done, id: ${item.id}）把该事项标记为已完成。`)
      return lines.join('\n')
    }

    function TodoButton({ sessionId, inputActions, locked, t, rpc }) {
      const [items, setItems] = useState([])
      const [open, setOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const alive = useRef(true)
      useEffect(function () { alive.current = true; return function () { alive.current = false } }, [])

      const refresh = useCallback(async function () {
        try {
          const result = await rpc('list', {})
          if (!result || result.ok !== true) {
            if (alive.current) setNotice(t('loadFail') + (result?.error?.message || 'unknown'))
            return
          }
          if (alive.current) setItems(result.value?.items || [])
        } catch (error) {
          if (alive.current) setNotice(t('loadFail') + String(error?.message ?? error))
        }
      }, [rpc, t])

      useEffect(function () { refresh() }, [refresh])
      // Low-frequency poll so the badge reflects todos registered by the agent
      // in other sessions. Each poll is a cheap local Host read.
      useEffect(function () {
        const id = setInterval(function () { if (!document.hidden) refresh() }, 8000)
        return function () { clearInterval(id) }
      }, [refresh])

      const pending = items.filter(function (item) { return item.status === 'pending' })

      // Shared delete without confirmation — used by "execute complete".
      const deleteById = useCallback(async function (item, successNotice) {
        setBusy(true)
        try {
          const result = await rpc('remove', { id: item.id })
          if (result && result.ok === true) {
            if (alive.current) {
              setItems(result.value?.items || [])
              if (successNotice) setNotice(successNotice)
            }
          } else if (alive.current) {
            setNotice(t('loadFail') + (result?.error?.message || 'unknown'))
          }
        } catch (error) {
          if (alive.current) setNotice(t('loadFail') + String(error?.message ?? error))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [rpc, t])

      // "Execute complete": the work is already done — delete immediately,
      // no prefill into the composer, no confirmation.
      const execute = useCallback(async function (item) {
        await deleteById(item, t('executeDone'))
      }, [deleteById, t])

      // "Continue": prefill the task into the composer for the user to
      // continue working on; the todo stays until the agent marks it done.
      const continueTask = useCallback(function (item) {
        const text = completionPrompt(item)
        let inserted = false
        try {
          if (inputActions && typeof inputActions.insertText === 'function') {
            const span = typeof inputActions.captureInsertion === 'function'
              ? inputActions.captureInsertion()
              : undefined
            inserted = inputActions.insertText(text, span) === true
          }
        } catch (_e) { inserted = false }
        setNotice(inserted ? t('prefillDone') : t('prefillFail'))
        if (inserted) setOpen(false)
      }, [inputActions, t])

      // "Remove": manual delete — ask for confirmation first.
      const remove = useCallback(async function (item) {
        if (typeof window !== 'undefined' && !window.confirm(t('confirmRemove'))) return
        await deleteById(item, '')
      }, [deleteById, t])

      const btnStyle = {
        display: 'inline-flex', alignItems: 'center', gap: 4,
        padding: '4px 8px', borderRadius: 6, cursor: 'pointer', fontSize: 13,
        border: '1px solid var(--dsw-alias-border-l2, #ddd)',
        background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)',
      }
      const badgeStyle = {
        minWidth: 16, height: 16, padding: '0 4px', borderRadius: 8,
        background: 'var(--dsw-alias-brand-primary, #3370ff)', color: '#fff',
        fontSize: 11, lineHeight: '16px', textAlign: 'center',
      }
      const panelStyle = {
        position: 'absolute', bottom: 'calc(100% + 8px)', right: 0,
        width: 380, maxHeight: 460, overflowY: 'auto', zIndex: 40,
        border: '1px solid var(--dsw-alias-border-l2, #ddd)', borderRadius: 10,
        background: 'var(--dsw-alias-bg-body, var(--dsw-alias-bg-container, #fff))',
        color: 'var(--dsw-alias-label-primary, inherit)',
        boxShadow: '0 8px 28px rgba(0,0,0,.18)', padding: 12,
      }
      const itemStyle = {
        border: '1px solid var(--dsw-alias-border-l2, #ddd)', borderRadius: 8,
        padding: '8px 10px', marginBottom: 8,
      }
      const miniBtn = {
        padding: '4px 8px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
        border: '1px solid var(--dsw-alias-border-l2, #ddd)',
        background: 'transparent', color: 'inherit',
      }

      return h('div', { style: { position: 'relative', display: 'inline-flex' } },
        h('button', {
          type: 'button', disabled: locked, style: btnStyle,
          'aria-label': t('button'),
          onClick: function () { setOpen(function (v) { return !v }); setNotice('') },
        },
          h('span', {}, t('button')),
          pending.length > 0 ? h('span', { style: badgeStyle }, String(pending.length)) : null
        ),
        open ? h('div', { style: panelStyle },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 } },
            h('strong', { style: { fontSize: 14 } }, t('title')),
            h('button', { type: 'button', style: miniBtn, onClick: function () { setOpen(false) } }, t('close'))
          ),
          items.length === 0
            ? h('div', { style: { opacity: 0.6, fontSize: 13, padding: '12px 0' } }, t('none'))
            : items.map(function (item) {
              return h('div', { key: item.id, style: Object.assign({}, itemStyle, { opacity: item.status === 'done' ? 0.6 : 1 }) },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 } },
                  h('span', {
                    style: {
                      fontSize: 11, padding: '1px 6px', borderRadius: 8,
                      background: item.status === 'done'
                        ? 'var(--dsw-alias-success-bg, #e8ffea)'
                        : 'var(--dsw-alias-warning-bg, #fff7e8)',
                    },
                  }, item.status === 'done' ? t('done') : t('pending')),
                  h('span', { style: { fontSize: 11, opacity: 0.6 } }, (item.createdAt || '').slice(0, 16).replace('T', ' '))
                ),
                h('div', { style: { fontSize: 13, lineHeight: 1.5, marginBottom: 4, whiteSpace: 'pre-wrap' } }, item.text),
                item.context
                  ? h('div', { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.5, marginBottom: 6, whiteSpace: 'pre-wrap' } },
                    t('context') + '：' + item.context)
                  : null,
                item.sessionId
                  ? h('div', { style: { fontSize: 11, opacity: 0.5, marginBottom: 8 } }, t('fromSession') + '：' + item.sessionId.slice(0, 12))
                  : null,
                h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                  item.status === 'pending'
                    ? h('button', {
                      type: 'button', disabled: busy, style: Object.assign({}, miniBtn, { borderColor: 'var(--dsw-alias-brand-primary, #3370ff)', color: 'var(--dsw-alias-brand-primary, #3370ff)' }),
                      onClick: function () { execute(item) },
                    }, t('execute'))
                    : null,
                  item.status === 'pending'
                    ? h('button', {
                      type: 'button', style: miniBtn,
                      onClick: function () { continueTask(item) },
                    }, t('continue'))
                    : null,
                  h('button', {
                    type: 'button', style: miniBtn, disabled: busy,
                    onClick: function () { remove(item) },
                  }, t('remove'))
                )
              )
            }),
          notice ? h('div', { style: { fontSize: 12, opacity: 0.75, marginTop: 4 } }, notice) : null
        ) : null
      )
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), 'dsh-auto-todos: dictionaries')

        const rpc = async function (method, payload) {
          return await ctx.connection.rpc.call('/api', RPC_ENDPOINT, { method, payload: payload || {} })
        }

        // The input activity slot supplies sessionId + inputActions (with
        // insertText / captureInsertion), which is exactly what pre-filling
        // needs. We never send the message ourselves.
        ctx.slots.inject('conversation.input.activity', () => ctx.slots.register({
          name: 'conversation.input.activity',
          id: 'dsh-auto-todos',
          locale: NS,
          inject: function () {
            return { t: ctx.locale.bind(NS), rpc: rpc }
          },
        }, TodoButton))
      },
    }
  },
})
