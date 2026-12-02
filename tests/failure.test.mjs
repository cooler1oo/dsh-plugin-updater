/**
 * 失败归一的单元测试。
 *
 * 每个现有失败码与失败文案逐条断言：分类只在一处，改这里就能看出会不会把
 * 「文件被占用」误判成「可重试」——那会导致 Windows 下无限重试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { outcome, httpFailureCode, queuedFailureCode } from '../lib/test/domain/failure.js'
import { statusOf } from '../lib/test/app/updater.js'

test('失败码：每个现有失败码归到唯一一类', () => {
  const cases = [
    ['bundle-in-use', 'restart'],
    ['RESTART_REQUIRED', 'restart'],
    ['NOT_INSTALLED', 'reinstall'],
    ['OPERATION_BUSY', 'retry'],
    ['AGENTS_RUNNING', 'retry'],
    ['AGENT_BARRIER_LOST', 'retry'],
    ['UPDATE_FAILED', 'abandon'],
    ['UPDATE_TIMEOUT', 'abandon'],
    ['START_FAILED', 'abandon'],
    ['PENDING_LOST', 'abandon'],
    ['PENDING_TIMEOUT', 'abandon'],
    ['DEFERRED_FAILED', 'abandon'],
  ]
  for (const [code, expected] of cases) {
    assert.equal(outcome({ code, message: '' }), expected, code)
  }
})

test('失败文案：Windows 不允许替换正在被打开的文件归 restart', () => {
  assert.equal(outcome({ code: 'UPDATE_FAILED', message: 'Windows 不允许替换正在被打开的文件' }), 'restart')
  // 市场把这类失败标成可重试也不能信：重试只会无限撞同一把锁。
  assert.equal(outcome({ code: 'UPDATE_FAILED', message: '另一个程序正在使用此文件，进程无法访问。', retryable: true }), 'restart')
  assert.equal(outcome({ code: 'X', message: 'EPERM: operation not permitted, rename ...' }), 'restart')
  assert.equal(outcome({ code: 'X', message: 'os error 32' }), 'restart')
})

test('失败文案：残留目录与包损坏归 reinstall', () => {
  assert.equal(outcome({ code: 'X', message: 'os error 145: 目录不是空的' }), 'reinstall')
  assert.equal(outcome({ code: '', message: 'ENOTEMPTY: directory not empty, rmdir ...' }), 'reinstall')
  assert.equal(outcome({ code: '', message: '插件目录不存在' }), 'reinstall')
})

test('失败文案：市场忙与会话占用归 retry', () => {
  assert.equal(outcome({ code: 'X', message: '市场忙，稍后再试' }), 'retry')
  assert.equal(outcome({ code: 'X', message: '有会话正在运行' }), 'retry')
})

test('没有失败信息或无法识别时归 abandon', () => {
  assert.equal(outcome(undefined), 'abandon')
  assert.equal(outcome(null), 'abandon')
  assert.equal(outcome({}), 'abandon')
  assert.equal(outcome({ code: 'SOMETHING_NEW', message: '未知原因' }), 'abandon')
})

test('HTTP 失败码：限流与服务端故障可重试，其余放弃', () => {
  assert.equal(httpFailureCode(503), 'HTTP_503')
  assert.equal(outcome({ code: httpFailureCode(503), message: '' }), 'retry')
  assert.equal(outcome({ code: httpFailureCode(429), message: '' }), 'retry')
  assert.equal(outcome({ code: httpFailureCode(404), message: '' }), 'abandon')
  assert.equal(outcome({ code: httpFailureCode(400), message: '' }), 'abandon')
})

test('排队终态失败码也走同一张表', () => {
  assert.equal(queuedFailureCode('rolled-back'), 'QUEUED_ROLLED-BACK')
  assert.equal(outcome({ code: queuedFailureCode('failed'), message: '' }), 'abandon')
})

test('statusOf 用分类结果给出对外结局', () => {
  const at = '2026-12-01T00:00:00Z'
  const base = { name: 'pkg', from: '1', to: '2', finishedAt: at }
  const failed = (code, message = '') => ({ ...base, result: 'failed', failure: { code, message } })
  assert.equal(statusOf({ ...base, result: 'succeeded' }), 'succeeded')
  assert.equal(statusOf({ ...base, result: 'skipped' }), 'skipped')
  assert.equal(statusOf({ ...base, result: 'deferred' }), 'deferred')
  assert.equal(statusOf(failed('OPERATION_BUSY')), 'retryable')
  assert.equal(statusOf(failed('bundle-in-use')), 'restart-required')
  assert.equal(statusOf(failed('NOT_INSTALLED')), 'reinstall-required')
  assert.equal(statusOf(failed('UPDATE_FAILED')), 'permanent')
  assert.equal(statusOf(failed('X', 'Windows 不允许替换正在被打开的文件')), 'restart-required')
})
