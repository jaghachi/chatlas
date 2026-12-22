import { dirname } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Accounts } from '../../src/main/credentials/accounts'
import { OAuth } from '../../src/main/credentials/oauth'
import { Vault } from '../../src/main/credentials/vault'
import { API } from '../../src/main/providers/http'
import { OpenAIConnections } from '../../src/main/providers/openai'
import { Responses } from '../../src/main/providers/responses'
import { temporary } from '../helpers'
import { button,desktop,temporaryProfile } from '../harness'
import { stub } from '../stub'
import { Samples } from './samples'

test('account reorder and local model changes during typing',{timeout:120000},async t=>{
  const data=new Samples('providers')
  const {store,filename}=temporary(t)
  const unexpected=async()=>assert.fail('Unexpected OAuth request')
  const vault=new Vault(dirname(filename),{isEncryptionAvailable:()=>false,getSelectedStorageBackend:()=>'basic_text',
    encryptString:()=>assert.fail(),decryptString:()=>assert.fail()})
  let hold=Promise.withResolvers<Response>()
  let queries=0
  const model='gpt-6.3-astra'
  const listed=(context:number)=>Response.json({data:[{id:model,context_window:context}]})
  const responses=new Responses(async (url,options)=>{
    queries++
    assert.equal(url,API+'/models')
    assert.equal(options.body,undefined)
    const token=new Headers(options.headers).get('Authorization')
    if(token==='Bearer fixture-key-one') return hold.promise
    assert.equal(token,'Bearer fixture-key-two')
    return listed(96000)
  })
  const cloud=new OpenAIConnections(store,vault,responses,new Accounts(store,vault,new OAuth(unexpected,unexpected)))
  try {
    const a=cloud.saveKey({profileId:null,label:'One',key:'fixture-key-one'})
    const b=cloud.saveKey({profileId:null,label:'Two',key:'fixture-key-two'})
    for(let i=0;i<30;i++) {
      hold=Promise.withResolvers<Response>()
      const start=performance.now()
      const pending=cloud.catalog(a.id)
      await cloud.catalog(b.id)
      hold.resolve(listed(i%2?320000:48000))
      await pending
      assert.equal(cloud.resolve(a.id,model).context,i%2?320000:48000)
      assert.equal(cloud.resolve(b.id,model).context,96000)
      data.since('twoCatalogs',start)
    }
    assert.equal(queries,60)
  } finally {cloud.close()}
  const service=await stub(t)
  const {page,close}=await desktop(temporaryProfile(t))
  try {
    const meter=page.getByRole('meter')
    await meter.waitFor()
    const picker=page.getByLabel('Model',{exact:true})
    const draft=page.locator('.composer textarea')
    let expected=''
    for(let i=0;i<30;i++) {
      const option='test:'+(i%2+1)
      await picker.selectOption(option)
      const context=service.context=i%2?32768:16384
      service.digest=i%2?'2':'3'
      const gate=Promise.withResolvers<void>()
      service.pause=gate.promise
      const start=performance.now()
      try {
        await button(page,'Refresh models').click()
        const key=performance.now()
        expected+='x'
        await draft.press('x')
        data.since('typingDuringRefresh',key)
        assert.equal(await draft.inputValue(),expected)
      } finally {gate.resolve()}
      await page.waitForFunction(context=>{
        const text=document.querySelector('.context-meter')?.getAttribute('title')
        return text?.includes(context.toLocaleString()+' total')
      },context)
      assert.equal(await picker.inputValue(),option)
      data.since('refreshToMeter',start)
    }
    assert.equal(service.requests.length,0)
    data.add('localCatalogQueries',service.tags)
    data.add('localDetailQueries',service.shows)
    data.add('inferenceCalls',service.requests.length)
    data.finish()
  } finally {await close()}
})
