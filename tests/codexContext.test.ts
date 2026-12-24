import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { inputBudget, modelBudget } from '../src/core/capabilities'
import { list } from '../src/main/runtime/catalog'
import type { Launch } from '../src/main/runtime/launch'
import type { Configuration } from '../src/main/runtime/policy'
import type { Stdio } from '../src/main/runtime/stdio'

const scope='a'.repeat(64)
const config={revision:'stable',references:[]} as unknown as Configuration
const model=(id:string)=>({id:'picker-'+id,model:id,hidden:false,inputModalities:['text'],
  supportedReasoningEfforts:[{reasoningEffort:'medium'}],defaultReasoningEffort:'medium'})
const capacity=(slug:string,context_window=272_000)=>({slug,visibility:'list',context_window,
  max_context_window:872_000,effective_context_window_percent:95})

function server(...data:Record<string,unknown>[]) {
  return {signal:new AbortController().signal,async call(method:string,params:Record<string,unknown>){
    assert.equal(method,'model/list')
    assert.equal(params.includeHidden,false)
    return {data,nextCursor:null}
  }} as unknown as Stdio
}

// Keep the real CLI, account and network out of these tests. Only the Node
// executable writes the synthetic diagnostic response to a real stdio pipe.
function diagnostic(output:unknown,exitCode=0) {
  const calls:Parameters<Launch>[]=[]
  const launch:Launch=(file,args,options)=>{
    calls.push([file,args,options])
    const raw=typeof output==='string'?output:JSON.stringify(output)
    return spawn(process.execPath,['-e','process.stdout.write(process.argv[1]);process.exitCode=Number(process.argv[2])',
      raw,String(exitCode)],options)
  }
  return {file:process.execPath,cwd:process.cwd(),launch,calls}
}

test('Codex supplements listed models with their own context windows and reuses them at dispatch',async()=>{
  const io=server(model('small'),model('large'),{...model('hidden'),hidden:true})
  const source=diagnostic({models:[capacity('large',500_000),capacity('extra'),capacity('hidden'),
    {...capacity('small'),model_messages:'SECRET_INSTRUCTIONS',default_reasoning_level:'unsupported'}]})
  const first=await list(io,scope,config,source)
  assert.deepEqual(first.catalog.models,['small','large'])
  const {small,large}=first.catalog.capabilities!
  assert.ok(small && large)
  assert.equal(small.runtimeContext,272_000)
  assert.equal(small.maxContext,872_000)
  assert.equal(small.effectivePercent,95)
  assert.equal(small.defaultEffort,'medium')
  assert.equal(large.runtimeContext,500_000)
  assert.equal(inputBudget(modelBudget(small,false)),258_400)
  assert.equal(inputBudget(modelBudget(large,false)),475_000)
  assert.doesNotMatch(JSON.stringify(first.catalog),/SECRET_INSTRUCTIONS|unsupported|extra/)
  const again=await list(io,scope,config,first.windows)
  assert.deepEqual(again.bindings,first.bindings)
  assert.deepEqual(again.catalog.capabilities,first.catalog.capabilities)
  assert.equal(source.calls.length,1)
  const [file,args,options]=source.calls[0]!
  assert.equal(file,source.file)
  assert.deepEqual(args,['debug','models'])
  assert.equal(options.cwd,source.cwd)
  assert.equal(options.shell,false)
  assert.equal(options.env?.OPENAI_API_KEY,undefined)
  assert.equal(options.env?.NODE_OPTIONS,undefined)
})

test('Codex gives configured and App Server windows precedence over diagnostic metadata',async()=>{
  const io=server({...model('alpha'),contextWindow:96_000,maxContextWindow:128_000,
    effectiveContextWindowPercent:90},model('beta'))
  const source=diagnostic({models:[capacity('alpha'),capacity('beta')]})
  const first=await list(io,scope,config,source)
  assert.equal(first.catalog.capabilities!.alpha!.runtimeContext,96_000)
  assert.equal(first.catalog.capabilities!.alpha!.maxContext,128_000)
  assert.equal(first.catalog.capabilities!.alpha!.effectivePercent,90)
  assert.equal(first.catalog.capabilities!.beta!.runtimeContext,272_000)
  const configured=await list(io,scope,{...config,context:64_000},first.windows)
  assert.equal(configured.catalog.capabilities!.alpha!.runtimeContext,64_000)
  assert.equal(configured.catalog.capabilities!.beta!.runtimeContext,64_000)
  assert.notEqual(configured.bindings.get('alpha'),first.bindings.get('alpha'))
})

test('Codex skips hidden, mismatched, missing and invalid capacity rows without losing eligible models',async()=>{
  const ids=['hidden','missing','wrong-id','string','fraction','negative','max-only','inverted','duplicate']
  const source=diagnostic({models:[null,{...capacity('hidden'),visibility:'hide'},capacity('picker-wrong-id'),
    {...capacity('string'),context_window:'272000'},capacity('fraction',3.5),capacity('negative',-100),
    {slug:'max-only',visibility:'list',max_context_window:872_000},capacity('inverted',900_000),
    capacity('duplicate'),capacity('duplicate',500_000),
    {...capacity('valid'),default_context_window:180_000,effective_context_window_percent:101}]})
  const {catalog}=await list(server(...ids.map(model),model('valid')),scope,config,source)
  assert.deepEqual(catalog.models,[...ids,'valid'])
  assert.equal(catalog.capabilities!.valid!.runtimeContext,180_000)
  assert.equal(catalog.capabilities!.valid!.effectivePercent,undefined)
  for(const id of ids){
    const caps=catalog.capabilities![id]!
    assert.equal(caps.runtimeContext,undefined,id)
    assert.equal(modelBudget(caps,false).context,16_384,id)
  }
})

test('Codex still offers the App Server catalog when diagnostics are unavailable or malformed',async()=>{
  const io=server(model('alpha'))
  const valid={models:[capacity('alpha')]}
  const baseline=await list(io,scope,config)
  for(const source of [diagnostic('{broken'),diagnostic({models:{}}),diagnostic(valid,2),
    {...diagnostic(valid),launch:()=>{throw Error('unavailable')}}]){
    const data=await list(io,scope,config,source)
    assert.deepEqual(data.catalog.models,['alpha'])
    assert.deepEqual(data.bindings,baseline.bindings)
    assert.equal(modelBudget(data.catalog.capabilities!.alpha!,false).context,16_384)
  }
})
