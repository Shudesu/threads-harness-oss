import { THREADS_STEPS, THREADS_TROUBLES, inspectThreadsToken } from "./connect-hints";

/** 画面図（仮置き）。実画面のスクリーンショットが用意できたら <img> に差し替える。値は伏せ字。 */
function TokenFigure() {
  return (
    <figure className="connect-figure">
      <svg viewBox="0 0 800 330" role="img" aria-label="Meta for Developers の Threads API 設定。①User Token Generator の「アクセストークンを生成」を赤枠で示した図" style={{ width: "100%", maxWidth: 640, border: "1px solid #d5d9e0", borderRadius: 8 }}>
        <rect width="800" height="330" fill="#fff" />
        <rect width="800" height="34" fill="#f1f3f6" />
        <text x="16" y="22" fontSize="12" fill="#555">developers.facebook.com › アプリ › ユースケース › Threads API › 設定</text>
        <rect y="34" width="150" height="296" fill="#f7f8fa" />
        <text x="16" y="66" fontSize="13" fill="#777">ダッシュボード</text>
        <text x="16" y="94" fontSize="13" fontWeight="700" fill="#111">ユースケース</text>
        <text x="16" y="122" fontSize="13" fill="#777">アプリの設定</text>
        <text x="176" y="76" fontSize="18" fontWeight="700" fill="#111">Threads API › 設定</text>
        <text x="176" y="124" fontSize="14" fontWeight="700" fill="#222">User Token Generator</text>
        <text x="176" y="166" fontSize="13" fill="#444">（あなたの Threads アカウント）</text>
        <rect x="470" y="146" width="200" height="30" rx="6" fill="#0a7a3d" />
        <text x="570" y="166" fontSize="13" fill="#fff" textAnchor="middle">アクセストークンを生成</text>
        <rect x="464" y="140" width="212" height="42" rx="8" fill="none" stroke="#e5302a" strokeWidth="3" />
        <circle cx="464" cy="140" r="13" fill="#e5302a" />
        <text x="464" y="145" fontSize="14" fontWeight="700" fill="#fff" textAnchor="middle">1</text>
        <text x="176" y="216" fontSize="12" fill="#777">生成後に表示されたトークンをコピーします（短期トークンは長期に交換）</text>
        <rect y="304" width="800" height="26" fill="#fff6dd" />
        <text x="400" y="321" fontSize="12" fill="#8a6100" textAnchor="middle">図解（仮置き）：実際の画面とは見た目が少し違います。赤枠の場所を探してください。</text>
      </svg>
    </figure>
  );
}

export function ThreadsTokenGuide() {
  return (
    <details className="help-details" open>
      <summary>外部のどこに何があるか（画面図つき）</summary>
      <ol className="small">
        {THREADS_STEPS.map((s) => (
          <li key={s.title}>
            <strong>{s.title}</strong> {s.body}
          </li>
        ))}
      </ol>
      <p className="small">
        外部コンソールの「User Token Generator」で生成する <code>THAA…</code> で始まる長い値が、この欄に入れるものです。
      </p>
      <TokenFigure />
      <a className="text-link" href="https://developers.facebook.com/apps/" target="_blank" rel="noopener noreferrer">
        Meta for Developers を開く ↗
      </a>
      <details className="help-details">
        <summary>うまくいかないとき</summary>
        {THREADS_TROUBLES.map((s) => (
          <p key={s.title} className="small">
            <strong>{s.title}</strong> {s.body}
          </p>
        ))}
      </details>
    </details>
  );
}

/** 入力欄の下の、貼り間違い検査の結果。 */
export function TokenFeedback({ value }: { value: string }) {
  const r = inspectThreadsToken(value);
  if (r.level === "empty") return null;
  return (
    <p role={r.level === "error" ? "alert" : "status"} className={r.level === "ok" ? "field-help" : r.level === "warn" ? "inline-alert alert-warning" : "inline-alert alert-danger"} data-testid="token-feedback">
      {r.message}
    </p>
  );
}
