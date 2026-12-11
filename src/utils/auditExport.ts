// ==========================================
// auditExport.ts — 管理員「完整稽核日誌」匯出（CSV / JSON）
// 內容 = audit_log 全部列（僅管理員可讀的稽核還原紀錄），metadata 內含異動前後完整列，
// 僅憑此檔即可還原老師、優先時段、學員、購課堂數、排課規則、預約與簽到扣堂的完整狀態軌跡。
// ==========================================
import type { AuditLogRow } from '../lib/database.types';
import { downloadCsv, toCsv, type CsvCell } from './csv';

const tpe = (iso: string): string =>
  new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei', hour12: false }).replace(/-/g, '/');

/** 依事件類型歸類（audit_log.category 只有「稽核紀錄 / 購課」兩種，分類意義不大，匯出時改以事件類型對照） */
export const auditCategoryOf = (eventType: string): string => {
  const e = eventType;
  if (e === 'credit_purchase' || e === 'credit_adjustment' || e === 'credit.void') return '購課・堂數';
  if (e === 'booking.sign' || e.startsWith('credit.') || e.startsWith('settlement.')) return '簽到・扣堂';
  if (e.startsWith('review.') || e.startsWith('booking.review_')) return '審核';
  if (e.startsWith('booking.')) return '預約・排課';
  if (e === 'auto_schedule.skipped') return '預約・排課';
  if (e.startsWith('rule.')) return '固定排課規則';
  if (e.startsWith('student.')) return '學員資料';
  if (e.startsWith('priority_slot')) return '優先時段';
  if (e.startsWith('teacher.')) return '老師帳號';
  if (e.startsWith('settings.')) return '工作室設定';
  return '其他';
};

const num = (v: unknown): number | '' => (typeof v === 'number' ? v : '');

export interface AuditExportRecord {
  id: string;
  created_at: string;
  time_taipei: string;
  actor_id: string | null;
  actor: string;
  event_type: string;
  category: string;
  title: string;
  body: string | null;
  booking_id: string | null;
  student_id: string | null;
  metadata: Record<string, unknown>;
}

export function buildAuditRecords(rows: AuditLogRow[], names: Record<string, string>): AuditExportRecord[] {
  return rows.map(n => {
    const meta = (n.metadata ?? {}) as Record<string, unknown>;
    return {
      id: n.id,
      created_at: n.created_at,
      time_taipei: tpe(n.created_at),
      actor_id: n.actor_id,
      actor: (n.actor_id && names[n.actor_id]) || '系統',
      event_type: n.event_type,
      category: auditCategoryOf(n.event_type),
      title: n.title,
      body: n.body,
      booking_id: n.booking_id,
      student_id: n.student_id,
      metadata: meta,
    };
  });
}

export function exportAuditLogs(
  rows: AuditLogRow[],
  names: Record<string, string>,
  format: 'csv' | 'json',
  scope: 'all' | 'month' = 'all',
): number {
  const records = buildAuditRecords(rows, names);
  const stamp = Date.now();
  if (format === 'json') {
    const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), count: records.length, records }, null, 2)],
      { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `InLovePilates_AuditLog_${scope === 'month' ? 'CurrentMonth' : 'All'}_${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } else {
    const header = ['時間(台北)', '時間(UTC)', '操作者', '事件類型', '類別', '標題', '詳細內容',
      '學員ID', '老師ID', '堂數異動', '異動前堂數', '異動後堂數', '金額', '課堂ID', '稽核ID', '結構化資料(JSON)'];
    const body: CsvCell[][] = records.map(r => {
      const m = r.metadata;
      return [
        r.time_taipei, r.created_at, r.actor, r.event_type, r.category, r.title, r.body ?? '',
        r.student_id ?? '', (m.teacher_id as string) ?? '',
        num(m.credits_delta), num(m.credits_before), num(m.credits_after ?? m.remaining_credits), num(m.price),
        r.booking_id ?? '', r.id, JSON.stringify(m),
      ];
    });
    downloadCsv(`InLovePilates_AuditLog_${scope === 'month' ? 'CurrentMonth' : 'All'}_${stamp}.csv`, toCsv([header, ...body]));
  }
  return records.length;
}
