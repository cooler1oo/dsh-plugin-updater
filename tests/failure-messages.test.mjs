/** 失败原因中文说明的测试：每一类现有失败都要有一句固定短语。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeFailure, UNKNOWN_FAILURE_MESSAGE } from '../lib/test/shared/failure-messages.js'

test('没有失败信息或无法识别时返回未知原因', () => {
  assert.equal(UNKNOWN_FAILURE_MESSAGE, '插件更新失败（未知原因）')
  assert.equal(describeFailure(undefined), UNKNOWN_FAILURE_MESSAGE)
  assert.equal(describeFailure({}), UNKNOWN_FAILURE_MESSAGE)
  assert.equal(describeFailure({ code: 'SOMETHING_NEW', message: '未知原因' }), UNKNOWN_FAILURE_MESSAGE)
})

test('插件文件被占用：提示重启', () => {
  assert.match(describeFailure({ code: 'bundle-in-use' }), /重启 DSH/)
  assert.match(describeFailure({ code: 'RESTART_REQUIRED' }), /重启 DSH/)
  assert.match(describeFailure({ code: 'UPDATE_FAILED', message: 'Windows 不允许替换正在被打开的文件' }), /重启 DSH/)
})

test('目录不完整或包损坏：提示重装', () => {
  assert.match(describeFailure({ code: 'NOT_INSTALLED' }), /重新安装/)
  assert.match(describeFailure({ code: 'X', message: 'os error 145: 目录不是空的' }), /重新安装/)
  assert.match(describeFailure({ message: '插件目录不存在' }), /重新安装/)
})

test('市场忙与会话运行中', () => {
  assert.match(describeFailure({ code: 'OPERATION_BUSY' }), /市场正忙/)
  assert.match(describeFailure({ code: 'AGENTS_RUNNING' }), /会话/)
  assert.match(describeFailure({ code: 'AGENT_BARRIER_LOST' }), /稍后自动重试/)
  assert.match(describeFailure({ code: 'X', message: '市场忙，稍后再试' }), /市场正忙/)
})

test('HTTP 4xx 与 5xx', () => {
  assert.match(describeFailure({ code: 'HTTP_400' }), /市场拒绝了这次更新（HTTP 400）/)
  assert.match(describeFailure({ code: 'HTTP_404' }), /HTTP 404/)
  assert.match(describeFailure({ code: 'HTTP_500' }), /服务暂时不可用（HTTP 500）/)
  assert.match(describeFailure({ code: 'HTTP_429' }), /市场正忙/)
})

test('网络与超时', () => {
  assert.match(describeFailure({ message: 'fetch failed' }), /网络连接失败/)
  assert.match(describeFailure({ message: 'ECONNREFUSED 127.0.0.1:43350' }), /网络连接失败/)
  assert.match(describeFailure({ code: 'UPDATE_TIMEOUT' }), /超时/)
  assert.match(describeFailure({ message: '请求超时' }), /超时/)
})

test('版本校验失败', () => {
  assert.match(describeFailure({ message: '版本校验失败：目标版本低于已装版本' }), /版本校验失败/)
  assert.match(describeFailure({ message: 'invalid version 1.x' }), /版本校验失败/)
})

test('排队失败也有固定短语', () => {
  assert.match(describeFailure({ code: 'PENDING_LOST' }), /排队记录已失效/)
  assert.match(describeFailure({ code: 'PENDING_TIMEOUT' }), /排队超时/)
})
