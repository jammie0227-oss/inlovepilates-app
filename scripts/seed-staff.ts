/**
 * 員工與館內規範初始化 Seed（可重複執行 / Idempotent）
 *
 * 用法：npm run seed:staff
 * 需要 .env.local：NEXT_PUBLIC_SUPABASE_URL、SUPABASE_SERVICE_ROLE_KEY
 *
 * 可用環境變數覆寫（皆為選填）：
 *   SEED_EMAIL_DAISY / SEED_EMAIL_ABBY / SEED_EMAIL_TATA / SEED_EMAIL_TANYA   各人真實 Email
 *   SEED_PASSWORD_<NAME>   個別初始密碼；SEED_PASSWORD 為共用預設
 *   SEED_RESET_PASSWORD=1  已存在的帳號也重設為初始密碼（預設不動既有密碼）
 *   SEED_PRIORITY=0        不寫入優先時段範本（預設寫入）
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAdminSupabase } from '../src/lib/supabase-server';

for (const f of ['.env.local', '.env']) {
  const p = resolve(process.cwd(), f);
  if (existsSync(p)) process.loadEnvFile(p);
}

interface StaffSeed {
  key: string;
  name: string;
  role: 'admin' | 'teacher';
  colorId: string;
}

// 預設帳號設定：真實 Email 以環境變數帶入，未設定時使用下列預設值
const STAFF: StaffSeed[] = [
  { key: 'DAISY', name: 'Daisy', role: 'admin', colorId: 'amber' },
  { key: 'ABBY', name: 'Abby', role: 'teacher', colorId: 'sky' },
  { key: 'TATA', name: 'Tata', role: 'teacher', colorId: 'deep-pink' },
  { key: 'TANYA', name: 'Tanya', role: 'teacher', colorId: 'emerald' },
];

const DEFAULT_PASSWORD = 'ChangeMe!2026';

const STUDIO_RULES =
  '1. 上課結束後，請協助消毒器械並將 Footbar 調至自下數第三格。\n' +
  '2. 大教室優先供 1v2 雙人課程使用。\n' +
  '3. 自主訓練僅得於授課前 30 分鐘內進場。';

// 優先時段範本（weekday：0=日 … 6=六）
const PRIORITY_TEMPLATE: { name: string; days: number[]; from: number; to: number }[] = [
  { name: 'Abby', days: [2, 4], from: 9, to: 17 },
  { name: 'Tata', days: [3, 5], from: 9, to: 17 },
  { name: 'Tanya', days: [1, 2, 3, 4, 5], from: 18, to: 21 },
];

async function findAuthUserIdByEmail(
  admin: ReturnType<typeof createAdminSupabase>,
  email: string,
): Promise<string | null> {
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
    if (hit) return hit.id;
    if (data.users.length < 200) return null;
  }
  return null;
}

async function main() {
  const admin = createAdminSupabase();
  const reset = process.env.SEED_RESET_PASSWORD === '1';
  const teacherIds: Record<string, string> = {};
  let usedDefaultPassword = false;

  for (const s of STAFF) {
    const email = (process.env[`SEED_EMAIL_${s.key}`] ?? `${s.name.toLowerCase()}@inlovepilates.com`).trim().toLowerCase();
    const envPw = process.env[`SEED_PASSWORD_${s.key}`] ?? process.env.SEED_PASSWORD;
    const password = envPw ?? DEFAULT_PASSWORD;
    if (!envPw) usedDefaultPassword = true;

    let authUserId = await findAuthUserIdByEmail(admin, email);
    if (!authUserId) {
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error || !data.user) throw new Error(`建立 auth 使用者失敗 (${email})：${error?.message}`);
      authUserId = data.user.id;
      console.log(`＋ auth.users 已建立：${email}`);
    } else if (reset) {
      const { error } = await admin.auth.admin.updateUserById(authUserId, { password, email_confirm: true });
      if (error) throw new Error(`重設密碼失敗 (${email})：${error.message}`);
      console.log(`↻ 已重設密碼：${email}`);
    } else {
      console.log(`＝ auth.users 已存在：${email}`);
    }

    const { data: row, error: upErr } = await admin
      .from('teachers')
      .upsert(
        { name: s.name, email, role: s.role, color_id: s.colorId, status: 'active', auth_user_id: authUserId },
        { onConflict: 'email' },
      )
      .select('id')
      .single();
    if (upErr || !row) throw new Error(`寫入 teachers 失敗 (${s.name})：${upErr?.message}`);
    teacherIds[s.name] = row.id;
    console.log(`✓ teachers：${s.name} (${s.role})`);
  }

  // 館內規範：僅在不存在時寫入，不覆蓋管理員後續的修改
  const { error: ruleErr } = await admin
    .from('studio_settings')
    .upsert({ key: 'studio_rules', value: { text: STUDIO_RULES } }, { onConflict: 'key', ignoreDuplicates: true });
  if (ruleErr) throw new Error(`寫入 studio_settings 失敗：${ruleErr.message}`);
  console.log('✓ studio_settings：studio_rules');

  if (process.env.SEED_PRIORITY !== '0') {
    const rows = PRIORITY_TEMPLATE.flatMap((t) =>
      t.days.flatMap((weekday) =>
        Array.from({ length: t.to - t.from }, (_, i) => ({
          weekday,
          hour: t.from + i,
          room: 'any' as const,
          teacher_id: teacherIds[t.name],
        })),
      ),
    );
    // 既有時段不覆蓋
    const { error } = await admin
      .from('priority_slots')
      .upsert(rows, { onConflict: 'weekday,hour', ignoreDuplicates: true });
    if (error) throw new Error(`寫入 priority_slots 失敗：${error.message}`);
    console.log(`✓ priority_slots：${rows.length} 個時段範本`);
  }

  if (usedDefaultPassword) {
    console.warn(`\n⚠ 部分帳號使用預設初始密碼「${DEFAULT_PASSWORD}」，請登入後立即修改，或以 SEED_PASSWORD 指定。`);
  }
  console.log('\nSeed 完成。');
}

main().catch((e) => {
  console.error('Seed 失敗：', e instanceof Error ? e.message : e);
  process.exit(1);
});
