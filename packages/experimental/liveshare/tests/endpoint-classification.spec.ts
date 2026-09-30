/**
 * Runtime cases for the viewer endpoint classification.
 *
 * The Host derives `POLICY_DECIDED_ACTIONS` from this table and checks it against the policy roles at
 * runtime; these cases pin the diagnostics it reports when the derived action set drifts.
 */
import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { createViewerAccessPolicy } from '../src/host/viewer-access-policy.ts'
import { shareViewerPrincipal } from '../src/host/viewer-principal.ts'
import { describe, expect, it } from 'vitest'
import { VIEWER_ENDPOINT_CLASSES, assertSameViewerActions } from '../src/endpoint-classification.ts'

/** The table's keys, used as the expected set in the runtime cases. */
const CLASSIFIED = Object.keys(VIEWER_ENDPOINT_CLASSES)

describe('viewer endpoint classification', () => {
  it('reports the endpoint a classification is missing', () => {
    const incomplete = Object.fromEntries(
      Object.entries(VIEWER_ENDPOINT_CLASSES).filter(([endpoint]) => endpoint !== 'session/prompt'),
    )
    expect(() => { assertSameViewerActions(Object.keys(incomplete), CLASSIFIED, 'VIEWER_ENDPOINT_CLASSES') })
      .toThrow('liveshare: VIEWER_ENDPOINT_CLASSES must name exactly the same actions; '
        + 'missing ["session/prompt"]; unexpected []')
  })

  it('reports the endpoint a classification adds beyond the expected set', () => {
    const extra = { ...VIEWER_ENDPOINT_CLASSES, 'newPlugin/endpoint': 'plugin-offered' }
    expect(() => { assertSameViewerActions(Object.keys(extra), CLASSIFIED, 'VIEWER_ENDPOINT_CLASSES') })
      .toThrow('liveshare: VIEWER_ENDPOINT_CLASSES must name exactly the same actions; '
        + 'missing []; unexpected ["newPlugin/endpoint"]')
  })
})

describe('owner-only namespaces', () => {
  it('refuses Session deletion to a viewer who may prompt the shared Session', async () => {
    expect(VIEWER_ENDPOINT_CLASSES['session/delete']).toBe('owner-only')
    const ctx = new Context()
    try {
      await ctx.plugin(TypertRegistry)
      await ctx.plugin(RemoteAccessService)
      const id = brandString<SessionId>('source')
      const principal = shareViewerPrincipal('share', { providerId: 'feishu', tenantId: 'tenant', subjectId: 'viewer' })
      ctx.remoteAccess.registerPolicy('share-viewer', createViewerAccessPolicy({
        share: () => ({
          shareId: 'share', sessionIds: [id], sessionMode: 'write', allowsFork: true, viewerAdmitted: true, stopped: false,
        }),
        viewerAdmitted: () => true,
        sourceConfined: () => true,
        forks: { find: () => undefined, listForShare: () => [], allowsPrompt: () => ({ ok: true }) },
        workspaces: () => [],
        offeredEndpoints: () => [],
      }))
      const decide = (action: 'session/prompt' | 'session/delete') => ctx.remoteAccess.decide({
        principal, action, resources: [{ kind: 'session', id }], args: { request: { sessionId: id } },
      })
      expect(decide('session/prompt')).toEqual({ kind: 'allow' })
      expect(decide('session/delete')).toMatchObject({ kind: 'deny' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('classifies every permission preset endpoint, read or write, as owner-only', () => {
    const presets = Object.entries(VIEWER_ENDPOINT_CLASSES)
      .filter(([endpoint]) => endpoint.startsWith('permissionPresets/'))
    // A preset write changes the source Session's sandbox and approval, so a new endpoint classified as
    // reader-* here would hand a reader the reach `/permission` is refused for. The Client face's
    // `satisfies` declaration proves a new endpoint has a row; this case proves the row stays owner-only.
    expect(presets).not.toHaveLength(0)
    for (const [endpoint, classOf] of presets) expect(classOf, endpoint).toBe('owner-only')
  })

  it('classifies every Workspace endpoint except the follow stream as owner-only', () => {
    const { 'workspace/follow': follow, ...writes } = Object.fromEntries(
      Object.entries(VIEWER_ENDPOINT_CLASSES).filter(([endpoint]) => endpoint.startsWith('workspace/')),
    )
    // A reader follows the Workspaces that hold a Session it can see and changes nothing in them. The writes
    // regroup the owner's Sessions and replace the directories new Sessions start in, and the folder check
    // answers whether any path on the owner's machine is a directory, so a row classified as reader-* here
    // would hand that reach to every reader.
    expect(follow).toBe('reader-workspace-read')
    expect(writes).toMatchObject({ 'workspace/updateEnvironment': 'owner-only', 'workspace/checkResources': 'owner-only' })
    for (const [endpoint, classOf] of Object.entries(writes)) expect(classOf, endpoint).toBe('owner-only')
  })
})
