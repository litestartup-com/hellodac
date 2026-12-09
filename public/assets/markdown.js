// @ts-check
// Fleet R11: a deliberately small Markdown renderer for transcripts.
//
// The agent writes prose with headings, lists, inline code and fenced blocks; showing that as one grey
// <pre> is why the transcript page was unreadable. This is not a CommonMark implementation -- it covers
// what agent output actually uses, escapes everything first, and refuses non-http(s) link targets.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

/** @param {string} text @returns {string} */
export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ESCAPES[/** @type {keyof typeof ESCAPES} */ (c)])

const inline = (escaped) =>
  escaped
    // inline code first: its content must not be touched by the bold/italic rules below
    .replace(/`([^`\n]+)`/g, (_m, code) => `<code>${code}</code>`)
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')

/**
 * Markdown → HTML. Input is escaped first, so agent output can never inject markup.
 * @param {string} text
 * @returns {string}
 */
export const mdToHtml = (text) => {
  const source = String(text ?? '').replace(/\r\n/g, '\n')
  if (source.trim() === '') return ''

  const out = []
  const lines = source.split('\n')
  let i = 0
  let paragraph = []

  const flush = () => {
    if (paragraph.length === 0) return
    out.push(`<p>${inline(escapeHtml(paragraph.join('\n'))).replace(/\n/g, '<br>')}</p>`)
    paragraph = []
  }

  while (i < lines.length) {
    const line = lines[i] ?? ''

    // fenced code
    const fence = line.match(/^\s*```(\w*)\s*$/)
    if (fence) {
      flush()
      const lang = fence[1] ?? ''
      const body = []
      i += 1
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? '')) {
        body.push(lines[i] ?? '')
        i += 1
      }
      i += 1
      out.push(`<pre class="md-code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}><code>${escapeHtml(body.join('\n'))}</code></pre>`)
      continue
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/)
    if (heading) {
      flush()
      const level = (heading[1] ?? '#').length
      out.push(`<h${level}>${inline(escapeHtml(heading[2] ?? ''))}</h${level}>`)
      i += 1
      continue
    }

    if (/^\s*([-*])\s+/.test(line)) {
      flush()
      const items = []
      while (i < lines.length && /^\s*([-*])\s+/.test(lines[i] ?? '')) {
        items.push(`<li>${inline(escapeHtml((lines[i] ?? '').replace(/^\s*[-*]\s+/, '')))}</li>`)
        i += 1
      }
      out.push(`<ul>${items.join('')}</ul>`)
      continue
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      flush()
      const items = []
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? '')) {
        items.push(`<li>${inline(escapeHtml((lines[i] ?? '').replace(/^\s*\d+[.)]\s+/, '')))}</li>`)
        i += 1
      }
      out.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      flush()
      const quoted = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        quoted.push((lines[i] ?? '').replace(/^\s*>\s?/, ''))
        i += 1
      }
      out.push(`<blockquote>${inline(escapeHtml(quoted.join(' ')))}</blockquote>`)
      continue
    }

    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      flush()
      out.push('<hr>')
      i += 1
      continue
    }

    if (line.trim() === '') {
      flush()
      i += 1
      continue
    }

    paragraph.push(line)
    i += 1
  }

  flush()
  return out.join('\n')
}
