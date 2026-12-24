import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// Window half of the experimental GUI plugin (contract 1.22). This file is
// loaded by the Desktop/Web host directly from this `gui/` folder, so it must
// stay self-contained: no Node.js APIs and no imports from `../lib` (the host
// only reads files inside the plugin folder). The small formatting helpers
// below mirror lib/tui/format.ts and the token formatting in lib/ui/utils.ts;
// keep them in sync if those change.
//
// Data comes from the V2 server part over its `dcp` RPC (lib/v2/rpc.ts):
// status, snapshot, manual, and command (forwards `/dcp <args>`). Note the
// live host delivers RPC results as `res.json = { output: <result> }`
// (POST /api/rpc/<id>/<method>), so every call below unwraps `.output`
// (falling back to the bare value) and validates the shape before use.
// Surfaces: the panel, a per-session composer pill seeded from snapshots,
// a "manual" sidebar badge (Sessions.SetOwner), and toasts reserved for
// errors and compression completions (prune batches update pill/panel
// silently).

interface ContextBreakdown {
    system: number
    user: number
    assistant: number
    tools: number
    toolCount: number
    toolsInContextCount: number
    prunedTokens: number
    prunedToolCount: number
    prunedMessageCount: number
    total: number
}

interface StatsReport {
    sessionTokens: number
    sessionSummaryTokens: number
    sessionDurationMs: number
    sessionTools: number
    sessionMessages: number
    allTime: {
        totalTokens: number
        totalTools: number
        totalMessages: number
        sessionCount: number
    }
}

interface Snapshot {
    manualMode: boolean
    canCompress: boolean
    blockedReason?: string
    // Model context limit in tokens, or null when the server does not know
    // it (older servers omit the field entirely; normalized to null below).
    contextLimit: number | null
    context: ContextBreakdown
    stats: StatsReport
}

interface Notification {
    title: string
    message: string
    variant: "default" | "info" | "success" | "error" | "warning"
    sessionID?: string
    kind?: "prune" | "compress"
}

type Page = "panel" | "context" | "stats"

interface PanelState {
    sessionId: string
    tag: "idle" | "loading" | "ready" | "error"
    attempt: number
    data?: Snapshot
    error?: string
}

// Mirrors formatTokenCount in lib/ui/utils.ts (without the " tokens" suffix;
// callers add it where the TUI shows it inline).
function formatTokenCount(tokens: number): string {
    if (tokens >= 1000) {
        return `${(tokens / 1000).toFixed(1)}K`.replace(".0K", "K")
    }
    return tokens.toString()
}

// Mirrors lib/tui/format.ts.
function formatDuration(ms: number): string {
    const safeMs = Math.max(0, Math.round(ms))
    if (safeMs < 1000) return `${safeMs} ms`
    const totalSeconds = safeMs / 1000
    if (totalSeconds < 60) return `${totalSeconds.toFixed(1)} s`
    const wholeSeconds = Math.floor(totalSeconds)
    const hours = Math.floor(wholeSeconds / 3600)
    const minutes = Math.floor((wholeSeconds % 3600) / 60)
    const seconds = wholeSeconds % 60
    if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`
    return `${minutes}m ${seconds}s`
}

function formatRatio(inputTokens: number, outputTokens: number): string {
    if (inputTokens <= 0) return "0:1"
    if (outputTokens <= 0) return "∞:1"
    return `${Math.max(1, Math.round(inputTokens / outputTokens))}:1`
}

function pct(value: number, total: number): string {
    if (total <= 0) return "0.0%"
    return `${((value / total) * 100).toFixed(1)}%`
}

function isSnapshot(value: unknown): value is Snapshot {
    if (!value || typeof value !== "object") return false
    const snapshot = value as Snapshot
    return (
        typeof snapshot.manualMode === "boolean" &&
        typeof snapshot.canCompress === "boolean" &&
        !!snapshot.context &&
        typeof snapshot.context === "object" &&
        typeof snapshot.context.total === "number" &&
        !!snapshot.stats &&
        typeof snapshot.stats === "object" &&
        !!snapshot.stats.allTime &&
        typeof snapshot.stats.allTime === "object"
    )
}

// Server.RpcAsync delivers the RPC wire envelope: `res.json` is
// `{ output: <result> }`, not the bare result. Unwrap `.output` when present
// and fall back to the bare value (older/mocked hosts). Callers validate the
// unwrapped shape (isSnapshot, typeof checks) before using it.
function unwrapOutput<T>(json: unknown): T | undefined {
    if (json && typeof json === "object" && "output" in json) {
        return (json as { output: T }).output
    }
    return json as T | undefined
}

function normalizeSnapshot(value: Snapshot): Snapshot {
    const limit = value.contextLimit
    return {
        ...value,
        contextLimit: typeof limit === "number" && limit > 0 ? limit : null,
    }
}

function errorMessage(cause: unknown, fallback: string): string {
    if (cause instanceof Error) return cause.message
    if (typeof cause === "object" && cause && "message" in cause) {
        return String((cause as { message: unknown }).message)
    }
    return typeof cause === "string" && cause ? cause : fallback
}

export default plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server")
    const Sessions = ctx.GetService("Sessions")
    const Layout = ctx.GetService("Layout")
    const Toast = ctx.GetService("Toast")
    const Dialog = ctx.GetService("Dialog")
    const changed = ctx.CreateSignal()

    let state: PanelState = { sessionId: "", tag: "idle", attempt: 0 }
    let page: Page = "panel"
    let manualBusy = false
    let compressBusy = false

    // Composer-pill cache: latest snapshot per session, strictly that
    // session's own (no cross-session fallback). Seeded by panel fetches,
    // per-session snapshot fetches on route change, refreshed (throttled)
    // by silent prune/compress notifications and by re-seeds from the
    // pill's show() itself.
    let pill: Contribution | undefined
    const pillBySession = new Map<string, Snapshot>()
    const pillFetchAt = new Map<string, number>()
    const PILL_FETCH_THROTTLE_MS = 5000

    // Last badge state applied per session, so snapshot fetches only call
    // Sessions.SetOwner when the manual-mode badge actually changes.
    const badgeBySession = new Map<string, boolean>()

    function applyBadge(sessionId: string, manual: boolean) {
        if (!sessionId || badgeBySession.get(sessionId) === manual) return
        badgeBySession.set(sessionId, manual)
        try {
            if (manual) {
                Sessions.SetOwner(sessionId, { badge: "manual" })
            } else {
                // SessionOwnerSpec replaces the whole owner record; this
                // plugin only ever sets `badge`, so clearing with the
                // documented null removes exactly our own annotation.
                // (The typed signature takes `spec?`, hence the cast.)
                const setOwner = Sessions.SetOwner as (
                    id: string,
                    spec?: { badge?: string } | null,
                ) => void
                setOwner(sessionId, null)
            }
        } catch {
            // Badge is decorative; never let it break the panel/pill.
            badgeBySession.delete(sessionId)
        }
    }

    function noteSnapshot(sessionId: string, data: Snapshot) {
        pillBySession.set(sessionId, data)
        applyBadge(sessionId, data.manualMode)
        pill?.Refresh()
    }

    // One status+snapshot round trip with envelope unwrapping and shape
    // validation. Marks the per-session fetch time up front so concurrent
    // pill seeding and panel refreshes for the same session throttle
    // against each other instead of doubling snapshot RPCs.
    async function fetchSnapshot(
        sessionId: string,
    ): Promise<{ data: Snapshot } | { error: string }> {
        pillFetchAt.set(sessionId, Date.now())
        if (!Server.IsLive()) return { error: "Server is offline." }
        const statusRes = await Server.RpcAsync("dcp", "status", {})
        const status = unwrapOutput<{ enabled: boolean }>(statusRes.json)
        if (!statusRes.ok || !status || typeof status.enabled !== "boolean") {
            return {
                error: statusRes.error ?? `DCP status check failed (${statusRes.status}).`,
            }
        }
        if (!status.enabled) {
            return { error: "DCP commands are disabled (commands.enabled is false)." }
        }
        const res = await Server.RpcAsync<Snapshot>("dcp", "snapshot", {
            sessionID: sessionId,
        })
        const payload = unwrapOutput<Snapshot>(res.json)
        if (!res.ok || !payload || !isSnapshot(payload)) {
            return { error: res.error ?? `DCP snapshot failed (${res.status}).` }
        }
        return { data: normalizeSnapshot(payload) }
    }

    // Throttled per-session snapshot fetch feeding only the pill (and the
    // manual badge via noteSnapshot). Failures are silent: the pill simply
    // stays hidden or keeps its last values.
    function seedPill(sessionId: string) {
        if (!sessionId || !Server.IsLive()) return
        const now = Date.now()
        if (now - (pillFetchAt.get(sessionId) ?? 0) < PILL_FETCH_THROTTLE_MS) return
        pillFetchAt.set(sessionId, now)
        task.spawn(async () => {
            try {
                const result = await fetchSnapshot(sessionId)
                if ("data" in result) noteSnapshot(sessionId, result.data)
            } catch {
                // Quiet by design (see above).
            }
        })
    }

    function refresh(sessionId: string) {
        if (!sessionId) {
            state = {
                sessionId: "",
                tag: "error",
                attempt: state.attempt + 1,
                error: "Open a session first.",
            }
            changed.Fire()
            return
        }
        if (state.sessionId === sessionId && state.tag === "loading") return
        const attempt = state.attempt + 1
        const previous = state.sessionId === sessionId ? state.data : undefined
        state = { sessionId, tag: "loading", attempt, data: previous }
        changed.Fire()
        if (!Server.IsLive()) {
            state = { sessionId, tag: "error", attempt, error: "Server is offline." }
            changed.Fire()
            return
        }
        task.spawn(async () => {
            try {
                const result = await fetchSnapshot(sessionId)
                if (state.attempt !== attempt) return
                if ("error" in result) {
                    state = { sessionId, tag: "error", attempt, error: result.error }
                } else {
                    state = { sessionId, tag: "ready", attempt, data: result.data }
                    noteSnapshot(sessionId, result.data)
                }
            } catch (cause) {
                if (state.attempt !== attempt) return
                state = {
                    sessionId,
                    tag: "error",
                    attempt,
                    error: errorMessage(cause, "DCP request failed."),
                }
            }
            changed.Fire()
        })
    }

    function setManual(sessionId: string, enabled: boolean) {
        if (manualBusy || !sessionId) return
        manualBusy = true
        changed.Fire()
        task.spawn(async () => {
            try {
                const res = await Server.RpcAsync("dcp", "manual", {
                    sessionID: sessionId,
                    enabled,
                })
                const payload = unwrapOutput<Record<string, unknown>>(res.json)
                if (!res.ok || !payload || typeof payload !== "object") {
                    Toast.Error("DCP", res.error ?? `Could not update manual mode (${res.status}).`)
                } else {
                    // Reflect the toggle in the sidebar badge immediately;
                    // the refresh below re-reads the snapshot and settles
                    // pill/panel/badge from server truth.
                    applyBadge(sessionId, enabled)
                }
            } catch (cause) {
                Toast.Error("DCP", errorMessage(cause, "Could not update manual mode."))
            }
            manualBusy = false
            changed.Fire()
            refresh(sessionId)
        })
    }

    async function sendCommand(sessionId: string, text: string): Promise<boolean> {
        try {
            const res = await Server.RpcAsync("dcp", "command", { sessionID: sessionId, text })
            const payload = unwrapOutput<Record<string, unknown>>(res.json)
            if (!res.ok || !payload || typeof payload !== "object") {
                Toast.Error("DCP", res.error ?? `DCP command failed (${res.status}).`)
                return false
            }
            Toast.Info("DCP", "Command sent.")
            refresh(sessionId)
            return true
        } catch (cause) {
            Toast.Error("DCP", errorMessage(cause, "DCP command failed."))
            return false
        }
    }

    function runCommandArgs(sessionId: string, text: string) {
        task.spawn(async () => {
            await sendCommand(sessionId, text)
        })
    }

    // "Compress now" button: asks for an optional focus via the host dialog
    // prompt, then sends `compress` / `compress <focus>` through the `dcp`
    // RPC command. Server-side, runCommand("dcp", ..., text) treats text
    // whose first word is "compress" as the manual-compression trigger
    // (and the command handler turns the remainder into the focus), the
    // same path `/dcp compress ...` takes in chat.
    function compressNow(sessionId: string) {
        if (compressBusy || !sessionId) return
        task.spawn(async () => {
            let focus: string | null
            try {
                focus = await Dialog.PromptAsync({
                    title: "Compress context",
                    body: "Ask the model to compress this session's context. An optional focus guides the summary.",
                    placeholder: "Optional focus — e.g. keep the API design decisions",
                    initial: "",
                    confirmLabel: "Compress",
                    cancelLabel: "Cancel",
                })
            } catch (cause) {
                Toast.Error("DCP", errorMessage(cause, "Could not open the compress dialog."))
                return
            }
            if (focus === null) return
            const trimmed = focus.trim()
            compressBusy = true
            changed.Fire()
            try {
                await sendCommand(sessionId, trimmed ? `compress ${trimmed}` : "compress")
            } finally {
                compressBusy = false
                changed.Fire()
            }
        })
    }

    function notificationFrom(event: ServerEvent): Notification | undefined {
        // RPC events arrive on the server event stream as `rpc.dcp.notification`
        // with the notification object as the event data. Unwrap one level
        // defensively in case a host delivers the whole RPC payload instead.
        let data: unknown = event.data
        if (
            data &&
            typeof data === "object" &&
            "data" in data &&
            !("message" in data) &&
            (data as { data: unknown }).data &&
            typeof (data as { data: unknown }).data === "object"
        ) {
            data = (data as { data: unknown }).data
        }
        if (!data || typeof data !== "object") return undefined
        const record = data as Record<string, unknown>
        const message = typeof record.message === "string" ? record.message : ""
        if (!message) return undefined
        const title = typeof record.title === "string" && record.title ? record.title : "DCP"
        const variant = record.variant
        return {
            title,
            message,
            variant:
                variant === "success" ||
                variant === "error" ||
                variant === "warning" ||
                variant === "default"
                    ? variant
                    : "info",
            sessionID: typeof record.sessionID === "string" ? record.sessionID : undefined,
            kind: record.kind === "prune" || record.kind === "compress" ? record.kind : undefined,
        }
    }

    function showNotification(notification: Notification) {
        // Toast policy: prune batches fire per batch and would spam, so they
        // only refresh the pill/panel silently. Toasts are reserved for
        // errors and completed compressions. Notifications without a kind
        // (older servers) follow the error-only rule.
        const shouldToast = notification.variant === "error" || notification.kind === "compress"
        if (shouldToast) {
            if (notification.variant === "success")
                Toast.Success(notification.title, notification.message)
            else if (notification.variant === "error")
                Toast.Error(notification.title, notification.message)
            else Toast.Info(notification.title, notification.message)
        }
        const sessionId = notification.sessionID ?? Sessions.Routed()?.id ?? ""
        if (sessionId) seedPill(sessionId)
        if (sessionId && sessionId === state.sessionId && state.tag === "ready") {
            refresh(sessionId)
        }
    }

    Server.OnEvent("rpc.dcp.").Connect((event) => {
        const notification = notificationFrom(event)
        if (notification) showNotification(notification)
    })

    Sessions.RoutedChanged.Connect((session) => {
        const sessionId = session?.id ?? ""
        if (sessionId) {
            refresh(sessionId)
            seedPill(sessionId)
        }
    })

    function metric(label: string, value: string, hint?: string) {
        const children: UiNode[] = [
            ui.text(label, { color: "text-weak" }),
            ui.spacer(),
            ui.text(value, { weight: "semibold", tabular: true }),
        ]
        if (hint) children.push(ui.text(hint, { color: "text-weaker" }))
        return ui.row({ w: "full", gap: 12 }, children)
    }

    function section(title: string, children: UiNode[]) {
        return ui.frame(
            {
                direction: "col",
                w: "full",
                pad: 12,
                gap: 10,
                fill: "surface-1",
                radius: 8,
                border: "border-weak",
                borderWidth: 1,
            },
            [ui.text(title, { size: 12, weight: "semibold", color: "text-weak" }), ...children],
        )
    }

    function progress(label: string, value: number, total: number, detail: string) {
        return ui.col({ w: "full", gap: 4 }, [
            ui.row({ w: "full", gap: 8 }, [
                ui.text(label),
                ui.spacer(),
                ui.text(pct(value, total), { weight: "semibold", tabular: true }),
                ui.text(detail, { color: "text-weak" }),
            ]),
            ui.progressBar({
                value: Math.max(0, Math.min(value, total)),
                max: total > 0 ? total : 1,
                tone: "accent",
                height: 6,
                label,
            }),
        ])
    }

    function panelView(view: View, sessionId: string, data: Snapshot) {
        return [
            section("Prompt", [
                ui.row({ w: "full", gap: 12, align: "center" }, [
                    ui.button({
                        text: compressBusy ? "Compressing…" : "Compress now",
                        size: "small",
                        variant: "primary",
                        loading: compressBusy,
                        disabled: !data.canCompress || compressBusy,
                        onPress: view.Handler(() => compressNow(sessionId)),
                    }),
                    ui.text("Ask the model to compress (/dcp-compress [focus])", {
                        color: "text-weak",
                    }),
                ]),
                ...(data.canCompress
                    ? []
                    : [
                          ui.text(data.blockedReason ?? "Compression is denied by permissions.", {
                              color: "text-weak",
                          }),
                      ]),
            ]),
            section("Session State", [
                ui.row({ w: "full", gap: 8, align: "center" }, [
                    ui.text("Manual mode", { weight: "semibold" }),
                    ui.spacer(),
                    ui.switch({
                        checked: data.manualMode,
                        disabled: manualBusy,
                        onChange: view.Handler((ev) => setManual(sessionId, ev.checked === true)),
                    }),
                ]),
                ui.row({ w: "full", gap: 8, align: "center" }, [
                    ui.text("Compression command", { color: "text-weak" }),
                    ui.spacer(),
                    ui.badge({
                        text: data.canCompress ? "enabled" : "disabled",
                        variant: data.canCompress ? "success" : "warning",
                    }),
                ]),
            ]),
            section("Views", [
                ui.row({ w: "full", gap: 8 }, [
                    ui.button({
                        text: "Context — token usage",
                        size: "small",
                        onPress: view.Handler(() => {
                            page = "context"
                            changed.Fire()
                        }),
                    }),
                    ui.button({
                        text: "Stats — savings",
                        size: "small",
                        onPress: view.Handler(() => {
                            page = "stats"
                            changed.Fire()
                        }),
                    }),
                ]),
            ]),
        ]
    }

    function contextView(data: Snapshot) {
        const breakdown = data.context
        const total = Math.max(0, breakdown.total)
        const activePruned = breakdown.prunedToolCount + breakdown.prunedMessageCount
        return [
            section("Current", [
                metric("Total in context", `~${formatTokenCount(total)}`, "tokens"),
                metric("Tools in context", `${breakdown.toolsInContextCount}`),
                metric("Active pruned targets", `${activePruned}`),
                metric("Tokens pruned", `~${formatTokenCount(breakdown.prunedTokens)}`, "tokens"),
            ]),
            section("Breakdown", [
                progress(
                    "System",
                    breakdown.system,
                    total,
                    `~${formatTokenCount(breakdown.system)} tokens`,
                ),
                progress(
                    "User",
                    breakdown.user,
                    total,
                    `~${formatTokenCount(breakdown.user)} tokens`,
                ),
                progress(
                    "Assistant",
                    breakdown.assistant,
                    total,
                    `~${formatTokenCount(breakdown.assistant)} tokens`,
                ),
                progress(
                    `Tools (${breakdown.toolsInContextCount})`,
                    breakdown.tools,
                    total,
                    `~${formatTokenCount(breakdown.tools)} tokens`,
                ),
            ]),
        ]
    }

    function statsView(data: Snapshot) {
        const report = data.stats
        return [
            section("Session", [
                metric("Tokens saved", `~${formatTokenCount(report.sessionTokens)}`, "tokens"),
                metric(
                    "Summary size",
                    `~${formatTokenCount(report.sessionSummaryTokens)}`,
                    "tokens",
                ),
                metric(
                    "Compression ratio",
                    formatRatio(report.sessionTokens, report.sessionSummaryTokens),
                ),
                metric("Compression time", formatDuration(report.sessionDurationMs)),
                metric("Tools pruned", `${report.sessionTools}`),
                metric("Messages pruned", `${report.sessionMessages}`),
            ]),
            section("All time", [
                metric(
                    "Tokens saved",
                    `~${formatTokenCount(report.allTime.totalTokens)}`,
                    "tokens",
                ),
                metric("Tools pruned", `${report.allTime.totalTools}`),
                metric("Messages pruned", `${report.allTime.totalMessages}`),
                metric("Sessions with DCP history", `${report.allTime.sessionCount}`),
            ]),
        ]
    }

    function build(view: View, sessionId: string): UiNode {
        const title = page === "context" ? "Context" : page === "stats" ? "Stats" : "DCP"
        const children: UiNode[] = [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.col({ gap: 2 }, [
                    ui.text("DCP", { size: 11, weight: "semibold", color: "text-weak" }),
                    ui.text(title, { size: 16, weight: "semibold" }),
                ]),
                ui.spacer(),
                ui.button({
                    text: "Refresh",
                    size: "small",
                    loading: state.tag === "loading",
                    disabled: !sessionId,
                    onPress: view.Handler(() => refresh(sessionId)),
                }),
            ]),
            ui.tabs({
                value: page,
                variant: "underline",
                items: [
                    { id: "panel", label: "Panel" },
                    { id: "context", label: "Context" },
                    { id: "stats", label: "Stats" },
                ],
                onChange: view.Handler((ev) => {
                    const value = ev.value
                    if (value === "panel" || value === "context" || value === "stats") {
                        page = value
                        changed.Fire()
                    }
                }),
            }),
        ]

        if (!sessionId) {
            children.push(ui.text("Open a session first.", { color: "text-weak" }))
        } else if (state.tag === "error") {
            children.push(
                ui.col({ w: "full", gap: 8 }, [
                    ui.text("DCP Error", { size: 12, weight: "semibold", color: "status-danger" }),
                    ui.text(state.error ?? "Something went wrong.", { color: "text-weak" }),
                    ui.row({ w: "full" }, [
                        ui.button({
                            text: "Retry",
                            size: "small",
                            variant: "primary",
                            onPress: view.Handler(() => refresh(sessionId)),
                        }),
                    ]),
                ]),
            )
        } else if (!state.data) {
            children.push(
                ui.row({ w: "full", gap: 10, align: "center" }, [
                    ui.loader({}),
                    ui.text("Loading…", { color: "text-weak" }),
                ]),
            )
        } else if (page === "context") {
            children.push(...contextView(state.data))
        } else if (page === "stats") {
            children.push(...statsView(state.data))
        } else {
            children.push(...panelView(view, sessionId, state.data))
        }

        if (state.tag === "loading" && state.data) {
            children.push(ui.text("Refreshing…", { size: 12, color: "text-weaker" }))
        }

        return ui.col(
            { w: "full", h: "full", pad: 12, gap: 12, fill: "bg-base", scrollY: true },
            children,
        )
    }

    ctx.AddPanel({
        id: "panel",
        title: "DCP",
        description: "Context pruning: usage, savings, and manual mode",
        render: (view, props) => {
            const sessionId = props.sessionId ?? ""
            if (sessionId && state.sessionId !== sessionId) refresh(sessionId)
            else if (sessionId && state.tag === "idle") refresh(sessionId)
            const version = `${sessionId}:${page}:${state.tag}:${state.attempt}:${manualBusy}:${compressBusy}:${changed.Version()}`
            return view.Memo("dcp-panel", version, () => build(view, sessionId))
        },
        onFocus: (props) => {
            if (props.sessionId) refresh(props.sessionId)
        },
    })

    // Ambient per-session context usage above the composer. Strictly the
    // routed session's own snapshot data (seeded on route change, on first
    // sighting in `show`, and by panel/notification fetches); hidden until
    // that session has data. The "/limit" segment appears only when the
    // server reported a context limit. Click toggles the panel for that
    // session (no menu, so `run` handles the click).
    pill = ctx.AddComposerPill({
        id: "dcp",
        show: (props) => {
            const data = pillBySession.get(props.sessionId)
            // Re-seed (throttled inside seedPill) even when cached: the
            // cached snapshot goes stale as turns grow/prune context, and
            // prune notifications may never arrive (default chat-type
            // notifications bypass the RPC event). The server also emits a
            // silent prune-kind refresh after each turn; this covers cases
            // where that event is missed. The cached label below is shown
            // while the fresh snapshot is in flight.
            seedPill(props.sessionId)
            if (!data) {
                return null
            }
            const total = Math.max(0, data.context.total)
            const size =
                data.contextLimit && data.contextLimit > 0
                    ? `~${formatTokenCount(total)}/${formatTokenCount(data.contextLimit)}`
                    : `~${formatTokenCount(total)}`
            const parts = [`${size} in context`]
            if (data.context.prunedTokens > 0) {
                parts.push(`${formatTokenCount(data.context.prunedTokens)} pruned`)
            }
            if (data.manualMode) parts.push("manual")
            return {
                label: parts.join(" · "),
                title: `DCP context ${size} tokens · ~${formatTokenCount(data.context.prunedTokens)} pruned · ${data.context.toolsInContextCount} tools in context`,
            }
        },
        run: (props) => {
            refresh(props.sessionId)
            Layout.TogglePanel("panel", { sessionId: props.sessionId })
        },
    })

    ctx.AddCommand({
        id: "panel",
        title: "DCP",
        description: "Open DCP panel",
        group: "DCP",
        slash: { name: "dcp", arguments: true },
        run: (input?: string) => {
            const routed = Sessions.Routed()
            const sessionId = routed?.id ?? ""
            const args = (input ?? "").trim()
            if (!sessionId) {
                Toast.Info("DCP", "Open a session first.")
                return
            }
            if (!args) {
                refresh(sessionId)
                Layout.OpenPanel("panel")
                return
            }
            // Same forwarding as the V2 TUI `/dcp` slash command: the text
            // after `/dcp` goes to the server's `dcp` command. The GUI has no
            // session.command API, so this goes through the `dcp` RPC
            // `command` method added for this purpose.
            runCommandArgs(sessionId, args)
        },
    })
})
