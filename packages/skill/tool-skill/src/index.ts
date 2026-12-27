/**
 * Durable session skill catalog and model-facing `skill` loader tool.
 *
 * @module @deepseek-ai/dsh-tool-skill
 */

import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-exec-host-policy'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-token-meter'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, type ToolExecution, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createUserMessage, type ContentBlock, type Message, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionLogOffset, type ToolResultMessage, type UserMessage } from '@deepseek-ai/dsh-session'
import {
  escapeText,
  isModelInvocable,
  isSkillName,
  isUserInvocable,
  renderSkillContent,
  SkillError,
  type SkillDefinition,
  type SkillInvocationSource,
  type SkillResourceBase,
  type SkillSummary,
  type SkillViewOptions,
} from '@deepseek-ai/dsh-skill'

/** Plugin name used by the loader. */
export const name = 'tool-skill'
/** Services required for catalog discovery and skill loading. */
export const inject = ['agents', 'tools', 'skills', 'workingDirectory']

const DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH = 500
/**
 * Durable provider and item records for one published session skill catalog. The catalog is a
 * `catalog`-form context, so it records the entries it published beside the
 * model-facing prose: a consumer presenting the list must not re-parse the
 * `<available_skills>` block, whose framing exists for the model.
 */
export interface SkillCatalogSource {
  readonly kind: 'skill-catalog'
  readonly form: 'catalog'
  /** Marks a replacement catalog rather than this session's first publication. */
  readonly update?: true
  /** Some discovery failed; entries contain only skills found in this observation. Absence means complete. */
  readonly incomplete?: true
  /** Exactly the entries this message published, in catalog order. */
  readonly entries: readonly { readonly name: string; readonly description: string }[]
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'skill-catalog': SkillCatalogSource
  }
}

/**
 * One lookup's options, with the host-switch decision its filter and rendering both use.
 * @property switchable - whether the agent's model can run tool calls on more than one machine.
 */
interface SkillLookup extends SkillViewOptions {
  readonly switchable: boolean
}

/** Durable entry list mirroring the rendered catalog lines, for non-model consumers. */
function catalogSourceEntries(
  skills: SkillSummary[],
  descriptionMaxLength: number,
): SkillCatalogSource['entries'] {
  return skills.map(skill => ({
    name: skill.name,
    description: catalogDescription(skill.description, descriptionMaxLength),
  }))
}

/** Model-facing skill catalog configuration. */
export interface Config {
  /** Maximum normalized description length rendered in the session catalog; minimum 3. */
  catalogDescriptionMaxLength?: number
  /** Exact skill names omitted from this tool's catalog, named loads and user invocations. */
  excludedSkills?: string[]
  /** With a token meter, shorten direct repeats while the same full skill remains visible. Defaults to false. */
  dedupeVisibleSkills?: boolean
}

/** Validate and default the model-facing skill catalog configuration. */
export const Config: z<Config> = z.object({
  catalogDescriptionMaxLength: z.number().default(DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH),
  excludedSkills: z.array(z.string()).default([]),
  dedupeVisibleSkills: z.boolean().default(false),
})

// Overflow recovery can prune the first copy and retry without another pre-step.
const REPEAT_NOTICE = 'This skill was loaded earlier. If its instructions are missing or incomplete, load it again.'

type SkillValue = Pick<SkillDefinition, 'name' | 'provider' | 'resourceBase' | 'content'>

/** A call ID alone identifies neither the tool nor the requested skill. */
function visibleCall(messages: readonly Message[], callId: ToolCallId, name: string) {
  let call: Message['id'] | undefined
  let result: ToolResultMessage | undefined
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type !== 'tool-call' || block.id !== callId) continue
        if (call !== undefined || block.name !== 'skill' || !isDeepStrictEqual(JSON.parse(block.arguments), { name })) return
        call = message.id
      }
    } else if (message.role === 'tool' && message.toolCallId === callId) {
      if (call === undefined || result !== undefined || message.source.callId !== callId || message.isError !== false) return
      result = message
    }
  }
  if (call !== undefined) return { call, result }
}

/** Only the current plugin instance can attest to the lookup behind a projected result. */
class VisibleSkillLoads {
  private readonly executing = new WeakMap<ToolExecution, {
    value: SkillValue; lookup: SkillLookup; skills: SkillSummary[]; skill: SkillDefinition
  }>()
  private readonly full = new WeakMap<Agent, Map<string, { call: Message['id']; callId: ToolCallId; identity: string }>>()
  private readonly pending = new WeakMap<Agent, {
    from: SessionLogOffset
    noticeTokens: number
    notices: Map<ToolCallId, ToolResultMessage>
  }>()

  constructor(private readonly ctx: Context) {}

  record(exec: ToolExecution, lookup: SkillLookup, skills: SkillSummary[], skill: SkillDefinition, value: SkillValue): void {
    const { agent } = exec
    if (agent === undefined || exec.toolStep?.agent !== agent || exec.parent !== undefined || exec.rootCallId !== exec.callId) return
    this.executing.set(exec, { value, lookup, skills, skill })
  }

  finalize(exec: ToolExecution, result: ToolExecutionResult): ContentBlock[] | undefined {
    const load = this.executing.get(exec)
    this.executing.delete(exec)
    const { agent, callId } = exec
    if (load === undefined || agent === undefined || result.isError || exec.signal.aborted) return
    const { value, lookup, skills, skill } = load
    if (!isDeepStrictEqual(result.value, value)
      || !isDeepStrictEqual(result.content, [{ type: 'text', text: renderSkillContent(value) }])) return
    const messages = agent.session.deriveMessages()
    const current = visibleCall(messages, callId, value.name)
    if (current === undefined || current.result !== undefined) return
    const identity = JSON.stringify([
      lookup.host, lookup.cwd, lookup.hostIsOnlyMachine, lookup.switchable,
      skill.provider, skill.source, skill.path, skill.resourceBase, skill.invocation,
      createHash('sha256').update(value.content).digest('hex'),
    ])
    // Keep at most one call per currently listed name in this Agent's scope.
    let calls = this.full.get(agent)
    if (calls === undefined) {
      calls = new Map()
      this.full.set(agent, calls)
    } else {
      const names = new Set(skills.map(entry => entry.name))
      for (const name of calls.keys()) if (!names.has(name)) calls.delete(name)
    }
    const prior = calls.get(value.name)
    const meter = this.ctx.get('tokenMeter')
    if (prior?.identity === identity && meter !== undefined) {
      const previous = visibleCall(messages, prior.callId, value.name)
      if (previous?.call === prior.call && previous.result !== undefined
        && isDeepStrictEqual(previous.result.content, result.content)) {
        const content: ContentBlock[] = [{ type: 'text', text: REPEAT_NOTICE }]
        let batch = this.pending.get(agent)
        if (batch === undefined) {
          // Every notice has the same role and content. Keep its price even if
          // the optional meter unloads before the next step.
          const noticeTokens = meter.estimateMessage({ ...previous.result, content })
          batch = { from: agent.session.seq, noticeTokens, notices: new Map() }
          this.pending.set(agent, batch)
        }
        batch.notices.set(callId, previous.result)
        return content
      }
    }
    calls.set(value.name, { call: current.call, callId, identity })
    return undefined
  }

  /** Compaction between result settlement and the next step can leave a notice without its full body. */
  async reconcile(agent: Agent, signal: AbortSignal): Promise<void> {
    const batch = this.pending.get(agent)
    if (batch === undefined) return
    const { session } = agent
    const visible = new Set(session.deriveMessages())
    for (const [id, original] of batch.notices) {
      if (visible.has(original)) batch.notices.delete(id)
    }
    if (batch.notices.size > 0) {
      const events = await session.readEvents(batch.from)
      signal.throwIfAborted()
      for (const event of events) {
        if (event.type !== 'tool/result' || event.surfaceOp !== 'append' || !session.surface.nodes.includes(event.seq)) continue
        const message = event.data.message
        const original = batch.notices.get(message.toolCallId)
        if (original === undefined || message.isError !== false || session.deriveEventMessage(event) !== message
          || !isDeepStrictEqual(message.content, [{ type: 'text', text: REPEAT_NOTICE }])) continue
        // The projection consumes this price only for the immediately following replacement.
        session.append('compaction/prune', {
          shadowedRange: { start: event.seq, end: event.seq },
          shadowedSeqs: [event.seq],
          shadowedTokenCount: batch.noticeTokens,
        })
        session.append('tool/result', {
          ...event.data, message: { ...message, content: original.content },
        }, {
          surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq],
        })
      }
    }
    this.pending.delete(agent)
  }
}

/**
 * Register the loader, explicit invocations and durable catalog. Agents in
 * this scope retain catalog guidance when they restrict or shadow the tool.
 * @param ctx - plugin context that owns registrations and live lookup state.
 * @param config - catalog, exclusion and duplicate-result settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const visibleLoads = config.dedupeVisibleSkills === true ? new VisibleSkillLoads(ctx) : undefined
  const catalogDescriptionMaxLength = config.catalogDescriptionMaxLength ?? DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH
  assertPositiveInteger('catalogDescriptionMaxLength', catalogDescriptionMaxLength, 3)

  const excludedSkills = new Set(config.excludedSkills)
  for (const name of excludedSkills) {
    if (!isSkillName(name)) throw new RangeError(`invalid excluded skill name "${name}"`)
  }

  // Project skills come from the checkout the agent's tool calls target. The agent is its own scope
  // key, so the lookup resolves the layered registry exactly as this agent's composition sees it. The
  // host-switch decision is taken once, so a list recorded while the lookup awaits changes neither the filter
  // nor the rendered directory of its results.
  const lookupFor = async (agent: Agent, signal: AbortSignal): Promise<SkillLookup> => {
    const canSwitch = ctx.get('execHostPolicy')?.canSwitchHosts(agent.session)
    // Without the service nothing reports a switch, so no host is treated as the agent's only machine.
    const switchable = canSwitch === true
    const hostIsOnlyMachine = canSwitch === false
    const host = ctx.workingDirectory.host(agent.session)
    if (host === undefined) return { cwd: await ctx.workingDirectory.ensure(agent, signal), switchable, signal, scope: agent }
    return { cwd: host.cwd, host: host.id, hostIsOnlyMachine, switchable, signal, scope: agent }
  }

  // On an agent's only machine, a skill qualifies when its resources are in a directory on that host or at a URL,
  // or when it has no resource base.
  const usable = (lookup: SkillViewOptions, skill: SkillSummary): boolean => {
    if (lookup.host === undefined || lookup.hostIsOnlyMachine !== true) return true
    const base = skill.resourceBase
    return base === undefined || base.kind === 'url' || (base.kind === 'directory' && base.host === lookup.host)
  }

  // A base directory names its host only while the agent's model can switch hosts; one without a host is on this machine.
  const located = (base: SkillResourceBase | undefined, lookup: SkillLookup): { resourceBase?: SkillResourceBase } => {
    if (base === undefined) return {}
    if (base.kind !== 'directory') return { resourceBase: { ...base } }
    const execHostPolicy = ctx.get('execHostPolicy')
    if (!lookup.switchable || execHostPolicy === undefined) return { resourceBase: { kind: 'directory', path: base.path } }
    return { resourceBase: { kind: 'directory', path: base.path, host: base.host ?? execHostPolicy.localAlias } }
  }

  const skillTool = defineTool({
    name: 'skill',
    host: 'independent',
    description: 'Load the full instructions for a skill. Call it before acting on a task that names or clearly matches a skill in the session skill catalog.',
    parameters: {
      name: { type: 'string', required: true, description: 'The exact skill name from the available skills list.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          provider: { type: 'string', required: true },
          resourceBase: {
            oneOf: [
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'directory' },
                  path: { type: 'string', required: true },
                  host: { type: 'string' },
                },
              },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'url' },
                  url: { type: 'string', required: true },
                },
              },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'opaque' },
                  description: { type: 'string', required: true },
                },
              },
            ],
          },
          content: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSkillContent(value) }],
    },
    async execute(args, exec) {
      if (!isSkillName(args.name)) {
        throw new ToolArgsError([`invalid skill name "${args.name}"`])
      }
      const lookup: SkillLookup = exec.agent === undefined ? { signal: exec.signal, switchable: false } : await lookupFor(exec.agent, exec.signal)
      const skills = await ctx.skills.list(lookup)
      const summary = skills.find(skill => skill.name === args.name && usable(lookup, skill))
      if (!summary || excludedSkills.has(args.name)) {
        throw new SkillError(`skill "${args.name}" is unknown or no longer available`, 'SKILL_NOT_FOUND')
      }
      if (!isModelInvocable(summary)) {
        throw new SkillError(`skill "${args.name}" is not available for model invocation`, 'SKILL_NOT_MODEL_INVOCABLE')
      }
      const skill = await ctx.skills.get(args.name, lookup)
      if (!skill || !usable(lookup, skill)) {
        throw new SkillError(`skill "${args.name}" is unknown or no longer available`, 'SKILL_NOT_FOUND')
      }
      if (!isModelInvocable(skill)) {
        throw new SkillError(`skill "${args.name}" is not available for model invocation`, 'SKILL_NOT_MODEL_INVOCABLE')
      }
      const value = {
        name: skill.name,
        provider: skill.provider,
        ...located(skill.resourceBase, lookup),
        content: skill.content,
      }
      if (exec.definition === skillTool) visibleLoads?.record(exec, lookup, skills, skill, value)
      return value
    },
    finalizeContent(exec, result) {
      try {
        return visibleLoads?.finalize(exec, result)
      } catch (_error: unknown) {
        // Unreadable history or ambiguous arguments leave the policy's result intact.
        return undefined
      }
    },
    presentCall(args) {
      return { card: 'generic', title: `Load skill ${args.name}`, kind: 'read', rawInput: args.name }
    },
  })
  ctx.tools.register(skillTool)

  // Only direct user messages can invoke a skill with a leading /name, including skills hidden from
  // the model. Register before the catalog listener so the returning waterfall appends the requested
  // instructions after the catalog. Leave unknown tokens untouched.
  ctx.on('agent/pre-step', async (
    { agent, messages, signal, step },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || (step === 1 && messages.length > 0 && decision.messages.length === 0)) return decision
    const names = invokedSkillNames(messages).filter(name => !excludedSkills.has(name))
    if (names.length === 0) return decision
    signal.throwIfAborted()
    const lookup = await lookupFor(agent, signal)
    const injections: UserMessage[] = []
    for (const name of names) {
      const skill = await ctx.skills.get(name, lookup)
      signal.throwIfAborted()
      // Unknown names and user-disabled skills stay plain prose: the
      // gesture was never a claim this boundary recognizes. The check sits
      // on the loaded definition — the single lookup that produces what is
      // actually injected.
      if (skill === undefined || !isUserInvocable(skill) || !usable(lookup, skill)) continue
      const source: SkillInvocationSource = { kind: 'skill-invocation', name, form: 'instructions' }
      injections.push(createUserMessage({
        content: [{ type: 'text', text: renderSkillContent({ ...skill, ...located(skill.resourceBase, lookup) }) }],
        source,
      }))
    }
    if (injections.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...injections] }
  })

  // Register after the tool so reverse teardown removes guidance first. The listener shares the
  // tool's registration scope: every Agent under it receives the catalog, including one whose
  // scope restricts or shadows the tool.
  ctx.on('agent/pre-step', async (
    { agent, messages, signal, step },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || (step === 1 && messages.length > 0 && decision.messages.length === 0)) return decision
    signal.throwIfAborted()
    if (visibleLoads !== undefined) await visibleLoads.reconcile(agent, signal)
    const lookup = await lookupFor(agent, signal)
    const snapshot = await ctx.skills.snapshot(lookup)
    signal.throwIfAborted()
    const skills = snapshot.skills.filter(skill => isModelInvocable(skill) && !excludedSkills.has(skill.name) && usable(lookup, skill))
    const entries = catalogSourceEntries(skills, catalogDescriptionMaxLength)
    const incomplete = !snapshot.complete
    const digest = digestCatalogEntries(entries, incomplete)
    const history = catalogHistory(agent)
    const existing = catalogMessage(decision.messages)
    if (history.visibleDigest === digest) {
      return existing === undefined
        ? decision
        : { ...decision, messages: decision.messages.filter(message => message.id !== existing.message.id) }
    }
    if (existing !== undefined && digestCatalogEntries(existing.entries, existing.incomplete) === digest) return decision
    if (!history.published && skills.length === 0 && !incomplete) {
      return existing === undefined
        ? decision
        : { ...decision, messages: decision.messages.filter(message => message.id !== existing.message.id) }
    }
    const catalog = history.published
      ? renderCatalogUpdate(entries, incomplete)
      : renderCatalogMessage(entries, incomplete)
    if (existing !== undefined) {
      const replaced = decision.messages.map(message => message.id === existing.message.id ? catalog : message)
      return { ...decision, messages: replaced }
    }
    const at = agent.session.surface.nodes.length === 0 ? 0 : decision.messages.length
    return { ...decision, messages: decision.messages.toSpliced(at, 0, catalog) }
  })
}

function renderCatalogMessage(entries: SkillCatalogSource['entries'], incomplete: boolean): UserMessage {
  return createUserMessage({
    content: [{
      type: 'text',
      text: [
        '<system-reminder>',
        entries.length === 0
          ? 'No skills could be confirmed in this discovery attempt.'
          : 'A skill is a reusable set of task-specific instructions. The following skills are available in this session:',
        '',
        '<available_skills>',
        ...renderCatalogEntries(entries),
        '</available_skills>',
        '',
        ...incomplete ? [incompleteCatalogNotice(), ''] : [],
        entries.length === 0
          ? 'Wait for an updated catalog before calling the `skill` tool. Do not infer skill instructions from an empty catalog.'
          : "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.",
        'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
        '</system-reminder>',
      ].join('\n'),
    }],
    source: {
      kind: 'skill-catalog',
      form: 'catalog',
      entries,
      ...incomplete ? { incomplete: true } : {},
    },
  })
}

function renderCatalogUpdate(entries: SkillCatalogSource['entries'], incomplete: boolean): UserMessage {
  const availability = entries.length === 0
    ? [
      incomplete
        ? 'No skills could be confirmed in this discovery attempt. Do not use names from earlier skill catalogs.'
        : 'No skills are currently available through the `skill` tool. Do not use names from earlier skill catalogs.',
      'A user may still invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool for it.',
    ]
    : [
      'Use only names in this replacement catalog. If the user names a listed skill, or the task clearly matches its description, call the `skill` tool with the exact name before acting.',
      'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
    ]
  return createUserMessage({
    content: [{
      type: 'text',
      text: [
        '<system-reminder>',
        incomplete
          ? 'Skill discovery is incomplete. This catalog of currently available skills replaces every earlier available-skills list in this session:'
          : 'The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:',
        '',
        '<available_skills>',
        ...renderCatalogEntries(entries),
        '</available_skills>',
        '',
        ...incomplete ? [incompleteCatalogNotice(), ''] : [],
        ...availability,
        '</system-reminder>',
      ].join('\n'),
    }],
    source: {
      kind: 'skill-catalog',
      form: 'catalog',
      update: true,
      entries,
      ...incomplete ? { incomplete: true } : {},
    },
  })
}

function incompleteCatalogNotice(): string {
  return 'Some skills could not be checked. Only confirmed skills are listed; a lower-priority definition of the same name may be selected when a preferred source is unavailable. Discovery will be retried on the next request.'
}

/**
 * Model-facing catalog lines, projected from the same entries the source records.
 * The pseudo-XML escaping belongs to this frame, not to the published fact, so it
 * is applied here and never stored. Names are `isSkillName`-validated and carry
 * no escapable character.
 */
function renderCatalogEntries(entries: SkillCatalogSource['entries']): string[] {
  return entries.map(entry => `- \`${entry.name}\`: ${escapeText(entry.description)}`)
}

/**
 * Catalog identity includes durable entries and completeness so recovery clears
 * a discovery warning even when the entries are unchanged.
 */
function digestCatalogEntries(entries: SkillCatalogSource['entries'], incomplete = false): string {
  // JSON per entry rather than a separator character: every separator is itself
  // a legal description character, so only quoting makes the boundary exact.
  const canonical = entries.map(entry => JSON.stringify([entry.name, entry.description])).join('\n')
  return createHash('sha256')
    .update(incomplete ? 'incomplete\n' : '')
    .update(canonical)
    .digest('hex')
}

/**
 * Seed validation checks the source kind but cannot guarantee catalog fields. Ignore unusable records
 * so a malformed seed cannot block every later turn.
 */
function readCatalogEntries(source: unknown): SkillCatalogSource['entries'] | undefined {
  const entries = (source as { entries?: unknown }).entries
  if (!Array.isArray(entries)) return undefined
  const readable: { name: string; description: string }[] = []
  for (const entry of entries as readonly unknown[]) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const { name, description } = entry as { name?: unknown; description?: unknown }
    if (typeof name !== 'string' || name === '' || typeof description !== 'string') return undefined
    readable.push({ name, description })
  }
  return readable
}

function catalogHistory(agent: Agent): { visibleDigest?: string; published: boolean } {
  const visible = new Set(agent.session.surface.nodes)
  let published = false
  for (let index = agent.session.seq - 1; index >= 0; index -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = agent.session.eventAt(SessionSeq(index))
    if (event === undefined) {
      throw new Error(`skill catalog cannot read seq ${String(index)} below the current Session length`)
    }
    if (event.type !== 'user/message' || event.data.source.kind !== 'skill-catalog') continue
    const entries = readCatalogEntries(event.data.source)
    if (entries === undefined) continue
    const digest = digestCatalogEntries(entries, event.data.source.incomplete === true)
    published = true
    if (visible.has(event.seq)) return { visibleDigest: digest, published }
  }
  return { published }
}

function catalogMessage(
  messages: readonly UserMessage[],
): { message: UserMessage; entries: SkillCatalogSource['entries']; incomplete: boolean } | undefined {
  for (const message of messages) {
    if (message.source.kind !== 'skill-catalog') continue
    const entries = readCatalogEntries(message.source)
    if (entries !== undefined) return { message, entries, incomplete: message.source.incomplete === true }
  }
  return undefined
}

function catalogDescription(value: string, maxLength: number): string {
  const normalized = value.replaceAll(/\s+/g, ' ').trim()
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 3)}...`
}

function assertPositiveInteger(name: string, value: number, minimum = 1): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`tool-skill: ${name} must be an integer greater than or equal to ${minimum}`)
  }
}

/**
 * A whitespace-bounded `/name` token (the public skill-name grammar) anywhere
 * in the text — the same word-boundary shape the transcript chip decoration
 * uses, so a gesture reads as one wherever it sits in the sentence. A second
 * `/` or any non-boundary character breaks the match, which keeps file paths
 * (`/usr/bin`) and fractions (`5/8`) out.
 */
const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g

/**
 * `/name` gesture tokens from the claimed user messages, deduplicated in
 * first-seen order. Every text block of direct user input is scanned; no
 * other source can forge a gesture.
 * @param messages - the step's claimed batch.
 * @returns candidate skill names, unvalidated against the registry.
 */
function invokedSkillNames(messages: readonly UserMessage[]): string[] {
  const names: string[] = []
  for (const message of messages) {
    if ((message.source as { kind?: unknown }).kind !== 'user') continue
    for (const block of message.content) {
      if (block.type !== 'text') continue
      for (const match of block.text.matchAll(SKILL_GESTURE)) {
        const name = match[2]
        if (name !== undefined && !names.includes(name)) names.push(name)
      }
    }
  }
  return names
}
