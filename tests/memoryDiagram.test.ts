import assert from 'node:assert/strict'
import test from 'node:test'
import { cite, quoteEvidence, type Evidence, type MemoryMapInfo } from '../src/core/library'
import { contextRows, projectRows, recallRows, skippedRows } from '../src/renderer/src/components/memoryDiagram'

const source=cite('one','tip','message','First answer')
const info:MemoryMapInfo={
  project:{id:'local',name:'Design',revision:1,recall:true,personal:false},
  chats:[{id:'two',title:'Other chat',mainId:'second'},{id:'one',title:'Original chat',mainId:'tip',mainText:'First answer'},
    {id:'no-tip',title:'Search only',mainId:null}],
  memories:[{id:'memory',projectId:'local',conversationId:'one',revision:2,scope:'project',kind:'fact',
    text:'Revised text',status:'accepted',sources:[source],owner:'Owner',effectiveAt:1}],
  truncated:false
}
const evidence:Evidence={source:cite('one','memory','memory','First answer',1),label:'Project fact',
  text:'First answer',required:false,reason:'Verified fact',estimate:50}

test('the project diagram groups sources by chat and distinguishes inactive entries and search-only chats',()=>{
  const rows=projectRows(info)
  assert.deepEqual(rows.map(r=>r.id),['memory','tip','second'])
  assert.equal(rows[1]!.text,'First answer')
  assert.ok(rows.every(r=>!r.inactive))
  assert.ok(projectRows({...info,project:{...info.project,recall:false}}).every(r=>r.inactive))
  assert.equal(projectRows({...info,memories:[{...info.memories[0]!,status:'review'}]})[0]!.inactive,true)
})

test('recorded evidence keeps the exact excerpt and cannot link to a different revision',()=>{
  const plan={included:[evidence],omitted:[{id:'tip',reason:'Already represented'}],policy:'snapshot'}
  const historical=recallRows(plan,info)[0]!
  assert.equal(historical.text,evidence.text)
  assert.deepEqual(historical.links,[])
  const matching={...info,memories:[{...info.memories[0]!,revision:1}]}
  assert.deepEqual(recallRows(plan,matching)[0]!.links,[source])
  assert.ok(!JSON.stringify(skippedRows(plan)).includes('First answer'))
  assert.equal(skippedRows(plan)[0]!.label,'Already represented')
})

test('chat context identifies pins and summaries without duplicating recall or the final prompt',()=>{
  const rows=contextRows([
    {id:'pin',pinned:true,role:'user',content:'Keep this exact'},
    {id:null,summaryOf:['a','b'],role:'assistant',content:'A and B'},
    quoteEvidence(evidence),{id:null,role:'user',content:'A prompt'}
  ],'one')
  assert.deepEqual(rows.map(r=>r.label),['Pinned message','Summary'])
  assert.deepEqual(rows[1]!.links,[{id:'a',conversationId:'one'},{id:'b',conversationId:'one'}])
})
