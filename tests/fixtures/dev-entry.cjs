// Copied into a disposable test home by tests/development.ts. No user profile
// is opened, even if the application stops overriding its default data paths.
const { app, safeStorage } = require('electron')
const assert = require('node:assert/strict')
const { readdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

assert.equal(process.env.HOME, __dirname)
assert.equal(process.env.USERPROFILE, __dirname)
app.setPath('appData', __dirname)
app.setPath('userData', __dirname)
app.setPath('sessionData', __dirname)
app.setAppPath(process.cwd())
const expected = join(__dirname, 'chat-nodes-canvas')
const legacy = app.getName() === 'chat-nodes-canvas'
const timeout = setTimeout(() => app.exit(1), 30_000)
app.once('browser-window-created', (_, win) => {
  win.webContents.once('did-finish-load', async () => {
    try {
      assert.ok(!app.commandLine.hasSwitch('user-data-dir'))
      assert.equal(app.getPath('userData'), expected)
      assert.equal(app.getPath('sessionData'), expected)
      assert.equal(win.webContents.session.storagePath, join(expected, 'Partitions', 'chatvas-local'))
      assert.equal(win.getTitle(), 'Chatlas')
      assert.equal(win.webContents.getURL(), new URL(process.env.ELECTRON_RENDERER_URL).href)
      const { available, ...state } = await win.webContents.executeJavaScript(`
        (async () => {
          // Electron may suspend animation frames when the test window is covered.
          if (!document.querySelector('.first-provider')) await new Promise(resolve => {
            const observer = new MutationObserver(() => {
              if (!document.querySelector('.first-provider')) return
              observer.disconnect()
              resolve()
            })
            observer.observe(document.body, { childList: true, subtree: true })
          })
          const screenMs=Date.now()-Number(${JSON.stringify(process.env.CHATLAS_DEV_STARTED)})
          const api = window.chatlas
          if (${legacy}) {
            localStorage.setItem('chatvas.theme', 'nord')
            await api.saveKey({ profileId: null, label: 'Fixture', key: 'synthetic-fixture' })
          }
          const { currentId } = (await api.list()).value
          const profile = (await api.profiles()).value.find(p => p.label === 'Fixture')
          return { screenMs,currentId, origin: location.origin, theme: localStorage.getItem('chatvas.theme'),
            profileId: profile.id, available: profile.available, mode: (await api.protection()).value }
        })()
      `)
      assert.ok(state.currentId && state.profileId)
      assert.equal(state.theme, 'nord')
      assert.ok(['protected', 'session'].includes(state.mode))
      assert.equal(available, legacy || state.mode === 'protected')
      if (state.mode === 'protected') {
        const directory = join(expected, 'credentials')
        const files = readdirSync(directory)
        assert.equal(files.length, 1)
        const encrypted = readFileSync(join(directory, files[0]))
        const { result } = await safeStorage.decryptStringAsync(encrypted)
        const { credential, ref } = JSON.parse(result)
        assert.equal(credential.profileId, state.profileId)
        assert.equal(credential.key, 'synthetic-fixture')
        state.credentialRef = ref
      }
      win.webContents.session.flushStorageData()
      writeFileSync(join(__dirname, 'startup.json'), JSON.stringify({ name: app.getName(), ...state }))
      clearTimeout(timeout)
      app.quit()
    } catch (error) {
      console.error(error)
      app.exit(1)
    }
  })
})
const { main } = require(join(process.cwd(), 'package.json'))
require(join(process.cwd(), main))
