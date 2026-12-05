import type { AccessManagerRole } from '../../shared/api';
import type { AccountingPermission } from '../../shared/payments';
import type { SettingsSection } from './SettingsView';

/**
 * What each part of the settings is for (2026-12-04), opened with the ? beside its name in the list. Written from what
 * the part does (its panel and its server), in the words of its panel's own introduction. A part without an entry has
 * no ?; a new part adds its line here. Partial on purpose: a part added to SETTINGS_SECTIONS without a line here still
 * builds.
 */
const PART_HELP: Partial<Record<SettingsSection, string>> = {
  account: '自分の名前・所属・ログインID を確かめ、学籍番号（ログインID）・パスワード・ログイン用メールを変えるところです。端末をなくしたときに、すべての端末のログインを終わらせることもできます。',
  card: '委員カードでログインするための設定です。このブラウザを登録すると、PC の読取機やスマホへのタッチでログインできます。カードをなくしたときは、ここで止めます。',
  theme: 'アプリの色（若葉・ライト・ダーク）を選びます。この端末のこのブラウザだけに保存されます。',
  notifications: 'メールの承認依頼・公式LINE の新着・掲示板のお知らせを、この端末に通知で知らせる設定です。通知に出るのは種類と件名だけで、本文は出ません。',
  signature: 'メールと公式LINE を送るとき、本文の最後に最初から入る署名です。肩書きと自分のメールアドレスを、自分で決めます。',
  availability: '自分の Google カレンダーの「予定あり」の時間だけを、タスクの担当を選ぶ欄とカレンダーに出します。予定の題名や場所は出ません。使うかどうかは自由です。',
  managers: 'この設定画面で権限（メール・公式LINE・会計・物品など）を付けられる人を決めます。変えられるのはマスター管理者だけです。',
  mail: '委員会の受信箱ごとに、内部メモを書ける「編集」と、その受信箱のアドレスでメールを送れる「送信」を、部局か委員に付けます。送る前の承認（校閲・承認必須）もここで付けます。メールを読むことは委員全員ができます。',
  line: '公式LINE で、内部メモを書ける「編集」と、アプリから送れる「送信」を、部局か委員に付けます。読むことは委員全員（臨時スタッフを除く）ができます。',
  accounting: '会計の「会計を見る」「請求と入金の確定」「証憑を入れる」を、部局か委員に付けます。',
  rental: '物品貸出で、誰が貸出・返却をし、誰が発行・台帳の変更をするかを決めます。全員を物品管理者にする設定もあります。',
  features: 'しばらく使わない機能（今は物品貸出）を止めたり、再開したりします。止めても記録と権限は消えません。',
  assignments: '部・局・課と役職の一覧と、委員の所属と役職を決めます。ひとりが複数の部署・役職を兼ねられます。Discord のロールは変わりません。変えられるのはマスター管理者だけです。',
  dayof: '医薬祭の当日の期間を決めると、そのあいだホームのいちばん上に「当日」の欄が出ます。本部からの連絡を書ける人（当日の発信者）もここで選びます。',
  loginmail: '委員ごとに、ログインに使えるメールアドレスを登録します。登録した人は、Discord や Bot が止まっていても、そのアドレスでログインできます。',
  login: '委員ごとの最後のログイン・最後のアクセスと失敗の回数、ログイン・登録の記録を見ます。身に覚えのないログインや、ログインできない人の原因を確かめるところです。',
  system: 'アプリが動いているサーバーの CPU・メモリ・ディスクの空きなどを見ます。アプリが遅い・止まるときの手がかりになります。',
  bank: '委員会の口座（GMOあおぞらネット銀行）の残高と入出金明細を、会計に取り込むための接続です。照会だけで、振込などはできません。',
  rollover: '役員が替わるときに、年に一度使います。団体の台帳と毎年の予定を次の年度に写し、残っているタスク・権限・引き継ぎの資料を確かめます。',
  directory: '試用の構成にだけある画面です。会員資格を外す・利用を止めるなどを模擬して、ログインへの影響を確かめます。',
};

/** The synthetic composition's 受信箱の権限 (AdminPanel) is another screen under the same key as the committee's メールの権限. */
const INBOX_ACCESS_HELP = '試用の構成の画面です。受信箱ごとに、誰が閲覧・編集できるかを決めます。';

export function partHelp(key: SettingsSection, o: { committeeMail: boolean }): string | undefined {
  if (key === 'mail' && !o.committeeMail) return INBOX_ACCESS_HELP;
  return PART_HELP[key];
}

/** The ticks of the mail and official LINE grants (MailAccessPanel), by its kinds. */
export const MAIL_TERM_TEXT: Partial<Record<'edit' | 'send' | 'review' | 'approval', string>> = {
  edit: '内部メモを追加できます。メールを読む・ラベルを付ける・担当者や対応状況を変えることは、これが無くても委員全員ができます。',
  send: 'その受信箱のアドレスを差出人にして、アプリからメールを送れます。',
  review: 'その受信箱から送る承認待ちのメールを見て、承認して送る・直す・差し戻すができます（自分が書いたメールは承認できません）。校閲者が 1 人でもいる受信箱では、送信権限の無い委員も「承認を依頼する」でメールを出せます。',
  approval: '送信権限があっても、その人がこの受信箱から送るメールは、必ず校閲者の承認を待ちます（1 年生など）。',
};

/** The official LINE has no approval: 校閲・承認必須 are never shown for it. */
export const LINE_TERM_TEXT: Partial<Record<'edit' | 'send' | 'review' | 'approval', string>> = {
  edit: '内部メモを追加できます。読む・ラベルを付ける・担当者や対応状況を変えることは、これが無くても委員全員（臨時スタッフを除く）ができます。',
  send: 'アプリから公式LINE でメッセージを送れます。',
};

/** The 部局 mark beside a tick: the same text as its tooltip, which a phone never shows. */
export const VIA_DEPARTMENT_NOTE = '「部局」の印は、部局に付けた権限で持っていることを表します。外すときは「部局ごと」の欄で外します。部局に付けた権限は、その部局の委員全員（あとから入った人も）が持ちます。';

/**
 * The ticks and choices of the other grants, by the key the panel names them with (the panel keeps the names, so a
 * name changes in one place). A key without a text is left out of the list of meanings.
 */
export const ACCOUNTING_TERM_TEXT: Partial<Record<AccountingPermission, string>> = {
  'accounting.view': '請求・入金の一覧を見て、CSV で書き出せます。',
  'accounting.confirm': '請求を作る・明細を取り込む・入金を確定することができます。確定できる人は、見ることもできます。',
  'accounting.filebox': '会計の「証憑」に、領収書・請求書の写真や PDF を入れられます。ほかの 2 つとは別に付けます。「会計を見る」が無い人は、自分が入れた証憑だけを見られます。',
};

/**
 * rental.loan, rental.issue and rental.admin on the server, as the panel combines them into one choice (rental/routes.ts:
 * loans and returns and the supplies need rental.loan; the issuer, the planned borrowers and the card history need
 * rental.issue; the ledger reset and taking over an unfinished issue need an administrator).
 */
export const RENTAL_ROLE_TEXT: Partial<Record<'none' | 'loan' | 'issue' | 'operator' | 'admin', string>> = {
  none: '物品の画面を使いません（タブも出ません）。',
  loan: '団体への物品の貸出と返却、消耗品の貸出と回収をします。',
  issue: '発行の画面で物品を台帳に登録してラベル（QR・カード）を作ることと、貸出予定（どの物品をどの団体に貸すか）の登録をします。',
  operator: '上の 2 つの両方です。',
  admin: '上の 2 つに加えて、物品台帳のリセットと、途中で止まった発行の引継ぎができます。',
};

/** What either of rental.loan and rental.issue allows (the READ routes of rental/routes.ts). */
export const RENTAL_COMMON_NOTE = '貸出・返却と発行・台帳変更のどちらか一方があれば、物品と団体を見ること、団体の登録、物品の情報の修正はできます。';

export const MANAGER_ROLE_TEXT: Partial<Record<AccessManagerRole, string>> = {
  none: '権限を付けることはできません（ふつうの委員）。',
  setter: 'この設定画面で、メール・公式LINE・会計・物品などの権限を付けられます。',
  master: '権限設定者を兼ね、さらに権限設定者とマスター管理者を選べます。権限設定者とマスター管理者のログイン用メールを変えられるのも、マスター管理者だけです。',
};

/** [name, meaning] for TermsHelp, in the order of the panel's own list, leaving out what has no text. */
export function termsOf<K extends string>(names: readonly (readonly [K, string])[], text: Partial<Record<K, string>>): [string, string][] {
  return names.flatMap(([key, name]) => (text[key] ? [[name, text[key]] as [string, string]] : []));
}
