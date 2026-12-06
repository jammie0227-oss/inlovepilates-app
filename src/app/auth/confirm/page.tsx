'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';

/**
 * 邀請連結的中繼頁：需老師按下「繼續」才會前往 /auth/callback 驗證一次性 token，
 * 避免 LINE / 信箱的連結預覽機器人先把連結用掉。
 */
function Confirm() {
  const params = useSearchParams();
  const tokenHash = params.get('token_hash');
  const type = params.get('type');
  const valid = tokenHash && (type === 'invite' || type === 'recovery');
  const href = valid
    ? `/auth/callback?token_hash=${encodeURIComponent(tokenHash)}&type=${type}&next=/auth/setup-password`
    : '/login';
  return (
    <div className="w-full max-w-sm bg-white rounded-3xl shadow-xl border border-slate-100 p-7 text-center space-y-5">
      <h1 className="text-xl font-black text-slate-800">InLove Pilates</h1>
      <p className="text-sm font-bold text-slate-500">{valid ? '歡迎使用排課系統，請按下方按鈕設定你的登入密碼' : '連結不完整，請聯繫管理員重新取得'}</p>
      <a href={href} className="block w-full bg-rose-500 hover:bg-rose-600 text-white font-black py-3 rounded-2xl transition active:scale-[0.98]">
        {valid ? '繼續設定密碼' : '前往登入頁'}
      </a>
    </div>
  );
}

export default function ConfirmPage() {
  return (
    <div className="min-h-dvh flex items-center justify-center bg-slate-50 p-6">
      <Suspense><Confirm /></Suspense>
    </div>
  );
}
