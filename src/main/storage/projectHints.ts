import type { ImportGroup,NameSuggestion } from '../../core/archives'

// These words rarely identify a project by themselves. Keep terms like "design"
// in phrases ("circuit design") but never join words across a gap in a title.
const ignore=new Set(('a about an and are as at be by can could did do does for from have how i if in into is it me my need of on or our '+
  'please should that the this to using vs what when where which why will with would you your '+
  'chat chats chatgpt conversation conversations imported new untitled').split(' '))
const generic=new Set(('advice analysis answer answers assistance best change changes check code comparison create '+
  'design discussion error example examples explain explanation file files fix fixing general guide hello help idea ideas improve '+
  'issue issues list meaning notes overview plan planning problem problems project projects question questions '+
  'report request review setup solution solutions summary support test testing tips troubleshooting update updates').split(' '))
const key=(s:string)=>s.normalize('NFKC').toLowerCase()
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0
// Prefer natural casing over long all-caps words when both occur. Short
// acronyms such as CAD still win over Cad. File order must not decide.
const prefer=(a:string,b:string)=>{
  const caps=(s:string)=>Number(/\p{Lu}{4,}/u.test(s))
  return (caps(a)-caps(b)||compare(a,b))<0?a:b
}

function phrases(title:string) {
  const found=new Map<string,string>()
  // Exclude common paths, contact details and IDs from name candidates.
  const text=title.normalize('NFKC').replace(/\S+/gu,part=>
    /[@/\\]|www\.|g-p-|[a-f0-9]{12}|[0-9a-f]{8}-[0-9a-f]{4}-|\w+_\w+/iu.test(part)?'|':part)
  let run:string[]=[],end=0
  for(const match of text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[-.'’][\p{L}\p{M}\p{N}]+)*(?:\+\+|#)?/gu)) {
    const token=match[0],word=token.toLowerCase()
    if(text.slice(end,match.index).trim())run=[]
    end=match.index+token.length
    const courseNumber=/^\d{2,4}[a-z]?$/i.test(token)&&/^[A-Z]{2,6}$/.test(run.at(-1)??'')
    if(ignore.has(word)||token.length>36||(!courseNumber&&(!/\p{L}/u.test(token)||token.length<2||/\d{5}/.test(token)))) {
      run=[]
      continue
    }
    run.push(token)
    if(run.length>3)run.shift()
    for(let n=1;n<=run.length;n++) {
      if(n===1&&(courseNumber||/^[a-z]{2}$/.test(token)))continue
      const words=run.slice(-n)
      if(words.every(w=>generic.has(w.toLowerCase())))continue
      const phrase=words.join(' ')
      if(phrase.length<=64)found.set(phrase.toLowerCase(),phrase)
    }
  }
  return found
}

function distinctTitles(titles:string[]) {
  const unique=new Map<string,string>()
  for(const raw of titles) {
    const title=raw.toWellFormed().replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu,' ').trim()
    const id=key(title)
    if(!id)continue
    unique.set(id,prefer(unique.get(id)??title,title))
  }
  return [...unique.values()]
}

type Candidate=NameSuggestion & {id:string;score:number}
function recurringPhrases(titles:string[]) {
  const candidates=new Map<string,Candidate>()
  for(const title of titles) {
    for(const [id,text] of phrases(title)) {
      const name=text.replace(/^\p{Ll}(?!\p{Lu})/u,c=>c.toUpperCase())
      const c=candidates.get(id)??{id,name,matches:0,score:0,examples:[] as string[]}
      c.matches++
      c.name=prefer(name,c.name)
      if(c.examples.length<2)c.examples.push(title)
      candidates.set(id,c)
    }
  }
  return [...candidates.values()].filter(c=>c.matches>=2)
}

export function prepareProjectHints(groups:ImportGroup[]) {
  const index=new Map<string,string[]>()
  const frequency=new Map<string,number>()
  const recurring=new Map<ImportGroup,Candidate[]>()
  for(const group of groups) {
    const titles=distinctTitles(group.examples)
    index.set(group.key,titles)
    group.titleCount=titles.length
    const descriptive=titles.filter(t=>!/^(?:new chat|untitled(?: chat)?|imported conversation|chatgpt)$/.test(key(t)))
    group.examples=descriptive.slice(0,2)
    if(group.label)continue
    const candidates=descriptive.length>1?recurringPhrases(descriptive):[]
    recurring.set(group,candidates)
    for(const {id} of candidates)frequency.set(id,(frequency.get(id)??0)+1)
  }
  for(const [group,ranked] of recurring) {
    // Count each phrase once per distinct title. Favor a recurring phrase
    // over its component words and downweight terms shared by many groups.
    for(const c of ranked) {
      const words=c.id.split(' ').length
      c.score=c.matches*[1,1.7,2.1][words-1]!/Math.cbrt(frequency.get(c.id)!)
    }
    ranked.sort((a,b)=>b.score-a.score||b.matches-a.matches||compare(a.id,b.id))
    const picks:Candidate[]=[]
    for(const c of ranked) {
      if(picks.some(p=>p.id.split(' ').some(word=>c.id.split(' ').includes(word))))continue
      picks.push(c)
      if(picks.length===3)break
    }
    group.suggestions=picks.map(({name,matches,examples})=>({name,matches,examples}))
  }
  return index
}
