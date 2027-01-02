import { createElement, Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { parseMarkdown, type ChapterStatus, type MdBlock, type MdInline } from '@vis/protocol'
import { CloseIcon, COVERS_APP_ATTRIBUTE, describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { containDialogFocus } from './focus'
import { workMessages } from './work-messages'

export type ReadThroughChapter = {
  nodeId: string
  title: string | null
  status: ChapterStatus
  words: number
  revision: number
}

export type ReadThroughResult = {
  body: string
  words: number
  title: string | null
  revision: number
}

type LoadedState = { status: 'loaded'; body: string; words: number } | { status: 'error'; error: unknown }

function renderInline(nodes: readonly MdInline[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    switch (node.type) {
      case 'text': return <Fragment key={key}>{node.text}</Fragment>
      case 'strong': return <strong key={key}>{renderInline(node.children, key)}</strong>
      case 'em': return <em key={key}>{renderInline(node.children, key)}</em>
      case 'code': return <code key={key}>{node.text}</code>
      case 'link': return <span key={key} className="vis-readthrough-link">{renderInline(node.children, key)}</span>
      case 'br': return <br key={key} />
    }
  })
}

function renderBlocks(blocks: readonly MdBlock[], keyPrefix: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`
    switch (block.type) {
      case 'heading': {
        // Chapter title is <h2>, so in-chapter headings start at <h3> and clamp at <h6>
        const tag = `h${Math.min(6, block.level + 2)}` as 'h3' | 'h4' | 'h5' | 'h6'
        return createElement(tag, { key }, renderInline(block.inline, key))
      }
      case 'paragraph': return <p key={key}>{renderInline(block.inline, key)}</p>
      case 'quote': return <blockquote key={key}>{renderBlocks(block.blocks, key)}</blockquote>
      case 'list': {
        const items = block.items.map((item, idx) => (
          <li key={`${key}-i-${idx}`}>
            {item.checked !== null ? <span className="vis-readthrough-check" aria-hidden="true">{item.checked ? '☑' : '☐'} </span> : null}
            {renderBlocks(item.blocks, `${key}-i-${idx}`)}
          </li>
        ))
        return block.ordered ? <ol key={key} start={block.start}>{items}</ol> : <ul key={key}>{items}</ul>
      }
      case 'sceneBreak': return <hr key={key} className="vis-readthrough-break" />
      case 'code': return <pre key={key}><code>{block.text}</code></pre>
    }
  })
}

/**
 * RFC 0059 Phase 2: continuous read-only view of all chapters in order.
 * Chapters load on demand through `writing.chapterRead` so the work snapshot stays body-free.
 */
export function WorkReadThrough({ workName, chapters, readChapter, onEditChapter, onClose }: {
  workName: string
  chapters: readonly ReadThroughChapter[]
  readChapter(chapterId: string): Promise<ReadThroughResult>
  onEditChapter(chapterId: string): void
  onClose(): void
}) {
  const m = useMessages(workMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const [loaded, setLoaded] = useState<ReadonlyMap<string, LoadedState>>(() => new Map())
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map())
  const totalWords = useMemo(() => chapters.reduce((sum, chapter) => sum + chapter.words, 0), [chapters])
  const readRef = useRef(readChapter)
  readRef.current = readChapter

  useEffect(() => {
    let cancelled = false
    const queue = chapters.map(chapter => chapter.nodeId)
    let cursor = 0
    const concurrency = 4
    const worker = async () => {
      while (!cancelled && cursor < queue.length) {
        const id = queue[cursor++]!
        try {
          const result = await readRef.current(id)
          if (cancelled) return
          setLoaded(prev => {
            const next = new Map(prev)
            next.set(id, { status: 'loaded', body: result.body, words: result.words })
            return next
          })
        } catch (error) {
          if (cancelled) return
          setLoaded(prev => {
            const next = new Map(prev)
            next.set(id, { status: 'error', error })
            return next
          })
        }
      }
    }
    void Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
    return () => { cancelled = true }
  }, [chapters])

  const loadedCount = loaded.size
  const jumpTo = (chapterId: string) => {
    const el = sectionRefs.current.get(chapterId)
    el?.scrollIntoView({ behavior: typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
  }

  return <section className="vis-readthrough" role="dialog" aria-modal="true" aria-label={m.readThroughTitle} {...{ [COVERS_APP_ATTRIBUTE]: '' }} onKeyDown={event => {
    event.stopPropagation()
    containDialogFocus(event)
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') { event.preventDefault(); onClose() }
  }}>
    <header className="vis-readthrough-header">
      <div className="vis-readthrough-title">
        <h1>{workName || m.readThroughTitle}</h1>
        <span>{m.chapterCount(f.number(chapters.length))} · {m.totalWords(f.number(totalWords))}</span>
        {loadedCount < chapters.length ? <span>{m.readThroughLoaded(f.number(loadedCount), f.number(chapters.length))}</span> : null}
      </div>
      {chapters.length > 1 ? <select aria-label={m.readThroughJump} defaultValue="" onChange={event => { if (event.target.value) jumpTo(event.target.value) }}>
        <option value="" disabled>{m.readThroughJump}</option>
        {chapters.map((chapter, index) => <option key={chapter.nodeId} value={chapter.nodeId}>{`${index + 1}. ${chapter.title?.trim() || m.untitled}`}</option>)}
      </select> : null}
      <button type="button" aria-label={m.readThroughClose} onClick={onClose}><CloseIcon /></button>
    </header>
    <div className="vis-readthrough-scroll">
      <div className="vis-readthrough-column">
        {chapters.map(chapter => {
          const entry = loaded.get(chapter.nodeId)
          const title = chapter.title?.trim() || m.untitled
          return <article key={chapter.nodeId} className="vis-readthrough-chapter" ref={el => { if (el) sectionRefs.current.set(chapter.nodeId, el); else sectionRefs.current.delete(chapter.nodeId) }}>
            <header className="vis-readthrough-chapter-head">
              <div>
                <h2>{title}</h2>
                <span className="vis-readthrough-chapter-meta">
                  <span className={`vis-work-status is-${chapter.status}`}>{m[chapter.status]}</span>
                  <span>{m.words(f.number(entry?.status === 'loaded' ? entry.words : chapter.words))}</span>
                </span>
              </div>
              <button type="button" onClick={() => onEditChapter(chapter.nodeId)}>{m.readThroughEdit}</button>
            </header>
            {!entry
              ? <p className="vis-readthrough-loading">{m.reading}</p>
              : entry.status === 'error'
                ? <p className="vis-work-error" role="alert">{m.readThroughFailed}: {describeError(entry.error, locale)}</p>
                : !entry.body.trim()
                  ? <p className="vis-readthrough-empty">{m.readThroughEmpty}</p>
                  : <div className="vis-readthrough-prose">{renderBlocks(parseMarkdown(entry.body), chapter.nodeId)}</div>}
          </article>
        })}
      </div>
    </div>
  </section>
}
