import assert from "node:assert/strict"
import { test } from "node:test"
import { parseCommandAction } from "../src/compaction.js"

test("no argument shows status", () => {
  assert.deepEqual(parseCommandAction(""), { kind: "status" })
  assert.deepEqual(parseCommandAction("   "), { kind: "status" })
})

test("on, off, toggle, reset and reload are parsed case-insensitively", () => {
  assert.deepEqual(parseCommandAction("ON"), { kind: "on" })
  assert.deepEqual(parseCommandAction("disable"), { kind: "off" })
  assert.deepEqual(parseCommandAction("toggle"), { kind: "toggle" })
  assert.deepEqual(parseCommandAction("clear"), { kind: "reset" })
  assert.deepEqual(parseCommandAction("reload"), { kind: "reload" })
})

test("extra arguments are ignored", () => {
  assert.deepEqual(parseCommandAction("off please"), { kind: "off" })
})

test("an unknown action is reported", () => {
  assert.deepEqual(parseCommandAction("explode"), { kind: "unknown", value: "explode" })
})

test("a bare human-readable amount sets the session level", () => {
  assert.deepEqual(parseCommandAction("400k"), { kind: "level", tokens: 400_000 })
  assert.deepEqual(parseCommandAction("1.5m"), { kind: "level", tokens: 1_500_000 })
  assert.deepEqual(parseCommandAction("400000"), { kind: "level", tokens: 400_000 })
  assert.deepEqual(parseCommandAction("400K"), { kind: "level", tokens: 400_000 })
})

test("level/set/trigger prefixes set the session level", () => {
  assert.deepEqual(parseCommandAction("level 400k"), { kind: "level", tokens: 400_000 })
  assert.deepEqual(parseCommandAction("LEVEL 1.5m"), { kind: "level", tokens: 1_500_000 })
  assert.deepEqual(parseCommandAction("set 400k"), { kind: "level", tokens: 400_000 })
  assert.deepEqual(parseCommandAction("trigger 400k"), { kind: "level", tokens: 400_000 })
  assert.deepEqual(parseCommandAction("level=400k"), { kind: "level", tokens: 400_000 })
})

test("level with no amount shows status, and level clear removes only the level", () => {
  assert.deepEqual(parseCommandAction("level"), { kind: "status" })
  assert.deepEqual(parseCommandAction("level clear"), { kind: "clear-level" })
  assert.deepEqual(parseCommandAction("level reset"), { kind: "clear-level" })
  assert.deepEqual(parseCommandAction("clear-level"), { kind: "clear-level" })
})

test("model prefixes set and clear the current model's level", () => {
  assert.deepEqual(parseCommandAction("model 400k"), {
    kind: "model-level",
    tokens: 400_000,
  })
  assert.deepEqual(parseCommandAction("MODEL 1.5m"), {
    kind: "model-level",
    tokens: 1_500_000,
  })
  assert.deepEqual(parseCommandAction("model=400k"), {
    kind: "model-level",
    tokens: 400_000,
  })
  assert.deepEqual(parseCommandAction("model clear"), { kind: "clear-model-level" })
  assert.deepEqual(parseCommandAction("model off"), { kind: "clear-model-level" })
  assert.deepEqual(parseCommandAction("clear-model-level"), { kind: "clear-model-level" })
  assert.deepEqual(parseCommandAction("model"), { kind: "status" })
  assert.deepEqual(parseCommandAction("model bogus"), {
    kind: "invalid-level",
    value: "bogus",
  })
})

test("a bad level amount is reported as invalid, not unknown", () => {
  assert.deepEqual(parseCommandAction("level bogus"), {
    kind: "invalid-level",
    value: "bogus",
  })
  assert.deepEqual(parseCommandAction("400x"), { kind: "invalid-level", value: "400x" })
})
