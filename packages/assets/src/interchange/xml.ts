// RFC 0058 1.4B: a typed element tree and its serializer, so the FCPXML writer is well-formed by construction.
// Pure and deterministic: attributes keep their insertion order and undefined attributes are left out.

export type XmlAttrs = readonly (readonly [string, string | number | undefined])[]
export type XmlElement = { name: string; attrs: XmlAttrs; children: XmlNode[] }
export type XmlNode = XmlElement | string

export const el = (name: string, attrs: XmlAttrs = [], children: XmlNode[] = []): XmlElement => ({ name, attrs, children })

// Characters XML 1.0 forbids: C0 controls other than tab, newline and carriage return, U+FFFE, U+FFFF and lone surrogates
const INVALID = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

export const xmlText = (value: string) => value.replace(INVALID, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const xmlAttr = (value: string) => xmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;')

/** Two-space indentation; an element whose children are all text stays on one line, so text keeps its exact value */
export function serializeXml(root: XmlElement, prolog: string): string {
  const lines: string[] = [prolog]
  const open = (node: XmlElement) => `<${node.name}${node.attrs.filter(([, value]) => value !== undefined).map(([key, value]) => ` ${key}="${xmlAttr(String(value))}"`).join('')}`
  const write = (node: XmlElement, depth: number) => {
    const indent = '  '.repeat(depth)
    if (!node.children.length) { lines.push(`${indent}${open(node)}/>`); return }
    if (node.children.every(child => typeof child === 'string')) {
      lines.push(`${indent}${open(node)}>${(node.children as string[]).map(xmlText).join('')}</${node.name}>`)
      return
    }
    lines.push(`${indent}${open(node)}>`)
    for (const child of node.children) {
      if (typeof child === 'string') lines.push(`${indent}  ${xmlText(child)}`)
      else write(child, depth + 1)
    }
    lines.push(`${indent}</${node.name}>`)
  }
  write(root, 0)
  return `${lines.join('\n')}\n`
}
