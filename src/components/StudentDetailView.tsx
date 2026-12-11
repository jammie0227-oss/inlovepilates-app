'use client';
import { genId } from '../utils/id';
import React, { useState, useMemo, useEffect } from 'react';
import { DEFAULT_PRICING } from '../lib/supabaseData';
import { Plus, Edit3, Clock, ZoomIn, X, History, CreditCard, Sparkles, FileText, AlertTriangle, Copy, Check, Archive, ArchiveRestore, Trash2 } from 'lucide-react';
import { 
  formatTimeStr, 
  getExactTimestamp, 
  formatDateWithDay, 
  ScheduleEngineResult 
} from '../constants';

import { CanvasPad, CanvasPadModal, SignatureZoomModal } from './SignatureModals';
import BookingRecordCard from './BookingRecordCard';
import OverdueSettlementList from './OverdueSettlementList';
import BookingEditModal from './BookingEditModal';
import ScheduleRulesEditor, { type ScheduleSettings } from './ScheduleRulesEditor';
import { getStudentBookingPreset, formatStudentSchedule, isFlexibleSchedule, REVIEW_TAG, isPendingApproval, calculateStudentStats, isArchivedStudent, archiveConfirmMessage } from '../utils/bookingRules';
import { useBookingEditor } from '../utils/useBookingEditor';
import { systemAlert, systemConfirm } from '../utils/systemAlert';
import { useNow } from '../utils/useToday';

export default function StudentDetailView({ 
  today,student, onBack, bookings, onUpdateStudent, onPurchase, onSign, onUpdateBookingNote, onAutoSchedule, onExecuteReschedule, openGlobalBooking, onClearUpcoming, showToast, currentUserId, teachers, userRole,
  students, priorityGrid, onSettle,
  externalBuyModalOpen, setExternalBuyModalOpen, pricing = DEFAULT_PRICING
}: any) {
  const [expandHistory, setExpandHistory] = useState(false);
  const [expandUpcoming, setExpandUpcoming] = useState(false);
  
  const [signModalId, setSignModalId] = useState<{ id: string; studentName: string } | null>(null);
  
  // 變更 / 取消預約彈窗
  const editor = useBookingEditor(onExecuteReschedule);

  // 購課彈窗狀態與單堂換算
  const [localBuyModalOpen, setLocalBuyModalOpen] = useState(false);
  const isBuyOpen = externalBuyModalOpen || localBuyModalOpen;
  const closeBuyModal = () => {
    setLocalBuyModalOpen(false);
    if (setExternalBuyModalOpen) setExternalBuyModalOpen(false);
  };

  // 續課價格：依課程種類與堂數帶入價目表預設（10 堂以上 / 20 堂以上級距），可改一堂價格或總價
  const defaultBuyType: '1v1' | '1v2' = (student.rules || []).some((r: any) => r.lessonType === '1v2') && !(student.rules || []).some((r: any) => r.lessonType === '1v1') ? '1v2' : '1v1';
  const [buyType, setBuyType] = useState<'1v1' | '1v2'>(defaultBuyType);
  const tierUnit = (type: '1v1' | '1v2', credits: number) => (credits >= 20 ? pricing[type].p20 : credits >= 10 ? pricing[type].p10 : pricing[type].trial);
  const [buyCredits, setBuyCredits] = useState(10);
  const [unitPrice, setUnitPrice] = useState<number>(() => tierUnit(defaultBuyType, 10));
  const [buyPrice, setBuyPrice] = useState<number>(() => tierUnit(defaultBuyType, 10) * 10);
  const [buyTouched, setBuyTouched] = useState(false);
  useEffect(() => {
    if (buyTouched) { setBuyPrice(unitPrice * buyCredits); return; }
    const u = tierUnit(buyType, buyCredits);
    setUnitPrice(u); setBuyPrice(u * buyCredits);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buyCredits, buyType, pricing]);
  // 每次開啟續課視窗都回到預設值
  useEffect(() => {
    if (isBuyOpen) { setBuyTouched(false); setBuyType(defaultBuyType); setBuyCredits(10); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBuyOpen]);
  const onUnitChange = (v: string) => { const u = Math.max(0, parseInt(v, 10) || 0); setBuyTouched(true); setUnitPrice(u); setBuyPrice(u * buyCredits); };
  const onTotalChange = (v: string) => { const t = Math.max(0, parseInt(v, 10) || 0); setBuyTouched(true); setBuyPrice(t); setUnitPrice(buyCredits > 0 ? Math.round(t / buyCredits) : 0); };

  // 合約詳細檢視彈窗
  const [selectedContract, setSelectedContract] = useState<any | null>(null);

  // 規則編輯狀態 (每個時段均可自訂種類 1v1 / 1v2 與教室)
  // 排課規則編輯草稿；非 null 即開啟彈窗
  const [ruleDraft, setRuleDraft] = useState<ScheduleSettings | null>(null);
  
  // 自動排課確認與一鍵複製彈窗
  const [autoScheduleOpen, setAutoScheduleOpen] = useState(false);
  const [scheduleResultModal, setScheduleResultModal] = useState<ScheduleEngineResult | null>(null);
  const [isCopied, setIsCopied] = useState(false);
  
  const [zoomedSignature, setZoomedSignature] = useState<{ url: string, time: string } | null>(null);
  
  const now = useNow();
  // 歷史 / 逾期 / 預排與各項堂數一律由共用計算機推導（口徑同個人課表與老師統計）
  const stats = calculateStudentStats(bookings, student, now);
  const purchases = [...(student.purchases || [])].sort((a: any, b: any) => b.date.localeCompare(a.date));
  const openSignModal = (b: any) => setSignModalId({ id: b.id, studentName: student.name });

  const todayStr = today;
  const isFlexible = isFlexibleSchedule(student);

  const createRule = () => {
    const preset = getStudentBookingPreset(student, student.teacherId);
    return { id: genId('r'), freq: '每週' as const, day: '一' as const, time: '10:00', startDate: todayStr, lessonType: preset.lessonType, roomType: preset.roomType };
  };

  const handleOpenRuleModal = () => {
    setRuleDraft({
      noRegularRule: isFlexible,
      rules: isFlexible ? [] : student.rules.map((r: any) => ({ ...r })),
      autoRescheduleOnCancel: !isFlexible && student.autoRescheduleOnCancel,
    });
  };

  const handleSaveRules = async () => {
    if (!ruleDraft) return;
    const rules = ruleDraft.noRegularRule ? [] : ruleDraft.rules;
    // 兩個課程類別欄位一起更新，新增預約彈窗的預設值才會跟著排課規則
    const lessonType = rules[0]?.lessonType || student.defaultLessonType || '1v1';
    // 與同老師其他學員規則重疊時，父層會跳出確認；使用者取消（或儲存失敗）則保留編輯視窗
    const saved = await onUpdateStudent({
      id: student.id,
      rules,
      defaultLessonType: lessonType,
      lessonType,
      noRegularRule: ruleDraft.noRegularRule,
      autoRescheduleOnCancel: ruleDraft.autoRescheduleOnCancel,
    });
    if (saved === false) return;
    setRuleDraft(null);
    showToast('排課時段規則已更新儲存');
  };

  // 續課簽署確認：簽名上傳私有 Storage、購課與堂數寫入由 RPC 在同一交易完成
  const [purchasing, setPurchasing] = useState(false);
  const handleConfirmPurchase = async (studentSignUrl: string) => {
    if (purchasing) return;
    setPurchasing(true);
    const ok = await onPurchase(student.id, {
      credits: Number(buyCredits),
      price: Number(buyPrice),
      signatureDataUrl: studentSignUrl,
    });
    setPurchasing(false);
    if (ok) closeBuyModal();
  };

  // 兩種排課方式的試算已由伺服器端 rpc_auto_schedule_student 負責，彈窗僅顯示一般提醒
  const schedulePreview = { horizonWarning: userRole !== 'admin' || teachers?.[student.teacherId]?.role !== 'admin', append_remaining: 0, replace_future: 0 };

  // 執行自動排課（'append_remaining' 接續排課 → continue；'replace_future' 全部重新排課 → restart）
  const [scheduling, setScheduling] = useState(false);
  // 'date' 從指定日期（預設帶入規則起始排課日，未改動時沿用各規則自己的起始日）| 'today' 從今天
  const [startChoice, setStartChoice] = useState<'date' | 'today'>('date');
  const [customStart, setCustomStart] = useState('');
  const ruleStartDefault = (() => {
    const ds = (student.rules || []).filter((r: any) => r.freq !== '不固定' && r.startDate).map((r: any) => r.startDate as string).sort();
    return ds.length && ds[0] > today ? ds[0] : today;
  })();
  const pickedStart = customStart || ruleStartDefault;
  const handleRunAutoSchedule = async (mode: 'append_remaining' | 'replace_future') => {
    if (scheduling) return;
    if (student.credits <= 0) return systemAlert('學員剩餘堂數不足，請先購買續課');
    setScheduling(true);
    const result = await onAutoSchedule(
      student.id, mode === 'append_remaining' ? 'continue' : 'restart',
      startChoice === 'today',
      // 日期未改動 → null（依各規則的起始排課日）；改過 → 以所選日期統一起排
      startChoice === 'date' && pickedStart !== ruleStartDefault ? pickedStart : null);
    setScheduling(false);
    if (!result) return;
    if (result.success) {
      setAutoScheduleOpen(false);
      setScheduleResultModal(result);
    } else {
      systemAlert(result.message || '沒有任何可排入的時段，原有預排維持不變。');
    }
  };

  const handleCopyScheduleText = (text: string) => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text);
      setIsCopied(true);
      setTimeout(() => setIsCopied(false), 2500);
      showToast('課表已複製至剪貼簿！');
    } else {
      showToast('剪貼簿權限受限，請手動複製文字');
    }
  };

  // 封存 / 解除封存：負責老師本人或管理員可操作
  const isArchived = isArchivedStudent(student);
  const canArchive = userRole === 'admin' || student.teacherId === currentUserId;

  const canClearUpcoming = userRole === 'admin' || student.teacherId === currentUserId;

  const handleClearUpcoming = async () => {
    const ok = await systemConfirm(
      `確定要清空學員「${student.name}」所有尚未開課的 ${stats.upcomingCount} 堂預排嗎？\n` +
      '清空後這些課堂會標記為已取消（不扣學員堂數），且不會自動順延補排。\n開課前 24 小時內的課堂會標註超時取消。',
      '清空預排'
    );
    if (ok) onClearUpcoming(student.id);
  };

  const handleArchive = async () => {
    const ok = await systemConfirm(archiveConfirmMessage(student.name, stats.upcomingCount));
    if (!ok) return;
    onUpdateStudent({ id: student.id, status: 'archived' });
    showToast(`學員 [${student.name}] 已移至封存`);
  };

  const handleRestore = () => {
    onUpdateStudent({ id: student.id, status: 'active' });
    showToast(`學員 [${student.name}] 已恢復上課`);
  };

  return (
    <div className="space-y-3.5 animate-in fade-in slide-in-from-right-4 duration-200 pb-20">
      
      {isArchived && (
        <div className="bg-slate-100 border border-slate-300 p-3 rounded-2xl text-xs text-slate-600 flex items-center justify-between gap-2 shadow-2xs">
          <span className="font-bold flex items-center gap-1.5">
            <Archive className="w-4 h-4 shrink-0" /> 此學員已封存，無法新增預約或自動排課
          </span>
          {canArchive && (
            <button onClick={handleRestore} className="shrink-0 whitespace-nowrap bg-emerald-100 text-emerald-700 px-2.5 py-1.5 rounded-xl text-[11px] font-bold hover:bg-emerald-200 transition shadow-2xs flex items-center gap-1">
              <ArchiveRestore className="w-3.5 h-3.5" /> 解除封存（恢復上課）
            </button>
          )}
        </div>
      )}

      {/* 頂部排課規則與筆記卡片 */}
      <div className="bg-white p-3.5 rounded-3xl border border-slate-200 shadow-2xs space-y-2.5">
        <div className="flex justify-between items-start gap-2 font-bold text-slate-600 text-xs">
          <div className="min-w-0 space-y-1">
            <span className="inline-block font-mono text-[11px] bg-slate-50 border border-slate-200 px-2.5 py-1 rounded-xl shadow-2xs">
              {formatStudentSchedule(student)}
            </span>
            <span className="block text-[10px] text-slate-400">
              取消自動順延補排：{!isFlexible && student.autoRescheduleOnCancel ? '開啟' : '關閉'}
            </span>
          </div>
          <div className="flex items-center justify-end gap-1.5 flex-wrap">
            <button 
              onClick={handleOpenRuleModal} 
              className="p-1 hover:bg-rose-50 rounded-lg text-rose-500 transition shadow-2xs border border-slate-100"
              title="編輯排課規則"
            >
              <Edit3 className="w-3.5 h-3.5"/>
            </button>
            {!isArchived && !isFlexible && (
              <button 
                onClick={() => setAutoScheduleOpen(true)} 
                className="bg-indigo-50 text-indigo-700 px-2.5 py-1 rounded-xl font-bold flex items-center gap-1 border border-indigo-100 hover:bg-indigo-100 transition shadow-2xs"
              >
                <Sparkles className="w-3 h-3"/> 自動排課
              </button>
            )}
            {canClearUpcoming && (
              <button
                onClick={handleClearUpcoming}
                disabled={stats.upcomingCount === 0}
                className="bg-white text-rose-600 px-2.5 py-1 rounded-xl font-bold flex items-center gap-1 border border-rose-200 hover:bg-rose-50 transition shadow-2xs disabled:text-slate-300 disabled:border-slate-200 disabled:cursor-not-allowed disabled:hover:bg-white"
              >
                <Trash2 className="w-3 h-3"/> 清空預排
              </button>
            )}
          </div>
        </div>
        
        {/* 筆記備註框 */}
        <div className="relative pt-0.5">
          <input
            type="text"
            defaultValue={student.note || ''}
            placeholder="輸入學員身體狀況備註 (點擊外側自動儲存)..."
            onBlur={e => onUpdateStudent({ id: student.id, note: e.target.value })}
            className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-8 pr-3 py-2 text-xs text-slate-700 outline-none focus:ring-1 focus:ring-rose-400 transition shadow-2xs font-medium"
          />
          <Edit3 className="w-3.5 h-3.5 absolute left-3 top-3 text-slate-400 pointer-events-none" />
        </div>
      </div>

      {/* 堂數衝突透支警示 */}
      {stats.overdrawnCount > 0 && (
        <div className="bg-rose-50 border border-rose-200 p-3 rounded-2xl text-xs text-rose-800 flex items-center gap-2 shadow-2xs animate-in fade-in">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 animate-bounce" />
          <span className="font-bold">
            堂數衝突提醒：目前已佔用 {stats.occupiedCount} 堂，剩餘 {stats.remainingCredits} 堂（透支 {stats.overdrawnCount} 堂），{isFlexible ? '請調整預排' : '請點擊「自動排課」重排'}以符合剩餘額度！
          </span>
        </div>
      )}

      {/* 預排課程 (卡片右上角新增「+」臨時排課按鈕) */}
      <div className="bg-white p-4 rounded-3xl border border-slate-200 shadow-2xs space-y-3 text-xs">
        <div className="flex justify-between items-center border-b border-slate-100 pb-2">
          <h3 className="font-black text-slate-800 flex items-center gap-1.5 text-sm">
            <Clock className="w-4 h-4 text-sky-600" /> 預排課程
          </h3>
          {!isArchived && (
            <button 
              onClick={() => openGlobalBooking({ studentId: student.id, fromStudentDetail: true })}
              className="w-7 h-7 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-xl text-rose-600 flex items-center justify-center font-bold transition shadow-2xs active:scale-95"
              title="臨時預約排課"
            >
              <Plus className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="space-y-2">
          {stats.upcomingCount === 0 && <p className="text-slate-300 text-center py-2 font-sans font-bold">無預排課程</p>}
          {stats.upcoming.map((b, idx) => (
            <BookingRecordCard
              key={b.id}
              booking={b}
              now={now}
              className={idx > 0 && !expandUpcoming ? 'hidden' : ''}
              onUpdateNote={onUpdateBookingNote}
              onSign={openSignModal}
              onEdit={editor.openEdit}
            />
          ))}
          {stats.upcomingCount > 1 && (
            <button onClick={() => setExpandUpcoming(!expandUpcoming)} className="w-full text-center py-1.5 text-slate-400 font-bold text-[11px] hover:text-slate-600 transition bg-white border border-slate-100 rounded-xl shadow-2xs mt-1">
              {expandUpcoming ? '收合預排 ▲' : `展開其餘預排 (${stats.upcomingCount - 1} 堂) ▼`}
            </button>
          )}
        </div>
      </div>
      {/* 該學員專屬的逾期待處理課堂 */}
      <OverdueSettlementList
        key={student.id}
        bookings={stats.overdue}
        now={now}
        userRole={userRole}
        currentUserId={currentUserId}
        hideStudentName={true}
        emphasize
        onSettle={onSettle}
        onSign={openSignModal}
        onEdit={editor.openEdit}
        onUpdateNote={onUpdateBookingNote}
      />
      {/* 購課合約紀錄 */}
      <div className="bg-white p-4 rounded-3xl border border-slate-200 shadow-2xs space-y-4 text-xs">
        <h3 className="font-black text-slate-800 flex items-center gap-1.5"><CreditCard className="w-4 h-4 text-rose-500" /> 購課合約紀錄</h3>
        <div className="space-y-2 divide-y border-t border-slate-100 pt-2">
          {purchases.length === 0 && <p className="text-slate-300 text-center py-2 font-sans font-bold">尚無購課紀錄</p>}
          {purchases.map((p: any) => (
            <div key={p.id} className="pt-2 flex justify-between items-center font-mono">
              <div className="flex flex-col">
                <span className="font-bold text-slate-800">{formatDateWithDay(p.date)} 購買 {p.credits} 堂</span>
                <span className="text-[10px] text-slate-400">NT$ {p.price?.toLocaleString()}</span>
              </div>
              <button
                onClick={() => setSelectedContract(p)}
                className="flex items-center gap-1 text-[10px] text-rose-600 bg-rose-50 border border-rose-200 px-2.5 py-1 rounded-lg font-bold hover:bg-rose-100 transition shadow-2xs"
              >
                <ZoomIn className="w-3.5 h-3.5" /> 檢視合約
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* 歷史上課紀錄 */}
      <div className="bg-white p-4 rounded-3xl border border-slate-200 shadow-2xs space-y-3 text-xs">
        <h3 className="font-black text-slate-800 flex items-center gap-1.5"><History className="w-4 h-4 text-slate-600" /> 歷史上課紀錄</h3>
        <div className="space-y-2">
          {stats.history.length === 0 && <p className="text-slate-300 text-center py-2 font-sans font-bold">無歷史紀錄</p>}
          {stats.history.slice(0, expandHistory ? stats.history.length : 5).map(b => (
            <BookingRecordCard
              key={b.id}
              booking={b}
              now={now}
              formerTeacherName={b.teacherId && b.teacherId !== student.teacherId ? (teachers?.[b.teacherId]?.name || '').replace(/ 老師|老師/g, '').trim() || undefined : undefined}
              onUpdateNote={onUpdateBookingNote}
              onZoomSignature={setZoomedSignature}
            />
          ))}
          {stats.history.length > 5 && (
            <button onClick={() => setExpandHistory(!expandHistory)} className="w-full text-center py-2 text-slate-400 font-bold text-[11px] hover:text-slate-600 transition bg-white border border-slate-100 rounded-xl shadow-2xs mt-2">
              {expandHistory ? '收合紀錄 ▲' : `展開更多歷史紀錄 ▼`}
            </button>
          )}
        </div>
      </div>

      {/* 封存學員 */}
      {canArchive && !isArchived && (
        <button onClick={handleArchive} className="w-full py-2.5 rounded-2xl text-xs font-bold bg-white border border-slate-200 text-slate-500 hover:bg-slate-100 transition shadow-2xs flex items-center justify-center gap-1.5">
          <Archive className="w-4 h-4" /> 封存學員
        </button>
      )}

      {/* 變更 / 取消預約 Modal (共用元件) */}
      <BookingEditModal
        {...editor.modalProps}
        userRole={userRole}
        today={today}
        bookings={bookings}
        studentName={student.name}
        priorityGrid={priorityGrid}
        teachers={teachers}
        students={students}
        currentUserId={currentUserId}
      />

      {/* 購課簽約彈窗 (含自動計算單堂價格) */}
      {isBuyOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-3xl p-5 shadow-2xl space-y-4 border border-slate-100 text-xs animate-in zoom-in-95">
            <div className="flex justify-between items-center border-b border-slate-100 pb-2">
              <h3 className="text-sm font-black text-slate-800 flex items-center gap-1.5">
                <CreditCard className="w-4 h-4 text-rose-500" /> 學員購課簽署 ({student.name})
              </h3>
              <button onClick={closeBuyModal} className="p-1 hover:bg-slate-100 rounded-lg transition text-slate-400"><X className="w-4 h-4"/></button>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-bold text-slate-600 block mb-1">購買堂數</label>
                  <input
                    type="number"
                    value={buyCredits}
                    onChange={e => setBuyCredits(Math.max(1, parseInt(e.target.value, 10) || 1))}
                    className="w-full border border-slate-200 rounded-xl p-2 bg-slate-50 font-bold outline-none font-mono"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-600 block mb-1">價目類型</label>
                  <select
                    value={buyType}
                    onChange={ev => setBuyType(ev.target.value as '1v1' | '1v2')}
                    className="w-full border border-slate-200 rounded-xl p-2 bg-slate-50 font-bold outline-none"
                  >
                    <option value="1v1">1v1 單人</option>
                    <option value="1v2">1v2 雙人</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-bold text-slate-600 block mb-1">一堂價格 (NT$)</label>
                  <input type="number" min={0} value={unitPrice} onChange={ev => onUnitChange(ev.target.value)}
                    className="w-full border border-slate-200 rounded-xl p-2 bg-slate-50 font-bold outline-none font-mono" />
                </div>
                <div>
                  <label className="font-bold text-slate-600 block mb-1">總價 (NT$)</label>
                  <input type="number" min={0} value={buyPrice} onChange={ev => onTotalChange(ev.target.value)}
                    className="w-full border border-slate-200 rounded-xl p-2 bg-slate-50 font-bold outline-none font-mono" />
                </div>
              </div>

              <div className="p-2.5 bg-rose-50/70 border border-rose-200 rounded-xl space-y-1 font-bold text-[11px] text-rose-800">
                <span className="font-black block">參考價格（每堂）</span>
                {(['1v1', '1v2'] as const).map(k => (
                  <div key={k} className="flex justify-between">
                    <span>{k}</span>
                    <span className="font-mono">10 堂 ${pricing[k].p10.toLocaleString()}　20 堂 ${pricing[k].p20.toLocaleString()}</span>
                  </div>
                ))}
              </div>

              <div>
                <label className="font-bold text-slate-600 block mb-1">學員手寫簽署確認</label>
                <CanvasPad
                  onCancel={closeBuyModal}
                  onConfirm={(signUrl) => handleConfirmPurchase(signUrl)}
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 詳細合約紀錄檢視 Modal */}
      {selectedContract && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4" onClick={() => setSelectedContract(null)}>
          <div className="bg-white w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-3xl p-5 shadow-2xl space-y-4 border border-slate-100 text-xs animate-in zoom-in-95" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-center border-b border-slate-100 pb-2">
              <h3 className="text-sm font-black text-slate-800 flex items-center gap-1.5">
                <FileText className="w-4 h-4 text-rose-500" /> 購課合約存根
              </h3>
              <button onClick={() => setSelectedContract(null)} className="p-1 hover:bg-slate-100 rounded-lg transition text-slate-400"><X className="w-4 h-4"/></button>
            </div>

            <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3.5 space-y-2 font-mono text-slate-700">
              <div className="flex justify-between border-b border-slate-200/60 pb-1.5">
                <span className="text-slate-400 font-sans">承辦老師：</span>
                <span className="font-black text-slate-800 font-sans">{selectedContract.teacherName || teachers[currentUserId]?.name || 'Daisy'}</span>
              </div>
              <div className="flex justify-between border-b border-slate-200/60 pb-1.5">
                <span className="text-slate-400 font-sans">簽約學員：</span>
                <span className="font-black text-slate-800 font-sans">{selectedContract.studentName || student.name}</span>
              </div>
              <div className="flex justify-between border-b border-slate-200/60 pb-1.5">
                <span className="text-slate-400 font-sans">簽署時間：</span>
                <span className="font-bold text-slate-800">{selectedContract.signedAt || selectedContract.date.replace(/-/g, '/')}</span>
              </div>
              <div className="flex justify-between border-b border-slate-200/60 pb-1.5">
                <span className="text-slate-400 font-sans">購買方案：</span>
                <span className="font-black text-rose-600">{selectedContract.credits} 堂課</span>
              </div>
              <div className="flex justify-between border-b border-slate-200/60 pb-1.5">
                <span className="text-slate-400 font-sans">合約總價：</span>
                <span className="font-black text-slate-900">NT$ {selectedContract.price?.toLocaleString()}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">單堂均價：</span>
                <span className="font-black text-slate-900">NT$ {Math.round(selectedContract.price / selectedContract.credits)?.toLocaleString()} / 堂</span>
              </div>
            </div>

            <div>
              <span className="font-bold text-slate-600 block mb-1.5">學員簽署存根：</span>
              <div className="p-2 bg-slate-50 rounded-2xl border border-slate-200 flex items-center justify-center">
                {selectedContract.studentSign ? (
                  <img src={selectedContract.studentSign} alt="學員簽名" className="w-full h-24 object-contain bg-white rounded-xl shadow-2xs" />
                ) : (
                  <span className="text-slate-400 py-6">無手寫影像檔</span>
                )}
              </div>
            </div>

            <button
              onClick={() => setSelectedContract(null)}
              className="w-full bg-slate-800 hover:bg-slate-700 transition text-white py-2.5 rounded-xl font-bold shadow-xs"
            >
              關閉合約
            </button>
          </div>
        </div>
      )}

      {/* 排課時段規則設定 Modal */}
      {ruleDraft && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white w-full max-w-sm rounded-3xl p-5 shadow-2xl space-y-4 border border-slate-100 text-xs animate-in zoom-in-95 max-h-[90vh] flex flex-col">
            <div className="flex justify-between items-center border-b pb-2 shrink-0">
              <h3 className="text-sm font-black text-slate-800">排課時段規則</h3>
              <button onClick={() => setRuleDraft(null)} className="p-1 hover:bg-slate-100 rounded-lg transition"><X className="w-4 h-4 text-slate-400" /></button>
            </div>
            
            <div className="flex-1 overflow-y-auto pr-1">
              <ScheduleRulesEditor value={ruleDraft} onChange={setRuleDraft} today={todayStr} teacherId={student.teacherId} createRule={createRule} priorityGrid={priorityGrid} teachers={teachers} userRole={userRole} />
            </div>
            
            <div className="pt-2 flex gap-2 shrink-0 border-t border-slate-100">
              <button onClick={() => setRuleDraft(null)} className="flex-1 bg-slate-100 hover:bg-slate-200 transition py-2.5 rounded-xl font-bold text-slate-600">取消</button>
              <button onClick={handleSaveRules} className="flex-1 bg-rose-500 hover:bg-rose-600 transition text-white py-2.5 rounded-xl font-bold shadow-xs">儲存設定</button>
            </div>
          </div>
        </div>
      )}

      {/* 自動排課確認 Modal（統一狀況 A 與狀況 B 之二選一介面） */}
      {autoScheduleOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-3xl p-5 shadow-2xl space-y-3.5 border border-slate-100 animate-in zoom-in-95 text-xs">
            <div className="flex justify-between items-center border-b pb-2">
              <h3 className="text-sm font-black text-slate-800 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-indigo-600" /> 自動排課
              </h3>
              <button onClick={() => setAutoScheduleOpen(false)} className="p-1 hover:bg-slate-100 rounded-lg transition text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5">
              {/* 預設時段摘要 */}
              {(student.rules || []).some((r: any) => r.freq !== '不固定') && (
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl space-y-1 text-[11px] font-bold">
                  <div className="text-slate-500">預設排課時段：</div>
                  {(student.rules || []).filter((r: any) => r.freq !== '不固定').map((r: any) => (
                    <div key={r.id} className="text-slate-700">
                      {r.freq === '隔週' || r.freq === 'EOW' ? '隔週' : '每週'} {r.lessonType || '1v1'} {r.roomType === 'large' ? '大教室' : '小教室'} 週{r.day} {r.time}
                    </div>
                  ))}
                </div>
              )}

              {/* 堂數明細 */}
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-2xl space-y-1.5 font-mono">
                <div className="flex justify-between text-slate-700">
                  <span>學生剩餘：</span>
                  <span className="font-black text-rose-600 text-sm">{stats.remainingCredits} 堂</span>
                </div>
                <div className="flex justify-between gap-2 text-slate-500 text-[11px]">
                  <span>1. 歷史簽到：<span className="block text-[10px] text-slate-400 font-sans">僅顯示紀錄參考，不重複扣除</span></span>
                  <span className="font-bold text-slate-700 shrink-0">{stats.deductedCount} 堂</span>
                </div>
                <div className="flex justify-between text-slate-500 text-[11px]">
                  <span>2. 逾期紀錄：</span>
                  <span className="font-bold text-slate-700">{stats.overdueCount} 堂</span>
                </div>
                <div className="flex justify-between text-slate-500 text-[11px]">
                  <span>3. 待審核預約：</span>
                  <span className="font-bold text-amber-600">{stats.pendingCount} 堂</span>
                </div>
                <div className="flex justify-between text-slate-500 text-[11px]">
                  <span>4. 已經預排：</span>
                  <span className="font-bold text-indigo-600">{stats.confirmedFutureCount} 堂</span>
                </div>
                <div className="flex justify-between text-slate-700 text-[11px] border-t border-slate-200 pt-1.5">
                  <span>5. 剩餘可排：</span>
                  <span className="font-black text-emerald-600">{stats.availableToSchedule} 堂</span>
                </div>
              </div>

              {/* 既有有效預約明細列表（若有預排課堂） */}
              {stats.upcomingCount > 0 && (
                <div>
                  <label className="font-bold text-slate-600 block mb-1 text-[11px]">已排定的未來課堂清單：</label>
                  <div className="max-h-28 overflow-y-auto bg-slate-50 border border-slate-200 rounded-xl p-2 space-y-1">
                    {stats.upcoming.map(b => (
                      <div key={b.id} className="flex items-center justify-between text-[11px] font-mono">
                        <span className="flex items-center gap-1 text-slate-700">
                          <span className={`w-1.5 h-1.5 rounded-full ${b.roomType === 'large' ? 'bg-purple-500' : 'bg-emerald-500'}`} />
                          {formatDateWithDay(b.date)} {formatTimeStr(b.startHour, b.startMin)}
                        </span>
                        <span className="text-slate-400 font-sans font-bold">
                          {isPendingApproval(b) && <span className="text-amber-600 mr-1">{REVIEW_TAG}</span>}
                          ({b.lessonType})
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {schedulePreview.horizonWarning && (
                <div className="p-2.5 bg-amber-50 border border-amber-300 rounded-xl text-amber-900 font-bold text-[11px] leading-relaxed">
                  ⚠️ 場租老師最多只能預約未來 3 個月內的教室，超出日期的剩餘堂數將暫不排入（待日後日期開放再補排）。
                </div>
              )}

              {/* 起算日選擇：依規則起始排課日 / 從今天開始 */}
              <div className="space-y-1">
                <label className="font-bold text-slate-600 block text-[11px]">開始排課日：</label>
                <label className={`flex items-start gap-2 p-2 rounded-xl border cursor-pointer ${startChoice === 'date' ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200 bg-white'}`}>
                  <input type="radio" name="auto-schedule-from" checked={startChoice === 'date'} onChange={() => setStartChoice('date')} className="mt-0.5" />
                  <span className="flex flex-col flex-1">
                    <span className="font-black text-slate-700 text-[11px]">從指定日期開始</span>
                    <span className="text-[10px] text-slate-400">預設為排課規則的起始排課日，可自行修改</span>
                    <input type="date" value={pickedStart} min={today}
                      onChange={e => { setCustomStart(e.target.value); setStartChoice('date'); }}
                      className="mt-1.5 w-full border border-slate-200 rounded-lg px-2 py-1 font-mono text-[11px] bg-white" />
                  </span>
                </label>
                <label className={`flex items-start gap-2 p-2 rounded-xl border cursor-pointer ${startChoice === 'today' ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200 bg-white'}`}>
                  <input type="radio" name="auto-schedule-from" checked={startChoice === 'today'} onChange={() => setStartChoice('today')} className="mt-0.5" />
                  <span className="flex flex-col">
                    <span className="font-black text-slate-700 text-[11px]">從今天開始往後排</span>
                    <span className="text-[10px] text-slate-400">忽略規則的起始排課日，從現在起的下一個時段開始</span>
                  </span>
                </label>
              </div>

              <p className="text-slate-500 leading-relaxed text-[11px]">
                請選擇排課方式：
              </p>
            </div>

            {/* 統一二選一按鈕 */}
            <div className="pt-1 flex flex-col gap-2">
              <button
                type="button"
                onClick={() => handleRunAutoSchedule('append_remaining')}
                className="w-full bg-indigo-600 hover:bg-indigo-700 text-white py-2.5 rounded-xl font-bold transition shadow-xs text-left px-3.5 flex flex-col"
              >
                <span className="text-xs font-black">1. 接續順延排課 {stats.availableToSchedule} 堂</span>
                <span className="text-[10px] text-indigo-100 font-normal">
                  保留原本的 {stats.pendingCount + stats.confirmedFutureCount} 堂課，把剩下的 {stats.availableToSchedule} 堂往後接續排完
                </span>
                {schedulePreview.append_remaining > 0 && (
                  <span className="mt-1 text-[10px] font-black bg-amber-100 text-amber-900 rounded-lg px-2 py-1">
                    ⚠️ 其中 {schedulePreview.append_remaining} 堂為其他老師優先時段（14 天前預約），排入後需經管理員審核
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => handleRunAutoSchedule('replace_future')}
                className="w-full bg-slate-800 hover:bg-slate-700 text-white py-2.5 rounded-xl font-bold transition shadow-xs text-left px-3.5 flex flex-col"
              >
                <span className="text-xs font-black">2. 全部重新排課 {stats.replaceTotal} 堂</span>
                <span className="text-[10px] text-slate-300 font-normal">
                  清空還沒上的課（待審核課堂保留），從今天開始重新排滿 {stats.replaceTotal} 堂
                </span>
                {schedulePreview.replace_future > 0 && (
                  <span className="mt-1 text-[10px] font-black bg-amber-100 text-amber-900 rounded-lg px-2 py-1">
                    ⚠️ 其中 {schedulePreview.replace_future} 堂為其他老師優先時段（14 天前預約），排入後需經管理員審核
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setAutoScheduleOpen(false)}
                className="w-full bg-slate-100 hover:bg-slate-200 text-slate-600 py-2 rounded-xl font-bold transition text-center text-xs mt-0.5"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 排課結果確認與一鍵複製 Modal */}
      {scheduleResultModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-3xl p-5 shadow-2xl space-y-3.5 border border-slate-100 text-xs animate-in zoom-in-95">
            <div className="flex justify-between items-center border-b border-slate-100 pb-2">
              <h3 className="text-sm font-black text-slate-800 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-indigo-600" /> 排課完成確認
              </h3>
              <button onClick={() => setScheduleResultModal(null)} className="p-1 hover:bg-slate-100 rounded-lg transition text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-2.5 bg-indigo-50 border border-indigo-100 rounded-xl text-indigo-900 font-bold leading-tight">
              {scheduleResultModal.message}
            </div>

            {(scheduleResultModal.nonPriorityCount ?? 0) > 0 && (
              <div className="p-2.5 bg-amber-50 border border-amber-300 rounded-xl text-amber-800 font-bold leading-snug">
                ⏳ 其中 {scheduleResultModal.nonPriorityCount} 堂為{REVIEW_TAG}，需經管理員核准，核准前標示為待審核。
              </div>
            )}

            {(scheduleResultModal.remainingUnscheduled ?? 0) > 0 && (
              <div className="p-2.5 bg-amber-50 border border-amber-300 rounded-xl text-amber-800 font-bold leading-snug">
                ⚠️ 剩餘 {scheduleResultModal.remainingUnscheduled} 堂因為{scheduleResultModal.hitHorizonLimit ? '超過 3 個月可排課日期' : '時段衝突'}，故沒有排入。
              </div>
            )}

            {(scheduleResultModal.skippedReasons?.length ?? 0) > 0 && (
              <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-xl text-amber-900 leading-snug space-y-1">
                <div className="font-black">未排入的時段明細：</div>
                <ul className="max-h-28 overflow-y-auto space-y-0.5 list-disc pl-4 text-[11px] font-medium">
                  {scheduleResultModal.skippedReasons.map((r, i) => <li key={i}>{r}</li>)}
                </ul>
              </div>
            )}

            {(scheduleResultModal.autoSwaps?.length ?? 0) > 0 && (
              <div className="p-2.5 bg-sky-50 border border-sky-200 rounded-xl text-sky-900 font-bold leading-snug">
                ℹ️ 教室調度：原大教室 {scheduleResultModal.autoSwaps!.length} 堂 1v1 已自動移至小教室，並通知原任課老師
              </div>
            )}

            {(scheduleResultModal.suggestedRoomSwaps?.length ?? 0) > 0 && (
              <div className="p-2.5 bg-sky-50 border border-sky-200 rounded-xl text-sky-900 leading-snug space-y-1">
                <div className="font-black">🔄 因衝堂已自動改排至其他教室：</div>
                <ul className="max-h-24 overflow-y-auto space-y-0.5 list-disc pl-4 text-[11px] font-medium">
                  {scheduleResultModal.suggestedRoomSwaps!.map((w, i) => (
                    <li key={i}>{w.date} {w.time}：{w.reason || `已改排至${w.targetRoom === 'large' ? '大教室' : '小教室'}`}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* 課表文字預覽區 */}
            <div className="max-h-52 overflow-y-auto p-2.5 bg-slate-50 border border-slate-200 rounded-xl font-mono text-[11px] whitespace-pre-wrap select-all text-slate-700">
              {scheduleResultModal.copyText}
            </div>

            <div className="pt-1 flex flex-col gap-2">
              <button
                onClick={() => handleCopyScheduleText(scheduleResultModal.copyText)}
                className="w-full bg-indigo-600 hover:bg-indigo-700 text-white py-2.5 rounded-xl font-black transition shadow-xs flex items-center justify-center gap-1.5"
              >
                {isCopied ? <Check className="w-4 h-4 text-emerald-300" /> : <Copy className="w-4 h-4" />}
                {isCopied ? '已複製課表！' : '一鍵複製課表'}
              </button>
              <button
                onClick={() => setScheduleResultModal(null)}
                className="w-full bg-slate-100 hover:bg-slate-200 text-slate-600 py-2 rounded-xl font-bold transition text-[11px]"
              >
                關閉
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 手動確認手寫簽名 Modal（外層彈窗由 CanvasPadModal 自行提供） */}
      {signModalId && (
        <CanvasPadModal
          signModalTarget={signModalId}
          bookings={bookings}
          onClose={() => setSignModalId(null)}
          onSign={onSign}
          getExactTimestamp={getExactTimestamp}
        />
      )}
      {/* 放大檢視簽名憑證 Modal */}
      <SignatureZoomModal
        zoomedSignature={zoomedSignature}
        onClose={() => setZoomedSignature(null)}
      />
    </div>
  );
}