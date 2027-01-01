import type { DatabaseSync } from 'node:sqlite'
import { unassigned,type Citation } from '../../core/library'
import { dependencies } from './memoryLineage'
import { refreshMoveLinks } from './moveLinks'

// This scan has no provider, credential store or queue handle. Never infer a
// grant or approval from a title, the current project or a remote receipt.
export function repairMoveBatch(db:DatabaseSync,limit=64){
  const progress=db.prepare('SELECT * FROM memory_move_repair').get()!
  if(progress.done)return false
  const rows=db.prepare(`WITH candidates(id,chat) AS (
      SELECT id,conversationId FROM restricted_items WHERE reason='moved' AND id>?
      UNION SELECT m.id,c.id FROM memory m JOIN conversations c ON m.conversationId=c.id
        WHERE m.id>? AND m.status='review' AND c.epoch>1
    ) SELECT s.*,c.epoch,c.projectId,m.revision,m.sources,m.status,m.text,m.kind,r.reason
      FROM candidates s JOIN conversations c ON s.chat=c.id
      LEFT JOIN memory m ON s.id=m.id AND m.conversationId=s.chat AND m.status IN ('review','accepted','proposal')
      LEFT JOIN restricted_items r ON r.id=s.id
      ORDER BY s.id LIMIT ?`).all(progress.cursor!,progress.cursor!,limit)
  const proof=db.prepare(`SELECT 1 FROM dependent_sources d JOIN attempts a ON d.id=a.answerId
      JOIN effective_inputs i ON i.attemptId=a.attemptId,json_each(i.data,'$.recall.included') e
    WHERE d.sourceId=? AND d.sourceChat=? AND a.status='completed' AND i.conversationId=d.conversationId
      AND json_extract(e.value,'$.source.kind')='memory' AND json_extract(e.value,'$.source.id')=d.sourceId
      AND json_extract(e.value,'$.source.conversationId')=d.sourceChat AND json_extract(e.value,'$.source.revision')=?
      AND json_extract(e.value,'$.source.start')=0 AND json_extract(e.value,'$.source.end')=?
      AND json_extract(e.value,'$.text')=? LIMIT 1`)
  const unsafe=db.prepare(`SELECT 1 FROM forgotten WHERE id=?1 UNION ALL SELECT 1 FROM memory_withdrawals WHERE localId=?1
    UNION ALL SELECT 1 FROM restricted_items WHERE id=?1 AND reason NOT IN ('moved','movePending')
    UNION ALL SELECT 1 FROM deletion_log WHERE kind='memory' AND id=?1
    UNION ALL SELECT 1 FROM tool_cards WHERE cardId=?1
    UNION ALL SELECT 1 FROM attempts a WHERE a.answerId=?1 AND EXISTS
      (SELECT 1 FROM invocations WHERE attempt=a.attemptId UNION ALL SELECT 1 FROM tool_steps WHERE attempt=a.attemptId)`)
  const mark=db.prepare(`INSERT INTO memory_move_items VALUES (?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET approval=excluded.approval WHERE memory_move_items.revision=excluded.revision`)
  const convert=db.prepare("UPDATE restricted_items SET reason='movePending' WHERE id=? AND reason='moved'")
  let skipped=0
  const seen:string[]=[]
  for(const row of rows){
    const id=String(row.id),chat=String(row.chat)
    const edges=dependencies(db,[id],true,true)
    const refs:Citation[]=JSON.parse(String(row.sources??'[]'))
    const legacy=Number(row.epoch)>1 && !db.prepare('SELECT 1 FROM memory_moves WHERE chat=? AND epoch=2').get(chat)
    const cross=edges.some(d=>d.chat!==d.parentChat)
    const invalid=row.projectId===unassigned || !legacy && row.reason!=='moved' ||
      row.reason==='moved'&&!cross || edges.some(d=>!d.project||d.connection) ||
      refs.some(s=>!edges.some(d=>d.parent===id && d.chat===s.conversationId && d.id===s.id)) ||
      [id,...edges.map(d=>String(d.id))].some(key=>unsafe.get({'1':key}))
    if(invalid){skipped++;continue}
    const approved=row.status==='review' && !['proposal','unresolved'].includes(String(row.kind)) &&
      proof.get(id,chat,row.revision!,String(row.text).length,row.text!)
    const approval=approved?'verified':row.status==='review'?'unverified':row.status??'derived'
    mark.run(id,chat,row.revision??0,approval,row.sources??'[]')
    if(row.reason==='moved')convert.run(id)
    seen.push(id)
  }
  if(seen.length){
    db.exec('UPDATE memory_move_repair SET dirty=1')
    refreshMoveLinks(db)
  }
  const restored=Number(db.prepare(`SELECT count(*) n FROM memory_move_items
    WHERE id IN (SELECT value FROM json_each(?)) AND approval NOT IN ('verified','unverified')
    AND id NOT IN (SELECT id FROM restricted_items)`).get(JSON.stringify(seen))!.n)
  const more=rows.length===limit
  db.prepare(`UPDATE memory_move_repair SET cursor=?,done=?,restored=restored+?,skipped=skipped+?`)
    .run(rows.at(-1)?.id??progress.cursor!,+!more,restored,skipped+seen.length-restored)
  return more
}
