import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generator } from './samples'

export const count=1000
export const perChat=100
export function fixture(dir:string) {
  const next=generator()
  return Array.from({length:10},(_,shard)=>{
    const rows=Array.from({length:count/10},(_,i)=>{
      const chat=shard*(count/10)+i
      const mapping=Object.fromEntries(Array.from({length:perChat},(_,n)=>{
        // The last two cards at 98/99 are a sibling of 96/97.
        const parent=n===0 ? null:'m'+(n===98?95:n-1)
        const text='Archive '+Math.floor(next()*1000000)+' branch '+n+(n===99?' RECORD'+String(chat).padStart(5,'0')+'END':'')
        return ['m'+n,{parent,message:{author:{role:n%2?'assistant':'user'},content:{parts:[text]},
          create_time:1696118400+chat*100+n}}]
      }))
      return {id:'row-'+chat,title:'Archive '+chat,current_node:'m97',mapping}
    })
    const file=join(dir,'conversations-'+shard+'.json')
    writeFileSync(file,JSON.stringify(rows))
    return file
  })
}
