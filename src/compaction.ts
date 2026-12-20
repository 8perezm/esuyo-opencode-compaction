import { Plugin } from "@opencode/plugin"
import type { ModelRef, SessionMessageInfo } from "@opencode/client"
import {
  ConfigStore,
  formatTokenAmount,
  parseTokenAmount,
  thresholdFor,
  type EffectiveThreshold,
  type CompactionConfig,
} from "./config"
import {
  compactionState,
  measureContext,
  type CompactionState,
  type Measurement,
} from "./measure"
import { CompactionRpc } from "./rpc"

const LOG_PREFIX = "[compaction]"
const COMMAND_NAME = "compaction"
const STORAGE_PREFIX = "session/"
const MODEL_STORAGE_PREFIX = "model/"
const REQUEST_TIMEOUT_MS = 120_000
const SUCCESS_COOLDOWN_MS = 3_000
const FAILURE_COOLDOWN_MS = 60_000
const MAX_FAILURE_COOLDOWN_MS = 15 * 60_000

type ModelInfo = Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"][number]

interface SessionOverride {
  readonly enabled: boolean
  /** Exact per-session trigger in tokens, or null to use the global config. */
  readonly triggerTokens: number | null
  readonly updatedAt: number
  // Allows the value to be stored directly as plugin JSON.
  readonly [key: string]: boolean | number | null
}

interface SessionState {
  lastCheck: number
  checking: boolean
  requestedAt: number | undefined
  cooldownUntil: number
  failures: number
}

interface Inspection {
  readonly messages: readonly SessionMessageInfo[]
  readonly measurement: Measurement | undefined
  readonly modelRef: ModelRef | undefined
  readonly model: ModelInfo | undefined
  readonly threshold: EffectiveThreshold
  readonly compaction: CompactionState
  readonly sessionTriggerTokens: number | null
  readonly modelTriggerTokens: number | null
}

export interface Compaction {
  dispose(): Promise<void>
}

export interface CompactionOptions {
  readonly configPath: string
}

type FeedbackVariant = "info" | "success" | "warning" | "error"

interface Feedback {
  readonly text: string
  readonly variant: FeedbackVariant
}

export type CompactionAction =
  | {
      readonly kind:
        | "status"
        | "on"
        | "off"
        | "toggle"
        | "reset"
        | "reload"
        | "help"
        | "clear-level"
        | "clear-model-level"
    }
  | { readonly kind: "level"; readonly tokens: number }
  | { readonly kind: "model-level"; readonly tokens: number }
  | { readonly kind: "invalid-level"; readonly value: string }
  | { readonly kind: "unknown"; readonly value: string }

const CLEAR_LEVEL_WORDS = new Set(["off", "clear", "reset", "default", "none", "unset"])

export function parseCommandAction(text: string): CompactionAction {
  const parts = text.trim().split(/\s+/).filter(Boolean)
  const firstRaw = parts[0] ?? ""
  const value = firstRaw.toLowerCase()

  // `/compaction model=400k` sets the level for the current model.
  const modelAssigned = value.match(/^model=(.+)$/)
  if (modelAssigned) {
    const tokens = parseTokenAmount(modelAssigned[1])
    return tokens !== null
      ? { kind: "model-level", tokens }
      : { kind: "invalid-level", value: modelAssigned[1]! }
  }

  // `/compaction level=400k` (also set= / trigger= / threshold=).
  const assigned = value.match(/^(?:level|set|trigger|threshold)=(.+)$/)
  if (assigned) {
    const tokens = parseTokenAmount(assigned[1])
    return tokens !== null
      ? { kind: "level", tokens }
      : { kind: "invalid-level", value: assigned[1]! }
  }

  switch (value) {
    case "":
    case "status":
    case "show":
      return { kind: "status" }
    case "on":
    case "enable":
    case "true":
      return { kind: "on" }
    case "off":
    case "disable":
    case "false":
      return { kind: "off" }
    case "toggle":
      return { kind: "toggle" }
    case "reset":
    case "clear":
    case "default":
      return { kind: "reset" }
    case "reload":
      return { kind: "reload" }
    case "help":
    case "?":
      return { kind: "help" }
    case "clear-level":
    case "unset-level":
      return { kind: "clear-level" }
    case "clear-model-level":
    case "model-clear":
      return { kind: "clear-model-level" }
    case "model": {
      const second = parts[1] ?? ""
      if (!second) return { kind: "status" }
      if (CLEAR_LEVEL_WORDS.has(second.toLowerCase())) return { kind: "clear-model-level" }
      const tokens = parseTokenAmount(second)
      return tokens !== null
        ? { kind: "model-level", tokens }
        : { kind: "invalid-level", value: second }
    }
    case "level":
    case "set":
    case "trigger":
    case "threshold": {
      const second = parts[1] ?? ""
      if (!second) return { kind: "status" }
      if (CLEAR_LEVEL_WORDS.has(second.toLowerCase())) return { kind: "clear-level" }
      const tokens = parseTokenAmount(second)
      return tokens !== null
        ? { kind: "level", tokens }
        : { kind: "invalid-level", value: second }
    }
    default: {
      // Bare level: `/compaction 400k`, `/compaction 1.5m`, `/compaction 400000`.
      const tokens = parseTokenAmount(firstRaw)
      if (tokens !== null) return { kind: "level", tokens }
      if (/^\d/.test(firstRaw)) return { kind: "invalid-level", value: firstRaw }
      return { kind: "unknown", value }
    }
  }
}

function log(...args: unknown[]): void {
  console.log(LOG_PREFIX, ...args)
}

function logError(...args: unknown[]): void {
  console.error(LOG_PREFIX, ...args)
}

function formatTokens(value: number): string {
  return Math.round(value).toLocaleString("en-US")
}

function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`
}

function sourceLabel(source: EffectiveThreshold["source"]): string {
  switch (source) {
    case "model":
      return "model window"
    case "contextWindow":
      return "fixed window"
    case "triggerTokens":
      return "triggerTokens"
    case "session":
      return "session level"
    case "modelLevel":
      return "model level"
    case "fallback":
      return "fallback window (model did not report one)"
  }
}

function backoff(failures: number): number {
  return Math.min(
    MAX_FAILURE_COOLDOWN_MS,
    FAILURE_COOLDOWN_MS * 2 ** Math.max(0, failures - 1),
  )
}

function helpText(): string {
  return [
    "Compaction commands:",
    `/${COMMAND_NAME}            show status`,
    `/${COMMAND_NAME} on         enable for this session`,
    `/${COMMAND_NAME} off        disable for this session`,
    `/${COMMAND_NAME} toggle     switch this session`,
    `/${COMMAND_NAME} 400k       compact this session at 400k tokens`,
    `/${COMMAND_NAME} level 400k same (400000, 1.5m also work)`,
    `/${COMMAND_NAME} level clear remove only the session level`,
    `/${COMMAND_NAME} model 400k compact every session on this model at 400k`,
    `/${COMMAND_NAME} model clear remove the model level`,
    `/${COMMAND_NAME} reset      clear session level and this model's level`,
    `/${COMMAND_NAME} reload     reread the config file`,
  ].join("\n")
}

export async function createCompaction(
  ctx: Plugin.Context,
  options: CompactionOptions,
): Promise<Compaction> {
  const store = new ConfigStore(options.configPath, logError)
  const initial = await store.get()

  const states = new Map<string, SessionState>()
  const overrides = new Map<string, SessionOverride | null>()
  const modelLevels = new Map<string, number | null>()
  const sessionModels = new Map<string, ModelRef>()
  const active = new Set<string>()

  let models = new Map<string, ModelInfo>()
  let modelsAt = 0

  function stateFor(sessionID: string): SessionState {
    let state = states.get(sessionID)
    if (!state) {
      state = {
        lastCheck: 0,
        checking: false,
        requestedAt: undefined,
        cooldownUntil: 0,
        failures: 0,
      }
      states.set(sessionID, state)
    }
    return state
  }

  async function loadModels(force = false): Promise<void> {
    if (!force && models.size > 0 && Date.now() - modelsAt < 60_000) return
    try {
      const result = await ctx.model.list()
      const next = new Map<string, ModelInfo>()
      for (const model of result.data) {
        next.set(`${model.providerID}/${model.id}`, model)
      }
      models = next
      modelsAt = Date.now()
    } catch (error) {
      logError("Could not read the model list:", error)
    }
  }

  async function modelFor(ref: ModelRef | undefined): Promise<ModelInfo | undefined> {
    if (!ref) return undefined
    await loadModels()
    return models.get(`${ref.providerID}/${ref.id}`)
  }

  async function sessionModel(sessionID: string): Promise<ModelRef | undefined> {
    const cached = sessionModels.get(sessionID)
    if (cached) return cached
    try {
      const session = await ctx.session.get({ sessionID })
      if (session.model) {
        sessionModels.set(sessionID, session.model)
        return session.model
      }
    } catch (error) {
      logError(`Could not read session ${sessionID}:`, error)
    }
    return undefined
  }

  function storageKey(sessionID: string): string {
    return `${STORAGE_PREFIX}${sessionID}`
  }

  async function overrideFor(sessionID: string): Promise<SessionOverride | undefined> {
    if (overrides.has(sessionID)) return overrides.get(sessionID) ?? undefined
    try {
      const raw = await ctx.storage.get(storageKey(sessionID))
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const value = raw as { enabled?: unknown; triggerTokens?: unknown; updatedAt?: number }
        const triggerTokens = parseTokenAmount(value.triggerTokens)
        // Stored values from before session levels existed have no
        // triggerTokens; a level without an enabled flag implies ON.
        if (typeof value.enabled === "boolean" || triggerTokens !== null) {
          const override: SessionOverride = {
            enabled: typeof value.enabled === "boolean" ? value.enabled : true,
            triggerTokens,
            updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
          }
          overrides.set(sessionID, override)
          return override
        }
      }
    } catch (error) {
      logError(`Could not read the Compaction state for ${sessionID}:`, error)
    }
    overrides.set(sessionID, null)
    return undefined
  }

  async function setOverride(
    sessionID: string,
    enabled: boolean,
    triggerTokens: number | null,
  ): Promise<void> {
    const value: SessionOverride = { enabled, triggerTokens, updatedAt: Date.now() }
    // Persist through plugin storage, so the level and on/off survive a
    // server restart. Omit a null level so cleared levels stay cleared.
    const stored: Record<string, boolean | number> = { enabled, updatedAt: value.updatedAt }
    if (triggerTokens !== null) stored.triggerTokens = triggerTokens
    await ctx.storage.set(storageKey(sessionID), stored)
    overrides.set(sessionID, value)
  }

  async function clearOverride(sessionID: string): Promise<void> {
    await ctx.storage.remove(storageKey(sessionID))
    overrides.set(sessionID, null)
  }

  /** Remove only the session level, keeping the session's on/off choice. */
  async function clearLevel(sessionID: string): Promise<void> {
    const existing = await overrideFor(sessionID)
    if (!existing) return
    await setOverride(sessionID, existing.enabled, null)
  }

  function modelKey(ref: ModelRef): string {
    return `${ref.providerID}/${ref.id}`
  }

  function modelStorageKey(ref: ModelRef): string {
    return `${MODEL_STORAGE_PREFIX}${modelKey(ref)}`
  }

  /**
   * The level set for one model (provider/id), shared by every session on
   * that model. Persisted in plugin storage, so it survives restarts and is
   * deliberately not removed when a session is deleted.
   */
  async function modelLevelFor(ref: ModelRef | undefined): Promise<number | null> {
    if (!ref) return null
    const key = modelKey(ref)
    if (modelLevels.has(key)) return modelLevels.get(key) ?? null
    try {
      const raw = await ctx.storage.get(modelStorageKey(ref))
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const triggerTokens = parseTokenAmount((raw as { triggerTokens?: unknown }).triggerTokens)
        modelLevels.set(key, triggerTokens)
        return triggerTokens
      }
    } catch (error) {
      logError(`Could not read the Compaction model level for ${key}:`, error)
    }
    modelLevels.set(key, null)
    return null
  }

  async function setModelLevel(ref: ModelRef, tokens: number): Promise<void> {
    await ctx.storage.set(modelStorageKey(ref), {
      triggerTokens: tokens,
      updatedAt: Date.now(),
    })
    modelLevels.set(modelKey(ref), tokens)
  }

  async function clearModelLevel(ref: ModelRef): Promise<void> {
    await ctx.storage.remove(modelStorageKey(ref))
    modelLevels.set(modelKey(ref), null)
  }

  async function isEnabled(
    sessionID: string,
    config: CompactionConfig,
  ): Promise<{ enabled: boolean; override: SessionOverride | undefined }> {
    const override = await overrideFor(sessionID)
    return { enabled: override?.enabled ?? config.enabled, override }
  }

  async function inspect(sessionID: string, config: CompactionConfig): Promise<Inspection> {
    const messages = await ctx.session.context({ sessionID })
    const expected = await sessionModel(sessionID)
    const measurement = measureContext(messages, expected)
    const modelRef = measurement?.anchorModel ?? expected
    const model = await modelFor(modelRef)
    const sessionTriggerTokens = (await overrideFor(sessionID))?.triggerTokens ?? null
    const modelTriggerTokens = await modelLevelFor(modelRef)
    return {
      messages,
      measurement,
      modelRef,
      model,
      threshold: thresholdFor(config, model?.limit, sessionTriggerTokens, modelTriggerTokens),
      compaction: compactionState(messages),
      sessionTriggerTokens,
      modelTriggerTokens,
    }
  }

  async function check(
    sessionID: string,
    reason: "step" | "idle" | "model",
    force = false,
  ): Promise<void> {
    const { config } = await store.get()
    const state = stateFor(sessionID)
    const now = Date.now()

    // A busy turn emits one step end per tool call. On a huge session, loading the
    // whole context for every one of those is wasted work; the idle event is the
    // final safety net.
    if (!force && reason === "step" && now - state.lastCheck < config.debounceMs) return
    if (state.checking) return

    state.checking = true
    state.lastCheck = now

    try {
      const { enabled } = await isEnabled(sessionID, config)
      if (!enabled) return
      if (now < state.cooldownUntil) return
      if (active.has(sessionID)) return

      if (state.requestedAt !== undefined) {
        if (now - state.requestedAt < REQUEST_TIMEOUT_MS) return
        // The request never produced a compaction event; allow another try.
        state.requestedAt = undefined
      }

      const inspection = await inspect(sessionID, config)
      const measurement = inspection.measurement
      if (!measurement) return
      if (inspection.compaction !== "none") return

      const { threshold, window } = inspection.threshold
      if (measurement.total < threshold) return

      log(
        `Compacting ${sessionID}: ~${formatTokens(measurement.total)} / ${formatTokens(window)} tokens ` +
          `(${formatPercent((measurement.total / window) * 100)})`,
      )

      state.requestedAt = Date.now()
      try {
        await ctx.session.compact({ sessionID })
      } catch (error) {
        state.requestedAt = undefined
        state.failures++
        state.cooldownUntil = Date.now() + backoff(state.failures)
        logError(`Compaction request failed for ${sessionID}:`, error)
        return
      }

      if (config.notify) {
        await emitFeedback(sessionID, {
          text:
            `Compaction: context is ~${formatTokens(measurement.total)} of ` +
            `${formatTokens(window)} tokens (${formatPercent((measurement.total / window) * 100)}). ` +
            "Requesting compaction.",
          variant: "info",
        })
      }
    } catch (error) {
      logError(`Compaction check failed for ${sessionID}:`, error)
    } finally {
      state.checking = false
    }
  }

  function formatStatus(
    sessionID: string,
    inspection: Inspection,
    config: CompactionConfig,
    path: string,
    enabled: boolean,
    override: SessionOverride | undefined,
  ): string {
    const state = stateFor(sessionID)
    const { threshold, window, reserve, source } = inspection.threshold
    const origin = override ? "session override" : "global default"
    const lines = [
      `Compaction: ${enabled ? "ON" : "OFF"} (${origin})`,
      `Trigger: ${formatTokens(threshold)} / ${formatTokens(window)} tokens ` +
        `(${formatPercent((threshold / window) * 100)} full, reserve ${formatTokens(reserve)}; ${sourceLabel(source)})`,
    ]

    const sessionLevel = override?.triggerTokens ?? inspection.sessionTriggerTokens
    if (sessionLevel !== null) {
      const capped =
        threshold !== sessionLevel ? " (capped to the model's reported limit)" : ""
      lines.push(
        `Session level: ${formatTokenAmount(sessionLevel)} (${formatTokens(sessionLevel)} tokens)${capped}` +
          (enabled ? "" : " — kept while compaction is OFF"),
      )
    }

    const modelLevel = inspection.modelTriggerTokens
    if (modelLevel !== null) {
      const capped =
        source === "modelLevel" && threshold !== modelLevel
          ? " (capped to the model's reported limit)"
          : ""
      const shadowed = sessionLevel !== null ? " — overridden by the session level" : ""
      const forModel = inspection.modelRef ? ` for ${modelKey(inspection.modelRef)}` : ""
      lines.push(
        `Model level: ${formatTokenAmount(modelLevel)} (${formatTokens(modelLevel)} tokens)${forModel}${capped}${shadowed}`,
      )
    }

    if (inspection.measurement) {
      const m = inspection.measurement
      lines.push(
        `Current: ~${formatTokens(m.total)} tokens ` +
          `(${formatPercent((m.total / window) * 100)} full; ` +
          `measured ${formatTokens(m.measured)} + ~${formatTokens(m.estimated)} since last response)`,
      )
    } else {
      lines.push("Current: unknown (waiting for the first measured response)")
    }

    if (inspection.compaction !== "none") {
      lines.push(`Compaction state: ${inspection.compaction}`)
    }
    if (active.has(sessionID) || state.requestedAt !== undefined) {
      lines.push("Status: compaction requested")
    } else if (Date.now() < state.cooldownUntil) {
      lines.push(`Status: cooling down for ${Math.ceil((state.cooldownUntil - Date.now()) / 1000)}s`)
    }
    if (config.debug) {
      lines.push(
        `Config: ${path}` +
          (inspection.modelRef
            ? ` (${inspection.modelRef.providerID}/${inspection.modelRef.id})`
            : ""),
      )
    } else {
      lines.push(`Config: ${path}`)
    }
    lines.push(
      `Commands: /${COMMAND_NAME} on|off|toggle|400k|level clear|model 400k|model clear|reset|reload`,
    )
    return lines.join("\n")
  }

  async function statusFeedback(sessionID: string): Promise<Feedback> {
    const { config, path } = await store.get()
    const { enabled, override } = await isEnabled(sessionID, config)
    const inspection = await inspect(sessionID, config)
    return {
      text: formatStatus(sessionID, inspection, config, path, enabled, override),
      variant: enabled ? "info" : "warning",
    }
  }

  async function runAction(sessionID: string, action: CompactionAction): Promise<Feedback> {
    if (action.kind === "help") return { text: helpText(), variant: "info" }

    if (action.kind === "unknown") {
      return {
        text: `Unknown compaction action "${action.value}".\n\n${helpText()}`,
        variant: "error",
      }
    }

    if (action.kind === "invalid-level") {
      return {
        text:
          `Invalid compaction level "${action.value}". ` +
          `Use a token amount like 400k, 1.5m, or 400000.\n\n${helpText()}`,
        variant: "error",
      }
    }

    let { config, path } = await store.get()

    switch (action.kind) {
      case "on": {
        const existing = await overrideFor(sessionID)
        await setOverride(sessionID, true, existing?.triggerTokens ?? null)
        break
      }
      case "off": {
        const existing = await overrideFor(sessionID)
        await setOverride(sessionID, false, existing?.triggerTokens ?? null)
        break
      }
      case "toggle": {
        const current = await isEnabled(sessionID, config)
        await setOverride(sessionID, !current.enabled, current.override?.triggerTokens ?? null)
        break
      }
      case "level":
        // Setting a level asks for compaction at that size, so it also
        // turns this session ON. The level is stored with the session and
        // survives a server restart until reset / level clear.
        await setOverride(sessionID, true, action.tokens)
        break
      case "clear-level":
        await clearLevel(sessionID)
        break
      case "model-level": {
        const before = await inspect(sessionID, config)
        if (!before.modelRef) {
          return {
            text:
              "Cannot set a model level: the current model is unknown for this session yet. " +
              "Send a message or switch model, then try again.",
            variant: "error",
          }
        }
        await setModelLevel(before.modelRef, action.tokens)
        // Like a session level, this also turns the session it was set
        // from ON; other sessions keep their own on/off choice.
        const existing = await overrideFor(sessionID)
        await setOverride(sessionID, true, existing?.triggerTokens ?? null)
        break
      }
      case "clear-model-level": {
        const before = await inspect(sessionID, config)
        if (!before.modelRef) {
          return {
            text:
              "Cannot clear the model level: the current model is unknown for this session yet. " +
              "Send a message or switch model, then try again.",
            variant: "error",
          }
        }
        await clearModelLevel(before.modelRef)
        break
      }
      case "reset": {
        // Reset clears this session's override and the current model's
        // level (when the model is known), per the session > model >
        // default precedence. Use `model clear` to remove only the latter.
        const before = await inspect(sessionID, config)
        await clearOverride(sessionID)
        if (before.modelRef) await clearModelLevel(before.modelRef)
        break
      }
      case "reload":
        ;({ config, path } = await store.get(true))
        break
      case "status":
        break
    }

    const { enabled, override } = await isEnabled(sessionID, config)
    const inspection = await inspect(sessionID, config)
    return {
      text: formatStatus(sessionID, inspection, config, path, enabled, override),
      variant: enabled ? "info" : "warning",
    }
  }

  const rpc = await ctx.rpc.register(CompactionRpc, {
    status: async (input) => {
      const { sessionID } = input as { sessionID: string }
      return { text: (await statusFeedback(sessionID)).text }
    },
    configure: async (input) => {
      const { sessionID, action, level } = input as {
        sessionID: string
        action:
          | "status"
          | "on"
          | "off"
          | "toggle"
          | "reset"
          | "reload"
          | "help"
          | "level"
          | "clear-level"
          | "model-level"
          | "clear-model-level"
        level?: string | number
      }
      if (action === "level" || action === "model-level") {
        const tokens = parseTokenAmount(level)
        const levelAction: CompactionAction =
          tokens !== null
            ? action === "level"
              ? { kind: "level", tokens }
              : { kind: "model-level", tokens }
            : { kind: "invalid-level", value: String(level ?? "") }
        return { text: (await runAction(sessionID, levelAction)).text }
      }
      return { text: (await runAction(sessionID, { kind: action })).text }
    },
  })

  async function emitFeedback(sessionID: string, feedback: Feedback): Promise<void> {
    try {
      await rpc.events.emit("feedback", {
        sessionID,
        text: feedback.text,
        variant: feedback.variant,
      })
    } catch (error) {
      logError(`Could not emit feedback for ${sessionID}:`, error)
    }
  }

  const command = await ctx.command.transform((editor) => {
    editor.add({
      name: COMMAND_NAME,
      description:
        "Control early automatic compaction (on|off|status|toggle|400k|level clear|model 400k|model clear|reset)",
      execute: async (input) => {
        const action = parseCommandAction(input.prompt.text)
        const feedback = await runAction(input.sessionID, action)
        await emitFeedback(input.sessionID, feedback)
      },
    })
  })

  const controller = new AbortController()
  const types = [
    "session.step.ended",
    "session.idle",
    "session.model.selected",
    "session.agent.selected",
    "session.compaction.started",
    "session.compaction.ended",
    "session.compaction.failed",
    "session.deleted",
  ] as const

  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: [...types],
        signal: controller.signal,
      })) {
        switch (event.type) {
          case "session.step.ended":
            void check(event.data.sessionID, "step")
            break
          case "session.idle":
            void check(event.data.sessionID, "idle")
            break
          case "session.model.selected":
            sessionModels.set(event.data.sessionID, event.data.model)
            void check(event.data.sessionID, "model", true)
            break
          case "session.agent.selected":
            // An agent can change the model, so re-read it before the next check.
            sessionModels.delete(event.data.sessionID)
            void check(event.data.sessionID, "model", true)
            break
          case "session.compaction.started":
            active.add(event.data.sessionID)
            stateFor(event.data.sessionID).requestedAt = undefined
            break
          case "session.compaction.ended": {
            const state = stateFor(event.data.sessionID)
            active.delete(event.data.sessionID)
            state.requestedAt = undefined
            state.failures = 0
            state.cooldownUntil = Date.now() + SUCCESS_COOLDOWN_MS
            break
          }
          case "session.compaction.failed": {
            const state = stateFor(event.data.sessionID)
            active.delete(event.data.sessionID)
            state.requestedAt = undefined
            state.failures++
            state.cooldownUntil = Date.now() + backoff(state.failures)
            logError(
              `Compaction failed in ${event.data.sessionID}:`,
              event.data.error?.message ?? event.data.error,
            )
            break
          }
          case "session.deleted": {
            const sessionID = event.data.sessionID
            states.delete(sessionID)
            active.delete(sessionID)
            sessionModels.delete(sessionID)
            overrides.delete(sessionID)
            void ctx.storage.remove(storageKey(sessionID)).catch(() => {})
            break
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) logError("Event stream stopped:", error)
    }
  })()

  if (initial.config.debug) {
    log(`Loaded config from ${initial.path}; reserve is ${initial.config.reservePercent}%`)
  }

  return {
    async dispose() {
      controller.abort()
      await command.dispose()
      await rpc.dispose()
    },
  }
}
