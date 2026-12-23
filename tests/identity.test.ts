import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { testEnvironment } from './harness'

test('npm, the root lockfile and Electron agree on the Chatlas identity', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  assert.equal(manifest.name, 'chatlas')
  assert.equal(manifest.productName, 'Chatlas')
  const fork = 'https://github.com/jaghachi/chatlas'
  assert.equal(manifest.homepage, fork + '/tree/work')
  assert.equal(manifest.repository.url, fork + '.git')
  for (const file of ['README.md', 'docs/index.html']) {
    const source = readFileSync(file, 'utf8')
    assert.ok(source.includes(manifest.homepage))
    assert.ok(source.toLowerCase().includes('https://github.com/kaleab-ayenew/chatvas'))
    assert.doesNotMatch(source, /jaghachi\/chatvas/i)
  }
  assert.equal(lock.name, manifest.name)
  assert.equal(lock.packages[''].name, manifest.name)
})

test('Chatlas test settings override previously documented environment variables', () => {
  const legacy = { CHATVAS_EXE: 'old', CHATVAS_TEST_MODEL: 'one', CHATVAS_TEST_SECOND_MODEL: 'two' }
  assert.deepEqual(testEnvironment(legacy), { exe: 'old', model: 'one', secondModel: 'two' })
  assert.deepEqual(testEnvironment({ ...legacy, CHATLAS_EXE: '', CHATLAS_TEST_MODEL: 'new',
    CHATLAS_TEST_SECOND_MODEL: 'other' }), { exe: '', model: 'new', secondModel: 'other' })
})
