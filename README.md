# AI USAGE MONITOR

Claude Code と Codex の利用率（5時間枠・週間枠）を、iPhone のホーム画面ウィジェットに表示するツールです。Claude Code は Fable枠も表示できます。Muse の週間枠も任意機能で表示できます。

- **PC（Windows）側の収集役**が、あなた自身のログインで利用率を集め、あなた自身の Private GitHub リポジトリに保存します。
- **iPhone（Scriptable）側のウィジェット**が、それを読んで表示します。

データはあなたの PC・あなたの GitHub・あなたの iPhone の中だけでやり取りされます。作者のサーバーには何も送りません。

## できること

- Claude Code と Codex の5時間枠・週間枠をゲージで表示（緑→黄→赤）
- リセット時刻の表示（5時間枠は時刻、週間枠は日付と時刻）
- 85%・100% に達したときの iPhone 通知、上限に届く時刻の予測
- 2時間以上古い値は「--」で隠す（古い値を最新に見せない）
- ウィジェット自身の自動更新（あなたのリポジトリの main から）
- Muse の週間枠表示（任意・表示オンオフ可）
- Claude Code の Fable枠表示（5時間・週間・Fable の3段表示、表示オンオフ可）

## 必要なもの

| | 必要なもの |
|---|---|
| PC | Windows 10/11、Node.js 22 以上、Git |
| AI | Claude Code（サブスクリプションでログイン済み）。Codex は任意 |
| GitHub | あなたの **Private リポジトリ。名前は `ai-usage-monitor`**（この名前で固定）。fine-grained トークン2本（下記） |
| iPhone | Scriptable（無料）。「設定 → モバイル通信 → iCloud Drive」をオン |

## 設置の流れ（概要）

1. GitHub に Private リポジトリ `ai-usage-monitor` を作り、このフォルダの中身を入れる
2. トークンを2本作る（どちらも対象はこのリポジトリだけ）
   - PC 用：Contents = Read and write
   - iPhone 用：Contents = Read-only
3. PC（PowerShell、このフォルダで実行）
   ```powershell
   .\Windows\Set-GitHubToken.ps1                                  # PC 用トークンを暗号化して保存
   .\Windows\Install.ps1 -Repo あなたのGitHub名/ai-usage-monitor   # status line と10分ごとのタスクを登録
   node bin\monitor.mjs doctor                                    # 状態を確認
   ```
4. iPhone：`widget/AI-Usage-v07.js` を Scriptable に追加（名前は `AI-Usage-v07`）→ メニューの「GitHub連携設定」でリポジトリ名と iPhone 用トークンを登録 → ホーム画面にウィジェットを置く
5. 通知を使う場合は、メニューの「通知のテスト」で iOS の許可を出す

## 取得のしかた

| 対象 | 方法 | 間隔 |
|---|---|---|
| Claude（ターミナル版 Claude Code） | 公式 status line の `rate_limits` | 応答のたび（約2秒で送信） |
| Claude（デスクトップアプリ・クラウド版） | 公式 CLI に短い確認リクエスト（`claude -p ok --model haiku`）を送り、`rate_limit_event` を読む | **任意**。`node bin\monitor.mjs claude-probe 30` で30分ごと、`0` で停止 |
| Codex | 公式 `codex app-server` の利用枠の読み取り（推論なし） | 10分ごと |

**Claude の確認リクエストは、あなたのサブスクリプションの利用枠をごくわずかに使います。** 1回あたり1%未満（API 換算で約0.0001〜0.0007ドル。キャッシュが効く通常時は約0.0001ドル）です。必要な場合だけ有効にしてください。

## Muse 表示（任意）

Muse 分は公式 API 連携ではなく、**あなた自身の Muse が自己申告で書き出す方式**です。送るのは週間%・リセット時刻・プラン・観測時刻だけです。

1. Muse 用に fine-grained トークンを1本追加する（対象はこのリポジトリだけ、Contents = Read and write、PC 用と分離、期限90日推奨）。トークンは Muse の接続設定（セキュア保管）に登録し、チャットに貼らない。
2. 自分の Muse に、1時間ごとに `data/muse-usage.json` へ `{"weeklyPercent": 数値, "weeklyResetAt": ISO8601, "plan": 文字列, "updatedAt": ISO8601}` を書き込むよう依頼する（数値は推測させない）。
3. ウィジェットのメニューで「Muse表示」をオンにする。

ファイルが無い、または2時間以上古い場合は「--」表示になり、Claude Code・Codex の表示は止まりません。

## Fable枠表示について

Claude Code 欄は「5時間・週間・Fable」の3段で表示します（中・大サイズ。小サイズは2段のまま）。

> Fable枠の値は、Claude Codeの公式な説明書きにない内部の項目から読んでいます。そのため、Claude Codeの更新で取れなくなる可能性があります。取れない場合はFable行だけ「--」表示になり、5時間枠・週間枠など他の表示は止まりません。Fable行が不要な場合は、メニュー「表示するAIを選ぶ」の「Claude Code の Fable 枠」でオフにできます。

- **取得の条件**：上の「Claude の確認リクエスト」を有効にしていること（`node bin\monitor.mjs claude-probe 30`）と、Claude Code が 2.1.347 以降であること（`claude --version` で確認、`claude update` で更新）。ターミナル版の status line だけでは Fable の値は取れません。
- **しくみ**：確認リクエストの `rate_limit_event` にある `usageScopes`（モデル専用の利用枠の一覧）から読みます。枠には名前が無く ID だけなので、どれが Fable の枠か分からないときだけ、同じ「ok」の確認を **Fable に1回だけ** 送り、その確認が数えられた枠の ID を PC に保存します（`.local-state/config.json`）。以後は普段の確認1回で読みます。Fable への確認は、失敗したときは1日に1回まで、Fable 専用の枠が無いと分かったときは1週間に1回までです。
- **「--」になるとき**：値が2時間以上古い、リセット時刻を過ぎた、確認リクエストがオフ、Claude Code が古い、プランに Fable 専用の枠が無い、Claude Code の更新で項目が変わった、のいずれか。理由は `node bin\monitor.mjs doctor` の Claude の行に表示されます（例：`Fable -- (no_scopes)`）。
- **表示のオンオフ**：ウィジェットのメニュー「表示するAIを選ぶ」→「Claude Code の Fable 枠」。オフにすると、Fable 対応前と同じ表示に戻ります。
- Fable の値は、通知・上限の予測・ヘッダーの状態表示には使いません。

## できないこと

- PC の電源が切れている間は更新されません。
- iPhone の Claude アプリで使った分は、次に PC で取得したときに反映されます（利用枠はアカウント共通）。
- PC 側は Windows 専用です（Mac・Linux は未対応）。

## コマンド

| コマンド | 用途 |
|---|---|
| `node bin\monitor.mjs doctor` | 設定と、取得した値の新しさを表示 |
| `node bin\monitor.mjs sync` | 今すぐ取得して送信 |
| `node bin\monitor.mjs claude-probe <分\|0>` | Claude の確認リクエストの間隔（0 で停止） |
| `node bin\monitor.mjs codex-path "C:\...\codex.exe"` | codex が PATH にない場合（ChatGPT アプリ同梱など）に場所を指定 |
| `.\Windows\Uninstall.ps1` | status line とタスクの登録を解除（元の status line に戻す） |
| `npm test` | 自動テスト（模擬データ） |

## 安全について

- トークンは PC では Windows の暗号化（DPAPI）、iPhone では Keychain にだけ保存します。コードやリポジトリには書き込みません。
- 非公式の API、Cookie、ログイン情報の流用は使いません。
- GitHub に送るのは利用率の数値・リセット時刻・観測時刻だけです。会話の内容などは送りません。
