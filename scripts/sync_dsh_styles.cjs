// The Harness bundle is self-contained. Embed the web stylesheet at build
// time, scoped to the panel so it cannot restyle Harness or another plugin.
const fs = require('node:fs')
const path = require('node:path')
const topbar = require('../web/react/topbar-styles.cjs')

function webStyles(html) {
  const sheet = topbar + html.match(/<style>([\s\S]*?)<\/style>/)[1].replace(/\r\n/g, '\n')
  if (/[`\\]|\$\{|<\/style/i.test(sheet)) throw Error('Unexpected template literal content')
  return '.flup-root {' + sheet.trimEnd()
    .replaceAll(':root', '&')
    .replace(/\bbody\{/g, '&{')
    .replaceAll('.sitenav a', '.sitenav button')
    .replace(/@media\s*\(max-width:/g, '@container (max-width:') + '\n}'
}

module.exports = { webStyles }
if (require.main === module) {
  const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8')
  const file = 'integrations/dsh-plugin/client.js'
  const src = read(file)
  const css = webStyles(read('web/templates/sessions.html'))
  const next = src.replace(/const WEB_CSS = `[\s\S]*?`/, () => 'const WEB_CSS = `' + css + '`')
  if (!next.includes('const WEB_CSS = `' + css + '`')) throw Error('WEB_CSS marker missing')
  if (src !== next) fs.writeFileSync(path.join(__dirname, '..', file), next)
}
