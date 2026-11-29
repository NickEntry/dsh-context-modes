/**
 * client.js — Web 端世界书管理入口。
 *
 * 宿主按 package.json 的 `dsh.client` 直接提供本文件的字节，不需要构建步骤；
 * 浏览器侧只依赖模块表里的 react，其余控件自己写（主题变量取宿主 token）。
 *
 * 交互：
 *   - 输入框左上角一个 32px 圆按钮，打开管理窗口；
 *   - 每本书默认收起，展开状态只存在这次打开的窗口里（不落盘）；
 *   - 每本书：新建条目 / AGENT 开关 / SUBAGENT 开关 / 删除；
 *   - 每条目：启用开关 / 编辑 / 删除；
 *   - 新建与编辑都在子窗口（表单）里完成。
 */

window.__ModuleLoader__.load({
  id: 'dsh-context-modes',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useState, useCallback } = React

    const NS = 'contextModes'
    const CHANNEL = '/context-modes'
    const POSITIONS = ['BEFORE_SYSTEM_PROMPT', 'AFTER_SYSTEM_PROMPT', 'TOP_OF_CHAT', 'BOTTOM_OF_CHAT', 'AT_DEPTH']

    /** 界面文案（英文兜底 + 中文）。 */
    const DICT = {
      en: {
        open: 'World book',
        title: 'World book',
        reload: 'Reload',
        import: 'Import',
        close: 'Close',
        search: 'Filter entries',
        empty: 'No world-book entries loaded.',
        books: 'books',
        entries: 'entries',
        dir: 'Folder',
        tokenizer: 'Tokenizer',
        ready: 'ready',
        warnings: 'Warnings',
        errors: 'Errors',
        outOfScope: 'Other agent',
        keywords: 'keywords',
        constant: 'always on',
        enable: 'Enable',
        disable: 'Disable',
        loadFailed: 'Could not load the world book.',
        saveFailed: 'Could not save the change.',
        importFailed: 'Import failed.',
        newEntry: 'New entry',
        edit: 'Edit',
        delete: 'Delete',
        save: 'Save',
        cancel: 'Cancel',
        name: 'Name',
        position: 'Position',
        keywordsLabel: 'Keywords (comma separated)',
        content: 'Content',
        constantLabel: 'Always active',
        enabledLabel: 'Enabled',
        noEntries: 'This book has no entries yet.',
        deleteBookConfirm: 'Delete this world book file?',
        deleteEntryConfirm: 'Delete this entry?',
        agent: 'AGENT',
        subagent: 'SUBAGENT',
        bookReadonly: 'External file: delete only works for the managed folder',
        entryNamePlaceholder: 'Entry name',
        contentPlaceholder: 'Entry content',
        promptOpen: 'System prompt',
        promptTitle: 'Custom system prompt',
        promptHint: 'Injected at the very beginning of the system prompt. Empty means not injected.',
        promptPlaceholder: 'Write the prompt sent before everything else…',
        promptSaved: 'Saved. It applies from the next model request.',
        promptActive: 'active',
        promptEmpty: 'empty',
        compOpen: 'Compaction prompt',
        compTitle: 'Compaction prompt',
        compHint: 'Only affects the compaction request (purpose=compaction). The conversation prefix is left untouched.',
        compMode: 'Mode',
        compAppend: 'Append after the DSH instruction',
        compReplace: 'Replace the DSH instruction',
        compImport: 'Import lorebook JSON',
        compImportEmpty: 'No always-active entries found in this file.',
        compPlaceholder: 'Rules for what the checkpoint must keep…',
      },
      zh: {
        open: '世界书',
        title: '世界书',
        reload: '重新加载',
        import: '导入',
        close: '关闭',
        search: '筛选条目',
        empty: '没有加载到世界书条目。',
        books: '本',
        entries: '条',
        dir: '目录',
        tokenizer: '分词器',
        ready: '就绪',
        warnings: '告警',
        errors: '错误',
        outOfScope: '其他 AGENT',
        keywords: '关键词',
        constant: '常驻',
        enable: '启用',
        disable: '停用',
        loadFailed: '世界书加载失败。',
        saveFailed: '保存失败。',
        importFailed: '导入失败。',
        newEntry: '新建条目',
        edit: '编辑',
        delete: '删除',
        save: '保存',
        cancel: '取消',
        name: '名称',
        position: '位置',
        keywordsLabel: '关键词（逗号分隔）',
        content: '内容',
        constantLabel: '常驻',
        enabledLabel: '启用',
        noEntries: '这本书还没有条目。',
        deleteBookConfirm: '删除这本书的文件？',
        deleteEntryConfirm: '删除这个条目？',
        agent: 'AGENT',
        subagent: 'SUBAGENT',
        bookReadonly: '外部文件：只有受管目录里的书能删除',
        entryNamePlaceholder: '条目名称',
        contentPlaceholder: '条目内容',
        promptOpen: '系统提示词',
        promptTitle: '自定义系统提示词',
        promptHint: '注入在 system prompt 最开头；留空则不注入。',
        promptPlaceholder: '写在这里的内容会排在最前面…',
        promptSaved: '已保存，下一次模型请求生效。',
        promptActive: '生效中',
        promptEmpty: '未注入',
        compOpen: '压缩判据',
        compTitle: '压缩判据',
        compHint: '只作用于压缩请求（purpose=compaction），会话前缀保持原样。',
        compMode: '模式',
        compAppend: '追加在 DSH 指令之后',
        compReplace: '替换 DSH 指令',
        compImport: '导入世界书 JSON',
        compImportEmpty: '这个文件里没有常驻条目。',
        compPlaceholder: '写检查点必须保留什么…',
      },
    }

    const CSS = `
.dcm-btn{display:grid;place-items:center;flex:none;width:32px;height:32px;border:none;border-radius:999px;background:var(--dsw-specific-selector,#f1f2f4);color:var(--dsw-alias-label-primary,#111);cursor:pointer;transition:background .15s ease}
.dcm-btn:hover{background:var(--dsw-alias-interactive-bg-hover-solid,#e6e7ea)}
.dcm-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2f6fed);outline-offset:2px}
.dcm-mask{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(0,0,0,.42);padding:16px}
.dcm-panel{display:flex;flex-direction:column;width:min(680px,calc(100vw - 32px));max-height:min(84vh,780px);border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:var(--dsw-elevation-prominent,0 16px 48px rgba(0,0,0,.28));overflow:hidden}
.dcm-head{display:flex;align-items:center;gap:8px;padding:16px 20px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.08))}
.dcm-title{font-size:15px;font-weight:600;margin:0;flex:1}
.dcm-meta{padding:10px 20px 0;font-size:12px;color:var(--dsw-alias-label-secondary,#666);display:flex;flex-wrap:wrap;gap:4px 12px}
.dcm-tools{padding:10px 20px 0;display:flex;gap:8px;align-items:center}
.dcm-search{flex:1;min-width:0;height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-size:13px}
.dcm-body{overflow:auto;padding:8px 20px 16px;flex:1}
.dcm-book{display:flex;align-items:center;gap:6px;margin-top:12px;padding:2px 0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#555)}
.dcm-chevron{flex:none;width:22px;height:22px;border:none;border-radius:6px;background:transparent;color:inherit;cursor:pointer;font-size:11px;line-height:1}
.dcm-chevron:hover{background:var(--dsw-alias-interactive-bg-hover-solid,#f1f2f4)}
.dcm-book-name{flex:none;max-width:34%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcm-count{flex:none;font-weight:400;color:var(--dsw-alias-label-tertiary,#888)}
.dcm-book-actions{margin-left:auto;display:flex;align-items:center;gap:6px}
.dcm-btn-text{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.12));background:transparent;color:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.dcm-btn-text:hover{background:var(--dsw-alias-interactive-bg-hover-solid,#f1f2f4)}
.dcm-btn-text:disabled{opacity:.45;cursor:default}
.dcm-btn-danger:hover{background:rgba(220,80,60,.12);color:#b3261e;border-color:rgba(220,80,60,.35)}
.dcm-pill{height:24px;padding:0 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.14));background:transparent;color:var(--dsw-alias-label-tertiary,#888);font-size:10px;letter-spacing:.02em;cursor:pointer}
.dcm-pill.is-on{background:rgba(47,111,237,.12);border-color:rgba(47,111,237,.45);color:var(--dsw-alias-brand-primary,#2f6fed);font-weight:600}
.dcm-entries{padding:2px 0 4px 28px}
.dcm-row{display:flex;align-items:flex-start;gap:10px;padding:8px 0;border-bottom:1px dashed var(--dsw-alias-border-subtle,rgba(0,0,0,.08));font-size:13px}
.dcm-row[data-out="1"]{opacity:.5}
.dcm-row-main{flex:1;min-width:0}
.dcm-name{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcm-tags{margin-top:3px;display:flex;flex-wrap:wrap;gap:6px;font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
.dcm-row-actions{flex:none;display:flex;align-items:center;gap:6px}
.dcm-switch{flex:none;width:34px;height:20px;appearance:none;border-radius:999px;background:var(--dsw-alias-bg-control,#d7d9de);position:relative;cursor:pointer;transition:background .15s ease}
.dcm-switch:checked{background:var(--dsw-alias-brand-primary,#2f6fed)}
.dcm-switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .15s ease}
.dcm-switch:checked::after{transform:translateX(14px)}
.dcm-banner{margin:8px 20px 0;padding:8px 10px;border-radius:8px;font-size:12px;background:rgba(220,80,60,.12);color:#b3261e}
.dcm-empty{padding:24px 0;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary,#777)}
.dcm-notes{margin:12px 0 0;padding:0;list-style:none;font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
.dcm-editor-mask{position:fixed;inset:0;z-index:1001;display:grid;place-items:center;background:rgba(0,0,0,.45);padding:16px}
.dcm-editor{display:flex;flex-direction:column;width:min(540px,calc(100vw - 32px));max-height:min(88vh,720px);border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:var(--dsw-elevation-prominent,0 16px 48px rgba(0,0,0,.28));overflow:hidden}
.dcm-editor-head{display:flex;align-items:center;gap:8px;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.08));font-size:14px;font-weight:600}
.dcm-form{overflow:auto;padding:14px 18px;display:flex;flex-direction:column;gap:10px}
.dcm-field{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary,#555)}
.dcm-input,.dcm-textarea,.dcm-select{width:100%;box-sizing:border-box;padding:7px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.14));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-size:13px;font-family:inherit}
.dcm-textarea{min-height:140px;resize:vertical;line-height:1.5}
.dcm-checks{display:flex;gap:18px;align-items:center;font-size:12px;color:var(--dsw-alias-label-secondary,#555)}
.dcm-checks label{display:flex;align-items:center;gap:6px;cursor:pointer}
.dcm-form-foot{display:flex;justify-content:flex-end;gap:8px;padding:12px 18px;border-top:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.08))}
.dcm-prompt{display:flex;flex-direction:column;width:min(680px,calc(100vw - 32px));max-height:min(80vh,720px);border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:var(--dsw-elevation-prominent,0 16px 48px rgba(0,0,0,.28));overflow:hidden}
.dcm-prompt-body{flex:1;display:flex;flex-direction:column;gap:6px;padding:14px 18px;min-height:0}
.dcm-prompt-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,#888)}
.dcm-prompt-textarea{flex:1;min-height:240px;width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.14));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-size:13px;line-height:1.55;font-family:inherit;resize:vertical}
.dcm-prompt-foot{display:flex;justify-content:flex-end;gap:8px;padding:12px 18px;border-top:1px solid var(--dsw-alias-border-subtle,rgba(0,0,0,.08))}
`

    const BookIcon = () =>
      h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M5 4.5A1.5 1.5 0 0 1 6.5 3H18a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6.5A1.5 1.5 0 0 1 5 19.5v-15Z',
          stroke: 'currentColor',
          strokeWidth: 1.6,
        }),
        h('path', { d: 'M5 17h14M9 3v14', stroke: 'currentColor', strokeWidth: 1.6 }),
      )

    /**
     * 建 UI：组件闭包持有客户端 ctx，避免把 ctx 塞进 props。
     * @param {object} ctx 客户端 Cordis 上下文
     */
    function makeUi(ctx) {
      const call = (endpoint, payload) => ctx.connection.rpc.call(CHANNEL, endpoint, payload)

      async function request(endpoint, payload) {
        const res = await call(endpoint, payload)
        if (!res || res.ok !== true) {
          const message = res && res.ok === false ? res.error?.message : 'unknown error'
          throw new Error(message || 'unknown error')
        }
        return res.value
      }

      function emptyDraft() {
        return {
          name: '',
          content: '',
          keywords: '',
          position: 'TOP_OF_CHAT',
          constantActive: false,
          enabled: true,
        }
      }

      function EntryEditor(props) {
        const { t, editor, onSave, onClose, busy } = props
        const [draft, setDraft] = useState(() => {
          const entry = editor?.entry
          if (!entry) return emptyDraft()
          return {
            name: entry.name ?? '',
            content: entry.content ?? '',
            keywords: (entry.keywords ?? []).join(', '),
            position: entry.position ?? 'TOP_OF_CHAT',
            constantActive: entry.constantActive === true,
            enabled: entry.enabled !== false,
          }
        })
        const set = (key) => (event) => {
          const target = event.target
          setDraft((prev) => ({ ...prev, [key]: target.type === 'checkbox' ? target.checked : target.value }))
        }
        const submit = (event) => {
          if (event) event.preventDefault()
          onSave(draft)
        }
        return h('div', {
          className: 'dcm-editor-mask',
          onClick: (event) => { event.stopPropagation(); onClose() },
        },
        h('form', {
          className: 'dcm-editor',
          onClick: (event) => event.stopPropagation(),
          onSubmit: submit,
        },
        h('div', { className: 'dcm-editor-head' },
          editor?.entry ? t('edit') : t('newEntry'),
        ),
        h('div', { className: 'dcm-form' },
          h('label', { className: 'dcm-field' }, t('name'),
            h('input', {
              className: 'dcm-input',
              value: draft.name,
              placeholder: t('entryNamePlaceholder'),
              onChange: set('name'),
              autoFocus: true,
            }),
          ),
          h('label', { className: 'dcm-field' }, t('position'),
            h('select', { className: 'dcm-select', value: draft.position, onChange: set('position') },
              POSITIONS.map((p) => h('option', { key: p, value: p }, p)),
            ),
          ),
          h('label', { className: 'dcm-field' }, t('keywordsLabel'),
            h('input', { className: 'dcm-input', value: draft.keywords, onChange: set('keywords') }),
          ),
          h('label', { className: 'dcm-field' }, t('content'),
            h('textarea', {
              className: 'dcm-textarea',
              value: draft.content,
              placeholder: t('contentPlaceholder'),
              onChange: set('content'),
            }),
          ),
          h('div', { className: 'dcm-checks' },
            h('label', null,
              h('input', { type: 'checkbox', checked: draft.constantActive, onChange: set('constantActive') }),
              t('constantLabel'),
            ),
            h('label', null,
              h('input', { type: 'checkbox', checked: draft.enabled, onChange: set('enabled') }),
              t('enabledLabel'),
            ),
          ),
        ),
        h('div', { className: 'dcm-form-foot' },
          h('button', { type: 'button', className: 'dcm-btn-text', onClick: onClose }, t('cancel')),
          h('button', { type: 'submit', className: 'dcm-btn-text', disabled: busy }, t('save')),
        )))
      }

      function WorldbookDialog(props) {
        const { t, sessionId, onClose, useDocumentPortal } = props
        const Portal = useDocumentPortal ? useDocumentPortal() : null
        const [view, setView] = useState(null)
        const [error, setError] = useState('')
        const [busy, setBusy] = useState(false)
        const [query, setQuery] = useState('')
        // 展开状态只活在这个窗口里：默认全收起，关窗即清空
        const [expanded, setExpanded] = useState(() => new Set())
        const [editor, setEditor] = useState(null)
        const importRef = React.useRef(null)

        const apply = useCallback((value) => {
          setView(value)
          setError('')
        }, [])

        useEffect(() => {
          let alive = true
          setBusy(true)
          request('state', { sessionId })
            .then((value) => { if (alive) apply(value) })
            .catch((err) => { if (alive) setError(`${t('loadFailed')} ${err?.message ?? err}`) })
            .finally(() => { if (alive) setBusy(false) })
          return () => { alive = false }
          // 只用 sessionId 触发：t 的引用不保证稳定
        }, [sessionId]) // eslint-disable-line

        useEffect(() => {
          const onKey = (event) => {
            if (event.key !== 'Escape') return
            if (editor) setEditor(null)
            else onClose()
          }
          window.addEventListener('keydown', onKey)
          return () => window.removeEventListener('keydown', onKey)
        }, [editor, onClose])

        const run = useCallback(async (endpoint, payload, successText) => {
          setBusy(true)
          try {
            const value = await request(endpoint, { sessionId, ...(payload ?? {}) })
            apply(value)
            if (successText) console.info(`[context-modes] ${successText}`)
            return value
          } catch (err) {
            setError(`${t('saveFailed')} ${err?.message ?? err}`)
            return null
          } finally {
            setBusy(false)
          }
        }, [sessionId, t, apply])

        const reload = () => run('reload', {}, 'reloaded')

        const toggleBook = (path) => {
          setExpanded((prev) => {
            const next = new Set(prev)
            if (next.has(path)) next.delete(path)
            else next.add(path)
            return next
          })
        }

        const toggleScope = (book, key) => {
          const scope = book.scope ?? { main: true, subagent: true }
          run('setBookScope', { path: book.path, [key]: !scope[key] })
        }

        const removeBook = (book) => {
          if (!book.managed) return
          if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t('deleteBookConfirm'))) return
          run('deleteBook', { path: book.path })
        }

        const removeEntry = (entry) => {
          if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t('deleteEntryConfirm'))) return
          run('deleteEntry', { path: entry.path, id: entry.id, name: entry.name })
        }

        const toggleEntry = (entry) => run('setEntryEnabled', { id: entry.id, enabled: entry.enabled === false })

        const saveEditor = (draft) => {
          const entry = editor?.entry
          const endpoint = entry ? 'updateEntry' : 'createEntry'
          const payload = {
            path: editor?.bookPath,
            entry: {
              name: draft.name,
              content: draft.content,
              keywords: draft.keywords,
              position: draft.position,
              constantActive: draft.constantActive,
              enabled: draft.enabled,
            },
          }
          if (entry) {
            payload.id = entry.id
            payload.name = entry.name
          }
          run(endpoint, payload).then((value) => { if (value) setEditor(null) })
        }

        const onImportFile = useCallback(async (event) => {
          const file = event.target.files && event.target.files[0]
          event.target.value = ''
          if (!file) return
          setBusy(true)
          try {
            const text = await file.text()
            apply(await request('import', { sessionId, name: file.name, content: text }))
          } catch (err) {
            setError(`${t('importFailed')} ${err?.message ?? err}`)
          } finally {
            setBusy(false)
          }
        }, [sessionId, t, apply])

        const entries = view?.entries ?? []
        const groups = useMemo(() => {
          const needle = query.trim().toLowerCase()
          const byBook = new Map()
          for (const entry of entries) {
            const hay = `${entry.label} ${(entry.keywords ?? []).join(' ')} ${entry.book ?? ''} ${entry.position}`
            if (needle && !hay.toLowerCase().includes(needle)) continue
            const key = entry.path || entry.book || '—'
            if (!byBook.has(key)) {
              byBook.set(key, { key, label: entry.book || entry.path || '—', path: entry.path, entries: [] })
            }
            byBook.get(key).entries.push(entry)
          }
          return [...byBook.values()]
        }, [entries, query])

        const books = view?.books ?? []

        if (!Portal) {
          return h('div', { className: 'dcm-mask', onClick: onClose },
            h('div', { className: 'dcm-panel', role: 'dialog', 'aria-modal': 'true', onClick: (e) => e.stopPropagation() },
              h('div', { className: 'dcm-head' }, h('h2', { className: 'dcm-title' }, t('title'))),
              h('div', { className: 'dcm-empty' }, t('loadFailed')),
            ),
          )
        }

        const bookByName = new Map(books.map((b) => [b.path, b]))
        const list = groups.length > 0
          ? groups
          : books.map((b) => ({ key: b.path, label: b.name || b.path, path: b.path, entries: [] }))

        return h(Portal, null,
          h('div', { className: 'dcm-mask', onClick: onClose },
            h('div', {
              className: 'dcm-panel',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t('title'),
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'dcm-head' },
              h(BookIcon),
              h('h2', { className: 'dcm-title' }, t('title')),
              h('button', { type: 'button', className: 'dcm-btn-text', onClick: reload, disabled: busy }, t('reload')),
              h('button', { type: 'button', className: 'dcm-btn-text', onClick: onClose }, t('close')),
            ),
            h('div', { className: 'dcm-meta' },
              h('span', null, `${books.length} ${t('books')}`),
              h('span', null, `${entries.length} ${t('entries')}`),
              h('span', null, `${t('tokenizer')}: ${view?.tokenizer?.ready ? t('ready') : view?.tokenizer?.status ?? '—'}`),
              view?.dir ? h('span', { title: view.dir }, `${t('dir')}: ${view.dir}`) : null,
            ),
            error ? h('div', { className: 'dcm-banner', role: 'alert' }, error) : null,
            h('div', { className: 'dcm-tools' },
              h('input', {
                className: 'dcm-search',
                type: 'search',
                placeholder: t('search'),
                value: query,
                onChange: (event) => setQuery(event.target.value),
              }),
              h('input', {
                ref: importRef,
                type: 'file',
                accept: '.json,application/json',
                style: { display: 'none' },
                onChange: onImportFile,
              }),
              h('button', {
                type: 'button',
                className: 'dcm-btn-text',
                disabled: busy,
                onClick: () => importRef.current && importRef.current.click(),
              }, t('import')),
            ),
            h('div', { className: 'dcm-body' },
              list.length === 0
                ? h('div', { className: 'dcm-empty' }, t('empty'))
                : list.map((group) => {
                  const meta = bookByName.get(group.path) ?? {
                    path: group.path,
                    name: group.label,
                    entryCount: group.entries.length,
                    managed: false,
                    scope: { main: true, subagent: true },
                  }
                  const isOpen = expanded.has(group.key)
                  return h('div', { key: group.key },
                    h('div', { className: 'dcm-book' },
                      h('button', {
                        type: 'button',
                        className: 'dcm-chevron',
                        'aria-expanded': isOpen,
                        title: isOpen ? 'collapse' : 'expand',
                        onClick: () => toggleBook(group.key),
                      }, isOpen ? '▼' : '▶'),
                      h('span', { className: 'dcm-book-name', title: group.path || group.label }, group.label),
                      h('span', { className: 'dcm-count' }, `${group.entries.length}`),
                      h('div', { className: 'dcm-book-actions' },
                        h('button', {
                          type: 'button',
                          className: 'dcm-btn-text',
                          disabled: busy,
                          onClick: () => setEditor({ mode: 'new', bookPath: group.path, entry: null }),
                        }, t('newEntry')),
                        h('button', {
                          type: 'button',
                          className: `dcm-pill${meta.scope?.main !== false ? ' is-on' : ''}`,
                          disabled: busy,
                          title: t('agent'),
                          onClick: () => toggleScope(meta, 'main'),
                        }, t('agent')),
                        h('button', {
                          type: 'button',
                          className: `dcm-pill${meta.scope?.subagent !== false ? ' is-on' : ''}`,
                          disabled: busy,
                          title: t('subagent'),
                          onClick: () => toggleScope(meta, 'subagent'),
                        }, t('subagent')),
                        h('button', {
                          type: 'button',
                          className: 'dcm-btn-text dcm-btn-danger',
                          disabled: busy || !meta.managed,
                          title: meta.managed ? t('delete') : t('bookReadonly'),
                          onClick: () => removeBook(meta),
                        }, t('delete')),
                      ),
                    ),
                    isOpen
                      ? h('div', { className: 'dcm-entries' },
                        group.entries.length === 0
                          ? h('div', { className: 'dcm-empty' }, t('noEntries'))
                          : group.entries.map((entry) =>
                            h('div', {
                              key: entry.id,
                              className: 'dcm-row',
                              'data-out': entry.appliesToSession === false ? '1' : '0',
                            },
                            h('div', { className: 'dcm-row-main' },
                              h('div', { className: 'dcm-name', title: entry.label }, entry.label),
                              h('div', { className: 'dcm-tags' },
                                h('span', null, entry.position),
                                h('span', null, `${entry.keywordCount ?? 0} ${t('keywords')}`),
                                entry.constantActive ? h('span', null, t('constant')) : null,
                                entry.appliesToSession === false ? h('span', null, t('outOfScope')) : null,
                              ),
                            ),
                            h('div', { className: 'dcm-row-actions' },
                              h('button', {
                                type: 'button',
                                className: 'dcm-btn-text',
                                disabled: busy,
                                onClick: () => setEditor({ mode: 'edit', bookPath: entry.path, entry }),
                              }, t('edit')),
                              h('button', {
                                type: 'button',
                                className: 'dcm-btn-text dcm-btn-danger',
                                disabled: busy,
                                onClick: () => removeEntry(entry),
                              }, t('delete')),
                              h('input', {
                                type: 'checkbox',
                                className: 'dcm-switch',
                                checked: entry.enabled !== false,
                                disabled: busy,
                                title: entry.enabled === false ? t('enable') : t('disable'),
                                'aria-label': `${t('enable')} ${entry.label}`,
                                onChange: () => toggleEntry(entry),
                              }),
                            ),
                            ),
                          ),
                      )
                      : null,
                  )
                }),
              view?.errors?.length
                ? h('ul', { className: 'dcm-notes', 'aria-label': t('errors') }, view.errors.map((line, i) => h('li', { key: i }, `! ${line}`)))
                : null,
              view?.warnings?.length
                ? h('ul', { className: 'dcm-notes', 'aria-label': t('warnings') }, view.warnings.map((line, i) => h('li', { key: i }, `! ${line}`)))
                : null,
            ),
            ),
          ),
          editor
            ? h(EntryEditor, {
              t,
              editor,
              busy,
              onClose: () => setEditor(null),
              onSave: saveEditor,
            })
            : null,
        )
      }

      function SystemPromptDialog(props) {
        const { t, onClose, useDocumentPortal } = props
        const Portal = useDocumentPortal ? useDocumentPortal() : null
        const [text, setText] = useState('')
        const [info, setInfo] = useState(null)
        const [error, setError] = useState('')
        const [busy, setBusy] = useState(false)

        useEffect(() => {
          let alive = true
          setBusy(true)
          request('getCustomPrompt', {})
            .then((value) => { if (alive) { setInfo(value); setText(value.text ?? '') } })
            .catch((err) => { if (alive) setError(`${t('loadFailed')} ${err?.message ?? err}`) })
            .finally(() => { if (alive) setBusy(false) })
          return () => { alive = false }
          // 打开一次读一次；面板不在渲染期发请求
        }, [])

        useEffect(() => {
          const onKey = (event) => { if (event.key === 'Escape') onClose() }
          window.addEventListener('keydown', onKey)
          return () => window.removeEventListener('keydown', onKey)
        }, [onClose])

        const save = async () => {
          setBusy(true)
          try {
            setInfo(await request('setCustomPrompt', { text }))
            setError('')
            onClose()
          } catch (err) {
            setError(`${t('saveFailed')} ${err?.message ?? err}`)
          } finally {
            setBusy(false)
          }
        }

        if (!Portal) return null

        return h(Portal, null,
          h('div', { className: 'dcm-mask', onClick: onClose },
            h('div', {
              className: 'dcm-prompt',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t('promptTitle'),
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'dcm-head' }, h('h2', { className: 'dcm-title' }, t('promptTitle'))),
            h('div', { className: 'dcm-prompt-body' },
              h('div', { className: 'dcm-prompt-hint' },
                `${t('promptHint')}${info?.path ? ` · ${info.path}` : ''}`),
              error ? h('div', { className: 'dcm-banner', role: 'alert', style: { margin: '0' } }, error) : null,
              h('textarea', {
                className: 'dcm-prompt-textarea',
                value: text,
                placeholder: t('promptPlaceholder'),
                disabled: busy,
                autoFocus: true,
                onChange: (event) => setText(event.target.value),
              }),
            ),
            h('div', { className: 'dcm-prompt-foot' },
              h('button', { type: 'button', className: 'dcm-btn-text', onClick: onClose }, t('cancel')),
              h('button', { type: 'button', className: 'dcm-btn-text', disabled: busy, onClick: save }, t('save')),
            ),
            ),
          ),
        )
      }

      function SystemPromptButton(props) {
        const { t } = props
        const [open, setOpen] = useState(false)
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('button', {
            type: 'button',
            className: 'dcm-btn',
            title: t('promptOpen'),
            'aria-label': t('promptOpen'),
            'aria-haspopup': 'dialog',
            onClick: () => setOpen(true),
          }, h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
            h('path', { d: 'M4 20h4L20 8l-4-4L4 16v4Z', stroke: 'currentColor', strokeWidth: 1.6 }),
            h('path', { d: 'M13 5l4 4', stroke: 'currentColor', strokeWidth: 1.6 }),
          )),
          open
            ? h(SystemPromptDialog, { t, useDocumentPortal: props.useDocumentPortal, onClose: () => setOpen(false) })
            : null,
        )
      }

      function CompactionPromptDialog(props) {
        const { t, onClose, useDocumentPortal } = props
        const Portal = useDocumentPortal ? useDocumentPortal() : null
        const [text, setText] = useState('')
        const [mode, setMode] = useState('append')
        const [info, setInfo] = useState(null)
        const [error, setError] = useState('')
        const [busy, setBusy] = useState(false)
        const fileRef = React.useRef(null)

        useEffect(() => {
          let alive = true
          setBusy(true)
          request('getCompactionPrompt', {})
            .then((value) => {
              if (!alive) return
              setInfo(value)
              setText(value.text ?? '')
              setMode(value.mode === 'replace' ? 'replace' : 'append')
            })
            .catch((err) => { if (alive) setError(`${t('loadFailed')} ${err?.message ?? err}`) })
            .finally(() => { if (alive) setBusy(false) })
          return () => { alive = false }
        }, [])

        useEffect(() => {
          const onKey = (event) => { if (event.key === 'Escape') onClose() }
          window.addEventListener('keydown', onKey)
          return () => window.removeEventListener('keydown', onKey)
        }, [onClose])

        const onImport = async (event) => {
          const file = event.target.files && event.target.files[0]
          event.target.value = ''
          if (!file) return
          try {
            const raw = JSON.parse(await file.text())
            const data = raw && typeof raw.data === 'object' && raw.data ? raw.data : raw
            const entries = Array.isArray(data?.entries) ? data.entries : []
            const parts = entries
              .filter((entry) => entry && entry.constantActive !== false && typeof entry.content === 'string')
              .map((entry) => entry.content.trim())
              .filter(Boolean)
            if (parts.length === 0) throw new Error(t('compImportEmpty'))
            setText(parts.join('\n\n'))
            setError('')
          } catch (err) {
            setError(`${t('importFailed')} ${err?.message ?? err}`)
          }
        }

        const save = async () => {
          setBusy(true)
          try {
            setInfo(await request('setCompactionPrompt', { text, mode }))
            setError('')
            onClose()
          } catch (err) {
            setError(`${t('saveFailed')} ${err?.message ?? err}`)
          } finally {
            setBusy(false)
          }
        }

        if (!Portal) return null

        return h(Portal, null,
          h('div', { className: 'dcm-mask', onClick: onClose },
            h('div', {
              className: 'dcm-prompt',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t('compTitle'),
              onClick: (event) => event.stopPropagation(),
            },
            h('div', { className: 'dcm-head' }, h('h2', { className: 'dcm-title' }, t('compTitle'))),
            h('div', { className: 'dcm-prompt-body' },
              h('div', { className: 'dcm-prompt-hint' },
                `${t('compHint')}${info?.path ? ` · ${info.path}` : ''}`),
              h('label', { className: 'dcm-field' }, t('compMode'),
                h('select', {
                  className: 'dcm-select',
                  value: mode,
                  disabled: busy,
                  onChange: (event) => setMode(event.target.value),
                },
                h('option', { value: 'append' }, t('compAppend')),
                h('option', { value: 'replace' }, t('compReplace')),
                ),
              ),
              error ? h('div', { className: 'dcm-banner', role: 'alert', style: { margin: '0' } }, error) : null,
              h('textarea', {
                className: 'dcm-prompt-textarea',
                value: text,
                placeholder: t('compPlaceholder'),
                disabled: busy,
                onChange: (event) => setText(event.target.value),
              }),
            ),
            h('div', { className: 'dcm-prompt-foot' },
              h('input', {
                ref: fileRef,
                type: 'file',
                accept: '.json,application/json',
                style: { display: 'none' },
                onChange: onImport,
              }),
              h('button', {
                type: 'button',
                className: 'dcm-btn-text',
                style: { marginRight: 'auto' },
                disabled: busy,
                onClick: () => fileRef.current && fileRef.current.click(),
              }, t('compImport')),
              h('button', { type: 'button', className: 'dcm-btn-text', onClick: onClose }, t('cancel')),
              h('button', { type: 'button', className: 'dcm-btn-text', disabled: busy, onClick: save }, t('save')),
            ),
            ),
          ),
        )
      }

      function CompactionPromptButton(props) {
        const { t } = props
        const [open, setOpen] = useState(false)
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('button', {
            type: 'button',
            className: 'dcm-btn',
            title: t('compOpen'),
            'aria-label': t('compOpen'),
            'aria-haspopup': 'dialog',
            onClick: () => setOpen(true),
          }, h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
            h('path', { d: 'M8 4v6M8 10l-3-3M8 10l3-3', stroke: 'currentColor', strokeWidth: 1.6 }),
            h('path', { d: 'M16 20v-6M16 14l-3 3M16 14l3 3', stroke: 'currentColor', strokeWidth: 1.6 }),
          )),
          open
            ? h(CompactionPromptDialog, { t, useDocumentPortal: props.useDocumentPortal, onClose: () => setOpen(false) })
            : null,
        )
      }

      function WorldbookButton(props) {
        const { t, sessionId } = props
        const [open, setOpen] = useState(false)
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('button', {
            type: 'button',
            className: 'dcm-btn',
            title: t('open'),
            'aria-label': t('open'),
            'aria-haspopup': 'dialog',
            onClick: () => setOpen(true),
          }, h(BookIcon)),
          open
            ? h(WorldbookDialog, { t, sessionId, useDocumentPortal: props.useDocumentPortal, onClose: () => setOpen(false) })
            : null,
        )
      }

      return {
        WorldbookButton,
        WorldbookDialog,
        SystemPromptButton,
        SystemPromptDialog,
        CompactionPromptButton,
        CompactionPromptDialog,
      }
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, DICT),
          'context-modes: worldbook dictionaries',
        )
        const ui = makeUi(ctx)
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'dsh-context-modes/worldbook',
            order: 40,
            locale: NS,
          },
          ui.WorldbookButton,
        ))
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'dsh-context-modes/system-prompt',
            order: 41,
            locale: NS,
          },
          ui.SystemPromptButton,
        ))
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'dsh-context-modes/compaction-prompt',
            order: 42,
            locale: NS,
          },
          ui.CompactionPromptButton,
        ))
      },
    }
  },
})
