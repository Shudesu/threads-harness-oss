/**
 * Threads の接続画面で、貼り付けたトークンの「形」だけを見て貼り間違いをその場で直させる。
 * 値は送信・保存・ログ出力しない（保存はフォーム送信時のみ）。
 * 規則は The Harness Cloud の接続画面（console/src/credential-shape.ts）と同じ。
 */
export type TokenLevel = "empty" | "ok" | "warn" | "error";
export interface TokenInspection {
  level: TokenLevel;
  /** 前後の空白・引用符・Bearer を取り除いた値 */
  normalized: string;
  message: string;
}

const MIN_LENGTH = 100;

export function inspectThreadsToken(raw: string): TokenInspection {
  const trimmed = (raw ?? "").trim();
  const done = (level: TokenLevel, message: string, v = trimmed): TokenInspection => ({ level, normalized: v, message });
  if (!trimmed) return done("empty", "");
  let v = trimmed.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").replace(/^(?:authorization:)?bearer\s+/i, "").replace(/^access_token=/i, "");
  if (/\s/.test(v)) return done("error", "値の途中に空白や改行が入っています。Meta の画面で「コピー」を押してコピーし直してください。", v);
  if (/^https?:\/\//i.test(v)) return done("error", "URL が貼り付けられています。Meta の画面に表示されたトークンの文字列だけをコピーしてください。", v);
  if (/^\d{5,20}$/.test(v)) return done("error", "これはユーザー ID（数字だけの値）のようです。Threads のアクセストークンは「THAA…」で始まる長い文字列です。", v);
  if (/^[0-9a-f]{32}$/i.test(v)) return done("error", "これは「アプリシークレット」（32桁）のようです。ここにはアクセストークンを貼ってください。アプリシークレットは管理者用の設定で、この欄には入れません。", v);
  if (/^IG[A-Za-z0-9_-]{20,}/.test(v)) return done("error", "「IG…」で始まる値は Instagram のトークンです。Threads では、Meta アプリの「ユースケース → Threads API → 設定」の「User Token Generator」で生成した「THAA…」を使ってください。", v);
  if (/^EAA/.test(v)) return done("error", "「EAA…」で始まる値は Facebook ログイン方式のトークンです。Threads には使えません。「User Token Generator」で生成した「THAA…」を貼ってください。", v);
  if (/^AAAAAAAA/.test(v) && v.includes("%")) return done("error", "これは X（Twitter）の Bearer Token のようです。Threads のアクセストークンを貼ってください。", v);
  if (!/^TH/.test(v)) return done("warn", "Threads のトークンは通常「TH」で始まります。先頭が欠けていないか確認してください（そのまま保存を試すこともできます）。", v);
  if (v.length < MIN_LENGTH) return done("warn", `短いようです（${v.length}文字）。短期トークン（1時間）の可能性があります。保存前に長期トークン（60日）に交換するか、コピーが途中で切れていないか確認してください。`, v);
  return done("ok", "形はOKです。", v);
}

export interface GuideStepDef { title: string; body: string }

/** 外部コンソールを開く → 値をコピー → 貼る → 検証 → 完了 */
export const THREADS_STEPS: GuideStepDef[] = [
  { title: "① 外部コンソールを開く", body: "Meta for Developers で Threads API を使うアプリを開きます。" },
  { title: "② 値をコピー", body: "「ユースケース → Threads API → 設定」の「User Token Generator」で、対象の Threads アカウントのトークンを生成してコピーします（赤枠①）。短期トークン（1時間）が出たときは、長期トークン（60日）に交換してから使います。" },
  { title: "③ 貼る", body: "下の「Threadsアクセストークン」に貼ります。貼った瞬間に形を確認します。" },
  { title: "④ 検証", body: "「接続を確認して保存」で Threads に接続して確認します。成功すると保存されます。" },
  { title: "⑤ 完了", body: "接続したアカウントが操作対象に出れば完了です。接続しただけでは投稿されません。" },
];

export const THREADS_TROUBLES: GuideStepDef[] = [
  { title: "保存で500エラーになるとき", body: "トークンが無効・期限切れ、または threads_basic などの権限が付いていない可能性が高いです。「User Token Generator」で必要な権限を付けて生成し直し、貼り直してください。それでも続くときは、時間をおいてもう一度試し、サポートに時刻とアカウント名を伝えてください。" },
  { title: "テスター以外で接続できないとき", body: "Meta のアプリが開発モードのあいだは、テスターとして追加したアカウントしか接続できません。「アプリの役割」でテスターに追加して承諾してもらってください。" },
];
