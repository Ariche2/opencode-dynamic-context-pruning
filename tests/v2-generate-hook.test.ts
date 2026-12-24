import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { WithParts } from "../lib/state"

const root = mkdtempSync(join(tmpdir(), "dcp-v2-generate-"))
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
process.env.OPENCODE_CONFIG_DIR = join(root, "config", "opencode")
test.after(() => rmSync(root, { recursive: true, force: true }))

// Persistence resolves its storage path when imported, after the test home is set.
const { Logger } = await import("../lib/logger")
const { createSessionState } = await import("../lib/state")
const { createCompressRangeTool } = await import("../lib/compress/range")
const { PromptStore } = await import("../lib/prompts/store")
// The full V2 setup chain cannot be imported under node:test+tsx (its
// runtime deps, e.g. jsonc-parser via lib/config, only resolve when bundled
// — which is how production ships). Bundle lib/v2/index.ts exactly like the
// production dist, then import the bundle. It shares on-disk persistence
// with the src imports above via the env vars set at the top of this file.
const bundleDir = mkdtempSync(join(process.cwd(), ".v2-generate-test-"))
test.after(() => rmSync(bundleDir, { recursive: true, force: true }))
execFileSync(join(process.cwd(), "node_modules/.bin/tsup"), [
    join(process.cwd(), "lib/v2/index.ts"),
    "--format",
    "esm",
    "--out-dir",
    bundleDir,
    "--silent",
])
const { setup } = await import(join(bundleDir, "index.js"))
const logger = new Logger(false)

function rawMessages(sessionID: string): WithParts[] {
    return ["user", "assistant"].map((role, index) => ({
        info: {
            id: `msg_${index + 1}`,
            role,
            sessionID,
            agent: "build",
            model: { providerID: "lab", modelID: "test" },
            time: { created: index + 1 },
        },
        parts: [
            {
                type: "text",
                text: index === 0 ? "Original user content" : "Original assistant content",
            },
        ],
    })) as WithParts[]
}

/** Persist an active compressed block spanning both fixture messages. */
async function seedCompressedBlock(sessionID: string) {
    const raw = rawMessages(sessionID)
    const state = createSessionState("compact")
    const client = {
        session: {
            messages: async () => ({ data: raw }),
            get: async () => ({ data: { parentID: null } }),
        },
    }
    const tool = createCompressRangeTool({
        client,
        state,
        logger,
        prompts: new PromptStore(logger, root, false, "compact"),
        config: {
            compress: {
                mode: "range",
                permission: "allow",
                protectedTools: [],
                protectUserMessages: false,
            },
            manualMode: { enabled: false, automaticStrategies: true },
            experimental: { allowSubAgents: false },
            turnProtection: { enabled: false, turns: 4 },
            strategies: { deduplication: { enabled: false }, purgeErrors: { enabled: false } },
            pruneNotification: "off",
            protectedFilePatterns: [],
        } as any,
    } as any)
    await tool.execute(
        { topic: "First", content: [{ startId: "@1@", endId: "@2@", summary: "FIRST_SUMMARY" }] },
        {
            sessionID,
            messageID: "msg_compress",
            ask: async () => {},
            metadata() {},
        } as Parameters<typeof tool.execute>[1],
    )
    assert.ok(
        existsSync(join(root, "data/opencode/storage/plugin/dcp", `${sessionID}.json`)),
        "compressed block persisted",
    )
}

function entries(sessionID: string) {
    return [
        { id: "msg_1", type: "user", time: { created: 1 }, text: "Original user content" },
        {
            id: "msg_2",
            type: "assistant",
            time: { created: 2 },
            agent: "build",
            model: { providerID: "lab", id: "test" },
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            content: [{ type: "text", text: "Original assistant content" }],
        },
        {
            // The compress tool call's own message: syncCompressionBlocks
            // deactivates persisted blocks whose origin message is absent.
            id: "msg_compress",
            type: "assistant",
            time: { created: 3 },
            agent: "build",
            model: { providerID: "lab", id: "test" },
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            content: [
                {
                    id: "call_compress",
                    type: "tool",
                    name: "compress",
                    state: {
                        status: "completed",
                        input: {
                            topic: "First",
                            content: [{ startId: "@1@", endId: "@2@", summary: "FIRST_SUMMARY" }],
                        },
                        content: [{ type: "text", text: "Compressed" }],
                    },
                },
            ],
        },
        { id: "msg_3", type: "user", time: { created: 4 }, text: "Continue please" },
    ] as any
}

function nativeMessages() {
    return [
        { id: "msg_1", role: "user", content: [{ type: "text", text: "Original user content" }] },
        {
            id: "msg_2",
            role: "assistant",
            content: [{ type: "text", text: "Original assistant content" }],
        },
        {
            id: "msg_compress",
            role: "assistant",
            content: [
                {
                    type: "tool-call",
                    id: "call_compress",
                    name: "compress",
                    input: {
                        topic: "First",
                        content: [{ startId: "@1@", endId: "@2@", summary: "FIRST_SUMMARY" }],
                    },
                },
            ],
        },
        { id: "msg_3", role: "user", content: [{ type: "text", text: "Continue please" }] },
    ] as any[]
}

function makeEvent(sessionID: string) {
    return {
        sessionID,
        agent: "build",
        model: { providerID: "lab", id: "test" },
        system: [{ type: "text", text: "ORIGINAL_SYSTEM" }],
        messages: nativeMessages(),
        tools: { compress: { description: "x", input: { type: "object" } } },
    } as any
}

async function makeSetup(sessionID: string) {
    const hooks = new Map<string, (event: any) => Promise<void>>()
    const session = {
        id: sessionID,
        agent: "build",
        model: { providerID: "lab", id: "test" },
        permissions: [],
    }
    const ctx: any = {
        location: { directory: root },
        model: {
            transform: async (cb: any) => {
                cb({ list: () => [] })
            },
        },
        session: {
            hook: async (kind: string, cb: (event: any) => Promise<void>) => {
                hooks.set(kind, cb)
            },
            get: async () => session,
            context: async () => entries(sessionID),
        },
        agent: {
            get: async () => ({ data: { permissions: [] } }),
        },
        tool: {
            transform: async (cb: any) => {
                cb({ add: () => {} })
            },
        },
        command: {
            transform: async (cb: any) => {
                cb({ add: () => {} })
            },
        },
        rpc: {
            register: async () => ({ events: { emit: async () => {} } }),
        },
        permission: {},
    }
    await setup(ctx)
    return hooks
}

test("V2 registers context, compaction and generate session hooks (issue #685)", async () => {
    const hooks = await makeSetup(`ses_gen_register_${Date.now()}`)
    for (const kind of ["context", "compaction", "generate"]) {
        assert.ok(hooks.has(kind), `${kind} hook registered`)
    }
})

test("generate hook prunes compressed ranges without touching system or injecting IDs", async () => {
    const sessionID = `ses_gen_prune_${Date.now()}`
    await seedCompressedBlock(sessionID)
    const hooks = await makeSetup(sessionID)
    const event = makeEvent(sessionID)
    await hooks.get("generate")!(event)

    const sent = JSON.stringify(event.messages)
    assert.match(sent, /FIRST_SUMMARY/, "compressed block summary sent on generate")
    assert.doesNotMatch(sent, /Original user content/, "original range text replaced")
    assert.deepEqual(
        event.system,
        [{ type: "text", text: "ORIGINAL_SYSTEM" }],
        "system prompt untouched on generate",
    )
    assert.doesNotMatch(sent, /dcp-message-id/, "no message-id tags on generate")
    assert.doesNotMatch(sent, /@4@/, "no injected message IDs on generate")
})

test("context hook still injects message IDs and DCP system prompt", async () => {
    const sessionID = `ses_ctx_inject_${Date.now()}`
    await seedCompressedBlock(sessionID)
    const hooks = await makeSetup(sessionID)
    const event = makeEvent(sessionID)
    await hooks.get("context")!(event)

    const sent = JSON.stringify(event.messages)
    assert.match(sent, /FIRST_SUMMARY/, "compressed block summary sent on context")
    assert.match(sent, /@4@/, "message IDs injected on context")
    assert.notDeepEqual(
        event.system,
        [{ type: "text", text: "ORIGINAL_SYSTEM" }],
        "system prompt augmented on context",
    )
})
