import type { Candidate,ToolAdmin,ToolState } from '../../../core/tools'
import type { LibraryPanel } from './useLibrary'

export type Panel={ data:ToolState;l:LibraryPanel;apply:(input:ToolAdmin)=>Promise<Candidate[]|undefined> }
export const when=(value:number)=>new Date(value).toLocaleString()
export const caller=(data:ToolState,id:string)=>data.clients.find(c=>c.id===id)?.name ?? (id==='model'?'Model turns':id==='owner'?'Desktop owner':'Removed client')
