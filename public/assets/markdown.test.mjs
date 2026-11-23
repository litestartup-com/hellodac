import { test } from 'node:test'
import assert from 'node:assert/strict'
import { escapeHtml, mdToHtml } from './markdown.js'

test('R11-UI: plain text becomes a paragraph', () => {
  assert.equal(mdToHtml('hello world'), '<p>hello world</p>')
})

test('R11-UI: headings and inline styles', () => {
  const html = mdToHtml('## 结论\n\n**通过**，见 `src/a.ts`')
  assert.match(html, /<h2>结论<\/h2>/)
  assert.match(html, /<strong>通过<\/strong>/)
  assert.match(html, /<code>src\/a\.ts<\/code>/)
})

test('R11-UI: fenced code keeps its bytes and language', () => {
  const html = mdToHtml('```bash\nnpm test\n  && echo ok\n```')
  assert.match(html, /<pre class="md-code" data-lang="bash"><code>npm test\n  &amp;&amp; echo ok<\/code><\/pre>/)
})

test('R11-UI: lists and ordered lists', () => {
  assert.match(mdToHtml('- a\n- b'), /<ul><li>a<\/li><li>b<\/li><\/ul>/)
  assert.match(mdToHtml('1. one\n2. two'), /<ol><li>one<\/li><li>two<\/li><\/ol>/)
})

test('R11-UI: raw HTML is escaped, never executed', () => {
  const html = mdToHtml('<img src=x onerror=alert(1)>')
  assert.doesNotMatch(html, /<img/)
  assert.match(html, /&lt;img/)
})

test('R11-UI: only http(s) links are turned into anchors', () => {
  assert.match(mdToHtml('[a](https://example.com/x)'), /<a href="https:\/\/example\.com\/x"/)
  assert.doesNotMatch(mdToHtml('[a](javascript:alert(1))'), /<a /)
})

test('R11-UI: line breaks inside a paragraph survive as <br>', () => {
  assert.match(mdToHtml('line one\nline two'), /line one<br>line two/)
})

test('R11-UI: empty input renders nothing', () => {
  assert.equal(mdToHtml(''), '')
  assert.equal(mdToHtml('   '), '')
  assert.equal(escapeHtml('<&"'), '&lt;&amp;&quot;')
})
