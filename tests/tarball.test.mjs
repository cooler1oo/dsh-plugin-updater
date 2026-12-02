/** tarball 地址拼装规则的测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tarballUrl } from '../lib/test/infra/pnpm-update.js'

test('普通包名的 tarball 地址', () => {
  assert.equal(
    tarballUrl('dsh-connect-workbuddy', '5.35.2', 'https://registry.npmmirror.com'),
    'https://registry.npmmirror.com/dsh-connect-workbuddy/-/dsh-connect-workbuddy-5.35.2.tgz',
  )
})

test('带 scope 的包名在文件名里去掉 scope；registry 结尾斜杠不影响', () => {
  assert.equal(
    tarballUrl('@tt-a1i/archify-dsh', '1.2.0', 'https://registry.npmjs.org/'),
    'https://registry.npmjs.org/@tt-a1i/archify-dsh/-/archify-dsh-1.2.0.tgz',
  )
})
