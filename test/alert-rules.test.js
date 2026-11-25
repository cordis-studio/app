import assert from 'node:assert/strict'
import test from 'node:test'
import { alertMetrics, createAlertEngine, initialAlertRules, runAlertScript, scriptForAlertRule, validateAlertRule } from '../src/alert-rules.js'

test('preset and custom scripts use the same notification interface and do not inherit host secrets', async () => {
  const memory = { enabled: true, threshold: 85, seconds: 20, cooldownMinutes: 30, lastAlertAt: 42 }
  const rules = initialAlertRules(memory)
  assert.deepEqual({ enabled: rules[0].enabled, threshold: rules[0].threshold, seconds: rules[0].seconds,
    cooldownMinutes: rules[0].cooldownMinutes, lastAlertAt: rules[0].lastAlertAt }, memory)
  const metrics = alertMetrics({ cpu: { usage: .95 }, memory: { usedBytes: 90, totalBytes: 100 }, storage: { usedBytes: 20, totalBytes: 100 } })
  const preset = await runAlertScript({ script: scriptForAlertRule(rules[1]), metrics, parameters: { threshold: 90 } })
  assert.equal(preset.events.length, 1)
  assert.equal(preset.events[0].priority, 'critical')
  process.env.CORDISS_ALERT_TEST_SECRET = 'fixture-secret'
  try {
    const custom = await runAlertScript({ script: "notify({ title: 'Test', body: process.env.CORDISS_ALERT_TEST_SECRET || 'not inherited' })",
      metrics, parameters: {} })
    assert.deepEqual(custom.events, [{ title: 'Test', body: 'not inherited' }])
    assert.equal((await runAlertScript({ script: 'while (true) {}', metrics, parameters: {} }, { timeoutMs: 250 })).error, true)
  } finally { delete process.env.CORDISS_ALERT_TEST_SECRET }
  assert.throws(() => validateAlertRule({ ...rules[0], kind: 'custom', script: 'if (' }), TypeError)
})

test('rules honor duration, cooldown and edits while a script is running', async () => {
  let clock = 1_000_000, notices = [], release
  let rule = { ...initialAlertRules({ enabled: false, threshold: 90, seconds: 60, cooldownMinutes: 60 })[1],
    enabled: true, seconds: 10, cooldownMinutes: 1 }
  const engine = createAlertEngine({ readRules: () => [rule], now: () => clock,
    saveLastAlert: (_id, value) => { rule = { ...rule, lastAlertAt: value } }, dispatch: notice => notices.push(notice),
    run: async () => ({ events: [{ title: 'CPU', body: 'High', priority: 'critical' }] }) })
  try {
    await engine.evaluate({}); assert.equal(notices.length, 0)
    clock += 10_000; await engine.evaluate({}); assert.equal(notices.length, 1)
    clock += 10_000; await engine.evaluate({}); clock += 10_000; await engine.evaluate({}); assert.equal(notices.length, 1)
    clock += 50_000; await engine.evaluate({}); assert.equal(notices.length, 2)
  } finally { engine.close() }
  const pending = createAlertEngine({ readRules: () => [rule], now: () => clock, saveLastAlert: () => {},
    dispatch: () => assert.fail('a changed rule must not dispatch'),
    run: () => new Promise(resolve => { release = resolve }) })
  try {
    const check = pending.evaluate({})
    rule = { ...rule, enabled: false }
    release({ events: [{ title: 'CPU', body: 'High' }] })
    await check
  } finally { pending.close() }
})
