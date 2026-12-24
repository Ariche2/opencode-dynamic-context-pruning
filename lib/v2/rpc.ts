import { tool } from "@opencode-ai/plugin"

const z = tool.schema
const session = z.object({ sessionID: z.string() })
const stats = z.object({
    sessionTokens: z.number(),
    sessionSummaryTokens: z.number(),
    sessionDurationMs: z.number(),
    sessionTools: z.number(),
    sessionMessages: z.number(),
    allTime: z.object({
        totalTokens: z.number(),
        totalTools: z.number(),
        totalMessages: z.number(),
        sessionCount: z.number(),
    }),
})
const context = z.object({
    system: z.number(),
    user: z.number(),
    assistant: z.number(),
    tools: z.number(),
    toolCount: z.number(),
    toolsInContextCount: z.number(),
    prunedTokens: z.number(),
    prunedToolCount: z.number(),
    prunedMessageCount: z.number(),
    total: z.number(),
})

// This plain object already has the shape `Rpc.define` from
// `@opencode/plugin/rpc` describes (a `PortableDefinition` whose schemas are
// Standard Schema validators); `Rpc.define` is a typed identity helper, so
// there is no runtime difference. Keeping the object literal avoids a runtime
// import of the dev-only `@opencode/plugin` package from shipped `lib/` code.
// The GUI half calls these by id over `Server.RpcAsync("dcp", method, input)`,
// and the V2 TUI calls them through `ctx.client.rpc(rpc)`.
export const rpc = {
    id: "dcp",
    methods: {
        status: { input: z.object({}), output: z.object({ enabled: z.boolean() }) },
        snapshot: {
            input: session,
            output: z.object({
                manualMode: z.boolean(),
                canCompress: z.boolean(),
                blockedReason: z.string().optional(),
                // Model context limit in tokens, or null when unknown (the
                // session has no selected model and no hook-cached limit).
                contextLimit: z.number().nullable(),
                context,
                stats,
            }),
        },
        manual: { input: session.extend({ enabled: z.boolean() }), output: z.object({}) },
        // Forwards `/dcp <args>` to the server `dcp` command. The GUI command
        // model passes slash arguments to its `run(input)`, but the GUI host
        // exposes no session-command API, so the GUI/TUI-forwarding path goes
        // through this RPC method instead of an HTTP session-command call.
        command: { input: session.extend({ text: z.string() }), output: z.object({}) },
    },
    events: {
        // Emitted for toast-type notifications (see `showToast` in lib/v2/index.ts).
        // Event payloads arrive on the server event stream as
        // `rpc.dcp.notification`.
        notification: {
            schema: z.object({
                title: z.string(),
                message: z.string(),
                variant: z.enum(["default", "info", "success", "error", "warning"]),
                sessionID: z.string().optional(),
                // "prune" = automatic pruning batch (frequent; GUI clients
                // update ambient surfaces silently), "compress" = a completed
                // compression (rarer; GUI clients may toast it). Absent for
                // notifications that predate the field.
                kind: z.enum(["prune", "compress"]).optional(),
            }),
        },
    },
} as const
