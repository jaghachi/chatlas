// Source builds have their own desktop ID so they can coexist with packaged Chatlas.
const { mkdirSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { isAbsolute, join, resolve } = require('node:path')
const { desktopName, productName } = require('../package.json')

if (process.platform !== 'linux') throw new Error('This launcher is for Linux only.')

const data = process.env.XDG_DATA_HOME
const applications = join(data && isAbsolute(data) ? data : join(homedir(), '.local', 'share'), 'applications')
const root = resolve(__dirname, '..')
const escapeValue = value => value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
const launcher = join(applications, desktopName)
const entry = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=' + productName,
  'Comment=Run Chatlas from source',
  'Exec=npm run dev',
  'Path=' + escapeValue(root),
  'Icon=' + escapeValue(join(root, 'build', 'icon.png')),
  'StartupWMClass=' + desktopName.replace(/\.desktop$/, ''),
  'Terminal=false',
  'Categories=Utility;',
  ''
]
mkdirSync(applications, { recursive: true })
writeFileSync(launcher, entry.join('\n'), { mode: 0o644 })
console.log('Installed', launcher)
