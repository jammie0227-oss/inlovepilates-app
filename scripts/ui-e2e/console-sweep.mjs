// 第 5 輪 §2.1/2.4：每個分頁走一遍（Daisy 桌機 + 390px、Alan、Test），收集 console 紅字 / pageerror，並截圖手機版學員表與通知
// 用法：PW_DIR=<playwright 資料夾> SHOT_DIR=<截圖資料夾> node scripts/ui-e2e/console-sweep.mjs
import { chromium, newCtx, svc, BASE } from './lib.mjs';
const out = [], fail = [];
const alanEmail = process.env.TEST_ALAN_EMAIL;
const prev = (await svc.from('teachers').select('status').eq('email', alanEmail).single()).data.status;
const b = await chromium.launch();
const TABS = ['排班總覽', '個人課表', '學生管理', '老師管理', '規範審核'];
async function sweep(who, viewport, tag) {
  const ctx = await newCtx(b, who, viewport ? { viewport } : {});
  const p = await ctx.newPage(); const errs = [];
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  p.on('console', (m) => (m.type() === 'error') && errs.push('console: ' + m.text()));
  await p.goto(BASE + '/'); await p.waitForTimeout(2500);
  await p.getByText('排班總覽').first().waitFor({ timeout: 20000 }).catch(() => out.push('  ' + tag + ' 首頁未載入：' + p.url()));
  for (const t of TABS) {
    const btn = p.locator('nav button, button', { hasText: t }).last();
    if (!(await btn.count())) { out.push(`  ${tag} 無「${t}」分頁`); continue; }
    await btn.dispatchEvent('click'); await p.waitForTimeout(1200); // dev 模式的 Next 浮標會蓋住手機版最右側分頁
    if (viewport && who === 'daisy') {
      if (t === '學生管理') {
        for (const h of ['其他學生', '已封存學員']) { const x = p.getByText(h).first(); if (await x.count()) { await x.click(); await p.waitForTimeout(500); } }
        await p.screenshot({ path: `${process.env.SHOT_DIR}/m-tab3.png`, fullPage: true });
        const ov = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        out.push(`  ${tag} 學生管理橫向溢出 ${ov}px`); if (ov > 0) fail.push('手機學生管理橫向溢出 ' + ov + 'px');
      }
      if (t === '規範審核') await p.screenshot({ path: `${process.env.SHOT_DIR}/m-tab5.png`, fullPage: true });
    }
    out.push(`  ${tag} ${t} errs=${errs.length}`);
  }
  if (errs.length) fail.push(`${tag} console：${[...new Set(errs)].join(' | ').slice(0, 400)}`);
  await ctx.close();
}
try {
  await svc.from('teachers').update({ status: 'active' }).eq('email', alanEmail);
  await sweep('daisy', null, 'Daisy桌機'); await sweep('daisy', { width: 390, height: 780 }, 'Daisy手機');
  await sweep('alan', null, 'Alan'); await sweep('test', { width: 390, height: 780 }, 'Test手機');
} catch (e) { fail.push('例外：' + e.message); }
finally { await svc.from('teachers').update({ status: prev }).eq('email', alanEmail); out.push('Alan 還原為 ' + prev); for (const l of out) console.log(l); console.log('失敗：', fail); await b.close(); }
