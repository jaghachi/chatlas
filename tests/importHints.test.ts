import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { defaultGroupName,importTitlePageSize,importTitleQuery,type ImportGroup } from '../src/core/archives'
import { unassigned } from '../src/core/library'
import { Archives } from '../src/main/storage/archives'
import { prepareProjectHints } from '../src/main/storage/projectHints'
import { temporary } from './helpers'

const options={projectId:unassigned,alias:'Hints',linkLegacy:false,restore:false,organization:'folders' as const}
const group=(key:string,examples:string[],label=''):ImportGroup=>({key,count:examples.length,label,
  action:'folder',examples,evidence:'possible',titleCount:0})
const chat=(id:string,title:string,source='g-p-first')=>({id,title,conversation_template_id:source,
  mapping:{q:{parent:null,message:{author:{role:'user'},content:{parts:['Unrelated message subject']}}}}})

test('name hints use distinct titles, preserve phrases and surface supporting examples from beyond the first three chats',()=>{
  const titles=['Welcome','New chat','Budget','Other ideas','solar panel design','Solar panel cost','Solar panel warranty',
    'SOLAR PANEL COST','Inverter review','Replacing the inverter','Inverter Inverter']
  const first=group('one',titles),reverse=group('two',[...titles].reverse())
  const index=prepareProjectHints([first])
  prepareProjectHints([reverse])
  const ranked=(g:ImportGroup)=>g.suggestions?.map(s=>[s.name,s.matches])
  assert.deepEqual(ranked(first),[['Solar panel',3],['Inverter',3]])
  assert.deepEqual(ranked(first),ranked(reverse))
  assert.deepEqual(first.suggestions?.[0]?.examples,['solar panel design','Solar panel cost'])
  assert.deepEqual(first.suggestions?.[1]?.examples,['Inverter review','Replacing the inverter'])
  assert.equal(index.get(first.key)?.length,10)
  assert.equal(first.titleCount,10)
  first.label='Project 01'
  assert.equal(defaultGroupName(first),'Solar panel')
  assert.equal(defaultGroupName(first,false),'Project 01')
})

test('no invented subject from generic, duplicate, private identifier or very sparse titles',()=>{
  const tests=[['Imported conversation','Untitled','New chat','Question about help','Question about setup','General chat'],
    ['Volcano trip','VOLCANO TRIP','Volcano trip  '],['Garden garden garden','Something else'],
    ['a@example.com help','a@example.com review','https://example.org/chat/1','https://example.org/chat/2'],
    ['User g-p-abcdef0123','g-p-abcdef0123 notes','File C:\\project\\data\\crown.exe','C:\\project\\data\\crown.exe'],
    ['c8f36221-f502-44d9-addc-56a3ee0196b3','Review c8f36221-f502-44d9-addc-56a3ee0196b3']]
  for(const titles of tests) {
    const g=group('group',titles)
    prepareProjectHints([g])
    assert.deepEqual(g.suggestions,[])
  }
  const sparse=group('sparse',['Orbit budget','Orbit cost',...Array.from({length:40},(_,i)=>'Examples '+i)])
  prepareProjectHints([sparse])
  sparse.label='Project 01'
  assert.equal(sparse.suggestions?.[0]?.name,'Orbit')
  assert.equal(defaultGroupName(sparse),'Project 01')
})

test('course numbers, Unicode and acronyms survive, common terms lose ties to distinctive topics',()=>{
  const groups=[group('course',['COMP 485 schedule','COMP 485 lectures']),
    group('cafe',['Cafe\u0301 \u202a\u2066notes','CAFÉ costs','Café opening']),
    group('tech',['C++ crash','C++ guide']),group('one',['Camera','Studio','Camera lenses','Studio lights']),
    group('two',['Camera setup','Camera equipment']),group('other',['AI models','AI usage'])]
  prepareProjectHints(groups)
  assert.deepEqual(groups.map(g=>g.suggestions?.[0]?.name),['COMP 485','Café','C++','Studio','Camera','AI'])
  assert.ok(groups.every(g=>g.examples.every(t=>!/\p{Bidi_Control}/u.test(t)&&t.isWellFormed())))
})

test('auto routing keeps explicit names, handles collisions and respects opt-out, edits and saved destinations',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json',api=new Archives(store)
  const records=[chat('1','Garden cost'),chat('2','Garden watering'),chat('3','Garden lighting','g-p-other'),
    chat('4','Garden design','g-p-other'),{...chat('5','Solar panel cost'),project_id:'named'},
    {...chat('6','Solar panel design'),project_id:'named',project_name:'Roof'}]
  writeFileSync(file,JSON.stringify(records))
  const first=await api.preview([file],options)
  assert.deepEqual(first.groups.map(g=>g.name),['Garden','Garden (2)','Roof'])
  assert.equal(first.groups[2]?.suggestions,undefined)
  assert.deepEqual(first.groups[0]?.suggestions,[{name:'Garden',matches:2,examples:['Garden cost','Garden watering']}])
  const numbered=await api.revise(first.stamp,{...options,useSuggestedNames:false})
  assert.deepEqual(numbered.groups.map(g=>g.name),['Project 01','Project 02','Roof'])
  assert.notEqual(first.batch,numbered.batch)
  const separate=await api.revise(numbered.stamp,{...options,organization:'projects'})
  assert.deepEqual(separate.destinations.map(d=>[d.name,d.create]),[['Garden','project'],['Garden (2)','project'],['Roof','project']])
  const projectReview=await api.revise(separate.stamp,{...options,organization:'review',reviewDefault:'projects',
    groups:[{key:'g-p-other',action:'project',name:'Another'}]})
  assert.deepEqual(projectReview.destinations.map(d=>[d.name,d.create]),[['Garden','project'],['Another','project'],['Roof','project']])
  const review=await api.revise(projectReview.stamp,{...options,organization:'review',groups:[
    {key:'g-p-first',action:'folder',name:'Hand picked'},{key:'g-p-other',action:'skip'}]})
  assert.equal(Object.keys(store.organizer().folders).length,0)
  assert.equal(api.apply(review.stamp,true).added,4)
  assert.deepEqual(Object.values(store.organizer().folders).map(f=>f.name).sort(),['Hand picked','Roof'])
  writeFileSync(file,JSON.stringify([...records,chat('7','Garden extension')]))
  const repeat=await api.preview([file],options)
  assert.equal(repeat.groups[0]?.action,'existingFolder')
  assert.equal(repeat.destinations.find(d=>!d.create)?.name,'Hand picked')
  api.cancel()
})

test('a suggestion never claims a source or chosen name first, even when its group sorts first',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json',api=new Archives(store)
  writeFileSync(file,JSON.stringify([chat('1','Garden harvest'),chat('2','Garden watering'),
    {...chat('3','List'),project_id:'late',project_name:'Garden'},chat('4','Notes','g-p-other')]))
  const plan=await api.preview([file],options)
  assert.deepEqual(plan.groups.map(g=>[g.label,g.name]),[
    ['Project 01','Garden (2)'],['Project 02','Project 02'],['Garden','Garden']])
  const edited=await api.revise(plan.stamp,{...options,organization:'review',
    groups:[{key:'late',action:'skip'},{key:'g-p-other',action:'folder',name:'Garden'}]})
  assert.deepEqual(edited.groups.map(g=>g.name),['Garden (2)','Garden',undefined])
  api.cancel()
})

test('title lookup is limited to the current preview, paged by group and independent of message text',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json',api=new Archives(store)
  const records=Array.from({length:importTitlePageSize+1},(_,i)=>({...chat('c'+i,'Map '+i),create_time:10000-i}))
  writeFileSync(file,JSON.stringify([...records,chat('more','Map 12','g-p-second'),chat('free','Map 12','')]))
  const plan=await api.preview([file],options)
  const q={stamp:plan.stamp,search:'ＭＡＰ 12',offset:0}
  assert.ok(importTitleQuery.safeParse(q).success)
  assert.ok(!importTitleQuery.safeParse({...q,search:''}).success)
  assert.ok(!importTitleQuery.safeParse({...q,offset:-1}).success)
  assert.ok(!importTitleQuery.safeParse({...q,search:'x'.repeat(257)}).success)
  assert.equal(plan.groups[0]?.firstChat,9988000)
  assert.equal(plan.groups[0]?.lastChat,10000000)
  assert.deepEqual(api.titles(q),['g-p-first','g-p-second'].map(key=>({key,total:1,titles:['Map 12']})))
  assert.deepEqual(api.titles({...q,search:'unrelated message'}),[])
  const scope={...q,search:'',group:'g-p-first'}
  assert.equal(api.titles(scope)[0]?.titles.length,importTitlePageSize)
  assert.deepEqual(api.titles({...scope,offset:importTitlePageSize})[0]?.titles,['Map 12'])
  const next=await api.revise(plan.stamp,options)
  assert.throws(()=>api.titles(q),{issue:'staleImport'})
  assert.equal(api.apply(next.stamp,true,1).done,false)
  assert.throws(()=>api.titles({...q,stamp:next.stamp}),{issue:'staleImport'})
  api.cancel()
  assert.throws(()=>api.titles({...q,stamp:next.stamp}),{issue:'staleImport'})
})
