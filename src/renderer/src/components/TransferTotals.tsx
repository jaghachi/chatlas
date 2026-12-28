import {type TransferProgress} from '../../../core/transfers'

const number=(n:number)=>n.toLocaleString()
export function TransferTotals({progress:p}:{progress:TransferProgress}){
  const pending=[['waiting',p.pending],['writing',p.writing],['checking receipt',p.verify],['failed',p.failed],
    ['conflicts',p.conflict],['cancelled',p.cancelled],['skipped',p.skipped],['duplicates',p.duplicate],['need review',p.review],
    ['paused destinations',p.paused],['blocked destinations',p.blocked]] as const
  return <div className="transfer-totals">
    <div className="import-heading"><strong>{p.label} · {p.percent}%</strong><span>GBrain accepted {number(p.accepted)} of {number(p.total)} {p.mixed?'records':'messages'}</span></div>
    <progress aria-label="Accepted by GBrain" max={p.total||1} value={p.accepted}/>
    {p.mixed&&<p>{number(p.messages)} messages · {number(p.summaries)} summaries · {number(p.memories)} memories</p>}
    {pending.some(([,n])=>n>0)&&<p>{pending.filter(([,n])=>n).map(([s,n])=>number(n)+' '+s).join(' · ')}</p>}
    {p.accepted>0&&<p>{p.indexed?number(p.indexed)+' of '+number(p.accepted)+' confirmed indexed':'Indexing unconfirmed'}
      {p.embedded?' · '+number(p.embedded)+' embedded':''}
      {p.indexed<p.accepted?' · GBrain hasn’t confirmed search readiness for every accepted record.':''}</p>}
  </div>
}
