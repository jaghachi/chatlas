import assert from 'node:assert/strict'
import test from 'node:test'
import { studioStub } from '../studioStub'
import { stub } from '../stub'
import { branches,compatibility } from './branches'
import { discussion } from './discussion'
import { memory,sharing } from './sharing'
import { visual } from './visual'
import { offline } from './offline'
import { handoff } from './handoff'
import { fixture } from './fixture'
import { site } from '../browserDesktop'
import { serviceJourney } from './services'
import { nativeJourney } from './native'

test(fixture.fixture+' · continuous source workflow',{timeout:600000},async t=>{
  const service=await stub(t)
  const studio=await studioStub(t)
  await compatibility(t,service)
  t.diagnostic('E2E-00 · capacity, discovery, migration, view and registration')
  const state=await branches(t,service,studio)
  try {
    t.diagnostic('E2E-01 and E2E-01a · paths, fresh selection and timeline return')
    const canvas=await visual(t,state,service)
    const notes=await memory(t,state,service)
    await sharing(t,state,notes)
    const outcome=await discussion(t,state,service)
    const hub=await handoff(t,state,notes,canvas,outcome,service)
    await offline(t,state,notes,canvas,outcome,hub,service)
    assert.equal(studio.requests.length,2)
  } finally {if(state.session.db.isOpen) await state.session.close()}
})

test('Canvas and Codex · direct prompts, explicit permission and reopen',{timeout:60000},nativeJourney)

test('Codex and Direct chat tool choices · review, run, restart and reopen',{timeout:90000},async t=>serviceJourney(t,await site(t)))
