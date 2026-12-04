import React, { useRef, useState, useEffect } from 'react';
import { PenTool, X, RotateCcw, Check } from 'lucide-react';
import { classifyBookingLifecycle, formatLessonRange, getBookingOutcome, getProcessedInfo, getSignatureWindowStatus, isPendingApproval, REVIEW_TAG } from '../utils/bookingRules';
import { RoomDot } from './RoomDot';
import { systemAlert } from '../utils/systemAlert';
import { resolveSignatureUrl } from '../lib/supabaseData';

// ==========================================
// 0. 手寫畫布元件 (內嵌供 CanvasPadModal 使用)
// ==========================================
export function CanvasPad({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: (dataUrl: string) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [isDrawing, setIsDrawing] = useState(false);
  const [hasDrawn, setHasDrawn] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }, []);

  const getCoordinates = (e: React.MouseEvent | React.TouchEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    // 畫布內部解析度與 CSS 顯示尺寸不同時（手機寬度），需換算座標
    const scaleX = rect.width ? canvas.width / rect.width : 1;
    const scaleY = rect.height ? canvas.height / rect.height : 1;
    const point = 'touches' in e ? e.touches[0] : (e as React.MouseEvent);
    return {
      x: (point.clientX - rect.left) * scaleX,
      y: (point.clientY - rect.top) * scaleY,
    };
  };

  const startDrawing = (e: React.MouseEvent | React.TouchEvent) => {
    const { x, y } = getCoordinates(e);
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.beginPath();
    ctx.moveTo(x, y);
    setIsDrawing(true);
  };

  const draw = (e: React.MouseEvent | React.TouchEvent) => {
    if (!isDrawing) return;
    const { x, y } = getCoordinates(e);
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.lineTo(x, y);
    ctx.stroke();
    setHasDrawn(true);
  };

  const stopDrawing = () => {
    setIsDrawing(false);
  };

  const handleClear = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasDrawn(false);
  };

  const handleConfirm = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dataUrl = canvas.toDataURL('image/png');
    onConfirm(dataUrl);
  };

  return (
    <div className="space-y-3">
      <div className="border border-slate-200 rounded-2xl bg-slate-50 overflow-hidden relative touch-none">
        <canvas
          ref={canvasRef}
          width={320}
          height={160}
          className="w-full h-40 bg-white cursor-crosshair block"
          onMouseDown={startDrawing}
          onMouseMove={draw}
          onMouseUp={stopDrawing}
          onMouseLeave={stopDrawing}
          onTouchStart={startDrawing}
          onTouchMove={draw}
          onTouchEnd={stopDrawing}
        />
        {!hasDrawn && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none text-slate-300 text-xs font-bold">
            請在此區域簽名
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
        <button
          type="button"
          onClick={handleClear}
          className="px-3 py-1.5 text-xs text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded-xl font-bold flex items-center gap-1 transition"
        >
          <RotateCcw className="w-3.5 h-3.5" /> 清除
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100 rounded-xl font-bold transition"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!hasDrawn}
            className="px-4 py-1.5 text-xs bg-rose-500 hover:bg-rose-600 text-white rounded-xl font-bold flex items-center gap-1 shadow-sm transition active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-rose-500 disabled:active:scale-100 whitespace-nowrap"
          >
            <Check className="w-3.5 h-3.5" /> 確認簽名
          </button>
        </div>
      </div>
    </div>
  );
}
// ==========================================
// 1. 課堂狀態標籤元件 (支援縮圖與放大回調)
// ==========================================
interface BookingStatusBadgeProps {
  booking: any;
  onZoomSignature?: (data: { url: string; time: string }) => void;
  /** 有效但尚未簽到的課堂顯示「尚未開始 / 待簽到」（明細列表用） */
  showLessonState?: boolean;
  /** 不在標籤旁附簽到 / 取消時間（卡片另有處理時間欄時使用） */
  hideProcessedTime?: boolean;
}

export function BookingStatusBadge({ booking: b, onZoomSignature, showLessonState, hideProcessedTime }: BookingStatusBadgeProps) {
  if (!b) return null;
  const outcome = getBookingOutcome(b);
  const processed = hideProcessedTime ? null : getProcessedInfo(b);
  // 明細列表附時間的結果：簽到類、超時取消、系統取消
  const showTime = !!processed && outcome !== 'cancelled' && outcome !== 'rejected';

  const renderTag = () => {
    switch (outcome) {
      case 'system_signed':
        return (
          <span
            className="text-[10px] bg-amber-100 text-amber-900 border border-amber-300 font-black px-2 py-0.5 rounded-full shadow-2xs flex items-center gap-0.5"
            title={b.overdueReason ? `系統代簽原因：${b.overdueReason}` : '逾期未處理：系統代簽扣堂'}
          >
            ⚡ 系統代簽
          </span>
        );
      case 'makeup_signed':
        return <span className="text-[10px] bg-amber-100 text-amber-800 border border-amber-300 font-black px-1.5 py-0.5 rounded shadow-2xs">補簽</span>;
      case 'signed':
        return <span className="text-[10px] bg-emerald-100 text-emerald-800 border border-emerald-300 font-black px-1.5 py-0.5 rounded shadow-2xs">已簽到</span>;
      case 'system_cancelled':
        return <span className="text-[10px] bg-amber-100 text-amber-900 border border-amber-300 px-2 py-0.5 rounded-full font-black shadow-2xs" title="逾期結算：系統取消（不扣堂數）">系統取消</span>;
      case 'rejected':
        return <span className="text-[10px] bg-slate-100 text-slate-500 px-2 py-0.5 rounded-full font-bold shadow-2xs">非優先駁回</span>;
      case 'late_cancelled':
        return <span className="text-[10px] bg-rose-100 text-rose-700 px-2 py-0.5 rounded-full font-bold shadow-2xs" title="超時取消（24H 內）">超時取消</span>;
      case 'cancelled':
        return <span className="text-[10px] bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full font-bold shadow-2xs">已取消</span>;
    }
    if (isPendingApproval(b)) {
      return <span className="text-[10px] bg-orange-100 text-orange-800 px-2 py-0.5 rounded-full font-bold shadow-2xs">{REVIEW_TAG}</span>;
    }
    if (!showLessonState) return null;
    return classifyBookingLifecycle(b) === 'upcoming'
      ? <span className="text-[10px] text-slate-400 bg-slate-50 border border-slate-200 px-2 py-0.5 rounded-full shadow-2xs">尚未開始</span>
      : <span className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full font-bold shadow-2xs">待簽到</span>;
  };

  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      {renderTag()}
      {showTime && (
        <span className="text-[10px] text-slate-500 font-mono whitespace-nowrap">（{processed.time}）</span>
      )}

      {/* 簽名筆跡縮圖：簽名檔存在私有 Storage，載入時帶暫時簽名網址；較舊的紀錄點擊時才向 Storage 換取網址 */}
      {onZoomSignature && b.signatureData && (
        <div
          onClick={(e) => {
            e.stopPropagation();
            onZoomSignature({ url: b.signatureData!, time: b.signedAt || '' });
          }}
          className="border border-emerald-300 rounded p-0.5 bg-white cursor-pointer hover:bg-emerald-50 transition shadow-2xs"
          title="點擊放大簽名"
        >
          <img src={b.signatureData} alt="簽名" className="h-4 w-10 object-contain" />
        </div>
      )}
      {onZoomSignature && !b.signatureData && b.signaturePath && (
        <button
          type="button"
          onClick={async (e) => {
            e.stopPropagation();
            const url = await resolveSignatureUrl(b.signaturePath!);
            if (url) onZoomSignature({ url, time: b.signedAt || '' });
            else systemAlert('無法載入簽名檔，請稍後再試');
          }}
          className="border border-emerald-300 rounded px-1.5 py-0.5 bg-white text-[10px] font-bold text-emerald-700 hover:bg-emerald-50 transition shadow-2xs"
        >
          檢視簽名
        </button>
      )}
    </div>
  );
}

// ==========================================
// 2. 手寫簽名彈窗元件 (自動處理補簽與 ID 相容)
// ==========================================
interface CanvasPadModalProps {
  signModalTarget: any; // 支援傳入 bookingId 字串或 booking 物件
  bookings: any[];
  onClose: () => void;
  onSign: (bookingId: string, url: string, timestamp: string, isLate: boolean) => void;
  getExactTimestamp: () => string;
}

/** 尚未開放簽到：不開啟簽名板，直接跳出系統提醒並關閉 */
function SignTooEarlyGate({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    systemAlert('尚未開放簽到（開課前 1 小時才可簽名）', '尚未開放簽到');
    onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

export function CanvasPadModal(props: CanvasPadModalProps) {
  const { signModalTarget, bookings, onClose } = props;
  if (!signModalTarget) return null;

  const targetId =
    typeof signModalTarget === 'object' && signModalTarget !== null ? signModalTarget.id : signModalTarget;
  const bk = bookings.find((b: any) => b.id === targetId);
  const windowStatus = bk ? getSignatureWindowStatus(bk) : 'open';
  if (windowStatus === 'too_early') return <SignTooEarlyGate onClose={onClose} />;
  return <CanvasPadModalBody {...props} isOverOneHourLate={windowStatus === 'late_over_1h'} />;
}

function CanvasPadModalBody({
  signModalTarget,
  bookings,
  onClose,
  onSign,
  getExactTimestamp,
  isOverOneHourLate,
}: CanvasPadModalProps & { isOverOneHourLate: boolean }) {

  // 相容物件型態或純字串 ID
  const targetBookingId =
    typeof signModalTarget === 'object' && signModalTarget !== null
      ? signModalTarget.id
      : signModalTarget;

  const targetBk = bookings.find((b: any) => b.id === targetBookingId);
  const studentDisplayName =
    targetBk?.studentName ||
    (typeof signModalTarget === 'object' ? signModalTarget.studentName : '') ||
    '學員';

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
      <div className="bg-white w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-3xl p-5 shadow-2xl space-y-4 border border-slate-100 animate-in zoom-in-95">
        <div className="flex justify-between items-center border-b pb-2">
          <h3 className="font-black text-slate-800 text-sm flex items-center gap-1.5">
            <PenTool className="w-4 h-4 text-rose-500" /> 手寫簽名
          </h3>
          <button
            onClick={onClose}
            className="p-1 hover:bg-slate-100 rounded-lg transition text-slate-400"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {isOverOneHourLate && (
          <div className="p-2.5 bg-rose-50 border border-rose-300 rounded-2xl text-[12px] font-black text-rose-700 leading-relaxed">
            ⚠️ 此堂課已超過原訂結束時間 1 小時以上，是否確定進行逾期補簽？
          </div>
        )}

        {/* 現場核對：學員姓名、課程日期與起迄時間 */}
        <div className="p-3 bg-slate-50 border border-slate-200 rounded-2xl text-center space-y-1">
          <p className="text-lg font-black text-slate-900 break-words">{studentDisplayName}</p>
          {targetBk && (
            <p className="text-sm font-black text-slate-700 font-mono flex items-center justify-center gap-1 flex-wrap">
              <RoomDot room={targetBk.roomType} />
              <span>{formatLessonRange(targetBk)}</span>
              <span className="text-slate-400 text-xs">{targetBk.lessonType}</span>
            </p>
          )}
        </div>

        <CanvasPad
          onCancel={onClose}
          onConfirm={(url: string) => {
            // 補簽與紅字提示同一口徑：晚於課堂結束 1 小時以上
            if (typeof onSign === 'function') {
              onSign(targetBookingId, url, getExactTimestamp(), isOverOneHourLate);
            }

            onClose();
          }}
        />
      </div>
    </div>
  );
}



// 3. 放大檢視簽名存根彈窗
export function SignatureZoomModal({ zoomedSignature, onClose }: any) {
  if (!zoomedSignature) return null;

  return (
    <div
      className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4"
      onClick={onClose}
    >
      <div
        className="bg-white w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-3xl p-5 shadow-2xl text-center border animate-in zoom-in-95"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-xs font-black text-slate-800 mb-3">簽名存根檢視</h3>
        <div className="p-2 bg-slate-50 rounded-2xl border border-slate-200">
          <img
            src={zoomedSignature.url}
            alt="憑證"
            className="w-full h-32 object-contain bg-white rounded-xl shadow-2xs"
          />
        </div>
        <p className="text-[10px] font-mono text-slate-500 font-bold mt-2">
          簽署時間：{zoomedSignature.time}
        </p>
        <button
          className="w-full bg-slate-800 hover:bg-slate-700 transition text-white py-2 rounded-xl text-xs font-bold mt-4 shadow-xs"
          onClick={onClose}
        >
          關閉
        </button>
      </div>
    </div>
  );
}