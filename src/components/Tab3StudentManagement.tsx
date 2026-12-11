'use client';
import { genId } from '../utils/id';
import React, { useState, useMemo, useEffect } from 'react';
import { DEFAULT_PRICING } from '../lib/supabaseData';
import { Plus, X, Sparkles, UserPlus, Copy, Check, ChevronDown, ChevronUp, Users, Archive } from 'lucide-react';
import { 
  formatDateWithDay, 
  formatTimeStr, 
  ScheduleEngineResult 
} from '../constants';

import { formatStudentSchedule, isArchivedStudent, archiveConfirmMessage, DAY_HOURS, BUSINESS_MINUTES, REVIEW_TAG, calculateStudentStats, getDefaultRoomForSchedule } from '../utils/bookingRules';
import BookingCheckCard from './BookingCheckCard';
import ScheduleRulesEditor, { type ScheduleSettings } from './ScheduleRulesEditor';
import { useNow } from '../utils/useToday';
import PrivacyLockToggle from './PrivacyLockToggle';
import { systemAlert, systemConfirm } from '../utils/systemAlert';

// 維持原有引用相容：StudentDetailView 已拆分至獨立檔案
export { default as StudentDetailView } from './StudentDetailView';

// 封存切換開關：開啟＝已封存
function ArchiveToggle({ archived, name, onToggle }: { archived: boolean; name: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={archived}
      aria-label={`封存學員 ${name}`}
      title={archived ? '解除封存（恢復上課）' : '封存學員'}
      onClick={e => { e.stopPropagation(); onToggle(); }}
      className="shrink-0 p-1.5 -m-1.5 inline-flex items-center"
    >
      <span className={`relative inline-block w-8 h-[18px] rounded-full transition-colors ${archived ? 'bg-slate-500' : 'bg-slate-200'}`}>
        <span className={`absolute top-0.5 left-0.5 w-3.5 h-3.5 rounded-full bg-white shadow transition-transform ${archived ? 'translate-x-3.5' : ''}`} />
      </span>
    </button>
  );
}

// ==========================================
// 1. 第一層：學生管理清單
// ==========================================
export default function Tab3StudentManagement({ 
  today,currentUserId, pricing = DEFAULT_PRICING, students, onSelectStudent, isCreateModalOpen, setIsCreateModalOpen, onCreateStudent, showToast, teachers, bookings, onSign,
  userRole, priorityGrid, checkBooking, onUpdateStudent
}: any) {
  const now = useNow();
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [othersOpen, setOthersOpen] = useState(false); // 管理員：其他老師的學生預設收合
  // 兩個清單各自獨立排序；預設：下一堂上課時間由近到遠，沒有未來預約的排最後
  type SortKey = 'next' | 'name' | 'teacher' | 'credits';
  type SortState = { key: SortKey; desc: boolean };
  const [ownSort, setOwnSort] = useState<SortState>({ key: 'next', desc: false });
  const [otherSort, setOtherSort] = useState<SortState>({ key: 'next', desc: false });
  const [archivedSort, setArchivedSort] = useState<SortState>({ key: 'name', desc: false });

  // 新增學員彈窗狀態
  const [createMode, setCreateMode] = useState<'trial' | 'regular'>('trial');
  const [newStudentName, setNewStudentName] = useState('');
  const [newStudentPhone, setNewStudentPhone] = useState('');
  const [newStudentNote, setNewStudentNote] = useState('');
  const [newInitialCredits, setNewInitialCredits] = useState(10);
  const [isSubmitting, setIsSubmitting] = useState(false); // 防連點送出鎖
  
  // 正式學員：一堂價格與總價（預設帶入價目表，可修改；改一堂價格自動重算總價，也可直接改總價）
  const defaultUnitFor = (credits: number): number => (credits >= 20 ? pricing['1v1'].p20 : credits >= 10 ? pricing['1v1'].p10 : pricing['1v1'].trial);
  const [unitPrice, setUnitPrice] = useState<number>(() => pricing['1v1'].p10);
  const [totalPrice, setTotalPrice] = useState<number>(() => pricing['1v1'].p10 * 10);
  const [priceTouched, setPriceTouched] = useState(false);
  // 堂數 / 價目表變動時：未手動改價則沿用價目表級距；已改價則依一堂價格重算總價
  useEffect(() => {
    if (priceTouched) { setTotalPrice(unitPrice * newInitialCredits); return; }
    const u = defaultUnitFor(newInitialCredits);
    setUnitPrice(u);
    setTotalPrice(u * newInitialCredits);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newInitialCredits, pricing]);
  const onUnitChange = (v: string) => {
    const u = Math.max(0, parseInt(v, 10) || 0);
    setPriceTouched(true); setUnitPrice(u); setTotalPrice(u * newInitialCredits);
  };
  const onTotalChange = (v: string) => {
    const tt = Math.max(0, parseInt(v, 10) || 0);
    setPriceTouched(true); setTotalPrice(tt); setUnitPrice(newInitialCredits > 0 ? Math.round(tt / newInitialCredits) : 0);
  };
  const priceInput = 'w-full border border-slate-200 rounded-xl p-2 bg-slate-50 font-bold font-mono outline-none focus:ring-1 focus:ring-rose-400';

  // 體驗課專屬欄位
  const todayStr = today;
  const [trialDate, setTrialDate] = useState(todayStr);
  const [trialHour, setTrialHour] = useState('14');
  const [trialMin, setTrialMin] = useState('00');
  const [trialRoom, setTrialRoom] = useState<'large' | 'small'>(() => getDefaultRoomForSchedule(currentUserId, '1v1'));
  const [trialLessonType, setTrialLessonType] = useState<'1v1' | '1v2'>('1v1');

  // 體驗課價格：預設帶價目表（隨課程種類切換），可手動修改
  const [trialPrice, setTrialPrice] = useState<number>(() => pricing['1v1'].trial);
  const [trialPriceTouched, setTrialPriceTouched] = useState(false);
  useEffect(() => {
    if (!trialPriceTouched) setTrialPrice(pricing[trialLessonType].trial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trialLessonType, pricing]);

  // 正式學員排課設定：固定每週時段 / 無固定時間、各時段類別與教室、取消順延開關
  const createRule = () => ({ id: genId('r'), freq: '每週' as const, day: '一' as const, time: '10:00', startDate: todayStr, lessonType: '1v1' as const, roomType: getDefaultRoomForSchedule(currentUserId, '1v1') });
  const defaultSchedule = (): ScheduleSettings => ({ noRegularRule: false, rules: [createRule()], autoRescheduleOnCancel: true });
  const [schedule, setSchedule] = useState<ScheduleSettings>(defaultSchedule);

  // 新增完成後排課明細與一鍵複製 Modal
  const [scheduleModalResult, setScheduleModalResult] = useState<ScheduleEngineResult | null>(null);
  const [isCopied, setIsCopied] = useState(false);

  const hours = DAY_HOURS;
  const minutes = BUSINESS_MINUTES;

  const myStudents = useMemo(() => students.filter((s: any) => s.teacherId === currentUserId), [students, currentUserId]);

  const teacherLabel = (id: string) => (teachers?.[id]?.name || '').replace(/ 老師|老師/g, '').trim();

  /** 去重、依 archived 篩選（預設排除封存），附上堂數統計（下堂課 / 逾期），再依排序狀態排序 */
  const buildRows = (list: any[], sort: SortState, archived = false) => {
    const seenIds = new Set<string>();
    const rows = list
      .filter((s: any) => {
        if (isArchivedStudent(s) !== archived || seenIds.has(s.id)) return false;
        seenIds.add(s.id);
        return true;
      })
      .map((s: any) => ({ ...s, stats: calculateStudentStats(bookings, s, now) }));
    const nextKey = (r: any) => (r.stats.nextLesson
      ? `${r.stats.nextLesson.date} ${formatTimeStr(r.stats.nextLesson.startHour, r.stats.nextLesson.startMin)}`
      : '');
    rows.sort((a: any, b: any) => {
      // 依下堂課排序時，未排定者不論升降冪一律排在最後
      if (sort.key === 'next') {
        const unscheduled = Number(!a.stats.nextLesson) - Number(!b.stats.nextLesson);
        if (unscheduled !== 0) return unscheduled;
      }
      let cmp = 0;
      if (sort.key === 'name') cmp = a.name.localeCompare(b.name, 'zh-Hant');
      else if (sort.key === 'teacher') cmp = teacherLabel(a.teacherId).localeCompare(teacherLabel(b.teacherId), 'zh-Hant');
      else if (sort.key === 'credits') cmp = a.credits - b.credits;
      else cmp = nextKey(a).localeCompare(nextKey(b));
      if (cmp === 0) cmp = a.name.localeCompare(b.name, 'zh-Hant');
      return sort.desc ? -cmp : cmp;
    });
    return rows;
  };

  const sortedActive = useMemo(
    () => buildRows(myStudents, ownSort),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [myStudents, bookings, now, ownSort, teachers],
  );

  // 管理員：其他老師的學生（僅鎖頭開啟 = 已開放者；上鎖的學生不顯示）
  const otherStudents = useMemo(
    () => (userRole === 'admin'
      ? students.filter((s: any) => s.teacherId !== currentUserId && s.isSharedWithAdmin !== false)
      : []),
    [students, currentUserId, userRole],
  );
  const sortedOthers = useMemo(
    () => buildRows(otherStudents, otherSort),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [otherStudents, bookings, now, otherSort, teachers],
  );

  // 封存名單：自己的封存學員；管理員另含「已開放」的其他老師封存學員（上鎖者不顯示）
  const archivedStudents = useMemo(
    () => [
      ...myStudents,
      ...(userRole === 'admin' ? otherStudents : []),
    ].filter(isArchivedStudent),
    [myStudents, otherStudents, userRole],
  );
  const sortedArchived = useMemo(
    () => buildRows(archivedStudents, archivedSort, true),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [archivedStudents, bookings, now, archivedSort, teachers],
  );

  // 體驗課時段：衝堂 / 教室調度 / 優先時段即時顯示於彈窗內
  const trialCheck = isCreateModalOpen && createMode === 'trial'
    ? checkBooking?.({
        date: trialDate,
        startHour: parseInt(trialHour, 10),
        startMin: parseInt(trialMin, 10),
        durationMins: 50,
        teacherId: currentUserId,
        studentId: 'trial-preview',
        studentName: newStudentName,
        roomType: trialRoom,
        lessonType: trialLessonType,
      }, { id: '', name: newStudentName, credits: 1 }) ?? null
    : null;

  // 列表開關：封存需確認，解除封存一鍵還原
  const handleToggleArchive = async (s: any) => {
    if (isArchivedStudent(s)) {
      onUpdateStudent({ id: s.id, status: 'active' });
      showToast(`學員 [${s.name}] 已恢復上課`);
      return;
    }
    const ok = await systemConfirm(archiveConfirmMessage(s.name, calculateStudentStats(bookings, s, now).upcomingCount));
    if (!ok) return;
    onUpdateStudent({ id: s.id, status: 'archived' });
    showToast(`學員 [${s.name}] 已移至封存`);
  };

  const toggleSort = (setSort: React.Dispatch<React.SetStateAction<SortState>>, key: SortKey) =>
    setSort(cur => (cur.key === key ? { key, desc: !cur.desc } : { key, desc: false }));

  const handleToggleLock = (s: any) => {
    const nextShared = s.isSharedWithAdmin === false;
    onUpdateStudent({ id: s.id, isSharedWithAdmin: nextShared });
    showToast(nextShared ? `學員 [${s.name}] 已開放給管理員 🔓` : `學員 [${s.name}] 已上鎖 🔒，管理員看不到`);
  };

  // 儲存新增學員：建檔、期初堂數、體驗課預約（與建檔同一交易）與正式學員自動排課都由伺服器端 RPC 完成
  const handleSaveNewStudent = async () => {
    if (isSubmitting) return;
    if (!newStudentName.trim()) return systemAlert('請輸入學員姓名');

    setIsSubmitting(true);
    const isTrial = createMode === 'trial';
    const outcome: { ok: boolean; scheduleResult?: ScheduleEngineResult } = await onCreateStudent(
      isTrial
        ? {
            mode: 'trial',
            name: newStudentName,
            phone: newStudentPhone,
            note: newStudentNote || '體驗學員',
            priceNote: `體驗課 ${trialLessonType}｜$${trialPrice.toLocaleString()}`,
            trial: {
              date: trialDate,
              hour: parseInt(trialHour, 10),
              min: parseInt(trialMin, 10),
              roomType: trialRoom,
              lessonType: trialLessonType,
            },
          }
        : {
            mode: 'regular',
            name: newStudentName,
            phone: newStudentPhone,
            note: newStudentNote,
            noRegularRule: schedule.noRegularRule,
            rules: schedule.noRegularRule ? [] : schedule.rules,
            autoRescheduleOnCancel: schedule.autoRescheduleOnCancel,
            initialCredits: Number(newInitialCredits) || 0,
            priceNote: `購買 ${Number(newInitialCredits) || 0} 堂｜一堂 $${unitPrice.toLocaleString()}｜總價 $${totalPrice.toLocaleString()}`,
          },
    );
    if (!outcome.ok) {
      setIsSubmitting(false);
      return;
    }
    if (outcome.scheduleResult) setScheduleModalResult(outcome.scheduleResult);
    closeModal();
  };

  const closeModal = () => {
    setNewStudentName('');
    setNewStudentPhone('');
    setNewStudentNote('');
    setSchedule(defaultSchedule());
    setPriceTouched(false);
    setTrialPriceTouched(false);
    setTrialLessonType('1v1');
    setTrialRoom(getDefaultRoomForSchedule(currentUserId, '1v1'));
    setIsSubmitting(false);
    setIsCreateModalOpen(false);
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

  const renderTable = (
    rows: any[],
    sort: SortState,
    setSort: React.Dispatch<React.SetStateAction<SortState>>,
    opts: { showTeacher: boolean; showLock: boolean; empty: string; grow: boolean; archived?: boolean },
  ) => {
    const arrow = (k: SortKey) => (sort.key === k ? (sort.desc ? '▼' : '▲') : '');
    const colCount = 4 + Number(opts.showTeacher) + Number(opts.showLock);
    const thSort = 'py-3 px-3 cursor-pointer hover:bg-slate-100 transition whitespace-nowrap';
    return (
      <div className={`${opts.grow ? 'flex-1' : ''} overflow-x-auto overflow-y-auto bg-white rounded-2xl border border-slate-200 shadow-2xs`}>
        <table className="w-full text-left border-collapse text-xs relative">
          <thead className="sticky top-0 bg-slate-50 z-10">
            <tr className="text-slate-500 font-bold border-b border-slate-200 text-[11px] select-none">
              <th className={thSort} onClick={() => toggleSort(setSort, 'name')}>姓名 {arrow('name')}</th>
              {opts.showTeacher && (
                <th className={thSort} onClick={() => toggleSort(setSort, 'teacher')}>老師 {arrow('teacher')}</th>
              )}
              <th className={thSort} onClick={() => toggleSort(setSort, 'next')}>下堂課 {arrow('next')}</th>
              <th className={`${thSort} text-right`} onClick={() => toggleSort(setSort, 'credits')}>剩餘堂數 {arrow('credits')}</th>
              {opts.showLock && <th className="py-3 pl-2 pr-1 w-px text-center whitespace-nowrap">隱私</th>}
              <th className="py-3 pl-1 pr-3 w-px text-center whitespace-nowrap">封存</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 font-mono">
            {rows.length === 0 && (
              <tr><td colSpan={colCount} className="text-center py-8 text-slate-400 font-sans font-bold">{opts.empty}</td></tr>
            )}
            {rows.map((s: any) => {
              const next = s.stats.nextLesson;
              const t = teachers?.[s.teacherId];
              return (
                <tr key={s.id} onClick={() => onSelectStudent(s.id)} className={`hover:bg-rose-50/50 transition cursor-pointer ${opts.archived ? 'opacity-70' : ''}`}>
                  <td className="py-3.5 px-3 font-sans font-bold text-slate-800">
                    <div className="flex flex-col gap-0.5 items-start">
                      <div className="flex items-center gap-1.5">
                        <span>{s.name}</span>
                        {s.isTrial && <span className="text-[9px] bg-emerald-100 text-emerald-700 px-1.5 py-0.2 rounded font-bold whitespace-nowrap">🌱 體驗課</span>}
                        {/* 逾期未簽紅點提示（優雅微型呼吸點，不破壞版面） */}
                        {s.stats.overdueCount > 0 && (
                          <span className="relative flex h-2 w-2" title="有逾期未簽到 / 待結算課堂">
                            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75"></span>
                            <span className="relative inline-flex rounded-full h-2 w-2 bg-rose-500 shadow-2xs"></span>
                          </span>
                        )}
                      </div>
                    </div>
                  </td>
                  {opts.showTeacher && (
                    <td className="py-3.5 px-3 font-sans">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${t?.bgLight || 'bg-slate-100'} ${t?.text || 'text-slate-600'}`}>
                        <span className={`w-2 h-2 rounded-full ${t?.color || 'bg-slate-400'}`} />
                        {teacherLabel(s.teacherId) || '—'}
                      </span>
                    </td>
                  )}
                  <td className="py-3.5 px-3 font-sans font-bold text-slate-800">
                    <div className="flex flex-col gap-0.5">
                      <span>{next ? `${formatDateWithDay(next.date)} ${formatTimeStr(next.startHour, next.startMin)}` : '未排定'}</span>
                      <span className="text-[10px] text-slate-400 font-mono">{formatStudentSchedule(s)}</span>
                    </div>
                  </td>
                  <td className={`py-3.5 px-3 text-right font-black ${s.credits <= 5 ? 'text-rose-600 bg-rose-50/60' : 'text-slate-800'}`}>
                    {s.credits}
                  </td>
                  {opts.showLock && (
                    <td className="py-3.5 pl-2 pr-1 w-px text-center cursor-default" onClick={e => e.stopPropagation()}>
                      <PrivacyLockToggle isShared={s.isSharedWithAdmin !== false} name={s.name} onToggle={() => handleToggleLock(s)} />
                    </td>
                  )}
                  {/* 整格攔截點擊，避免誤觸開關周圍時進入詳情頁 */}
                  <td className="py-3.5 pl-1 pr-3 w-px text-center cursor-default" onClick={e => e.stopPropagation()}>
                    <ArchiveToggle archived={!!opts.archived} name={s.name} onToggle={() => handleToggleArchive(s)} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div className="space-y-4 h-full flex flex-col pb-6">
      {userRole === 'admin' && (
        <h3 className="text-xs font-black text-slate-700 px-1">我的學生（{sortedActive.length} 位）</h3>
      )}
      {renderTable(sortedActive, ownSort, setOwnSort, { showTeacher: false, showLock: userRole !== 'admin', empty: '目前無學員資料', grow: userRole !== 'admin' })}

      {userRole === 'admin' && (
        <>
          <button
            type="button"
            onClick={() => setOthersOpen(!othersOpen)}
            aria-expanded={othersOpen}
            className="w-full flex justify-between items-center px-1 pt-1 text-xs font-black text-slate-700 hover:text-slate-900 transition"
          >
            <span className="flex items-center gap-1.5">
              <Users className="w-3.5 h-3.5 text-slate-500" />
              其他學生<span className="text-slate-400 font-bold">（{sortedOthers.length} 位）</span>
            </span>
            {othersOpen ? <ChevronUp className="w-3.5 h-3.5 text-slate-400" /> : <ChevronDown className="w-3.5 h-3.5 text-slate-400" />}
          </button>
          {othersOpen && renderTable(sortedOthers, otherSort, setOtherSort, { showTeacher: true, showLock: false, empty: '目前沒有其他老師開放的學員', grow: false })}
        </>
      )}

      {/* 已封存學員名單：預設收合，展開後與上方相同的表格（可排序、整列可點開內頁） */}
      <button
        type="button"
        onClick={() => setArchivedOpen(!archivedOpen)}
        aria-expanded={archivedOpen}
        className="w-full flex justify-between items-center px-1 pt-1 text-xs font-black text-slate-700 hover:text-slate-900 transition"
      >
        <span className="flex items-center gap-1.5">
          <Archive className="w-3.5 h-3.5 text-slate-500" />
          已封存學員<span className="text-slate-400 font-bold">（{archivedStudents.length} 位）</span>
        </span>
        {archivedOpen ? <ChevronUp className="w-3.5 h-3.5 text-slate-400" /> : <ChevronDown className="w-3.5 h-3.5 text-slate-400" />}
      </button>
      {archivedOpen && renderTable(sortedArchived, archivedSort, setArchivedSort, {
        showTeacher: userRole === 'admin', showLock: false, empty: '目前沒有已封存學員', grow: false, archived: true,
      })}

      {/* 新增學員彈窗 (體驗課衝堂檢測 / 正式學員各時段獨立類別) */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white w-full max-w-sm rounded-3xl p-5 shadow-2xl space-y-4 border border-slate-100 text-xs animate-in zoom-in-95 max-h-[92vh] flex flex-col">
            <div className="flex justify-between items-center border-b border-slate-100 pb-2.5 shrink-0">
              <h3 className="text-sm font-black text-slate-800 flex items-center gap-1.5">
                <UserPlus className="w-4 h-4 text-rose-500" /> 新增學員
              </h3>
              <button onClick={closeModal} className="p-1 hover:bg-slate-100 rounded-lg transition text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* 模式切換鈕 */}
            <div className="flex bg-slate-100 p-1 rounded-xl text-xs font-bold text-slate-600 shrink-0">
              <button
                type="button"
                onClick={() => setCreateMode('trial')}
                className={`flex-1 py-1.5 rounded-lg transition ${createMode === 'trial' ? 'bg-white text-rose-600 font-black shadow-xs' : ''}`}
              >
                🌱 體驗課學員
              </button>
              <button
                type="button"
                onClick={() => setCreateMode('regular')}
                className={`flex-1 py-1.5 rounded-lg transition ${createMode === 'regular' ? 'bg-white text-rose-600 font-black shadow-xs' : ''}`}
              >
                ⭐ 正式學員
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-1">
              <div className="space-y-2">
                <div>
                  <label className="font-bold text-slate-600 block mb-1">學員姓名 *</label>
                  <input
                    type="text"
                    value={newStudentName}
                    onChange={e => setNewStudentName(e.target.value)}
                    placeholder="例如：林小美"
                    className="w-full border border-slate-200 rounded-xl p-2 bg-slate-50 font-bold outline-none focus:ring-1 focus:ring-rose-400"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-600 block mb-1">聯絡電話</label>
                  <input
                    type="text"
                    value={newStudentPhone}
                    onChange={e => setNewStudentPhone(e.target.value)}
                    placeholder="例如：0912-345-678"
                    className="w-full border border-slate-200 rounded-xl p-2 bg-slate-50 font-bold outline-none focus:ring-1 focus:ring-rose-400"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-600 block mb-1">身體狀況 / 備註</label>
                  <input
                    type="text"
                    value={newStudentNote}
                    onChange={e => setNewStudentNote(e.target.value)}
                    placeholder="例如：腰椎曾開刀、產後修復中"
                    className="w-full border border-slate-200 rounded-xl p-2 bg-slate-50 outline-none focus:ring-1 focus:ring-rose-400"
                  />
                </div>
              </div>

              {/* 模式 A: 體驗課專屬設定 (具備即時衝堂阻擋) */}
              {createMode === 'trial' && (
                <div className="p-3 bg-emerald-50/60 border border-emerald-200 rounded-2xl space-y-2.5">
                  <span className="font-black text-emerald-800 text-[11px] block">體驗時段設定 (自動排入 1 堂課)</span>
                  
                  {/* 第一行：預約日期 */}
                  <div>
                    <label className="font-bold text-slate-600 text-[10px]">預約日期</label>
                    <input
                      type="date"
                      value={trialDate}
                      onChange={e => setTrialDate(e.target.value)}
                      className="w-full border border-slate-200 rounded-lg p-1.5 bg-white font-bold outline-none font-mono"
                    />
                  </div>

                  {/* 第二行：時和分 (以 10 分鐘為單位) */}
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="font-bold text-slate-600 text-[10px]">時 (Hour)</label>
                      <select
                        value={trialHour}
                        onChange={e => setTrialHour(e.target.value)}
                        className="w-full border border-slate-200 rounded-lg p-1.5 bg-white font-bold outline-none font-mono"
                      >
                        {hours.map(h => <option key={h} value={h < 10 ? `0${h}` : String(h)}>{h < 10 ? `0${h}` : h}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="font-bold text-slate-600 text-[10px]">分 (10 分鐘為單位)</label>
                      <select
                        value={trialMin}
                        onChange={e => setTrialMin(e.target.value)}
                        className="w-full border border-slate-200 rounded-lg p-1.5 bg-white font-bold outline-none font-mono"
                      >
                        {minutes.map(m => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </div>
                  </div>

                  {/* 第三行：教室選擇 (帶圓點色彩提示) 與 課程種類 */}
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="font-bold text-slate-600 text-[10px]">教室選擇</label>
                      <select
                        value={trialRoom}
                        onChange={(e: any) => setTrialRoom(e.target.value)}
                        className="w-full border border-slate-200 rounded-lg p-1.5 bg-white font-bold outline-none"
                      >
                        <option value="small">🟢 小教室</option>
                        <option value="large">🟣 大教室</option>
                      </select>
                    </div>
                    <div>
                      <label className="font-bold text-slate-600 text-[10px]">課程種類</label>
                      <select
                        value={trialLessonType}
                        onChange={(e: any) => {
                          setTrialLessonType(e.target.value);
                          setTrialRoom(getDefaultRoomForSchedule(currentUserId, e.target.value));
                        }}
                        className="w-full border border-slate-200 rounded-lg p-1.5 bg-white font-bold outline-none"
                      >
                        <option value="1v1">1v1 單人</option>
                        <option value="1v2">1v2 雙人</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex justify-between items-center bg-white border border-emerald-200 rounded-lg px-2.5 py-1.5 font-bold text-emerald-800">
                    <span>體驗課價格（{trialLessonType}）</span>
                    <span className="flex items-center gap-1">$
                      <input type="number" min={0} value={trialPrice}
                        onChange={e => { setTrialPriceTouched(true); setTrialPrice(Math.max(0, parseInt(e.target.value, 10) || 0)); }}
                        className="w-24 border border-slate-200 rounded-lg px-1.5 py-0.5 bg-white font-bold font-mono text-right outline-none focus:ring-1 focus:ring-rose-400" />
                      / 堂
                    </span>
                  </div>

                  <BookingCheckCard result={trialCheck} userRole={userRole} teachers={teachers} />
                </div>
              )}

              {/* 模式 B: 正式學員多時段排課規則 (各時段獨立種類 1v1 / 1v2) */}
              {createMode === 'regular' && (
                <div className="space-y-3 border-t border-slate-100 pt-2.5">
                  <div>
                    <label className="font-bold text-slate-600 block mb-1">初始購買堂數</label>
                    <input
                      type="number"
                      value={newInitialCredits}
                      onChange={e => setNewInitialCredits(Math.max(0, parseInt(e.target.value, 10) || 0))}
                      className="w-full border border-slate-200 rounded-xl p-2 bg-slate-50 font-bold outline-none focus:ring-1 focus:ring-rose-400 font-mono"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="font-bold text-slate-600 block mb-1">一堂價格</label>
                      <input type="number" min={0} value={unitPrice} onChange={e => onUnitChange(e.target.value)} className={priceInput} />
                    </div>
                    <div>
                      <label className="font-bold text-slate-600 block mb-1">總價</label>
                      <input type="number" min={0} value={totalPrice} onChange={e => onTotalChange(e.target.value)} className={priceInput} />
                    </div>
                  </div>
                  <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-2.5 space-y-1 font-bold text-slate-700 text-[11px]">
                    <span className="font-black text-amber-800 block">參考價格（每堂）</span>
                    {(['1v1', '1v2'] as const).map(k => (
                      <div key={k} className="flex justify-between">
                        <span>{k}</span>
                        <span className="font-mono">10 堂 ${pricing[k].p10.toLocaleString()}　20 堂 ${pricing[k].p20.toLocaleString()}</span>
                      </div>
                    ))}
                  </div>

                  <ScheduleRulesEditor value={schedule} onChange={setSchedule} today={todayStr} teacherId={currentUserId} createRule={createRule} priorityGrid={priorityGrid} teachers={teachers} userRole={userRole} />
                </div>
              )}
            </div>

            <div className="pt-2 flex gap-2 shrink-0 border-t border-slate-100">
              <button
                type="button"
                onClick={closeModal}
                className="flex-1 bg-slate-100 hover:bg-slate-200 transition py-2.5 rounded-xl font-bold text-slate-600"
              >
                取消
              </button>
              <button
                type="button"
                disabled={isSubmitting || trialCheck?.ok === false}
                onClick={handleSaveNewStudent}
                className={`flex-1 transition text-white py-2.5 rounded-xl font-bold shadow-xs ${
                  isSubmitting || trialCheck?.ok === false ? 'bg-slate-400 cursor-not-allowed' : 'bg-rose-500 hover:bg-rose-600'
                }`}
              >
                {isSubmitting ? '建立中...' : '建立學員'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 排課結果確認與一鍵複製 Modal */}
      {scheduleModalResult && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-3xl p-5 shadow-2xl space-y-3.5 border border-slate-100 text-xs animate-in zoom-in-95">
            <div className="flex justify-between items-center border-b border-slate-100 pb-2">
              <h3 className="text-sm font-black text-slate-800 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-indigo-600" /> 排課完成確認
              </h3>
              <button onClick={() => setScheduleModalResult(null)} className="p-1 hover:bg-slate-100 rounded-lg transition text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-2.5 bg-indigo-50 border border-indigo-100 rounded-xl text-indigo-900 font-bold leading-tight">
              {scheduleModalResult.message}
            </div>

            {(scheduleModalResult.nonPriorityCount ?? 0) > 0 && (
              <div className="p-2.5 bg-amber-50 border border-amber-300 rounded-xl text-amber-800 font-bold leading-snug">
                ⏳ 其中 {scheduleModalResult.nonPriorityCount} 堂為{REVIEW_TAG}，需經管理員核准，核准前標示為待審核。
              </div>
            )}

            {(scheduleModalResult.autoSwaps?.length ?? 0) > 0 && (
              <div className="p-2.5 bg-sky-50 border border-sky-200 rounded-xl text-sky-900 font-bold leading-snug">
                ℹ️ 教室調度：原大教室 {scheduleModalResult.autoSwaps!.length} 堂 1v1 已自動移至小教室，並通知原任課老師
              </div>
            )}

            {/* 課表文字預覽區 */}
            <div className="max-h-52 overflow-y-auto p-2.5 bg-slate-50 border border-slate-200 rounded-xl font-mono text-[11px] whitespace-pre-wrap select-all text-slate-700">
              {scheduleModalResult.copyText}
            </div>

            <div className="pt-1 flex flex-col gap-2">
              <button
                onClick={() => handleCopyScheduleText(scheduleModalResult.copyText)}
                className="w-full bg-indigo-600 hover:bg-indigo-700 text-white py-2.5 rounded-xl font-black transition shadow-xs flex items-center justify-center gap-1.5"
              >
                {isCopied ? <Check className="w-4 h-4 text-emerald-300" /> : <Copy className="w-4 h-4" />}
                {isCopied ? '已複製課表！' : '一鍵複製課表'}
              </button>
              <button
                onClick={() => setScheduleModalResult(null)}
                className="w-full bg-slate-100 hover:bg-slate-200 text-slate-600 py-2 rounded-xl font-bold transition text-[11px]"
              >
                關閉
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
