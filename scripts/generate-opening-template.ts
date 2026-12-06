/**
 * 產生開帳 Excel 範本：一位老師一個工作表。
 * 執行：npm run template:opening  → templates/opening_balances_template.xlsx
 */
import ExcelJS from 'exceljs';
import path from 'node:path';
import fs from 'node:fs';

const TEACHERS = ['Daisy', 'Abby', 'Tata', 'Tanya'];
const WEEKDAYS = ['週一', '週二', '週三', '週四', '週五', '週六', '週日'];
const TIMES = Array.from({ length: 13 }, (_, i) => `${String(9 + i).padStart(2, '0')}:00`);
const LESSON_TYPES = ['1v1', '1v2'];
const LAST_ROW = 100;
const OPTIONS_SHEET = '_選項清單';

const BASE_HEADERS = ['學生姓名', '聯絡電話', '剩餘堂數', '預設課程類型', '開始排課日期', '備註'];
const SLOT_COLS = ['星期', '時間', '課程類型'];
const HEADERS = [
  ...BASE_HEADERS,
  ...[1, 2, 3].flatMap(n => SLOT_COLS.map(c => `時段${n}_${c}`)),
];
const REQUIRED = new Set(['學生姓名', '剩餘堂數']);

const displayWidth = (s: string) =>
  [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);

async function main() {
  const wb = new ExcelJS.Workbook();

  // ── 填寫說明 ──
  const help = wb.addWorksheet('填寫說明');
  help.columns = [{ width: 100 }];
  [
    '開帳資料填寫說明',
    '',
    '1. 每位老師一個工作表（Daisy / Abby / Tata / Tanya），分頁名稱即該列學生的預設指導老師。',
    '2. 每位學生一列；請勿更動第 1 列表頭，範例列（第 2～3 列）匯入前請刪除或覆蓋。',
    '3. 學生姓名、剩餘堂數為必填（表頭標示 *）；剩餘堂數不分 1v1 / 1v2，統一計入總剩餘堂數。',
    '4. 預設課程類型、星期、時間、課程類型皆為下拉選單，請直接選取。',
    '5. 開始排課日期格式 YYYY-MM-DD（選填）。',
    '6. 每位學生最多 3 組固定週期時段，每組可為不同課程類型；未使用的時段請整組留空。',
    '7. 不需填寫教室，待自動排課時再依排課規則配置教室。',
    '8. 時段需完整填寫星期＋時間＋課程類型。',
  ].forEach((t, i) => {
    const r = help.addRow([t]);
    if (i === 0) r.font = { bold: true, size: 14 };
    r.alignment = { wrapText: true, vertical: 'top' };
  });

  // ── 選項清單（隱藏） ──
  const opt = wb.addWorksheet(OPTIONS_SHEET);
  const lists: [string, string[]][] = [
    ['星期', WEEKDAYS], ['時間', TIMES], ['課程類型', LESSON_TYPES],
  ];
  lists.forEach(([name, items], c) => {
    opt.getCell(1, c + 1).value = name;
    items.forEach((v, r) => (opt.getCell(r + 2, c + 1).value = v));
  });
  const ref = (idx: number) => {
    const L = String.fromCharCode(65 + idx);
    return `${OPTIONS_SHEET}!$${L}$2:$${L}$${lists[idx][1].length + 1}`;
  };
  const [weekdayRef, timeRef, typeRef] = [0, 1, 2].map(ref);

  const listDv = (formula: string): ExcelJS.DataValidation => ({
    type: 'list',
    allowBlank: true,
    formulae: [formula],
    showErrorMessage: true,
    errorStyle: 'stop',
    errorTitle: '輸入錯誤',
    error: '請從下拉選單選擇',
  });

  const dvFor = (h: string): ExcelJS.DataValidation | undefined => {
    if (h === '預設課程類型' || h.endsWith('_課程類型')) return listDv(typeRef);
    if (h.endsWith('_星期')) return listDv(weekdayRef);
    if (h.endsWith('_時間')) return listDv(timeRef);
    if (h === '剩餘堂數')
      return {
        type: 'whole', operator: 'greaterThanOrEqual', allowBlank: true, formulae: [0],
        showErrorMessage: true, errorTitle: '輸入錯誤', error: '請輸入 0 以上整數',
      };
    return undefined;
  };

  const examples: (string | number)[][] = [
    ['王小美', '0912345678', 10, '1v1', '', '', '週二', '10:00', '1v1', '週四', '14:00', '1v2'],
    ['陳大明', '', 8, '1v1', '', '', '週三', '19:00', '1v1'],
  ];

  for (const teacher of TEACHERS) {
    const ws = wb.addWorksheet(teacher, { views: [{ state: 'frozen', ySplit: 1 }] });
    const header = ws.addRow(HEADERS.map(h => (REQUIRED.has(h) ? `${h} *` : h)));
    header.height = 22;
    header.eachCell((cell, i) => {
      const required = REQUIRED.has(HEADERS[i - 1]);
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = {
        type: 'pattern', pattern: 'solid',
        fgColor: { argb: required ? 'FFC0504D' : 'FF4F6D7A' },
      };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });
    examples.forEach(e => ws.addRow(e));

    HEADERS.forEach((h, i) => {
      const col = ws.getColumn(i + 1);
      const widest = Math.max(
        displayWidth(h) + 2,
        ...examples.map(e => displayWidth(String(e[i] ?? ''))),
      );
      col.width = Math.max(10, widest + 4);
      const dv = dvFor(h);
      for (let r = 2; r <= LAST_ROW; r++) {
        const cell = ws.getCell(r, i + 1);
        if (dv) cell.dataValidation = dv;
        if (h === '聯絡電話' || h === '開始排課日期') cell.numFmt = '@';
      }
    });
  }

  opt.state = 'hidden';

  const out = path.resolve(process.cwd(), 'templates/opening_balances_template.xlsx');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await wb.xlsx.writeFile(out);
  console.log(`✓ 已輸出 ${out}`);
}

main().catch(e => { console.error(e); process.exit(1); });
