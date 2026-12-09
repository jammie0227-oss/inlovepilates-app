'use client';
import React from 'react';
import { Lock, LockOpen } from 'lucide-react';

/**
 * 學員隱私鎖頭（單色線條圖示）：LockOpen = 開放給管理員檢視（預設）；Lock = 上鎖，管理員看不到。
 * readOnly 時僅顯示狀態（例如管理員看他人學員）。
 */
export default function PrivacyLockToggle({
  isShared,
  name,
  onToggle,
  readOnly = false,
  withLabel = false,
  shortLabel = false,
  compact = false,
}: {
  isShared: boolean;
  name: string;
  onToggle?: () => void;
  readOnly?: boolean;
  withLabel?: boolean;
  /** 簡短文字（列表用）：開放 / 上鎖 */
  shortLabel?: boolean;
  /** 無外框（標題列用） */
  compact?: boolean;
}) {
  const title = isShared
    ? `已開放給管理員檢視${readOnly ? '' : '（點擊上鎖）'}`
    : `已上鎖，管理員看不到此學員${readOnly ? '' : '（點擊開放）'}`;
  const Icon = isShared ? LockOpen : Lock;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={!isShared}
      aria-label={`隱私鎖頭：${name}`}
      title={title}
      disabled={readOnly}
      onClick={e => { e.stopPropagation(); onToggle?.(); }}
      className={`shrink-0 inline-flex items-center gap-1 text-xs font-bold transition disabled:cursor-default ${
        compact ? 'px-1 py-0.5 rounded-lg' : 'rounded-xl border px-2.5 py-1.5'
      } ${
        isShared
          ? (compact ? '' : 'border-emerald-200 ') + 'text-emerald-600 hover:bg-emerald-50'
          : (compact ? '' : 'border-blue-300 ') + 'text-blue-600 hover:bg-blue-50'
      }`}
    >
      <Icon className="w-4 h-4" strokeWidth={1.75} />
      {withLabel && <span>{shortLabel ? (isShared ? '開放' : '上鎖') : isShared ? '開放給管理員' : '已上鎖（管理員不可見）'}</span>}
    </button>
  );
}
