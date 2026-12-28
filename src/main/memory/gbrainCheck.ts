import { AuthorizationServerMismatchError, InsufficientScopeError, IssuerMismatchError, OAuthClientFlowError,
  OAuthError, SdkError, SdkErrorCode, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client'
import type { Issue } from '../../core/contracts'
import { Fault } from '../../core/errors'
import type { MemoryConnection } from '../../core/memory'

// Recall and sync depend on the original issue for retry and access decisions.
// Only explicit connection checks show the more specific, fixed diagnostic.
export class GBrainCheckError extends Fault {
  constructor(issue:Issue,readonly diagnostic:Issue){super(issue)}
}

export function checkGrant(condition:unknown,diagnostic:Issue):asserts condition {
  if(!condition)throw new GBrainCheckError('memoryScope',diagnostic)
}

// SDK messages, URLs and response bodies can include private or untrusted text.
// Keep only the category and discard the original error at the session boundary.
export function connectionFailure(error:unknown,auth:MemoryConnection['auth']):Fault {
  if(error instanceof Fault)return error
  const failed=(diagnostic:Issue)=>new GBrainCheckError('memoryUnavailable',diagnostic)
  const credentials=auth==='bearer'?'gbrainToken':'gbrainOAuth'
  if(error instanceof UnauthorizedError)return failed(credentials)
  if(error instanceof InsufficientScopeError)return failed('gbrainForbidden')
  if(error instanceof IssuerMismatchError || error instanceof AuthorizationServerMismatchError)return failed('gbrainIssuer')
  if(error instanceof OAuthError || error instanceof OAuthClientFlowError)return failed('gbrainOAuth')
  if(error instanceof SdkHttpError){
    if(error.status===401)return failed(credentials)
    if(error.status===403)return failed('gbrainForbidden')
    if(error.status===404 || error.status===405)return failed('gbrainRoute')
    if(error.status>=500 && error.status<600)return failed('gbrainServer')
  }
  if(error instanceof SdkError && error.code===SdkErrorCode.RequestTimeout)return failed('gbrainTimeout')
  if(error instanceof TypeError && error.cause instanceof Error && error.cause.message==='unexpected redirect')
    return failed('gbrainRedirect')
  let cause=error
  for(let depth=0;depth<4 && cause instanceof Error;depth++,cause=cause.cause){
    const code='code' in cause && typeof cause.code==='string'?cause.code:''
    if(code==='ENOTFOUND'||code==='EAI_AGAIN')return failed('gbrainDns')
    if(code==='ECONNREFUSED')return failed('gbrainRefused')
    if(cause.name==='TimeoutError'||code==='ETIMEDOUT'||/^UND_ERR_\w+_TIMEOUT$/.test(code))return failed('gbrainTimeout')
    if(/^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(VERIFY|GET_ISSUER))/.test(code))
      return failed('gbrainTls')
    if(['ENETUNREACH','EHOSTUNREACH','ECONNRESET','EHOSTDOWN','ENETDOWN'].includes(code))return failed('gbrainNetwork')
  }
  return failed('gbrainHandshake')
}
