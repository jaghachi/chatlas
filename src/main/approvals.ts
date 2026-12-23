import { generateKeyPairSync,randomUUID,type KeyObject,createPublicKey } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { hostname } from 'node:os'
import { identity, publicId } from '../bridge/local'
import { check } from '../core/errors'
import type { ExecutionHost } from '../core/contracts'
import type { Vault } from './credentials/vault'
import type { SQLiteStore } from './storage'
import { ownerRow } from './workspace'

export function enroll(db:DatabaseSync,publicKey:string,role:'editor'|'observer',expires:number,projectId?:string) {
  check(/^[A-Za-z0-9_-]{59}$/.test(publicKey) && Number.isSafeInteger(expires) && expires>Date.now() &&
    expires<=Date.now()+90*86400_000,'restricted')
  const key=createPublicKey({ key:Buffer.from(publicKey,'base64url'),type:'spki',format:'der' })
  check(key.asymmetricKeyType==='ed25519' && key.export({ type:'spki',format:'der' }).toString('base64url')===publicKey,'restricted')
  check(role==='observer' ? projectId : !projectId)
  const prior=db.prepare('SELECT * FROM hub_clients WHERE publicKey=?').get(publicKey)
  const id=prior ? String(prior.id):randomUUID()
  check(!prior || (prior.enabled && prior.role===role && prior.projectId===(projectId ?? null)),'restricted')
  db.prepare(`INSERT INTO hub_clients(id,publicKey,role,projectId,expires) VALUES(?,?,?,?,?)
    ON CONFLICT(publicKey) DO UPDATE SET expires=excluded.expires,revision=revision+1`)
    .run(id,publicKey,role,projectId ?? null,expires)
  return id
}
export async function desktopKey(vault:Vault,id:string):Promise<KeyObject> {
  check(vault.mode==='protected','vault')
  const secret=await vault.get(id)
  check(secret?.kind==='desktop' && secret.profileId===id,'hubUnavailable')
  return identity(secret.key)
}
export async function approve(store:SQLiteStore,vault:Vault,defaults?:ExecutionHost['defaults']) {
  check(vault.mode==='protected','vault')
  const { workspace }=ownerRow(store.library.db)
  const key=generateKeyPairSync('ed25519').privateKey
  const old=vault.has(workspace) ? publicId(await desktopKey(vault,workspace)) : undefined
  await vault.put(workspace,{ kind:'desktop',profileId:workspace,key:key.export({ type:'pkcs8',format:'der' }).toString('base64url') })
  // Finish asynchronous key storage before opening a synchronous SQLite transaction.
  store.atomic(db=>{
    if (old) db.prepare('UPDATE hub_clients SET enabled=0,revision=revision+1 WHERE publicKey=?').run(old)
    enroll(db,publicId(key),'editor',Date.now()+30*86400_000)
    db.prepare('UPDATE owner_state SET settings=?').run(defaults ? JSON.stringify(defaults) : null)
  })
}
export async function desktopExecution(db:DatabaseSync,vault:Vault) {
  const { workspace }=ownerRow(db)
  let approved=false
  if (vault.has(workspace)) try {
    const id=publicId(await desktopKey(vault,workspace))
    approved=!!db.prepare("SELECT 1 FROM hub_clients WHERE publicKey=? AND role='editor' AND enabled=1 AND expires>?")
      .get(id,Date.now())
  } catch { approved=false }
  return execution(db,'standalone',approved)
}
export function execution(db:DatabaseSync,mode:ExecutionHost['mode'],approved=mode==='hub'):ExecutionHost {
  const { workspace }=ownerRow(db)
  const settings=db.prepare('SELECT settings FROM owner_state').get()?.settings
  return { mode,workspace,approved,label:mode==='hub' ? hostname().slice(0,80) : 'This device',
    ...(settings && { defaults:JSON.parse(String(settings)) }) }
}
