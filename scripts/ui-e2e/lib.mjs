// UI 端對端共用工具（相對路徑；Playwright 若不在專案內，用 PW_DIR 指定其安裝資料夾）
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
for (const f of ['.env.local', '.env.test']) process.loadEnvFile(resolve(root, f));
const req = createRequire(resolve(root, 'package.json'));
export const { createServerClient } = req('@supabase/ssr');
export const { createClient } = req('@supabase/supabase-js');
export const { chromium } = createRequire(resolve(process.env.PW_DIR ?? root, 'package.json'))('playwright');
export const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
export const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
export const svc = createClient(URL_, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
export const ACC = { daisy: ['TEST_ADMIN_EMAIL', 'TEST_ADMIN_PASSWORD'], alan: ['TEST_ALAN_EMAIL', 'TEST_ALAN_PASSWORD'], test: ['TEST_TEST_EMAIL', 'TEST_TEST_PASSWORD'] };
export async function asUser(who) {
  const c = createClient(URL_, ANON, { auth: { persistSession: false } });
  const { error } = await c.auth.signInWithPassword({ email: process.env[ACC[who][0]], password: process.env[ACC[who][1]] });
  if (error) throw new Error('login ' + who + ': ' + error.message);
  return c;
}
export async function sessionCookies(who) {
  const jar = new Map();
  const sb = createServerClient(URL_, ANON, { cookies: { getAll: () => [...jar].map(([name, value]) => ({ name, value })), setAll: (cs) => cs.forEach((c) => jar.set(c.name, c.value)) } });
  const { error } = await sb.auth.signInWithPassword({ email: process.env[ACC[who][0]], password: process.env[ACC[who][1]] });
  if (error) throw new Error('login ' + who + ': ' + error.message);
  return [...jar].map(([name, value]) => ({ name, value, url: BASE }));
}
export async function newCtx(browser, who, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei', ...opts });
  await ctx.addCookies(await sessionCookies(who));
  return ctx;
}
export const ymd = (d) => new Date(Date.now() + d * 864e5 + 8 * 36e5).toISOString().slice(0, 10);
