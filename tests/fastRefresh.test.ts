import assert from 'node:assert/strict'
import { test } from 'node:test'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

test('Vite accepts Fast Refresh for the canvas, composer and tool components', async t => {
  const server = await createServer({
    configFile: false,
    plugins: [react()],
    cacheDir: 'node_modules/.vite-test',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false }
  })
  t.after(() => server.close())

  // The browser runtime registers a callback on window when it loads.
  if (typeof window === 'undefined') {
    Object.assign(globalThis, { window: {} })
    t.after(() => { Reflect.deleteProperty(globalThis, 'window') })
  }
  const refresh = await server.ssrLoadModule('/@react-refresh')
  const components = ['ContextMeter', 'Tree', 'RuntimePicker', 'ToolAccess', 'ManualWire',
    'ChatNode', 'MaterialNode', 'FloatingPrompt']
  for (const name of components) {
    await t.test(name, async () => {
      const url = `/src/renderer/src/components/${name}.tsx`
      await server.transformRequest(url)
      const module = await server.environments.client.moduleGraph.getModuleByUrl(url)
      assert.ok(module?.isSelfAccepting, 'The component must accept hot updates directly')

      // Re-evaluate just this file, keeping its dependencies cached as on a hot update.
      const before = await server.ssrLoadModule(url)
      const after = await server.ssrLoadModule(url + '?updated')
      assert.notEqual(before, after)
      assert.equal(refresh.validateRefreshBoundaryAndEnqueueUpdate(url, before, after), undefined)
    })
  }
})
