import Markdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { useEffect, useState } from 'react'
import { ImportLocalButton, LocalImage, localImageCandidates, shownImage, useMarkdownImages, type ShownImage, type ViewedImagesProps } from './ViewedImages'

const MARKDOWN_PLUGINS = [remarkGfm, remarkBreaks]

export function markdownImageLink(src: string | undefined): string | undefined {
  if (!src || !/^https?:\/\//i.test(src)) return undefined
  try {
    const url = new URL(src)
    return url.protocol === 'http:' || url.protocol === 'https:' ? src : undefined
  } catch { return undefined }
}

/**
 * Agent text never fetches images by URL. An image renders only when the session panel resolved its destination to a
 * registered version or a read-only local image (RFC 0051 amendment); remote destinations stay links, others text.
 * The destinations to resolve come from this parser (each rendered image asks for its own), so what is resolved is
 * exactly what is rendered, and a reply still streaming asks only for images whose syntax is complete.
 */
export function AgentMarkdown({ children }: { children: string }) {
  return <Markdown skipHtml remarkPlugins={MARKDOWN_PLUGINS} components={COMPONENTS}
    urlTransform={(url, key, node) => node.tagName === 'img' ? url : defaultUrlTransform(url)}
  >{children}</Markdown>
}

// A stable component type, so images keep their state across re-renders of a streaming reply
const COMPONENTS: Components = { img: ({ src, alt }) => <MarkdownImg src={typeof src === 'string' ? src : undefined} alt={alt} /> }

function MarkdownImg({ src, alt }: { src: string | undefined; alt: string | undefined }) {
  const images = useMarkdownImages()
  const candidates = src && images ? localImageCandidates(src) : []
  const key = candidates.join('\n')
  const request = images?.onMarkdownImages
  useEffect(() => { if (key) request?.(key.split('\n')) }, [key, request])
  const label = alt || src
  const shown = images ? candidates.map(candidate => shownImage(images.resolutions.get(candidate), images)).find(Boolean) ?? null : null
  if (shown && images) return <MarkdownImage shown={shown} label={label || shown.name || ''} host={images} />
  const href = markdownImageLink(src)
  return href ? <a href={href} rel="noreferrer">{label}</a> : <>{label}</>
}

function MarkdownImage({ shown, label, host }: { shown: ShownImage; label: string; host: ViewedImagesProps }) {
  // Keyed by source, so an import or a reissued handle gets a fresh attempt
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const src = shown.kind === 'asset' ? host.assetUrl(shown.assetVersionId) : host.localImageUrl!(shown.handle)
  if (failedSrc === src) return <>{label}</>
  if (shown.kind === 'asset') return <button type="button" className="vis-markdown-image" aria-label={label} onClick={() => host.onOpenAsset(shown.assetVersionId)}>
    <img src={src} alt={label} loading="lazy" onError={() => setFailedSrc(src)} />
  </button>
  return <span className="vis-markdown-image is-local">
    <LocalImage src={src} name={label} handle={shown.handle} host={host} onFailed={() => setFailedSrc(src)} />
    {host.onImportLocal ? <ImportLocalButton handle={shown.handle} name={shown.name} onImport={host.onImportLocal} busy={host.importing?.has(shown.handle)} /> : null}
  </span>
}
