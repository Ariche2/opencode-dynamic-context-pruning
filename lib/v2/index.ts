import type { Plugin } from "@opencode/plugin"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { getConfig } from "../config"
import { Logger } from "../logger"
import { PromptStore } from "../prompts/store"
import { createCompressMessageTool, createCompressRangeTool } from "../compress"
import { attachCompressionDuration } from "../compress/state"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../hooks"
import {
    createSessionState,
    ensureSessionInitialized,
    checkSession,
    saveSessionState,
    syncToolCache,
    type SessionState,
} from "../state"
import { assignMessageRefs } from "../message-ids"
import { applyPendingManualTrigger } from "../commands/manual"
import {
    buildPriorityMap,
    buildToolIdList,
    injectCompressNudges,
    injectMessageIds,
    injectExtendedSubAgentResults,
    prune,
    stripHallucinations,
    syncCompressionBlocks,
} from "../messages"
import { cleanResponsesEvent, cleanResponsesStream } from "../messages/utils"
import { countTokens } from "../token-utils"
import { matchesGlob } from "../protected-patterns"
import { history, project } from "./messages"
import { analyzeContextTokens } from "../commands/context"
import { buildStatsReport } from "../commands/stats"
import { rpc } from "./rpc"

// Extension point for future model-invisible V2 reports. Never use synthetic()
// here: its text would enter the model's context, unlike V1 ignored messages.
export async function report(logger: Logger, text: string, sessionID?: string) {
    logger.debug("V2 report (display pending)", { sessionID, text })
}

export interface DcpNotification {
    title: string
    message: string
    variant: "default" | "info" | "success" | "error" | "warning"
    sessionID?: string
    kind?: "prune" | "compress"
}

// Set once the `dcp` RPC is registered in setup(); cleared on teardown.
// Toast-type notifications are emitted on the RPC `notification` event so GUI
// clients can show them as toasts. In-chat (ignored-message) reports routed
// through `report()`/`session.prompt` deliberately do not emit: they were
// never toasts, and emitting them would duplicate the V1 in-chat behaviour as
// GUI toasts.
let emitNotification: ((notification: DcpNotification) => Promise<void>) | undefined

// Last GUI context-refresh emit per session (see the context hook): the
// pill re-seeds from snapshots, and model requests can fire several times
// per turn, so emits are throttled to match the GUI pill throttle.
const lastContextRefreshAt = new Map<string, number>()

function notificationVariant(value: unknown): DcpNotification["variant"] {
    return value === "default" || value === "success" || value === "error" || value === "warning"
        ? value
        : "info"
}

export async function setup(ctx: Plugin.Context) {
    const warnings = {
        tui: {
            showToast: async (input: { body: { message: string } }) => {
                console.warn(`DCP: ${input.body.message}`)
            },
        },
    }
    const config = getConfig({ directory: ctx.location.directory, client: warnings })
    if (!config.enabled) {
        await ctx.rpc.register(
            { ...rpc, methods: { status: rpc.methods.status } },
            { status: async () => ({ enabled: false }) },
        )
        return
    }
    const logger = new Logger(config.debug)
    const prompts = new PromptStore(
        logger,
        ctx.location.directory,
        config.experimental.customPrompts,
        "compact",
    )
    const sessions = new Map<string, SessionState>()
    const queues = new Map<string, Promise<unknown>>()
    const limits = new Map<string, number>()
    const aliases: Record<string, string> = {
        task: "subagent",
        bash: "shell",
        apply_patch: "patch",
    }
    for (const list of [
        config.compress.protectedTools,
        config.commands.protectedTools,
        config.strategies.deduplication.protectedTools,
        config.strategies.purgeErrors.protectedTools,
    ]) {
        for (const name of [...list])
            if (aliases[name] && !list.includes(aliases[name]!)) list.push(aliases[name]!)
    }

    function serial<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
        const pending = (queues.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(operation)
        queues.set(sessionID, pending)
        void pending
            .finally(() => {
                if (queues.get(sessionID) === pending) queues.delete(sessionID)
            })
            .catch(() => {})
        return pending
    }

    // Marker checked by lib/ui/notification.ts: only this in-process stub
    // understands the V2-only `kind`/`sessionID` toast-body fields below.
    // The real V1 SDK client's showToast body type has no such fields, so
    // notification.ts must not send them there (see notificationBody()).
    const client = {
        __dcpV2Notifications: true,
        session: {
            get: async ({ path }: { path: { id: string } }) => ({
                data: await ctx.session.get({ sessionID: path.id }),
            }),
            messages: async ({ path }: { path: { id: string } }) => {
                const [entries, session] = await Promise.all([
                    ctx.session.context({ sessionID: path.id }),
                    ctx.session.get({ sessionID: path.id }),
                ])
                return { data: history(entries, session) }
            },
            prompt: async (input: {
                path: { id: string }
                body: { parts: Array<{ text: string }> }
            }) =>
                report(logger, input.body.parts.map((part) => part.text).join("\n"), input.path.id),
        },
        tui: {
            showToast: async (input: {
                body: {
                    title?: string
                    message: string
                    variant?: string
                    duration?: number
                    // V2-only fields, attached by lib/ui/notification.ts only
                    // when the client carries the __dcpV2Notifications marker.
                    kind?: string
                    sessionID?: string
                }
            }) => {
                await report(logger, input.body.message)
                if (emitNotification)
                    await emitNotification({
                        title: input.body.title ?? "DCP",
                        message: input.body.message,
                        variant: notificationVariant(input.body.variant),
                        sessionID:
                            typeof input.body.sessionID === "string" && input.body.sessionID
                                ? input.body.sessionID
                                : undefined,
                        kind:
                            input.body.kind === "prune" || input.body.kind === "compress"
                                ? input.body.kind
                                : undefined,
                    }).catch(() => {})
            },
        },
    }

    async function load(sessionID: string, agentID?: string) {
        const [session, entries] = await Promise.all([
            ctx.session.get({ sessionID }),
            ctx.session.context({ sessionID }),
        ])
        const selected =
            agentID ??
            session.agent ??
            entries.findLast((entry) => entry.type === "assistant")?.agent
        if (!selected) throw new Error("DCP commands require a session with a selected agent")
        const { data: agent } = await ctx.agent.get({ agentID: selected })
        let state = sessions.get(sessionID)
        if (!state) {
            state = createSessionState("compact")
            sessions.set(sessionID, state)
        }
        const messages = history(entries, session)
        await ensureSessionInitialized(
            client,
            state,
            sessionID,
            logger,
            messages,
            config.manualMode.enabled,
        )
        await checkSession(client, state, logger, messages, config.manualMode.enabled)
        const rule = [...agent.permissions, ...(session.permissions ?? [])].findLast(
            (rule) => matchesGlob("compress", rule.action) && matchesGlob("*", rule.resource),
        )
        state.compressPermission =
            config.compress.permission === "deny"
                ? "deny"
                : rule?.effect === "deny"
                  ? "deny"
                  : config.compress.permission === "ask" || rule?.effect === "ask"
                    ? "ask"
                    : "allow"
        return { state, entries, session, messages }
    }

    function allowed(state: SessionState) {
        if (state.isSubAgent && !config.experimental.allowSubAgents)
            throw new Error("DCP compression is disabled in subagents")
        if (state.compressPermission === "deny") throw new Error("DCP compression is denied")
    }

    // permission.assert exists from OpenCode 2.0.29; the plugin types used here predate it.
    const permission = ctx.permission as typeof ctx.permission & {
        assert?: (input: {
            sessionID: string
            agent?: string
            action: string
            resources: string[]
            save?: string[]
            source?: { type: "tool"; messageID: string; id: string }
        }) => Promise<void>
    }

    await ctx.model.transform((editor) => {
        limits.clear()
        for (const model of editor.list())
            limits.set(`${model.providerID}/${model.id}`, model.limit.context)
    })
    // Models echo DCP's tags at the end of their replies. V2 has no hook for finished text,
    // so the reply is cleaned on the wire; only the Responses API sends it whole.
    await ctx.session.hook("http.response", (event) => {
        if (!event.response.body) return
        if (!new URL(event.request.url).pathname.endsWith("/responses")) return
        event.response = new Response(cleanResponsesStream(event.response.body), event.response)
    })
    // experimental.ws.receive exists from OpenCode 2.0.6; the plugin types used here predate it.
    const sockets = ctx.session as unknown as {
        hook(
            name: "experimental.ws.receive",
            callback: (event: { frame: string }) => void,
        ): Promise<unknown>
    }
    await sockets.hook("experimental.ws.receive", (event) => {
        event.frame = cleanResponsesEvent(event.frame)
    })
    // `generate` (session.generate: /btw aside calls, warming) must get the
    // same projection/pruning as `context` — without it those requests send
    // the raw unpruned transcript and can overflow the model window on
    // sessions whose pruned view fits comfortably (upstream issue #685).
    // The caller-visible injections below (message IDs, manual-trigger
    // consumption, DCP system prompt) stay gated to `context`: they mutate
    // or consume state for the main agent loop and must not run on
    // transient, tool-free, or summarizer calls.
    for (const kind of ["context", "compaction", "generate"] as const)
        await ctx.session.hook(kind, (event) =>
            serial(event.sessionID, async () => {
                const { state, entries, session, messages } = await load(
                    event.sessionID,
                    event.agent,
                )
                if (state.isSubAgent && !config.experimental.allowSubAgents) {
                    delete event.tools?.compress
                    return
                }
                if (state.compressPermission === "deny") delete event.tools?.compress
                state.modelContextLimit = limits.get(`${event.model.providerID}/${event.model.id}`)
                state.systemPromptTokens = countTokens(
                    event.system.map((part) => part.text).join("\n"),
                )
                const view = project(event.messages, entries, {
                    ...session,
                    agent: event.agent,
                    model: event.model,
                })
                stripHallucinations(view.messages, state.idFormat)
                assignMessageRefs(state, view.messages)
                // Compaction may select only a prefix; block origins can be in the retained tail.
                syncCompressionBlocks(state, logger, messages)
                syncToolCache(state, config, logger, view.messages)
                buildToolIdList(state, view.messages)
                prune(state, logger, config, view.messages, view.summaryBase)
                await injectExtendedSubAgentResults(
                    client,
                    state,
                    logger,
                    view.messages,
                    config.experimental.allowSubAgents,
                )
                const priorities = buildPriorityMap(config, state, view.messages)
                prompts.reload()
                injectCompressNudges(
                    state,
                    config,
                    logger,
                    view.messages,
                    prompts.getRuntimePrompts(),
                    priorities,
                    kind === "context",
                )
                if (kind === "context") {
                    injectMessageIds(state, config, view.messages, priorities)
                    applyPendingManualTrigger(state, view.messages, logger)
                }
                event.messages = view.restore()
                if (kind === "context") {
                    const system = { system: event.system.map((part) => part.text) }
                    await createSystemPromptHandler(
                        state,
                        logger,
                        config,
                        prompts,
                    )(
                        {
                            sessionID: event.sessionID,
                            model: { limit: { context: state.modelContextLimit ?? 0 } },
                        },
                        system,
                    )
                    event.system = system.system.map((text, index) => ({
                        ...event.system[index],
                        type: "text",
                        text,
                    }))
                }
                await logger.saveContext(event.sessionID, view.messages)
                if (kind === "context" && emitNotification) {
                    // Prune batches never reach GUI clients as notifications
                    // in the default config (sendUnifiedNotification has no
                    // callers, and chat-type notifications bypass the RPC
                    // event), so the GUI pill would otherwise show its seed
                    // snapshot forever. Emit a silent prune-kind refresh
                    // signal after every real turn; the GUI shows no toast
                    // for prune-kind events, it just re-seeds the pill (and
                    // the open panel). Throttled per session, fire-and-forget
                    // so a slow/broken emit never delays the model request.
                    const now = Date.now()
                    if (now - (lastContextRefreshAt.get(event.sessionID) ?? 0) >= 5000) {
                        lastContextRefreshAt.set(event.sessionID, now)
                        void emitNotification({
                            title: "DCP",
                            message: "Context updated",
                            variant: "info",
                            sessionID: event.sessionID,
                            kind: "prune",
                        }).catch(() => {})
                    }
                }
            }),
        )

    if (config.compress.permission !== "deny") {
        const define = (state: SessionState): ToolDefinition =>
            (config.compress.mode === "message"
                ? createCompressMessageTool
                : createCompressRangeTool)({ client, state, logger, config, prompts })
        const definition = define(createSessionState("compact"))
        await ctx.tool.transform((editor) =>
            editor.add({
                name: "compress",
                description: definition.description,
                input: tool.schema.object(definition.args),
                options: { codemode: false, permission: "compress" },
                execute: (input, context) =>
                    serial(context.sessionID, async () => {
                        const { state } = await load(context.sessionID, context.agent)
                        allowed(state)
                        const started = Date.now()
                        const legacy = define(state)
                        const content = await legacy.execute(input, {
                            sessionID: context.sessionID,
                            messageID: context.messageID,
                            callID: context.id,
                            agent: context.agent,
                            directory: ctx.location.directory,
                            worktree: ctx.location.directory,
                            abort: new AbortController().signal,
                            ask: async () => {
                                allowed(state)
                                if (state.compressPermission !== "ask") return
                                if (!permission.assert)
                                    throw new Error(
                                        "DCP: compress permission 'ask' requires OpenCode 2.0.29 or newer. Compression was not performed.",
                                    )
                                await permission.assert({
                                    sessionID: context.sessionID,
                                    agent: context.agent,
                                    action: "compress",
                                    resources: ["*"],
                                    save: ["*"],
                                    source: {
                                        type: "tool",
                                        messageID: context.messageID,
                                        id: context.id,
                                    },
                                })
                            },
                            metadata: ({ title }: { title?: string }) => {
                                void context.progress({ title })
                            },
                        } as Parameters<typeof legacy.execute>[1])
                        attachCompressionDuration(
                            state.prune.messages,
                            context.messageID,
                            context.id,
                            Date.now() - started,
                        )
                        await saveSessionState(state, logger)
                        // Both shared compression executors return text; the V1 helper's
                        // public return type also permits unrelated attachment results.
                        return { content: content as string }
                    }),
            }),
        )
    }
    // Shared by the server `dcp`/`dcp-compress` commands below and the RPC
    // `command` method (used by GUI clients, which have no session-command
    // API). `delivery` is omitted for RPC calls, which the prompt API treats
    // as unset.
    async function runCommand(
        name: "dcp" | "dcp-compress",
        sessionID: string,
        text: string,
        delivery?: "steer" | "queue",
    ) {
        const prompt = await serial(sessionID, async () => {
            const { state } = await load(sessionID)
            const permission = state.compressPermission ?? config.compress.permission
            if (name === "dcp-compress" || text.trim().split(/\s+/)[0] === "compress")
                allowed(state)
            const output = { parts: [] }
            await createCommandExecuteHandler(
                client,
                state,
                logger,
                config,
                ctx.location.directory,
                { global: { compress: permission }, agents: {} },
            )(
                {
                    command: name,
                    sessionID,
                    arguments: text,
                },
                output,
            )
            state.compressPermission = permission
            const pending = state.pendingManualTrigger
            if (!pending) return
            allowed(state)
            state.pendingManualTrigger = null
            return pending.prompt
        })
        if (prompt)
            await ctx.session.prompt({
                sessionID,
                text: prompt,
                delivery,
            })
    }
    if (config.commands.enabled)
        await ctx.command.transform((editor) => {
            for (const name of ["dcp", "dcp-compress"] as const)
                editor.add({
                    name,
                    description: name === "dcp" ? "DCP commands" : "Trigger DCP manual compression",
                    execute: async (invocation) =>
                        runCommand(
                            name,
                            invocation.sessionID,
                            invocation.prompt.text,
                            invocation.delivery,
                        ),
                })
        })
    const registration = await ctx.rpc.register(rpc, {
        status: async () => ({ enabled: config.commands.enabled }),
        snapshot: ({ sessionID }) =>
            serial(sessionID, async () => {
                const { state, messages, session } = await load(sessionID)
                syncCompressionBlocks(state, logger, messages)
                // state.modelContextLimit alone is not reliable here: load()
                // never sets it (only the context/compaction hooks do, from
                // the turn's model), so a snapshot for a session that has not
                // run a turn since startup/plugin reload would read a stale
                // or undefined limit. Prefer the session's selected model
                // looked up in the same catalog `limits` map the hooks use;
                // fall back to the hook-cached value, else null (unknown).
                const sessionLimit = session.model
                    ? limits.get(`${session.model.providerID}/${session.model.id}`)
                    : undefined
                const contextLimit = sessionLimit ?? state.modelContextLimit
                return {
                    manualMode: !!state.manualMode,
                    canCompress:
                        state.compressPermission !== "deny" &&
                        (!state.isSubAgent || config.experimental.allowSubAgents),
                    contextLimit: contextLimit && contextLimit > 0 ? contextLimit : null,
                    context: analyzeContextTokens(state, messages),
                    stats: await buildStatsReport(state, logger),
                }
            }),
        manual: ({ sessionID, enabled }) =>
            serial(sessionID, async () => {
                const { state } = await load(sessionID)
                state.manualMode = enabled ? "active" : false
                await saveSessionState(state, logger)
                return {}
            }),
        command: async ({ sessionID, text }) => {
            if (!config.commands.enabled) throw new Error("DCP commands are disabled")
            await runCommand("dcp", sessionID, text)
            return {}
        },
    })
    emitNotification = async (notification) => {
        await registration.events.emit("notification", notification)
    }
    logger.info("DCP V2 initialized")
    return () => {
        emitNotification = undefined
        lastContextRefreshAt.clear()
        sessions.clear()
        limits.clear()
    }
}
