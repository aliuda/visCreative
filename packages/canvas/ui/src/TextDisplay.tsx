import { memo, useMemo } from 'react'
import { useTextSummary } from './canvas-detail'
import { MarkdownBody } from './MarkdownBody'
import { textOverview } from './text-detail'

/** A text card's body: Markdown, or its title and summary when zoomed out */
export const TextDisplay = memo(function TextDisplay({ body, title }: { body: string; title?: string | null | undefined }) {
  const summary = useTextSummary()
  const overview = useMemo(() => summary ? textOverview(body, title) : null, [body, title, summary])
  return overview
    ? <span className="vis-node-text-summary">{overview.title ? <span className="vis-node-text-overview-title">{overview.title}</span> : null}{overview.summary ? <span>{overview.summary}</span> : null}</span>
    : <MarkdownBody body={body} />
})
