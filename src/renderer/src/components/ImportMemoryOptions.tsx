import {useEffect,useState} from 'react'
import {initialImportMemory,type ImportMemoryOptions} from '../../../core/archives'
import type {MemorySettings} from '../../../core/memory'
import {unwrap} from '../workspace'
import type {MemoryTarget} from './MemorySettings'

type Props={
  value?:ImportMemoryOptions
  change:(value?:ImportMemoryOptions)=>void
  configure:(target:MemoryTarget)=>void
  project:string
}

export function ImportMemoryChoices({value,change,configure,project}:Props){
  const [config,show]=useState<MemorySettings>()
  const [error,fail]=useState(false)
  const enabled=!!value
  useEffect(()=>{
    if(!enabled)return
    let active=true
    void window.chatlas.memoryAdmin({op:'status'}).then(unwrap).then(c=>{if(active){show(c);fail(false)}})
      .catch(()=>{if(active)fail(true)})
    return ()=>{active=false}
  },[enabled])
  const personal=config?.connections.find(c=>c.owner==='personal'&&c.id===config?.defaults.policy?.personal)
  const service=config?.provisioning
  const toggle=(key:Exclude<keyof ImportMemoryOptions,'mode'>,label:string,hint:string)=>value&&
    <label className="import-type"><input type="checkbox" checked={value[key]} aria-label={label}
      onChange={e=>change({...value,[key]:e.target.checked})}/><span>{label}<small>{hint}</small></span></label>
  return <section className="import-section" aria-label="Memory integration">
    <div className="import-heading"><h3>Memory integration</h3><small>Optional</small></div>
    <label className="import-type" data-selected={enabled}><input type="checkbox" checked={enabled}
      onChange={e=>change(e.target.checked?{...initialImportMemory,mode:'automatic',allBranches:true,provision:true}:undefined)}/>Transfer imported conversations to GBrain</label>
    {value&&<>
      <p>Save chats locally → Link projects → Review messages → Transfer → Summary. Imported messages stay local until you approve the preview.</p>
      <div className="import-options" role="group" aria-label="GBrain setup mode">
        <button aria-pressed={value.mode==='automatic'} onClick={()=>change({...value,mode:'automatic',provision:true})}>
          <span><strong>Automatic preparation</strong>Check access and prepare a preview after saving. Ask before creating private sources.</span></button>
        <button aria-pressed={value.mode==='guided'} onClick={()=>change({...value,mode:'guided',provision:false})}>
          <span><strong>Guided setup</strong>Stop after each step so you can choose when to continue.</span></button>
      </div>
      <p>Each project uses its own source. Unassigned chats use Personal. New projects inherit workspace capture settings. Automatic recall stays unchanged.</p>
      <div className="import-grid">
        {toggle('users','Include eligible user messages','Visible imported text and voice transcripts.')}
        {toggle('assistants','Include eligible assistant responses','Quoted as unverified evidence, never approved facts.')}
        {toggle('allBranches','Include all completed branches','Count shared messages once. Alternative replies can disagree. Your main path stays unchanged.')}
        {!value.allBranches&&toggle('unambiguous','Propose completed single paths','Only when there is no main path. Choose ambiguous branches during review.')}
        {value.mode==='guided'&&toggle('provision','Automatically create missing GBrain project sources','Requires approval on the next step. Personal is separate.')}
      </div>
      {!value.users&&!value.assistants&&<p>No roles selected. Only the local import will run.</p>}
      <p>{config?<>Default · {config.defaults.provider==='native'?'Chatlas Native':config.defaults.provider==='gbrain'?'GBrain':'Disabled'} · Personal · {personal?.state??'unassigned'}<br/>
        Provisioning · {!service?'not configured':!service.active?'inactive server':!service.unlocked?'locked':'configured · availability checked on request'}</>:
        error?'Settings unavailable. You can still import locally.':'Checking local settings…'}</p>
      <div className="time-buttons">
        <button onClick={()=>configure({project,tab:'Connections'})}>Configure GBrain and provisioning</button>
        <button onClick={()=>configure({project,tab:'Preferences'})}>Review memory preferences</button>
      </div>
    </>}
  </section>
}
