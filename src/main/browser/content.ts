import type { WebContents } from 'electron'
import { check } from '../../core/errors'
import type { BrowserInput } from '../../core/browser'
import { scrub } from '../tools/target'

// Serialized into a separate JavaScript world with no preload or desktop
// APIs. Only fixed operations can cross this boundary, never model scripts.
function inspectPage(args:BrowserInput,phase:'describe'|'act',token:string){
  const state=globalThis as unknown as {chatlas?:{token:string;elements:Element[];labels:string[];targets:string[];location:string}}
  const clean=(s:string)=>s.replace(/\s+/g,' ').trim().slice(0,96)
  const hidden=(e:Element)=>!!e.closest('script,style,noscript,template,svg,canvas,iframe,object,embed,[hidden],[aria-hidden="true"]')
  const visible=(e:Element)=>!hidden(e) && !!e.getClientRects().length && getComputedStyle(e).visibility==='visible'
  const sensitive=(e:Element)=>e instanceof HTMLInputElement && !['text','search','url'].includes(e.type) ||
    !!e.closest('[contenteditable],form:has(input[type=password])') ||
    /pass(word)?|login|secret|token|account|email|credit|card|cvc|otp|one-time|security|payment|pin\b|auth|username/i.test(
      ['id','name','type','autocomplete','placeholder','aria-label'].map(k=>e.getAttribute(k)).join(' '))
  const label=(e:Element)=>clean(e.tagName.toLowerCase()+' '+(e.getAttribute('aria-label')||e.getAttribute('placeholder')||
    (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || !(e instanceof HTMLElement)?'':e.innerText) ||
    e.getAttribute('role')||''))
  // Keep full targets inside this isolated world. A link or form with the
  // same caption but a changed destination needs another read and approval.
  const destination=(e:Element)=>{
    const anchor=e.closest('a')
    const form=e instanceof HTMLButtonElement || e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement?e.form:e.closest('form')
    const target=anchor?.href || (form && ((e.hasAttribute('formaction') &&
      (e instanceof HTMLButtonElement || e instanceof HTMLInputElement) && e.formAction) || form.action))
    let origin=''
    if(target){
      try{
        const url=new URL(target)
        if(!/^https?:$/.test(url.protocol) || url.username || url.password)return
        origin=url.origin
      }catch{return}
    }
    const key=JSON.stringify([target,anchor?.target,anchor?.download,form?.action,form?.method,form?.target,form?.enctype,
      ...['name','type','formmethod','formtarget','formenctype','onclick','aria-disabled'].map(k=>e.getAttribute(k))])
    return {origin,key}
  }
  const privatePage=document.querySelector('input[type=password],input[autocomplete~="one-time-code"],'+
    'input[autocomplete*="cc-"],input[autocomplete~="current-password"],input[autocomplete~="new-password"]')
  if(privatePage){
    state.chatlas=undefined
    if(args.action==='click'||args.action==='fill')return null
    return {restricted:true}
  }
  if(args.action==='scroll' && phase==='act')scrollBy(0,(args.direction==='up'?-1:1)*innerHeight*.8)
  if(args.action==='click'||args.action==='fill'){
    const i=args.element-1,previous=state.chatlas
    const e=previous?.elements[i]
    if(!previous || previous.token!==token || !e || !e.isConnected || previous.location!==location.href ||
       !visible(e) || label(e)!==previous.labels[i] || sensitive(e) || !(e instanceof HTMLElement))return null
    const dest=destination(e)
    if(!dest || dest.key!==previous.targets[i] || e.matches(':disabled,[aria-disabled="true"]'))return null
    if(phase==='describe')return {label:label(e),to:dest.origin}
    state.chatlas=undefined
    if(args.action==='click')e.click()
    else{
      if(!(e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement)||e.readOnly || e.disabled)return null
      e.focus()
      e.value=args.text
      e.dispatchEvent(new Event('input',{bubbles:true}))
      e.dispatchEvent(new Event('change',{bubbles:true}))
    }
    return {ok:true}
  }
  const elements=Array.from(document.querySelectorAll('a[href],button,input,textarea,[role=button],[role=link]'))
    .filter(e=>visible(e) && !sensitive(e) && !!destination(e)).slice(0,100)
  const labels=elements.map(label)
  state.chatlas={elements,labels,targets:elements.map(e=>destination(e)!.key),token,location:location.href}
  const tree=document.createTreeWalker(document.body ?? document.documentElement,NodeFilter.SHOW_TEXT)
  const words:string[]=[]
  let count=0,size=0
  while(tree.nextNode() && count++<12000 && size<7200){
    const e=tree.currentNode.parentElement
    if(!e || !visible(e) || sensitive(e) || e.closest('input,textarea,select,option,code,pre,[contenteditable]'))continue
    const value=tree.currentNode.textContent?.trim().replace(/\s+/g,' ').slice(0,1024)
    if(value){words.push(value);size+=value.length}
  }
  return {labels,text:words.join(' ').slice(0,7200)}
}
export function publicText(text:string){
  return scrub(text).replace(/(?:https?:\/\/|www\.)[^\s]+/gi,'[link]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[email]')
    .replace(/\b(?:\d[ -]?){10,19}\b/g,'[number]').replace(/[a-zA-Z0-9_=-]{40,}/g,'[redacted]')
    .replace(/[\p{C}]/gu,' ').trim()
}
export async function pageOperation(wc:WebContents,action:BrowserInput,phase:'act'|'describe',token:string){
  const code='('+inspectPage.toString()+')('+[action,phase,token].map(v=>JSON.stringify(v)).join(',')+')'
  const result=await wc.executeJavaScriptInIsolatedWorld(1109,[{code}])
  check(result && typeof result==='object','browserChanged')
  if(result.restricted)return {text:'Private sign-in or payment page. Ask the user to take control.'}
  if(phase==='describe'){
    check(typeof result.label==='string','browserChanged')
    return {text:publicText(result.label)+(result.to?' · '+new URL(result.to).origin:'')}
  }
  if(result.ok)return {text:'Action sent. Read the page again before choosing the next control.'}
  check(Array.isArray(result.labels) && typeof result.text==='string','browserChanged')
  return {text:publicText(result.text)+'\n'+result.labels.map((s:string,i:number)=>'['+(i+1)+'] '+publicText(s)).join('\n')}
}
