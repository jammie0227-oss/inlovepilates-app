/**
 * 開帳 Excel 一次性匯入
 *
 * 用法：
 *   npm run import:opening -- <檔案路徑.xlsx> --dry-run            # 預演：只解析與檢查，不寫入資料庫
 *   npm run import:opening -- <檔案路徑.xlsx>                      # 正式寫入
 *   選項：--teacher <老師姓名>   工作表沒有填「負責老師」時的預設老師
 *         --report <檔案.csv>    將匯入與排課（衝堂）報告另存 CSV
 *
 * 需要 .env.local：
 *   NEXT_PUBLIC_SUPABASE_URL、NEXT_PUBLIC_SUPABASE_ANON_KEY
 *   IMPORT_ADMIN_EMAIL、IMPORT_ADMIN_PASSWORD   管理員帳號（排課 RPC 以 auth.uid() 判定身分，不能用 service role）
 *
 * 試算表格式：一個工作表（Tab）＝ 一位學生。
 *   上半部為「欄位名稱 | 值」成對的資料列（欄位順序不拘）：
 *     姓名（缺漏時以工作表名稱代替）、電話、負責老師、剩餘堂數（期初餘額）、備註、
 *     取消自動順延（是 / 否，預設是）、學員類型（正式 / 體驗，預設正式）、排課模式（固定 / 不固定，預設依是否有時段）
 *   下半部為固定時段表，表頭列需包含「星期」「時間」，其餘欄位選填：
 *     頻率（每週 / 隔週，預設每週）、星期（一～日）、時間（HH:mm）、課程類別（1v1 / 1v2，預設 1v1）、
 *     教室（大 / 小，預設依課程類別與授課老師）、起始日（YYYY-MM-DD，預設今天）
 *   表頭之後的資料列直到第一個空白列為止。
 *
 * 流程（可重複執行）：同一位老師名下已有同名學員者略過，不重複建立、不重複加堂。
 *   1. rpc_create_student：建立學員、固定時段與期初堂數（purchases + credit_ledger）
 *   2. rpc_auto_schedule_student（restart）：依固定時段與剩餘堂數自動排課，並彙整未能排入（衝堂 / 超過上限）的堂數
 */
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import * as XLSX from 'xlsx';
import type { AutoScheduleConflict, Database, StudentRuleInput } from '../src/lib/database.types';
import { callRpc, errorMessage } from '../src/lib/supabaseData';

for (const f of ['.env.local', '.env']) {
  const p = resolve(process.cwd(), f);
  if (existsSync(p)) process.loadEnvFile(p);
}

// ---------------------------------------------------------------------------
// 參數
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const OPTIONS_WITH_VALUE = new Set(['--teacher', '--report']);
const filePath = argv.find((a, i) => !a.startsWith('--') && !OPTIONS_WITH_VALUE.has(argv[i - 1] ?? ''));
const DRY_RUN = flag('dry-run');
const DEFAULT_TEACHER = option('teacher');
const REPORT_PATH = option('report');

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------
interface ParsedStudent {
  sheet: string;
  name: string;
  phone: string;
  teacherName: string;
  credits: number;
  notes: string;
  type: 'formal' | 'trial';
  autoReschedule: boolean;
  scheduleMode: 'fixed' | 'flexible';
  rules: RawRule[];
  warnings: string[];
}
interface RawRule {
  frequency: 'weekly' | 'biweekly';
  weekday: number;
  hour: number;
  min: number;
  lessonType: '1v1' | '1v2';
  room?: 'large' | 'small';
  startDate: string;
}

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());
const WEEKDAYS: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const pad = (n: number) => String(n).padStart(2, '0');
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const LABELS: Record<string, string[]> = {
  name: ['姓名', '學員姓名', '學員', '名字'],
  phone: ['電話', '手機', '聯絡電話'],
  teacher: ['負責老師', '老師', '授課老師'],
  credits: ['剩餘堂數', '期初堂數', '期初餘額', '餘額', '堂數'],
  notes: ['備註', '備考'],
  autoReschedule: ['取消自動順延', '自動順延', '取消順延'],
  type: ['學員類型', '類型'],
  mode: ['排課模式'],
};
const labelOf = (cell: string): string | undefined =>
  Object.entries(LABELS).find(([, names]) => names.includes(cell))?.[0];

const parseWeekday = (v: unknown): number | null => {
  const s = text(v).replace(/^(星期|週|周|禮拜)/, '');
  return s in WEEKDAYS ? WEEKDAYS[s] : null;
};

const parseTime = (v: unknown): { hour: number; min: number } | null => {
  if (typeof v === 'number' && v >= 0 && v < 1) {
    const total = Math.round(v * 24 * 60);
    return { hour: Math.floor(total / 60) % 24, min: total % 60 };
  }
  const m = text(v).match(/^(\d{1,2})[:：](\d{2})/);
  if (!m) return null;
  const hour = Number(m[1]);
  const min = Number(m[2]);
  return hour < 24 && min < 60 ? { hour, min } : null;
};

const parseDate = (v: unknown): string | null => {
  if (typeof v === 'number' && v >= 1) {
    const d = XLSX.SSF.parse_date_code(v);
    return d ? `${d.y}-${pad(d.m)}-${pad(d.d)}` : null;
  }
  const m = text(v).match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  return m ? `${m[1]}-${pad(Number(m[2]))}-${pad(Number(m[3]))}` : null;
};

function parseSheet(sheetName: string, ws: XLSX.WorkSheet): ParsedStudent {
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: '' });
  const warnings: string[] = [];
  const fields: Record<string, unknown> = {};
  let headerAt = -1;
  const cols: Record<string, number> = {};

  for (let r = 0; r < rows.length; r++) {
    const cells = rows[r].map(text);
    if (cells.includes('星期') && cells.includes('時間')) {
      headerAt = r;
      cells.forEach((c, i) => { if (c) cols[c] = i; });
      break;
    }
    // 「欄位名稱 | 值」成對；同一列可有多組（A/B、C/D…）
    for (let i = 0; i < cells.length - 1; i++) {
      const key = labelOf(cells[i]);
      if (key && !(key in fields)) fields[key] = rows[r][i + 1];
    }
  }

  const rules: RawRule[] = [];
  if (headerAt >= 0) {
    for (let r = headerAt + 1; r < rows.length; r++) {
      const row = rows[r];
      if (row.every(c => text(c) === '')) break;
      const get = (name: string) => (name in cols ? row[cols[name]] : '');
      const weekday = parseWeekday(get('星期'));
      const time = parseTime(get('時間'));
      if (weekday === null || !time) {
        warnings.push(`第 ${r + 1} 列：星期或時間無法辨識（${text(get('星期'))} ${text(get('時間'))}），已略過`);
        continue;
      }
      const freq = text(get('頻率'));
      const lt = text(get('課程類別')).toLowerCase();
      const room = text(get('教室'));
      rules.push({
        frequency: /隔|eow|biweek/i.test(freq) ? 'biweekly' : 'weekly',
        weekday,
        hour: time.hour,
        min: time.min,
        lessonType: lt === '1v2' || lt === '1對2' ? '1v2' : '1v1',
        room: /大|large/i.test(room) ? 'large' : /小|small/i.test(room) ? 'small' : undefined,
        startDate: parseDate(get('起始日')) ?? todayStr(),
      });
    }
  }

  const creditsRaw = fields.credits;
  const creditsClean = text(creditsRaw).replace(/[^\d.-]/g, '');
  const credits = typeof creditsRaw === 'number' ? creditsRaw : creditsClean === '' ? NaN : Number(creditsClean);
  if (creditsRaw !== undefined && text(creditsRaw) !== '' && (!Number.isFinite(credits) || credits < 0 || !Number.isInteger(credits))) {
    warnings.push(`剩餘堂數「${text(creditsRaw)}」不是有效的非負整數，視為 0`);
  }
  const isTrial = /體驗|trial/i.test(text(fields.type));
  const modeText = text(fields.mode);
  const scheduleMode: 'fixed' | 'flexible' =
    /不固定|無固定|flexible/i.test(modeText) || isTrial ? 'flexible' : modeText || rules.length > 0 ? 'fixed' : 'flexible';
  const autoText = text(fields.autoReschedule);

  return {
    sheet: sheetName,
    name: text(fields.name) || sheetName.trim(),
    phone: text(fields.phone),
    teacherName: text(fields.teacher) || DEFAULT_TEACHER || '',
    credits: Number.isInteger(credits) && credits > 0 ? credits : 0,
    notes: text(fields.notes),
    type: isTrial ? 'trial' : 'formal',
    autoReschedule: autoText ? !/^(否|n|no|false|0|關)/i.test(autoText) : true,
    scheduleMode,
    rules,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
interface ReportRow {
  sheet: string;
  student: string;
  teacher: string;
  status: string;
  credits: number;
  rules: number;
  requested: number | '';
  created: number | '';
  shortfall: number | '';
  pendingReview: number | '';
  note: string;
}

async function main() {
  if (!filePath) {
    console.error('用法：npm run import:opening -- <檔案路徑.xlsx> [--dry-run] [--teacher 姓名] [--report 報告.csv]');
    process.exit(1);
  }
  const abs = resolve(process.cwd(), filePath);
  if (!existsSync(abs)) throw new Error(`找不到檔案：${abs}`);

  const wb = XLSX.readFile(abs);
  const parsed = wb.SheetNames.map(n => parseSheet(n, wb.Sheets[n]));
  console.log(`${DRY_RUN ? '【預演】' : ''}讀取 ${abs}：共 ${parsed.length} 個工作表（${parsed.length} 位學生）\n`);

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const email = process.env.IMPORT_ADMIN_EMAIL;
  const password = process.env.IMPORT_ADMIN_PASSWORD;
  const canConnect = !!(url && anon && email && password);
  if (!canConnect && !DRY_RUN) {
    throw new Error('缺少 NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY / IMPORT_ADMIN_EMAIL / IMPORT_ADMIN_PASSWORD');
  }

  const supabase = canConnect
    ? createClient<Database>(url!, anon!, { auth: { autoRefreshToken: false, persistSession: false } })
    : null;
  let teachers: { id: string; name: string; role: string }[] = [];
  let existing: { name: string; assigned_teacher_id: string }[] = [];
  if (supabase) {
    const { data: auth, error: authErr } = await supabase.auth.signInWithPassword({ email: email!, password: password! });
    if (authErr || !auth.user) throw new Error(`管理員登入失敗：${authErr?.message}`);
    const { data: me } = await supabase.from('teachers').select('role').eq('auth_user_id', auth.user.id).maybeSingle();
    if (me?.role !== 'admin') throw new Error('IMPORT_ADMIN_EMAIL 必須是管理員帳號');
    const t = await supabase.from('teachers').select('id, name, role').eq('status', 'active');
    if (t.error) throw new Error(`讀取老師失敗：${t.error.message}`);
    teachers = t.data ?? [];
    const s = await supabase.from('students').select('name, assigned_teacher_id');
    if (s.error) throw new Error(`讀取學員失敗：${s.error.message}`);
    existing = s.data ?? [];
  } else {
    console.warn('⚠ 預演模式且未設定 Supabase 連線資訊：略過老師對應與重複學員檢查\n');
  }

  const report: ReportRow[] = [];
  for (const st of parsed) {
    const base = {
      sheet: st.sheet, student: st.name, teacher: st.teacherName, credits: st.credits, rules: st.rules.length,
    };
    const row = (p: Partial<ReportRow> & Pick<ReportRow, 'status'>): ReportRow => ({
      ...base, requested: '', created: '', shortfall: '', pendingReview: '', note: '', ...p,
    });
    const problems = [...st.warnings];
    if (!st.name) problems.push('缺少學員姓名');
    if (!st.teacherName) problems.push('缺少負責老師（請在工作表填「負責老師」或加 --teacher）');
    if (st.scheduleMode === 'fixed' && st.rules.length === 0) problems.push('排課模式為固定，但沒有任何有效的固定時段');
    const teacher = teachers.find(t => t.name.toLowerCase() === st.teacherName.toLowerCase());
    if (supabase && st.teacherName && !teacher) problems.push(`找不到在職老師「${st.teacherName}」`);

    const fatal = problems.filter(p => /缺少|找不到|沒有任何有效/.test(p));
    console.log(`▸ ${st.sheet}：${st.name}｜${st.teacherName || '（未指定老師）'}｜${st.type === 'trial' ? '體驗' : '正式'}｜剩餘 ${st.credits} 堂｜${st.rules.length} 個固定時段`);
    problems.forEach(p => console.log(`    ⚠ ${p}`));
    if (fatal.length > 0) {
      report.push(row({ status: '略過（資料有誤）', note: fatal.join('；') }));
      continue;
    }
    if (teacher && existing.some(e => e.name === st.name && e.assigned_teacher_id === teacher.id)) {
      console.log('    ＝ 已存在同名學員，略過（不重複建立、不重複加堂）');
      report.push(row({ status: '略過（已存在）' }));
      continue;
    }
    if (DRY_RUN || !supabase || !teacher) {
      report.push(row({ status: '預演（未寫入）', note: problems.join('；') }));
      continue;
    }

    try {
      const rules: StudentRuleInput[] = st.rules.map(r => ({
        frequency: r.frequency,
        weekday: r.weekday,
        start_hour: r.hour,
        start_min: r.min,
        lesson_type: r.lessonType,
        // 1v2 一律大教室；未填教室時依預設規則（管理員授課大教室，一般老師 1v1 小教室）
        room: r.lessonType === '1v2' ? 'large' : r.room ?? (teacher.role === 'admin' ? 'large' : 'small'),
        start_date: r.startDate,
      }));
      const created = await callRpc(supabase, 'rpc_create_student', {
        p_name: st.name,
        p_phone: st.phone || null,
        p_notes: st.notes || null,
        p_type: st.type,
        p_schedule_mode: st.scheduleMode,
        p_auto_reschedule: st.autoReschedule,
        p_rules: rules,
        p_initial_credits: st.credits,
        p_teacher_id: teacher.id,
        p_purchase_note: '開帳匯入（期初餘額）',
      });
      console.log(`    ✓ 已建立學員（期初 ${created.credits} 堂）`);

      if (st.scheduleMode === 'fixed' && created.credits > 0) {
        const first = await callRpc(supabase, 'rpc_auto_schedule_student', { p_student_id: created.student_id, p_mode: 'restart', p_force_skip_conflicts: false });
        if (first.status === 'CONFLICTS_FOUND') {
          // 不靜默吞掉：逐筆印出衝堂 / 滿堂日期，並於報表標示；為避免排到數月後，這位學員先不排課，請人工調整時段
          console.log(`    ⚠ 自動排課發現 ${first.conflicts.length} 筆衝堂 / 滿堂（需排 ${first.intended_count} 堂），未寫入任何預約：`);
          first.conflicts.forEach((c: AutoScheduleConflict) =>
            console.log(`        ${c.date} 週${'日一二三四五六'[c.weekday]} ${c.time}  [${c.code}] ${c.message}`));
          report.push(row({
            status: '已匯入（排課衝堂未排）',
            requested: first.intended_count, created: 0, shortfall: first.intended_count,
            note: [...problems, `排課衝堂：${first.conflicts.map((c: AutoScheduleConflict) => `${c.date} ${c.time} ${c.message}`).join('；')}`].join('；'),
          }));
          continue;
        }
        const sch = first;
        console.log(`    ✓ 自動排課：需排 ${sch.requested} 堂，已排入 ${sch.created} 堂${sch.shortfall > 0 ? `，⚠ ${sch.shortfall} 堂未能排入（衝堂 / 超過上限）` : ''}${sch.pending_review > 0 ? `，${sch.pending_review} 堂待審` : ''}`);
        report.push(row({
          status: sch.shortfall > 0 ? '已匯入（有衝堂）' : '已匯入',
          requested: sch.requested, created: sch.created, shortfall: sch.shortfall, pendingReview: sch.pending_review,
          note: [...problems, sch.shortfall > 0 ? `${sch.shortfall} 堂因衝堂或超過預約上限未排入，請人工排課` : ''].filter(Boolean).join('；'),
        }));
      } else {
        report.push(row({ status: '已匯入（未排課）', note: problems.join('；') }));
      }
    } catch (e) {
      console.log(`    ✗ 失敗：${errorMessage(e)}`);
      report.push(row({ status: '失敗', note: errorMessage(e) }));
    }
  }

  // ---- 報告 ----
  const count = (pred: (r: ReportRow) => boolean) => report.filter(pred).length;
  console.log('\n========== 匯入報告 ==========');
  console.log(`學生：${report.length}｜已匯入：${count(r => r.status.startsWith('已匯入'))}｜略過：${count(r => r.status.startsWith('略過'))}｜失敗：${count(r => r.status === '失敗')}${DRY_RUN ? `｜預演：${count(r => r.status.startsWith('預演'))}` : ''}`);
  const conflicts = report.filter(r => typeof r.shortfall === 'number' && r.shortfall > 0);
  if (conflicts.length > 0) {
    console.log('\n衝堂 / 未排入的堂數（請人工處理）：');
    conflicts.forEach(r => console.log(`  - ${r.student}（${r.teacher}）：${r.shortfall} 堂`));
  }
  if (REPORT_PATH) {
    const head = ['工作表', '學員', '老師', '結果', '期初堂數', '固定時段數', '需排堂數', '已排入', '未排入', '待審', '備註'];
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [head, ...report.map(r => [r.sheet, r.student, r.teacher, r.status, r.credits, r.rules, r.requested, r.created, r.shortfall, r.pendingReview, r.note])];
    writeFileSync(resolve(process.cwd(), REPORT_PATH), '﻿' + lines.map(l => l.map(esc).join(',')).join('\n'));
    console.log(`\n報告已寫入 ${REPORT_PATH}`);
  }
  if (DRY_RUN) console.log('\n（預演模式，未寫入任何資料。確認無誤後拿掉 --dry-run 正式匯入。）');
  if (count(r => r.status === '失敗') > 0) process.exitCode = 1;
}

main().catch(e => {
  console.error('匯入失敗：', e instanceof Error ? e.message : e);
  process.exit(1);
});
