import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_CONFIG,
  formatTokenAmount,
  normalizeConfig,
  parseJsonc,
  parseTokenAmount,
  thresholdFor,
} from "../src/config.js"

test("defaults compact every model at 256k - 15%", () => {
  const result = thresholdFor(DEFAULT_CONFIG, { context: 256_000 })
  assert.equal(result.window, 256_000)
  assert.equal(result.reserve, 38_400)
  assert.equal(result.threshold, 217_600)
  assert.equal(result.source, "contextWindow")
})

test("the default trigger is the same on a model with another window", () => {
  const result = thresholdFor(DEFAULT_CONFIG, { context: 1_000_000 })
  assert.equal(result.window, 256_000)
  assert.equal(result.threshold, 217_600)
  assert.equal(result.source, "contextWindow")
})

test("the fixed default applies even when the model reports no window", () => {
  const result = thresholdFor(DEFAULT_CONFIG, undefined)
  assert.equal(result.window, 256_000)
  assert.equal(result.threshold, 217_600)
  assert.equal(result.source, "contextWindow")
})

test("contextWindow: null follows the model window, then the fallback", () => {
  const config = { ...DEFAULT_CONFIG, contextWindow: null }
  assert.deepEqual(
    (({ window, threshold, source }) => ({ window, threshold, source }))(
      thresholdFor(config, { context: 1_000_000 }),
    ),
    { window: 1_000_000, threshold: 850_000, source: "model" },
  )
  assert.deepEqual(
    (({ window, threshold, source }) => ({ window, threshold, source }))(
      thresholdFor(config, undefined),
    ),
    { window: 256_000, threshold: 217_600, source: "fallback" },
  )
})

test("contextWindow and reserveTokens override the calculated values", () => {
  const result = thresholdFor(
    {
      ...DEFAULT_CONFIG,
      contextWindow: 128_000,
      reserveTokens: 20_000,
    },
    { context: 1_000_000 },
  )
  assert.equal(result.window, 128_000)
  assert.equal(result.reserve, 20_000)
  assert.equal(result.threshold, 108_000)
})

test("triggerTokens is an exact trigger and is capped to the window", () => {
  assert.equal(
    thresholdFor({ ...DEFAULT_CONFIG, triggerTokens: 150_000 }, { context: 256_000 })
      .threshold,
    150_000,
  )
  assert.equal(
    thresholdFor({ ...DEFAULT_CONFIG, triggerTokens: 300_000 }, { context: 256_000 })
      .threshold,
    256_000,
  )
})

test("a percentage string is accepted", () => {
  const config = normalizeConfig({ reservePercent: "12.5%" })
  assert.equal(config.reservePercent, 12.5)
})

test("invalid and out-of-range values fall back safely", () => {
  const config = normalizeConfig({
    enabled: "yes",
    reservePercent: 500,
    reserveTokens: -1,
    fallbackContextWindow: 0,
    debounceMs: 999_999,
  })
  assert.equal(config.enabled, DEFAULT_CONFIG.enabled)
  assert.equal(config.reservePercent, 99)
  assert.equal(config.reserveTokens, null)
  assert.equal(config.fallbackContextWindow, DEFAULT_CONFIG.fallbackContextWindow)
  assert.equal(config.debounceMs, 60_000)
})

test("JSONC comments and trailing commas are accepted", () => {
  const parsed = parseJsonc(`{
    // a comment
    "enabled": true,
    "reservePercent": 20, /* inline */
  }`)
  assert.deepEqual(parsed, { enabled: true, reservePercent: 20 })
})

test("comment markers inside strings are preserved", () => {
  const parsed = parseJsonc(`{"path": "C:/a//b/*c*/"}`)
  assert.deepEqual(parsed, { path: "C:/a//b/*c*/" })
})

test("human-readable token amounts are parsed", () => {
  assert.equal(parseTokenAmount("400k"), 400_000)
  assert.equal(parseTokenAmount("400K"), 400_000)
  assert.equal(parseTokenAmount("1.5m"), 1_500_000)
  assert.equal(parseTokenAmount("1M"), 1_000_000)
  assert.equal(parseTokenAmount("256k"), 256_000)
  assert.equal(parseTokenAmount("400000"), 400_000)
  assert.equal(parseTokenAmount("400,000"), 400_000)
  assert.equal(parseTokenAmount(" 400k "), 400_000)
  assert.equal(parseTokenAmount(400_000), 400_000)
  assert.equal(parseTokenAmount("400k tokens"), 400_000)
})

test("unusable token amounts are rejected", () => {
  assert.equal(parseTokenAmount("bogus"), null)
  assert.equal(parseTokenAmount("400x"), null)
  assert.equal(parseTokenAmount(""), null)
  assert.equal(parseTokenAmount(0), null)
  assert.equal(parseTokenAmount(-5), null)
  assert.equal(parseTokenAmount(null), null)
  assert.equal(parseTokenAmount(undefined), null)
})

test("token amounts format back to the short form", () => {
  assert.equal(formatTokenAmount(400_000), "400k")
  assert.equal(formatTokenAmount(1_500_000), "1.5m")
  assert.equal(formatTokenAmount(217_600), "217.6k")
  assert.equal(formatTokenAmount(1_000_000), "1m")
  assert.equal(formatTokenAmount(999), "999")
})

test("human-readable strings work in the config file too", () => {
  const config = normalizeConfig({
    triggerTokens: "400k",
    contextWindow: "1m",
    reserveTokens: "40k",
    fallbackContextWindow: "256k",
  })
  assert.equal(config.triggerTokens, 400_000)
  assert.equal(config.contextWindow, 1_000_000)
  assert.equal(config.reserveTokens, 40_000)
  assert.equal(config.fallbackContextWindow, 256_000)
})

test("a session level is an exact trigger and beats the fixed 256k window", () => {
  const result = thresholdFor(DEFAULT_CONFIG, { context: 1_000_000 }, 400_000)
  assert.equal(result.threshold, 400_000)
  assert.equal(result.window, 1_000_000)
  assert.equal(result.source, "session")
})

test("a session level below the fixed window still wins", () => {
  const result = thresholdFor(DEFAULT_CONFIG, { context: 1_000_000 }, 100_000)
  assert.equal(result.threshold, 100_000)
  assert.equal(result.source, "session")
})

test("a session level is capped only to the model's reported limit", () => {
  const result = thresholdFor(DEFAULT_CONFIG, { context: 256_000 }, 400_000)
  assert.equal(result.threshold, 256_000)
  assert.equal(result.source, "session")
})

test("a session level with no reported model limit is not capped to the fallback", () => {
  const result = thresholdFor(DEFAULT_CONFIG, undefined, 400_000)
  assert.equal(result.threshold, 400_000)
  assert.equal(result.window, 400_000)
  assert.equal(result.source, "session")
})

test("a model level applies when there is no session level", () => {
  const result = thresholdFor(DEFAULT_CONFIG, { context: 1_000_000 }, null, 400_000)
  assert.equal(result.threshold, 400_000)
  assert.equal(result.window, 1_000_000)
  assert.equal(result.source, "modelLevel")
})

test("precedence is session over model over the global default", () => {
  const sessionWins = thresholdFor(DEFAULT_CONFIG, { context: 1_000_000 }, 100_000, 400_000)
  assert.equal(sessionWins.threshold, 100_000)
  assert.equal(sessionWins.source, "session")

  const modelWins = thresholdFor(
    { ...DEFAULT_CONFIG, triggerTokens: 200_000 },
    { context: 1_000_000 },
    null,
    400_000,
  )
  assert.equal(modelWins.threshold, 400_000)
  assert.equal(modelWins.source, "modelLevel")

  const globalOnly = thresholdFor(
    { ...DEFAULT_CONFIG, triggerTokens: 200_000 },
    { context: 1_000_000 },
    null,
    null,
  )
  assert.equal(globalOnly.threshold, 200_000)
  assert.equal(globalOnly.source, "triggerTokens")
})

test("a model level is capped only to the model's reported limit", () => {
  const capped = thresholdFor(DEFAULT_CONFIG, { context: 256_000 }, null, 400_000)
  assert.equal(capped.threshold, 256_000)
  assert.equal(capped.source, "modelLevel")

  const uncapped = thresholdFor(DEFAULT_CONFIG, undefined, null, 400_000)
  assert.equal(uncapped.threshold, 400_000)
  assert.equal(uncapped.source, "modelLevel")
})
