// A restrictive build host umask otherwise leaves the root-owned .deb payload
// (notably resources/app.asar and locales/) unreadable to desktop users.
// This runs only inside electron-builder, never inside the desktop application.
const { mkdirSync, chmodSync } = require('node:fs')

module.exports = ({ electronPlatformName, appOutDir }) => {
  if (electronPlatformName !== 'linux') return
  process.umask(0o022)
  // Builder can reuse an existing linux-unpacked directory between runs.
  mkdirSync(appOutDir, { recursive: true })
  chmodSync(appOutDir, 0o755)
}
