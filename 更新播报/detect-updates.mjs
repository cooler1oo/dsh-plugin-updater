#!/usr/bin/env node
/**
 * 原生插件页等价的更新检测。
 * DSH 原生插件页（设置 → 插件）按"已装版本 ≠ 可装版本"计数；
 * dshmarket 的 v1 summary 会因发布年龄策略(heldUpdate)隐藏部分新版本，
 * 因此这里读取原生页自身使用的更新通知数据，把 heldUpdate 也算作可更新。
 */
const BASE = process.env.DSH_WEB_URL || 'http://127.0.0.1:28871';
const json = async (url, init) => {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
  return r.json();
};

async function main() {
  // 先请求一次后台检查，拿到与原生页一致的最新快照（只读语义，不安装任何东西）。
  try {
    await json(BASE + '/dsh-market/update-notifications', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ check: true }),
    });
  } catch { /* 检查触发失败时仍读取已有快照 */ }

  const data = await json(BASE + '/dsh-market/update-notifications');
  const updates = data.updates || {};
  const found = [];
  for (const [name, s] of Object.entries(updates)) {
    const target = s.compatibleVersion
      || s.heldUpdate?.latest
      || (s.latest && s.latest !== s.current ? s.latest : null);
    const updatable = s.updateAvailable === true || target !== null;
    if (!updatable) continue;
    found.push({
      name,
      source: s.kind || 'npm',
      installed: s.current || s.version,
      target,
      heldByReleaseAge: !!s.heldUpdate,
      heldUntil: s.heldUpdate?.until || null,
      updateAvailable: s.updateAvailable === true,
    });
  }
  console.log(JSON.stringify({
    schema: 'native-equivalent-update-check/v1',
    checkedAt: new Date().toISOString(),
    source: BASE + '/dsh-market/update-notifications',
    total: Object.keys(updates).length,
    updatable: found.length,
    packages: found,
  }, null, 2));
}
main().catch(e => { console.error('检测失败:', e.message); process.exit(1); });
