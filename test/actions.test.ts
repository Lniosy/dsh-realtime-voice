import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actionSchemas, browserRisk, fingerprint, parseAction, UNKNOWN_ELEMENT } from '../src/agent/actions.ts'
import { facts } from './helpers.ts'

test('every offered tool parses with its required arguments', () => {
  const sample: Record<string, unknown> = { url: 'example.com', ref: 'e1', text: 'a', value: 'b', key: 'Enter', direction: 'down', ms: 1, task: 't', message: 'm' }
  for (const schema of actionSchemas({ browser: true, desktop: true })) {
    const required = schema.parameters.required as string[]
    assert.ok(parseAction(schema.name, JSON.stringify(Object.fromEntries(required.map(key => [key, sample[key]])))))
    for (const key of required) {
      const rest = Object.fromEntries(required.filter(other => other !== key).map(other => [other, sample[other]]))
      assert.throws(() => parseAction(schema.name, JSON.stringify(rest)), /INVALID|must|"ms"/, `${schema.name}.${key}`)
    }
  }
  assert.ok(!actionSchemas({ browser: false, desktop: true }).some(schema => schema.name === 'click'))
})

test('URLs outside the web are refused', () => {
  const open = (url: string) => parseAction('navigate', JSON.stringify({ url }))
  assert.deepEqual(open('baidu.com'), { type: 'navigate', url: 'https://baidu.com/' })
  assert.deepEqual(open('localhost:3000/a'), { type: 'navigate', url: 'https://localhost:3000/a' })
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'chrome://settings', 'https://u:p@a.test/', 'view-source:https://a.test']) {
    assert.throws(() => open(url), url)
  }
})

test('refs and keys cannot smuggle selectors or script', () => {
  assert.deepEqual(parseAction('click', '{"ref":"@12"}'), { type: 'click', ref: '12' })
  assert.deepEqual(parseAction('click', '{"ref":"f1e3"}'), { type: 'click', ref: 'f1e3' })
  for (const ref of ['css=button', 'e1 >> nth=0', '12"); evil("', '']) assert.throws(() => parseAction('click', JSON.stringify({ ref })))
  assert.throws(() => parseAction('press', '{"key":"Enter; rm"}'))
  assert.throws(() => parseAction('click', 'not json'))
  assert.throws(() => parseAction('shell', '{}'))
})

test('risky clicks need confirmation, ordinary clicks do not', () => {
  const click = { type: 'click', ref: '1' } as const
  assert.equal(browserRisk(click, facts()), undefined)
  for (const name of ['发送', '删除邮件', '立即支付', 'Delete', 'Place order', 'Send message', 'Post']) assert.ok(browserRisk(click, facts({ name })), name)
  assert.equal(browserRisk(click, facts({ name: 'Read the latest post' })), undefined)
  assert.ok(browserRisk(click, facts({ name: '下一步', submits: true })))
  assert.equal(browserRisk(click, facts({ name: '搜索', submits: true, search: true })), undefined)
  assert.ok(browserRisk(click, UNKNOWN_ELEMENT))
  assert.ok(browserRisk(click, undefined))
})

test('Enter, shortcuts and sensitive fields', () => {
  const input = facts({ tag: 'input', editable: true, name: '姓名' })
  assert.equal(browserRisk({ type: 'type', ref: '1', text: 'a', submit: false }, input), undefined)
  assert.ok(browserRisk({ type: 'type', ref: '1', text: 'a', submit: true }, input))
  assert.equal(browserRisk({ type: 'type', ref: '1', text: 'a', submit: true }, { ...input, search: true }), undefined)
  assert.ok(browserRisk({ type: 'type', ref: '1', text: 'a', submit: false }, { ...input, sensitive: true }))
  for (const key of ['Enter', 'ControlOrMeta+Enter']) assert.ok(browserRisk({ type: 'press', key }, input), key)
  assert.ok(browserRisk({ type: 'press', key: 'Delete' }, facts({ tag: 'body' })))
  assert.ok(browserRisk({ type: 'press', key: 'e' }, facts({ tag: 'body' })))
  assert.equal(browserRisk({ type: 'press', key: 'Escape' }, undefined), undefined)
  assert.equal(browserRisk({ type: 'press', key: 'ControlOrMeta+a' }, input), undefined)
})

test('fingerprints differ when the element is replaced', () => {
  assert.equal(fingerprint(facts()), fingerprint(facts()))
  assert.notEqual(fingerprint(facts()), fingerprint(facts({ name: '付款' })))
  assert.notEqual(fingerprint(facts()), fingerprint(facts({ url: 'https://b.test/' })))
})
