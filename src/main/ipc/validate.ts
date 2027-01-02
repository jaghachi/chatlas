import { browserAction } from '../../core/browser'
import {transferSearch} from '../../core/transfers'
import { importMemoryAction } from '../../core/importMemory'
import { memoryExplore } from '../../core/memoryExplore'
import { analysisInput } from '../../core/memoryAnalysis'
import { memoryAction,memoryBrowse,memoryRecords,pathInput,validateMemoryRequest } from '../../core/memory'
import { resultAction } from '../../core/results'
import { settingsAction,nodeSettings } from '../../core/routing'
import { reviewAction } from '../../core/reviews'
import { debateInput,runControl,runRef,launchDebate,extractDebate,saveExcerpt,debateAction } from '../../core/debate'
import { developerKey } from '../../core/developer'
import { targetSettings,tuningInput,versionRef,definitionChange,findDefinitions,groupCheck,agentCard,compareStop } from '../../core/agents'
import { exportStyles,importStyles } from '../../core/prompts'
import { agentUse } from '../../core/agents'
import { toolAdmin,toolQuery,manualCall,toolCard } from '../../core/tools'
import { applyImport,importOptions,importTitleQuery,exportOptions,importResource,recoveryQuery } from '../../core/archives'
import { recallOptions,memoryEdit,projectEdit,searchInput,confirmRemoval,confirmTrash } from '../../core/library'
import { transferInput } from '../../core/graph'
import { replayInput } from '../../core/graph'
import { builtinProfileId, localProviderForId, type Method, type Requests } from '../../core/contracts'
import { z } from 'zod'
import { mergeRemoval, draftSource, placement, promptKey, uid, titleText, bodyText, geometry, revisionNo, sourceRef, synthesisInput, graphRequest, readRevision, historyQuery, materialRef } from '../../core/graph'
import { check } from '../../core/errors'
import { cloudModelName, modelName, object, studioPort } from '../guards'
import { lmIdentifier } from '../providers/localMetadata'
import { positive } from '../../core/capabilities'

function record(value: unknown, keys: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  check(object(value)
    && keys.every(k => Object.hasOwn(value, k))
    && Object.keys(value).every(k => keys.includes(k) || optional.includes(k)))
}

const uuid = (value: unknown) => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
const coordinate = (value: unknown) => typeof value === 'number' && Math.abs(value) < 10_000_000
const receipt = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const studioModel = (value: unknown) => typeof value === 'string' && /^studio-[a-f0-9]{64}$/.test(value)

function validateSize(size: unknown, draft = false) {
  record(size, [], ['width', 'height'])
  check(Object.keys(size).length > 0)
  for (const [key, value] of Object.entries(size)) {
    const min = key === 'width' ? 400 : draft ? 240 : 164
    check(typeof value === 'number' && Number.isInteger(value) && value >= min && value <= 2400)
  }
}

function validatePoint(point: unknown) {
  record(point, ['x','y'])
  check(coordinate(point.x) && coordinate(point.y))
}

function comparisonInput(value:unknown) {
  record(value,['request','agents'],['settings'])
  if ('settings' in value) check(z.array(targetSettings).max(2).safeParse(value.settings).success)
  validate('preview',value.request)
  return z.tuple([agentUse,agentUse]).safeParse(value.agents).success
}

function validateModel(value: Record<string, unknown>) {
  const provider = localProviderForId(value.profileId)
  if (provider === 'lmstudio') return check(lmIdentifier(value.model), 'lmChanged')
  if (provider === 'unsloth') return check(studioModel(value.model), 'studioChanged')
  check(provider || uuid(value.profileId), 'profile')
  check(provider === 'ollama' ? modelName(value.model) : cloudModelName(value.model), 'missing')
}

function validateIds(ids: unknown) {
  check(Array.isArray(ids) && ids.length <= 50000 && ids.every(uuid) && new Set(ids).size === ids.length)
}

export function validate<K extends Method>(method: K, value: unknown): asserts value is Requests[K]['input'] {
  switch (method) {
    case 'execution': return check(value===undefined)
    case 'resultResource':return check(resultAction.safeParse(value).success)
    case 'browser': return check(browserAction.safeParse(value).success)
    case 'toolSettings': return check(settingsAction.safeParse(value).success)
    case 'review': return check(reviewAction.safeParse(value).success)
    case 'runtime': return check(z.strictObject({conversationId:uid,
      action:z.enum(['status','restore','choose','recheck','disconnect'])}).safeParse(value).success)
    case 'authorizeDesktop': return check(z.strictObject({ confirmed:z.literal(true),
      profileId:z.string().refine(id => ['ollama','lmstudio'].includes(localProviderForId(id) ?? '')).optional(),
      model:z.string().min(1).max(512).optional() }).safeParse(value).success)
    case 'planRefresh': return check(replayInput.safeParse(value).success)
    case 'runRefresh': return check(z.strictObject({ stamp:uid, confirmed:z.literal(true) }).safeParse(value).success)
    case 'cancelRefresh': return check(uid.safeParse(value).success)
    case 'recoverRefresh': return check(uid.safeParse(value).success)
    case 'transfer': return check(transferInput.safeParse(value).success)
    case 'applyImport': return check(applyImport.safeParse(value).success)
    case 'reviseImport': return check(z.strictObject({stamp:uid,options:importOptions}).safeParse(value).success)
    case 'importTitles':return check(importTitleQuery.safeParse(value).success)
    case 'importActivity':return check(value===undefined||uuid(value))
    case 'recovery':return check(recoveryQuery.safeParse(value).success)
    case 'importResource':return check(importResource.safeParse(value).success)
    case 'discardArchive': return check(value === undefined)
    case 'unsupported': return check(uid.safeParse(value).success)
    case 'planExport': return check(exportOptions.safeParse(value).success)
    case 'writeExport': return check(z.strictObject({ stamp:uid,confirmed:z.literal(true) }).safeParse(value).success)
    case 'memoryMap':
    case 'library': return check(uid.safeParse(value).success)
    case 'project': return check(projectEdit.safeParse(value).success)
    case 'memory': return check(memoryEdit.safeParse(value).success)
    case 'memoryAdmin':
    case 'memoryCredential': return validateMemoryRequest(value,method)
    case 'transferSearch': return check(transferSearch.safeParse(value).success)
    case 'transferStatus': return check(z.strictObject({details:z.boolean()}).safeParse(value).success)
    case 'importMemory': return check(importMemoryAction.safeParse(value).success)
    case 'memoryBrowse': return check(memoryBrowse.safeParse(value).success)
    case 'memoryExplore': return check(memoryExplore.safeParse(value).success)
    case 'memoryAnalysis': return check(analysisInput.safeParse(value).success)
    case 'memoryAction': return check(memoryAction.safeParse(value).success)
    case 'memoryPaths': return check(pathInput.safeParse(value).success)
    case 'memoryRecords': return check(memoryRecords.safeParse(value).success)
    case 'search': return check(searchInput.safeParse(value).success)
    case 'rebuild': return check(value === undefined)
    case 'previewTrash':
    case 'previewRemoval': return check(uid.safeParse(value).success)
    case 'removeChat': return check(confirmRemoval.safeParse(value).success)
    case 'emptyTrash': return check(confirmTrash.safeParse(value).success)
    case 'projectChat': return check(uid.safeParse(value).success)
    case 'estimateRecall': return check(z.strictObject({ projectOnly:z.boolean().optional(),conversationId:uid,query:z.string().max(4000),room:z.int().min(-100000000).max(100000000),options:recallOptions.optional(),represented:z.array(uid).max(51000) }).safeParse(value).success)
    case 'openSource': return check(z.strictObject({ conversationId:uid,id:uid }).safeParse(value).success)
    case 'toolAdmin': return check(toolAdmin.safeParse(value).success)
    case 'toolState': return check(toolQuery.safeParse(value).success)
    case 'toolCall': return check(manualCall.safeParse(value).success)
    case 'toolCard': return check(toolCard.safeParse(value).success)
    case 'activityGraph': return check(uuid(value))
    case 'definitions': return check(findDefinitions.safeParse(value).success)
    case 'definition': return check(versionRef.safeParse(value).success)
    case 'revise': return check(definitionChange.safeParse(value).success)
    case 'groupReview': return check(groupCheck.safeParse(value).success)
    case 'agentCard': return check(agentCard.safeParse(value).success)
    case 'planComparison': return check(comparisonInput(value))
    case 'compare': return check(z.strictObject({ stamp:uid,confirmed:z.literal(true) }).safeParse(value).success)
    case 'stopComparison': return check(compareStop.safeParse(value).success)
    case 'promptFile': return check(value===undefined)
    case 'importStyles': return check(importStyles.safeParse(value).success)
    case 'exportSelection': return check(z.strictObject({conversationId:uid,
      entries:z.array(z.union([sourceRef,draftSource])).min(1).max(10000)}).safeParse(value).success)
    case 'exportStyles': return check(exportStyles.safeParse(value).success)
    case 'saveDeveloper': return check(developerKey.safeParse(value).success)
    case 'resolveIdentity': return check(z.strictObject({ conversationId:uid,agent:agentUse,profileId:bodyText(128),model:z.string().max(512) }).safeParse(value).success)
    case 'reviewDebate': return check(debateInput.safeParse(value).success)
    case 'launchDebate': return check(launchDebate.safeParse(value).success)
    case 'declineDebate': return check(uid.safeParse(value).success)
    case 'debates': return check(uid.safeParse(value).success)
    case 'debate': return check(runRef.safeParse(value).success)
    case 'controlDebate': return check(runControl.safeParse(value).success)
    case 'debateExcerpt': return check(extractDebate.safeParse(value).success)
    case 'saveDebateExcerpt': return check(saveExcerpt.safeParse(value).success)
    case 'proposeDebateAction': return check(debateAction.safeParse(value).success)
    case 'synthesis':
      check(synthesisInput.safeParse(value).success)
      if ((value as Requests['synthesis']['input']).method === 'model') validateModel(value as Record<string,unknown>)
      break
    case 'generateCard': return check(z.strictObject({ stamp: uid, confirmed:z.literal(true) }).safeParse(value).success)
    case 'saveCard': return check(z.strictObject({ stamp:uid, title:titleText, text:bodyText(), box:geometry,remove:mergeRemoval.optional() }).safeParse(value).success)
    case 'readDocument': return check(z.strictObject({ conversationId:uid, expected:revisionNo, box:geometry,
      replace:sourceRef.optional() }).safeParse(value).success)
    case 'cardProgress':
    case 'cancelCard': return check(uid.safeParse(value).success)
    case 'graph': return check(graphRequest.safeParse(value).success)
    case 'revision': return check(readRevision.safeParse(value).success)
    case 'sent': return check(historyQuery.safeParse(value).success)
    case 'organize': {
      record(value, ['folders','chats'])
      const { folders, chats } = value
      check(object(folders) && object(chats))
      const parents = new Map<string,string>()
      for (const [id, folder] of Object.entries(folders)) {
        record(folder, ['parent','name','color','icon','instructions','notes','isolated'],['projectId'])
        check(folder.projectId===undefined||uuid(folder.projectId))
        check(uuid(id) && typeof folder.parent === 'string' && typeof folder.isolated === 'boolean')
        check(['name','color','icon','instructions','notes'].every(k => typeof folder[k] === 'string' && folder[k].length <= 32000))
        parents.set(id, folder.parent)
      }
      for (let id of parents.keys()) {
        const seen = new Set<string>()
        while (id) {
          check(parents.has(id) && !seen.has(id))
          seen.add(id)
          id = parents.get(id)!
        }
      }
      for (const [id, entry] of Object.entries(chats)) {
        check(uuid(id) && object(entry))
        for (const [k,v] of Object.entries(entry)) {
          check(k === 'folder' ? typeof v === 'string' && (!v || parents.has(v)) :
            k === 'state' ? v === '' || v === 'archive' || v === 'trash' :
            k === 'tags' ? typeof v === 'string' && v.length <= 500 :
            k === 'pinnedAt' ? typeof v === 'number' && Number.isSafeInteger(v) && v>0 :
            (k === 'pinned' || k === 'favorite') && typeof v === 'boolean')
        }
      }
      break
    }
    case 'importChats': return check(importOptions.safeParse(value).success)
    case 'organizer':
    case 'list':
    case 'create':
    case 'profiles':
    case 'protection':
    case 'forgetStudio':
    case 'cancelSignIn':
    case 'manageUsage':
      check(value === undefined)
      break
    case 'open':
    case 'savedSummaries':
    case 'removeKey':
    case 'signOut':
      check(uuid(value))
      break
    case 'decline':
      check(receipt(value))
      break
    case 'reviewRegeneration':
      record(value, ['stamp', 'messageId'])
      check(receipt(value.stamp) && uuid(value.messageId))
      break
    case 'generateSummaries':
      record(value, ['stamp', 'confirmed'])
      check(receipt(value.stamp) && value.confirmed === true, 'consent')
      break
    case 'reviseSummaries':
      record(value, ['stamp', 'texts'])
      check(receipt(value.stamp) && Array.isArray(value.texts) && value.texts.length > 0 && value.texts.length <= 50_000)
      check(value.texts.every(text => typeof text === 'string' && text.trim() && text.length <= 200_000 &&
        !text.includes('\0') && text.isWellFormed()))
      break
    case 'signIn':
      record(value, ['profileId', 'enablePlan'])
      check((uuid(value.profileId) || (value.profileId === null && !value.enablePlan)) && typeof value.enablePlan === 'boolean')
      break
    case 'saveLocal':
      record(value, ['provider','label','port'], ['id','key','authenticated'])
      check(['ollama','lmstudio','unsloth','compatible'].some(p => p === value.provider) && studioPort(value.port))
      if ('id' in value) check(localProviderForId(value.id) === value.provider, 'profile')
      check(typeof value.label === 'string' && value.label.trim() === value.label &&
        /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()-]{0,39}$/u.test(value.label) && !/sk-/i.test(value.label), 'localLabel')
      if ('authenticated' in value) check(value.provider === 'compatible' && typeof value.authenticated === 'boolean')
      if ('key' in value) {
        check(typeof value.key === 'string' && !value.label.includes(value.key), 'localKey')
        if (value.provider === 'unsloth') check(/^sk-unsloth-[\x21-\x7e]{1,1000}$/.test(value.key), 'studioKey')
        else check(value.provider === 'compatible' && value.authenticated === true &&
          /^[\x21-\x7e]{1,1024}$/.test(value.key) && !/^sk-unsloth-/i.test(value.key), 'localKey')
      }
      break
    case 'removeLocal':
      check(builtinProfileId(value), 'profile')
      break
    case 'studioProgress':
      check(value === undefined || localProviderForId(value) === 'unsloth')
      break
    case 'startStudio':
      check(studioPort(value))
      break
    case 'connectStudio':
      record(value, ['port'], ['key'])
      check(studioPort(value.port))
      if ('key' in value) check(typeof value.key === 'string' && /^sk-unsloth-[\x21-\x7e]{1,1000}$/.test(value.key), 'studioKey')
      break
    case 'switchStudio':
      record(value, ['model', 'active'], ['id'])
      if ('id' in value) check(localProviderForId(value.id) === 'unsloth', 'profile')
      check(studioModel(value.model) && (value.active === null || studioModel(value.active)))
      break
    case 'saveKey':
      record(value, ['profileId', 'label', 'key'])
      check(value.profileId === null || uuid(value.profileId))
      check(typeof value.label === 'string' && value.label.trim() === value.label &&
        /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()-]{0,39}$/u.test(value.label) &&
        !/sk-/i.test(value.label) && typeof value.key === 'string' && !/^sk-unsloth-/i.test(value.key) &&
        /^[\x21-\x7e]{10,1024}$/.test(value.key) && !value.label.includes(value.key), 'keyFormat')
      break
    case 'budget':
      record(value, ['profileId','model'], ['context','limit'])
      if ('context' in value) check(positive(value.context), 'tuning')
      if ('limit' in value) check(positive(value.limit), 'tuning')
      validateModel(value)
      break
    case 'models':
      check(builtinProfileId(value) || uuid(value), 'profile')
      break
    case 'select':
      record(value, ['conversationId', 'messageId'])
      check(uuid(value.conversationId) && (value.messageId === null || uuid(value.messageId)))
      break
    case 'saveView': {
      record(value, ['conversationId', 'view'])
      check(uuid(value.conversationId))
      record(value.view, ['collapsed', 'positions', 'viewport'], ['pinned', 'autoSummary', 'summaryMode', 'sizes', 'draft'])
      if ('pinned' in value.view) validateIds(value.view.pinned)
      if ('autoSummary' in value.view) check(typeof value.view.autoSummary === 'boolean')
      if ('summaryMode' in value.view) check(value.view.summaryMode === 'extract' || value.view.summaryMode === 'model')
      if ('draft' in value.view) {
        const draft = value.view.draft
        record(draft, ['parentId'], ['size', 'position'])
        check(draft.parentId === null || uuid(draft.parentId))
        if ('size' in draft) validateSize(draft.size, true)
        if ('position' in draft) validatePoint(draft.position)
      }
      if ('sizes' in value.view) {
        const sizes = value.view.sizes
        check(object(sizes) && Object.keys(sizes).length <= 50000)
        for (const [id, size] of Object.entries(sizes)) {
          check(uuid(id))
          validateSize(size)
        }
      }
      const { collapsed, positions, viewport } = value.view
      check(Array.isArray(collapsed) && collapsed.length <= 50000 && collapsed.every(uuid))
      check(object(positions))
      const entries = Object.entries(positions)
      check(entries.length <= 50000)
      for (const [id, point] of entries) {
        check(uuid(id))
        validatePoint(point)
      }
      if (viewport !== null) {
        record(viewport, ['x','y','zoom'], ['canvas'])
        check(coordinate(viewport.x) && coordinate(viewport.y)
          && typeof viewport.zoom === 'number' && viewport.zoom >= 0.01 && viewport.zoom <= 3)
        if ('canvas' in viewport) {
          record(viewport.canvas, ['width','height'])
          for (const size of [viewport.canvas.width, viewport.canvas.height]) {
            check(typeof size === 'number' && size > 0 && size < 10_000_000)
          }
        }
      }
      break
    }
    case 'preview':
    case 'start': {
      // Preserve the original payload for built-in connections. Registered
      // IDs require a send acknowledgement independent of provider or auth.
      // The coordinator separately checks the resolved destination.
      const registered = typeof value === 'object' && value && 'profileId' in value && !builtinProfileId(value.profileId)
      record(value, ['conversationId','targetId','action','text','model','profileId',
        ...(method === 'start' ? ['operationId','stamp', ...(registered ? ['confirmed'] : [])] : [])],
        ['contextIds','summaryIds','fullTextIds','tuning','materials','recall','agent','runtime','nodeSettings','placement','sourceOrder','draftSources',...(method === 'start' ? ['shared'] : [])])
      if ('shared' in value) check(value.shared === true)
      if ('nodeSettings' in value)check(!('agent' in value) && nodeSettings.safeParse(value.nodeSettings).success &&
        ('runtime' in value || !(value.nodeSettings as {run?:unknown}).run),'toolAccess')
      if ('runtime' in value) check(!('agent' in value) && z.strictObject({kind:z.literal('codex'),
        scope:z.string().regex(/^[a-f0-9]{64}$/),discovery:uid,plan:z.literal(true).optional()}).safeParse(value.runtime).success,'runtimeUnavailable')
      if ('agent' in value) check(agentUse.safeParse(value.agent).success)
      if ('recall' in value) check(recallOptions.safeParse(value.recall).success)
      if ('placement' in value) check(placement.safeParse(value.placement).success && value.action==='continue')
      if ('draftSources' in value) check(draftSource.array().max(512).safeParse(value.draftSources).success,'draft')
      if ('sourceOrder' in value) check(z.union([uid,promptKey]).array().max(50000).safeParse(value.sourceOrder).success)
      if ('materials' in value) check(materialRef.array().max(512).safeParse(value.materials).success)
      if ('contextIds' in value) validateIds(value.contextIds)
      if ('summaryIds' in value) validateIds(value.summaryIds)
      if ('fullTextIds' in value) validateIds(value.fullTextIds)
      if ('tuning' in value) check(tuningInput.safeParse(value.tuning).success && Object.values(value.tuning as object).every(v=>v!==undefined),'tuning')
      check(uuid(value.conversationId) && (value.targetId === null || uuid(value.targetId)))
      check(value.action === 'continue' || value.action === 'answer' || value.action === 'edit')
      // Preview and send enforce the same resolved input budget as the meter.
      check(typeof value.text === 'string', 'budget')
      validateModel(value)
      if (method === 'start') check(uuid(value.operationId) && receipt(value.stamp) && (!registered || value.confirmed === true))
      break
    }
    case 'cancel':
    case 'recover':
      record(value, ['conversationId','attemptId','answerId'])
      check(uuid(value.conversationId) && uuid(value.attemptId) && uuid(value.answerId))
      break
    default:
      check(false)
  }
}

export function trustedFrame(frame: unknown, mainFrame: unknown, sender: unknown, expectedSender: unknown,
                             url: string | undefined, trustedURL: string) {
  return Boolean(frame && frame === mainFrame && sender === expectedSender && url === trustedURL)
}
