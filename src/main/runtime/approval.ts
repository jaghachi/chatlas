import { realpathSync,statSync } from 'node:fs'
import { isAbsolute,relative,sep } from 'node:path'
import { object } from '../guards'
import { type Options,within } from './launch'
import { type Notification, type Stdio,untilStopped } from './stdio'

export function decline(io:Stdio,row:Notification) {
  if(row.id===undefined)return
  switch(row.method){
    case 'item/permissions/requestApproval':io.reply(row.id,{scope:'turn',permissions:{}});return
    case 'item/fileChange/requestApproval':
    case 'item/commandExecution/requestApproval':io.reply(row.id,{decision:'decline'});return
    case 'item/tool/call':io.reply(row.id,{success:false,contentItems:[]});return
    default:io.reply(row.id)
  }
}
function ordinaryFile(request:unknown,cwd:string) {
  if(!object(request) || request.network || !object(request.fileSystem))return
  const fs=request.fileSystem
  if(fs.write!=null && (!Array.isArray(fs.write) || fs.write.length))return
  let file:unknown
  if(fs.entries!=null) {
    if(!Array.isArray(fs.entries) || fs.entries.length!==1 || fs.entries[0]?.access!=='read' ||
      fs.entries[0]?.path?.type!=='path') return
    file=fs.entries[0].path.path
    if(fs.read!=null && (!Array.isArray(fs.read) || fs.read.length!==1 || fs.read[0]!==file))return
  } else if(Array.isArray(fs.read) && fs.read.length===1)file=fs.read[0]
  if(typeof file!=='string' || !isAbsolute(file) || !within(cwd,file) || /[\p{C}]/u.test(file) ||
    relative(cwd,file).split(sep).some(p=>p.startsWith('.') || p.includes(':')))return
  try {
    const path=realpathSync.native(file)
    const stat=statSync(path)
    return path===file && within(cwd,path) && stat.isFile() && stat.nlink===1 ? path:undefined
  } catch {return}
}

// An approval is for exactly one ordinary project file in the current turn.
// Do not echo a server-supplied permission object, command, reason or policy.
export async function approveRead(io:Stdio,row:Notification,cwd:string,model:string,signal:AbortSignal,
                                  approve:Options['approve'],guard:()=>void) {
  const p=row.params
  if(!approve || row.method!=='item/permissions/requestApproval' || row.id===undefined || p.cwd!==cwd ||
     p.environmentId!=null || typeof p.itemId!=='string') {decline(io,row);return false}
  const path=ordinaryFile(p.permissions,cwd)
  if(!path){decline(io,row);return false}
  guard()
  const yes=await untilStopped(approve({workspace:cwd,path,model,signal}),signal)
  guard()
  if(!yes || ordinaryFile(p.permissions,cwd)!==path){decline(io,row);return false}
  io.reply(row.id,{scope:'turn',permissions:{fileSystem:{read:[path],write:null}}})
  return true
}
