// ==========================================
// auditExport.ts — 管理員「完整稽核日誌」匯出（CSV / JSON）
// 內容 = notifications 全部列（含僅管理員可見的稽核還原紀錄），metadata 內含異動前後完整列，
// 僅憑此檔即可還原老師、優先時段、學員、購課堂數、排課規則、預約與簽到扣堂的完整狀態軌跡。
// ==========================================
import type { NotificationRow } from '../lib/database.types';
import { downloadCsv, toCsv, type CsvCell } from './csv';

const tpe = (iso: string): string =>
  new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei', hour12: false }).replace(/-/g, '/');

const num = (v: unknown): number | '' => (typeof v === 'number' ? v : '');

export interface AuditExportRecord {
  id: string;
  created_at: string;
  time_taipei: string;
  actor_id: string | null;
  actor: string;
  event_type: string;
  category: string;
  severity: string;
  recipient_id: string | null;
  recipient: string;
  title: string;
  body: string | null;
  booking_id: string | null;
  revoked_at: string | null;
  metadata: Record<string, unknown>;
}

export function buildAuditRecords(rows: NotificationRow[], names: Record<string, string>): AuditExportRecord[] {
  return rows.map(n => {
    const meta = (n.metadata ?? {}) as Record<string, unknown>;
    return {
      id: n.id,
      created_at: n.created_at,
      time_taipei: tpe(n.created_at),
      actor_id: n.actor_id,
      actor: (n.actor_id && names[n.actor_id]) || '系統',
      event_type: (meta.event_type as string | undefined) ?? `legacy:${n.category}`,
      category: n.category,
      severity: n.severity,
      recipient_id: n.recipient_id,
      recipient: n.recipient_id ? names[n.recipient_id] || '' : '全館廣播',
      title: n.title,
      body: n.body,
      booking_id: n.booking_id,
      revoked_at: n.revoked_at,
      metadata: meta,
    };
  });
}

export function exportAuditLogs(
  rows: NotificationRow[],
  names: Record<string, string>,
  format: 'csv' | 'json',
): number {
  const records = buildAuditRecords(rows, names);
  const stamp = Date.now();
  if (format === 'json') {
    const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), count: records.length, records }, null, 2)],
      { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `InLovePilates_FullAuditLogs_${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } else {
    const header = ['時間(台北)', '時間(UTC)', '操作者', '事件類型', '類別', '分級', '收件老師', '標題', '詳細內容',
      '學員ID', '老師ID', '堂數異動', '異動前堂數', '異動後堂數', '金額', '課堂ID', '通知ID', '已撤銷時間', '結構化資料(JSON)'];
    const body: CsvCell[][] = records.map(r => {
      const m = r.metadata;
      return [
        r.time_taipei, r.created_at, r.actor, r.event_type, r.category, r.severity, r.recipient, r.title, r.body ?? '',
        (m.student_id as string) ?? '', (m.teacher_id as string) ?? '',
        num(m.credits_delta), num(m.credits_before), num(m.credits_after ?? m.remaining_credits), num(m.price),
        r.booking_id ?? '', r.id, r.revoked_at ?? '', JSON.stringify(m),
      ];
    });
    downloadCsv(`InLovePilates_FullAuditLogs_${stamp}.csv`, toCsv([header, ...body]));
  }
  return records.length;
}
