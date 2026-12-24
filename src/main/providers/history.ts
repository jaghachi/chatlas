import type { Input,Role } from '../../core/contracts'

// Some message protocols represent a turn as multiple content blocks.
// Preserve the order and the boundary of every input. Never invent a prompt.
export function textTurns(inputs:readonly Input[]) {
  const turns:{role:Role;parts:string[]}[]=[]
  for(const {role,content} of inputs) {
    if(role==='system')continue
    const last=turns.at(-1)
    if(last?.role===role)last.parts.push(content)
    else turns.push({role,parts:[content]})
  }
  return turns
}

// Local servers receive only the reviewed roles and text. In particular,
// a ContextInput can also contain a private SQLite ID and source metadata.
export const textMessages=(inputs:readonly Input[])=>inputs.map(({role,content})=>({role,content}))
