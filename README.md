# DeepAI Code 日本語UIパッチ（非公式）

[DeepAI Code](https://deepai.org/chat/ai-code)（Windows/Mac用デスクトップ・コーディングエージェント）のUIを日本語化する、**非公式のコミュニティパッチ**です。

> **これは何？** DeepAI Codeには言語設定がありません（v0.3.19時点）。このツールは、あなたのPCにインストールされたアプリ内のUI文字列を、日本語辞書で置き換えたアーカイブを生成して差し替えます。アプリ本体の再配布は一切行いません。

---

## 免責事項（必読）

- **非公式**です。DeepAI社とは関係なく、支持も受けていません。
- インストール済みアプリの `server.asar` を**書き換えます**。適用前に必ず自動バックアップを作成し、`restore` コマンドで元に戻せます。
- **アプリの自動更新で元に戻ります**。更新が入ったら再度 `apply` を実行してください（新しいバージョンは [versions.json](versions.json) での動作確認が必要です）。
- 適用は**自己責任**で。何か問題があれば `restore` するか、バックアップを手動で戻してください。
- DeepAI、DeepAI Codeは各権利者の商標です。

## 対応バージョン

| DeepAI Code | 状態 |
|---|---|
| 0.3.19 (Windows) | ✅ 動作確認済み |
| 0.3.20 (Windows) | ✅ 動作確認済み |
| 0.3.30 (Windows) | ✅ 動作確認済み |
| 0.3.36 (Windows) | ✅ 動作確認済み |
| 0.3.37 (Windows) | ✅ 動作確認済み |
| 0.3.44 (Windows) | ✅ 動作確認済み |
| 0.3.45 (Windows) | ✅ 動作確認済み |
| 0.3.50 (Windows) | ✅ 動作確認済み |
| 0.3.52 (Windows) | ✅ 動作確認済み |
| 0.3.53 (Windows) | ✅ 動作確認済み |
| 0.3.56 (Windows) | ✅ 動作確認済み |
| 0.3.58 (Windows) | ✅ 動作確認済み |
| 0.3.59 (Windows) | ✅ 動作確認済み |
| 0.3.19 (macOS) | 🧪 未検証（コードは対応済み。検証PR歓迎） |
| Linux版アプリ (.deb) | ✅ 動作確認済み（Ubuntu 26.04 / x64 / v0.3.56 で実測） |
| Linux版アプリ (AppImage) | ❌ 非対応（単一ファイル内部は書き換え不可。`.deb` 版をご利用ください） |

新しいバージョンが出たら `versions.json` を更新してPRをお願いします。

## 使い方

要件: Node.js 20以上（依存パッケージなし）。EdgeまたはChromeがあると適用前に起動試験が自動で走ります。

> **注**: アプリ v0.3.50 以降は `C:\Program Files\DeepAI Code\` にインストールされるため、**`apply` / `restore` は管理者権限の PowerShell から実行してください**（管理者シェルでは起動試験が失敗することがあります）。推奨フロー:
>
> ```powershell
> # 1) 通常権限でビルド＋起動試験
> node bin\patch.mjs build --out .\probe-test.asar
> node bin\patch.mjs probe --asar .\probe-test.asar
>
> # 2) 管理者権限で適用（試験済みなので probe をスキップ）
> node bin\patch.mjs apply --skip-probe
> ```

```powershell
# 適用（バックアップ作成 → 差し替え）
npx deepai-code-ja-patch apply

# 元に戻す
npx deepai-code-ja-patch restore

# 状態確認（インストール先・バージョン・対応可否）
npx deepai-code-ja-patch status
```

`apply` の動作:

1. インストール先を自動検出（見つからない場合は `--resources "C:\...\resources"` で指定）
2. バージョンが `versions.json` に無ければ**拒否**（`--force`で例外）
3. すでに適用済みなら、最新バックアップを自動復元してから構築します（手動の `restore` は不要）
4. DeepAI Codeが起動中なら**拒否**（完全に終了してから再実行）
5. あなたの `server.asar` からパッチ済みアーカイブを生成し、**全エントリのSHA-256を検証**
6. **起動試験**（ヘッドレスEdge/ChromeでUIを実際に起動し、JS例外を検査）— **合格するまで一切書き換えません**
7. バックアップ作成 → 差し替え → ハッシュ照合（不一致なら自動復元）

### Linux について

- **`.deb` 版（x64 / Arm）に対応**しています。UIは Windows と同一バンドルで、`/opt/DeepAI Code/resources/app.asar` 1本に収められています（Windowsの `server.asar` 相当）。CLIは自動で `app.asar` を検出してパッチします
- **AppImage 版は非対応**です（単一ファイル内部は書き換え不可）
- LinuxではElectronのasar改ざん検証が働かないため、ヒューズ検出時は警告のみ出します
- `/opt` への書き込みに権限が必要なため `apply` / `restore` は `sudo` で実行します
- **注意**: `sudo` 環境ではヘッドレス Chromium（snap版含む）の DevTools が開かず、probe が失敗することがあります。その場合は Windows 版と同じ2段階フローを使ってください:

  ```bash
  # 1) 通常ユーザーでビルド＋起動試験（probe用 chromium が必要: sudo snap install chromium）
  node bin/patch.mjs build --out /tmp/probe-test.asar
  node bin/patch.mjs probe --asar /tmp/probe-test.asar

  # 2) "skipped": false を確認してから sudo で適用
  sudo node bin/patch.mjs apply --skip-probe
  ```

- バックアップは `/opt/DeepAI Code/resources/ja-patch-backups/` に作成され、`sudo node bin/patch.mjs restore` で復元できます

### macOS について

- macOS版での動作はまだ検証されていません。動作確認・PRを歓迎します（`restore`で元に戻せます）

### 開発者向け

```powershell
node bin/patch.mjs build --asar <server.asar> --out <出力先>   # 適用せず生成のみ
node bin/patch.mjs build --asar <server.asar> --out <出力先>   # 起動試験つき
```

## 仕組み

- UIは `server.asar` 内の `apps/server/dist/client`（React SPA）にあり、英語がミニファイ済みJSに直接埋め込まれています（i18n機構なし）
- `dictionaries/*.json` のキー（英語の完全一致リテラル）を値（日本語）で置換して再パックします
- 実行時に生成される文字列（キーバインタイトル等）は `code-patches.json` の**コードパッチ**で対応（`_`始まりの辞書はコードパッチ用データ）

### 翻訳方針

- 内部タグと衝突する語（`Success` / `Failure` / `None` / `Some` / `Loading` / `Idle` / `Open` / `Closed` / `Span` / `Ended` / `Queue` / `Done` / `Encoding` / `Unknown` 等、Effectのタグ・コード比較に使う語）は翻訳しない。特に `None` はEffectのOption値タグとして送受信データに現れるため、翻訳するとサーバー環境スキャン等のRPC検証が壊れる（0.3.56で実害確認）
- UIっぽく見えて内部値として使われる語も翻訳しない（`check-tag-collisions.mjs` が機械検査します）:
  - `Error` — Sentry（エラー報告SDK）の例外型名・型比較に使われている。翻訳するとエラー処理が異常ループしレンダラーがクラッシュする（0.3.59で実害確認。「タブ分割 → Suggested の DeepAI クリックでアプリ全体が白紙化」の原因だった）
  - `Group` / `Terminal` / `Time` / `Remove` / `Default` — 正規表現パーサーライブラリのノード型（`type === `Group`` 等）
  - `Text` — クリップボードのレガシーMIME `setData(`Text`, ...)`
  - `Delete` — キーボードキー比較（`e.key === `Delete``）
  - `Settled` — 内部アクション名
  - `Process` — mermaid の `semanticName`
  - `Component` — React displayName のフォールバック識別子
- キーバインドの WHEN 条件式は**設定値そのもの**なので翻訳しない（下の対応表を参照）
- 製品名・フォント名・キー名（`SnapShots`、`Arial`、`Enter` 等）は原則原文

### WHEN 条件式 対応表（訳注）

キーバインド設定の「WHEN」列に表示される識別子は設定値そのものです。意味は以下の通り:

| 識別子 | 意味 |
|---|---|
| `常時`（元表記: `Always`）/ 空欄 | 常に発動 |
| `terminalFocus` | ターミナルにフォーカスがあるとき |
| `!terminalFocus` | ターミナルにフォーカスが**ない**とき（`!` = 否定） |
| `previewFocus` | プレビューにフォーカスがあるとき |
| `isDesktop` / `isWeb` | デスクトップアプリ / ブラウザー |

## 既知の制限

- **動的な文章**（`${...}`で名前や数値が挟まれる文）は翻訳できません
- **サーバー側で定義されるラベル**（思考レベルの `Medium` / `High` 等）は本パッチの対象外です
- ダブルクォート文字列（バッククォートを含む文）は対象外です
- 設定画面・主要UIはかなりカバーしていますが、チャット/スレッド画面の一部は未対応です
- 文言は機械的な完全一致置換のため、文脈によっては不自然な訳があります → PRで改善歓迎

## 辞書への貢献（PR歓迎）

1. `dictionaries/*.json` に `"English string": "日本語"` を追加（番号順ファイル、あとのファイルが優先）
2. **翻訳してはいけない語**に注意（上記の方針参照。誤追加はアプリを壊します）
3. `node bin/patch.mjs build --asar <server.asar> --out test.asar` で起動試験が通ることを確認してPR

## ライセンス

MIT — 詳細は [LICENSE](LICENSE) を参照。

## 最後に

DeepAI Codeに公式の多言語対応が実装された場合、本リポジトリはアーカイブします。そちらをご利用ください。
