# 本番切替手順：新しい DB（0001〜0065）への移行（Issue #47 / TD #7214138953 §A、#7219973419、#7221047349）

> **外部への連絡・問い合わせ・依頼は一切しない。age 鍵も要求しない。** 実行は Claude（H）が連続して行う。窓（停止〜有効化）の**中に人の操作はない**。Owner が窓の前に行うのは、Neon の画面でしか発行できないロールの秘密だけ（無ければ何もない）。
> 実装：`scripts/production-cutover-run.ts`（合成 PG：`npm run test:production-cutover`）。所要時間の数値は**実測ではない**（未実証）。束縛（env キー・ロール・プロジェクト）の正本は `CUTOVER_BINDINGS.md` / `cutover-bindings.json`。

## 0. 仕組み
- 既存の `neondb`（登録 0001–0064）は**そのまま残す**。削除・切り詰め・書き換えはしない。切替で変わるのは (a) 実行時ロールの LOGIN を止める（fence）、(b) DB の既定を読取専用にする、の 2 点だけ。
- 新しい DB `neondb_v65` を、実証済みの正規ブートストラップで 0001〜0065 まで構築する（0065 は最初から入る。owner の 42501 は起きない）。将来の migration 用に、休眠の NOLOGIN 管理ロールを残す（通常時 owner に executor 権限はなく、窓を開けたときだけ使える）。
- データを全行コピー（サーバー側テキストのまま。精度の欠落なし）し、全表の件数・内容ダイジェスト・sequence（`last_value` と `is_called`）・外部キーを照合して、一致したときだけ先へ進む。

## 1. 復旧の土台（混同しない）
| 項目 | 内容 | 独立バックアップか |
|---|---|---|
| **RETAINED_SOURCE_COPY** | 残してある `neondb` 自体。fence と読取専用の既定だけが変わる同一クラスタ内の複製。preflight が件数・ダイジェストを `retained-source-copy.json` に記録（24時間有効） | **いいえ** |
| 独立の復旧点 | Neon の復元ポイント、または復元ドリルの PASS（`pre-0065-recovery.json`、種別 `NEON_RESTORE_POINT` / `RESTORE_DRILL`） | はい（あれば `independentBackupEvidence: PRESENT` と別項目で表示。既定では窓の必須条件にしない） |

「retained source だけ」を独立した復元証拠と呼ばない。出力は `recovery: RETAINED_SOURCE_COPY` と `independentBackupEvidence: PRESENT|ABSENT` を別々に返す。

## 2. 戻れる範囲を決める「不可逆境界」
**境界＝ target の最初の有効化の直前**（`beforeEnableWrites`）。次の順で記録し、それ以降は**自動の rollback / recover は一切しない（前進修正のみ）**。
1. state に `activation: STARTED` を永続記録。
2. **target DB 自身**にマーカーを書き、読み戻す（DB コメント `zao-cutover-activation:STARTED:<時刻>`。owner が書け、誰でも読める）。
3. target の読取専用の既定を外す → 実行時ロールを LOGIN にする → （窓の外で）候補を promote する。

判定は常に**実 DB を読み戻して**行う。「データが source と同値」「LOGIN が 0」「接続が 0」は境界の代わりにならない（LOGIN→NOLOGIN に戻してデータが同値でも、境界後は拒否）。次はすべて「境界を越えた」と扱い、rollback も recover も拒否する（fail closed）：
- state の `activation` が無い（過去が不明）／`NONE` 以外
- state が `NONE` なのに DB にマーカーがある（不整合）
- マーカーを読めない
- state ファイルが無い・壊れている（`PHASE_REFUSED_NONE` / `STATE_INVALID` で停止）

境界の前なら、窓の失敗は自動で戻る（fence 解除を**読み戻して**確認できたときだけ「戻した」と報告。確認できなければ `RECOVERY_REQUIRED`）。クラッシュ後は `recover` が実 DB から安全に戻す。

## 3. コマンド（引数なし・固定コードで停止・再実行は拒否）
| コマンド | 内容 | 本番への影響 |
|---|---|---|
| `production:cutover-preflight` | 読取専用の測定（登録 64 本、権限、セッション数、処理中の仕事、全表ダイジェスト）。RETAINED_SOURCE_COPY を記録 | なし |
| `production:cutover-bootstrap-target` | 新 DB を作成し 0001〜0065＋団体ロール＋0059〜0063 の権限＋休眠管理ロール。読取専用のまま | なし（新 DB が増えるだけ） |
| `production:cutover-bindings-check` | env/ロール/プロジェクトの**メタデータ照合**（値は扱わない）。証拠 `bindings-check.json` を書く | なし |
| `production:cutover-live-binding` | 新 DB への**実接続**の同一性（host・ロール・DB・TLS）。証拠 `live-bindings.json` を書く | なし |
| `production:cutover-prewindow-check` | **窓の前の総点検**（下記）。READY のときだけ `state.prewindow.ready` を記録 | なし |
| `production:cutover-copy-and-switch` | **窓**：fence → コピー → 照合 → 【境界】→ 書込み可 → 実行時ロール LOGIN → 構造確認。`prewindow` が READY（2時間以内）でなければ**何も止めずに拒否** | **アプリの DB 接続が止まる（窓の間）** |
| `production:cutover-verify-target` | 読取専用の検証。**全件一致 PASS**（`CUTOVER_TARGET_FULLY_VERIFIED`）と**構造のみ PASS**（`CUTOVER_TARGET_STRUCTURE_ONLY_PASS`）を別の結果で返す | なし |
| `production:cutover-rollback` / `-recover` | 境界の**前だけ**。境界後は `ROLLBACK_REFUSED_ACTIVATION_STARTED` / `CUTOVER_FORWARD_FIX_ONLY` | 境界の前なら元に戻る |

### prewindow-check の項目（別々に表示し、混ぜない）
`sourceLive` / `inFlightWorkZero`（決済・通知・lease が 0）/ `targetReady`（構造 OK・LOGIN 0・読取専用・マーカー無し）/ `retainedSourceCopy` / `independentBackupEvidence`（PRESENT|ABSENT）/ **`bindingsMetadata`**（CONSISTENT|FINDINGS|NOT_CHECKED）/ **`liveBindings`**（PASS|FAIL|NOT_CHECKED）/ `canTerminateRuntimeSessions`。
**メタデータが一致していても、実接続の PASS ではない。** 本番ではメタデータと実接続の両方が 2 時間以内の PASS でなければ READY にならない。1 つでも欠ければ `blockers` に理由が出て、**fence しない**。

### 3b. 稼働後の前進移行（0068・0069・TD #7279893258）
有効化の境界の後は `apply-forward`（空の target 専用）は使えない。稼働中の target には `npm run production:cutover-apply-live-forward`（`apply-live-forward`）だけが使える。
- 適用できるのは **許可リスト（`LIVE_FORWARD_MIGRATION_IDS`＝0068・0069 のみ）** の移行だけ。0068 は owner 所有の `group_consistency()`、0069 は同じく `group_custody_stage_ok()` の本体の置換だけで、表・列・trigger・ロール・権限は動かさない（ACL の行は増えない）。
- 条件：状態が境界の後（ACTIVATED / COPIED_AWAITING_OWNER / FORWARD_FIX_ONLY）、DB に有効化マーカーがある、登録が正準計画の接頭辞（checksum 一致）。1 本の明示 READ WRITE 取引で適用し、全計画（69）を読み戻してから COMMIT。許可リスト外が未適用なら拒否。何度実行しても同じ結果（適用済みなら何もしない）。
- 適用後は構造 digest を記録し直し、`verify-target` の `schemaUnchanged` が以後も有効。
- 背景：本番の在庫は枠（provisional）のみで、ポールのカタログが無いため団体の仮押さえは枠の確保だけになる。0066 までの保護判定は枠を数えず、`GROUP_HOLD_NOT_PROTECTED` で全団体が拒否された。0068 は有効な枠の確保も保護として数える（解除・取消では枠が残らないことも判定）。
- 0069（方針B・ポールは在庫管理しない）：貸出段階（PREPARATION_FIXED→RENTAL_FIXED）の判定が「貸出中の数＝全品目の数」だったため、在庫管理しないポール（バリアント指定なしの仮想ポール、または有効な免除記録のあるポール）を含む団体は貸し出せなかった。0069 はそのポールだけを数から除く（他の条件・通常予約・権限は不変）。
- 0069（最終仕様・TD #7308675296）：ストックは全店共通の**数量プール**（総数＝スキー板とスキーブーツのうち多い方の総数＋30、長さ別・個体別の管理なし）。通常・団体とも日別に1人1本を引き当て、取消・解除・期限切れで戻る（判定は `pole-capacity.ts`、全体ロックの下）。0069 は owner 所有の関数 3 本（`group_consistency`・`group_custody_stage_ok`・`inventory_sync_pole_exemptions`）の置換のみ。通常予約の貸出ロール用 `rental_stage_guard` は executor 所有で owner 経路では置換できないが、本番の通常予約の貸出は `<db>_operations` 経由でこの判定の対象外（ローカル試験だけ試験用に置換）。推奨長さ（一般67〜70%・子ども70〜73%）はスタッフ画面のみで、予約・在庫の判定には使わない。
- ストックの貸出・返却の記録（TD #7332229813・DB変更なし）：ストックは貸出明細（`rental_loan_items`）を持たない数量なので、チェックアウト時に**準備記録（`rental_preparations` / `group_part_preparations` の `fit_evidence.poleHandover`）へ数量の貸出（OUT）を1要件1件で記録**し、スタッフが「ストックの返却を受領」を押すと RETURNED に更新する（`POST /api/custody/pole-return`、`RENTAL_RETURN`、行ロックで同時返却は一方のみ成功、再送は同じ結果）。注文の状態（受付済み／貸出中／一部返却／返却済み）は、この記録も貸出として数える。使うDB権限は既存の準備記録の `UPDATE(fit_evidence,version)` だけで、移行・権限・ロールの変更はない。数量プールの空きは予約の日付から導かれ、加えて実際の貸出・返却を反映する（0070、集計だけを返す所有者所有の関数 `pole_pool_adjust` / `pole_group_out`、既定ACL＝全ロールが呼べるが返すのは日別の増減と真偽のみで証跡の行は返さない）：期限を過ぎても未返却のストックは返却されるまで契約最終日の翌日以降も1つずつ占有し続け、返却済みのストックは返却日の翌日から契約終了までの占有を解放する。ストックが貸出中の団体は取消できない（`GROUP_LOANS_OUT`）。0070 は関数2つの追加だけ（表・ロール・権限・制約の変更なし）で、許可リストに加え、適用はこれまでと同じ `production:cutover-apply-live-forward`。貸出明細（実体）の制約と検証関数は実行者所有で、所有者の移行では置換できないため、貸出明細にはストックの行を作らない。返却専用端末は予約番号を入力して返却できる（`GET /api/custody/pole-state/...`、RENTAL_RETURN のみ）。団体のストック返却は団体の貸出画面から行い、実際の受領店舗（画面で選んだ店舗）を記録する。
- 0071（宿泊施設名・TD #7370809999）：`group_orders.accommodation_name`（NULL可、既定値なし、CHECKで1〜120文字・前後空白なし・制御文字なし）を1列追加するだけ。既存行は NULL のまま（画面は「未登録」、補完しない）、権限・トリガー・関数・ロールの変更なし（表単位の付与がそのまま新しい列に及ぶ）。稼働中DBへの前進適用の許可リスト（`LIVE_FORWARD_MIGRATION_IDS`）に入れ、`apply-live-forward` が1取引（lock_timeout 1.5秒）で適用する。通常予約は `rental_bookings.contact.accommodationName`（スキーマ変更なし）。新しいコードは列の存在を前提に読むので、**DBへの適用 → 本体の公開** の順に行う（旧配信は列を知らずに動き続ける）。
- 端末非依存の前進証跡（TD #7406630610）：切替の状態ファイル（`state.json`）を持たない端末では、`npm run production:cutover-recover-live-forward-evidence` が**本番DBから実測できる事実だけ**を専用の版付きファイル（`live-forward-state.json`、0600・原子的書込み、`state.json` とは別物）に記録する。実測するのは：DB identity と owner、target DB の有効化マーカー（厳格な日時・過去）、source にマーカーが無いこと、source 登録＝正準 0001〜0064・target 登録＝正準 0001〜0070 または全計画（checksum 全件）、source の既定 read-only・実行時ロール LOGIN 0・実行時 session 0、target の既定書込み可・LOGIN 集合が資格情報 16 件＋backup と完全一致（diagnostic・manager は NOLOGIN）、source/target の ACL 比較（verify-target と同じ）、境界後に開始した新鮮な定時バックアップの object を R2 から読み戻して暗号文 SHA-256 が一致すること。窓の履歴（fence の snapshot、source digest/行数、prewindow、switch manifest、有効化の監査記録）は**復元せず** `notRecovered` に列挙する。既存の `state.json` があればそれを維持し、証跡は作らない。証跡が存在する間は `apply-live-forward`・`verify-target`・この復旧コマンド以外（preflight / bootstrap / grants / apply-forward / prewindow-check / copy-and-switch / rollback / recover）はすべて接続前に拒否する。`apply-live-forward` は同じ排他（ファイル lock＋advisory 71820402）の下で全条件を**実行直前に再計測**し、記録後の変化（マーカー・登録の後退・スキーマ digest の変化）は拒否、許可リストの未適用分だけを従来どおり 1 取引で適用して全構造を確認し、新しい digest を記録する。適用の取引内・COMMIT の直前に、COMMIT が生む登録とスキーマ digest を証跡の `pending` に記録する。COMMIT 後に証跡の更新が途切れた場合だけ、次回は実測 digest が `pending` と一致するときに限り前進した登録を受理して何も適用せずに証跡を確定する（それ以外の登録の前進＝裸SQLや余分な変更は拒否し、digest を追認しない）。source の backup ロールが LOGIN 可能なら拒否する（現在の backup が source を dump していないことの確認。backup 結果に DB 名は記録されないため、境界後・2時間以内の成功 run と合わせた判定）。復旧コマンドの再実行も同じ判定で、適用が拒否する状態を「検証済み」とは報告しない。なお、登録がすでに全計画（71）の target で最初に証跡を取る場合、その時点の digest をそのまま記録する（正準の期待 digest は存在しないため、それ以前の変更の有無はこの証跡の証明範囲外。ACL 比較と構造確認は行う）。`state.json` と証跡が同じ端末に併存すれば矛盾として拒否し、証跡はシンボリックリンクを受理しない。main/Webhook の実接続はこのコマンドの証明範囲外（公開の attestation・読戻しで確認）。

## 4. 実行順序（H が連続して実行。窓の中に人待ちなし）
**窓の前（ダウンタイムなし）**
1. `preflight` → `bootstrap-target`（0001〜0065、executor 所有物を含む最後の移行まで）→ `install-target-grants` → `apply-forward`（0066 以降の owner だけで適用できる前進移行：0066 団体のウェア貸出、0067 手配者コミッションと請求書通知。既存 `neondb_v65` は 65 から 67 へ（0066 まで適用済みなら 0067 だけ）。再作成しない。登録・適用済み 0064/0065/0066 のバイトは不変）→ `verify-target`（構造。登録は正本の全計画 67 本と完全一致）。source の期待登録は常に 0001〜0064（固定）。0065 の ACL 差 23 行と 0066 の ACL 差 2 行は、それぞれ明示の固定集合で、ワイルドカードはない。0067 は既存テーブルへの列追加と owner 所有の既存関数の置換だけで、ACL の行を増やさない（試験で「追加された ACL 行は 0066 の 2 行だけ」を固定）。
2. 資格情報の発行（`npm run production:cutover-issue-credentials -- neondb_v65`。**最初の書込みの前に公開停止（hold）を置く**（`~/.zao-rental-cutover/publication-hold.json`。成功しても部分失敗でも残り、hold は 2 段階：`HELD`（何も公開できない。stage/post attestation は `CUTOVER_PUBLICATION_HELD` で、外部の読取りの前に FAIL する）と `PUBLICATION_AUTHORIZED`（正規の公開経路だけ可）。HELD→AUTHORIZED は手順 7c の `production:publication-hold-authorize`、削除は手順 9 の `production:publication-hold-release` だけ（post attestation の PASS 記録が無いと外せない）。webhook 候補は deploy の前に `npm run production:publication-hold-check` を実行する。**切替を断念する場合**（有効化の境界の前）は、公開を再開する前に、両 Vercel project の sink を旧 DB の値へ戻したうえで、`~/.zao-rental-cutover/publication-hold.json` を人が確認して削除する。release コマンドは境界の後でしか外せない）。各 sink の書込みは、直前のメタデータ・upsert 応答の更新時刻・直後の再読取（安定確認）に結び、他の更新や古い行は受理しない。`CUTOVER_BINDINGS.md` §4：Neon / Vercel / GitHub の既存認証、値は標準入力のメモリのみ）。実行前に両 Vercel project に Git 連携・deploy hook が無いこと（自動公開経路の不在）を確認し、単一実行ロックと明示 READ WRITE 取引で行う。再開は今回の write の正確な `updatedAt` に結合し、他者の更新は再発行する。**Owner の操作が要るのは「Neon の画面でしか発行できないロール」だけ。そのロールは失敗時にまとめて列挙し、窓の前に一度で依頼する**。それ以外は Owner の操作なし。
3. 両 Vercel プロジェクト（メイン・Webhook 専用）の env とバックアップ（GitHub 環境）を新 DB へ束縛。**環境変数は次のデプロイからしか効かない**ので本番は動き続ける。
4. `bindings-check`（メタデータ）と `live-binding`（実接続）。**READY になるのは、DB 名 1 件と role 名 11 件の非秘密値 12 件がすべて新 DB の値のときだけ**（次回のデプロイ用に窓前に切り替えておく。すべて旧値のままなら証跡は `PREPARING` で、prewindow は READY にならない）。
5. 候補（stage）を公開ドメインに付けずに配信しておく（現行 alias に影響なし）。
6. `prewindow-check` が `CUTOVER_PREWINDOW_READY` になること。ならなければその項目だけを直す（他の作業は続ける）。

**窓（Claude が連続実行。Owner の操作なし）**
7. `copy-and-switch`：fence → 最終コピー → 照合 → 境界を記録 → 書込み可 → 新 DB の実行時ロールを LOGIN（`neondb_v65_role_admin` 経由・Claude が実行。対象は資格情報 16 件と同一の単一定義で、`pay_diagnostic` は NOLOGIN のまま）→ 構造確認。
7b. 境界の後・書込み可の間に `npm run production:cutover-backup-switch -- neondb_v65`（`CUTOVER_BINDINGS.md`「窓の中のバックアップ切替」。activation の一時停止は**最初の設定変更から整合する 3 設定への復旧完了まで連続して保持**し、途中失敗・復旧失敗では混在設定のまま再開しない。確認する run は起動要求に結び付ける（event、dispatch の scheduled_at、ログ上の slot・object key・暗号文 SHA-256）。dump step が成功した新 DB の実行を確認してから旧ロールを封じ、新ロールの最終状態を読み戻す。ダウンタイムには含めない）。
7c. `npm run production:publication-hold-authorize -- neondb_v65`（境界の後・backup 切替の成功後。accepted main の clean checkout、有効化マーカー、書込み可、**`bindings-check POST_SWITCH` が CONSISTENT**（資格情報発行の開始時刻を基準）をすべて確認して、hold を `PUBLICATION_AUTHORIZED` にする。許可は**その accepted-main の sha に固定**され、別の sha の公開は引き続き拒否される。別の accepted-main sha（境界後の前進修正）は同じ authorize の再実行で再許可し、旧許可・候補・post 証跡を無効化する（hold は消えない））。
8. 候補の stage attestation（PASS が main 候補を 1 つに固定する）＋ 2 回の確認 → promote → post attestation（アプリがここで新 DB に接続する）。
9. `bindings-check ... POST_SWITCH`、`verify-target`、公開後の読取確認（readiness、ログイン、予約、在庫、団体の読取、`custodyLink: APPLIED`）。webhook 候補は作成後・promote 前に `npm run production:publication-hold-check -- webhook <dpl_id>`（この checkout が許可された sha と一致し、候補が webhook project の READY な production 候補であること）で固定する（引数なしの check は hold が無いときだけ 0。候補の固定は不変で、候補を作り直すときは `production:publication-hold-reauthorize -- neondb_v65` が固定・証跡を無効化する。候補は許可後に作られた webhook project 自身の READY production 候補で、まだ正式 alias を持たないものに限る）。ここまで通ったら `production:publication-hold-release -- neondb_v65` で公開停止を外す（条件：許可 sha と一致、post attestation の PASS 記録、両 project の正式 production deployment が固定した候補、有効化マーカーと書込み可、bindings POST_SWITCH CONSISTENT、**実際の検証結果**を判定する（終了コードではない）：verify-target は status が検証成功・sourceSha が許可 sha・登録が全計画（67）・schemaUnchanged、verify-group は**採用 target** を全計画（67）で検証して `PRODUCTION_GROUP_VERIFIED`・`custodyLink: APPLIED`・group ロール NOLOGIN。両 project の正式 alias（main と webhook の production ホスト）は alias 自体を読み戻して固定した候補と一致すること。満たさなければ拒否）。実接続（runtime・worker・receiver・backup）の確認は、verify-target が `serviceConnections: NOT_PROVEN_BY_THIS_COMMAND` と明示するとおり別の受入で、手順書の受入予定は実結果ではない。
9a. **webhook 候補の作り方と identity（release の前提）:** webhook 候補は accepted main の**クリーンな checkout** から、`vercel deploy --prod --skip-domain --meta releaseSha=<accepted-main の sha>` で作る（identity は CLI が記録した値だけで判定する。実測（CLI 68.0.0、2026-11-30）：CLI は常に `gitCommitSha`（40桁）を記録し、`gitDirty:"1"` はツリーが汚れているときだけ記録、**クリーンなときは `gitDirty` キー自体を書かない**（`"0"` は書かない）。したがって「クリーン」＝CLI の `gitCommitSha` が許可 sha と一致し、かつ `gitDirty` キーが完全に無いこと。`gitDirty` が `"1"`・`"0"`・null・空・不正値、`gitCommitSha` の欠落・不一致、`releaseSha`/`githubCommitSha` が存在して `gitCommitSha` と食い違う場合はすべて拒否。`--meta` で手動に付けた値は証拠にしない。pin の成功時に、CLI 版・候補 ID・sha・`gitDirty` キーの有無を非秘密の証拠 `webhook-candidate-identity.json` に残す）。pin は、この帰属が確認できない候補、正式 alias が**読めない**状態、すでに alias を持つ候補を拒否する。
9b. **release の受入（`production:publication-hold-release -- neondb_v65`。target は neondb_v65 固定）:** 従来の条件に加えて、`verify-target` が証明しない実接続を**非破壊**で確認する。(1) main の正式ホスト `/api/release` が許可 sha の build を返し、`/api/readiness` が READY。(2) webhook の正式ホスト `/health` が 200 かつ production クラス（identity は pin 済み候補との alias 一致）。(3) `production:cutover-backup-switch` が書く `.local/evidence/production-cutover/backup-switch.json`（実 run の object の暗号文ハッシュが R2 読み戻しと一致した後にだけ書く。target・時刻が今回の hold に結び付く）。(4) worker は pin 済み main デプロイについて、許可後に**独立した自然 tick が2回以上**完了したことを確認する。1 tick = プロバイダの function-invocation 記録（`vercel logs function-invocations --json`：HTTP 200、呼び出し元 `vercel-cron`）と、**同じ requestId** のランタイムログ行（`vercel logs --json`：`normal_worker_tick`、state=COMPLETED、`database`=neondb_v65、`roles`=その DB の dispatcher/truth/projection の3ロール名）の突き合わせ。同じ requestId は1回、30 秒未満の連続は1回として数える（`qualifyWorkerTicks`）。実形式は 2026-11-30 に本番 main の既存 tick で読取確認済み（invocation と log は requestId で結べ、log の `message` が tick の JSON）。(4b) receiver は正式ホストの応答が production クラスで、かつ**候補デプロイが実際に応答した**こと（served-by-candidate）を確認する。さらに `GET /health?db=1`（production クラスのみ。15 秒キャッシュ・同時 1 本）で、**候補自身**が実際に receiver ロールで移行先 DB に接続した事実を確認する：`deploymentId`=pin 済み候補、`db.user`=`neondb_v65_pay_receipt`、`db.database`=`neondb_v65`、クライアント側 TLSSocket が encrypted かつ authorized、`checkedAt` が許可後かつ直近。テーブルは読まず、何も書かない。候補の identity は releaseSha と clean 証跡（CLI が記録する `gitDirty=0`。自己申告のフラグは証跡にしない）で結ぶ。`verify-group` は**切替後**の状態を判定する：group ロールは正規の LOGIN 集合に含まれ、`groupRoleLogin: true` が成功条件（窓の前の NOLOGIN は prewindow の条件で、release には使わない）。

**窓の後**
10. 新規の団体入口は、貸出返却・通知・所有者復旧・在庫保護が揃ってから、正規の管理者操作で開く（本書の範囲外）。

## 5. 失敗したとき（段階別）
| 段階 | 状態 | 結果 |
|---|---|---|
| prewindow が READY でない | 何も止めていない | `PREWINDOW_REQUIRED` で拒否。項目を直す |
| fence 〜 コピー〜照合（境界の前） | 失敗 | **自動で戻る**。fence 解除を読み戻して確認できたときだけ戻したと報告。確認できなければ `RECOVERY_REQUIRED`（成功を主張しない）→ `recover` |
| 窓の途中でプロセスが落ちた（境界の前） | `WINDOW_OPEN`・`activation: NONE` | `recover`（または `rollback`）が実 DB から戻す。fence 前に記録した各ロールの LOGIN と DB 既定を**そのまま**復元 |
| 境界の記録後（書込み可・LOGIN・promote の途中を含む） | `FORWARD_FIX_ONLY` | **自動では戻さない**。source は fence のまま（二重 writer を作らない）。問題は新 DB 上で前進修正。旧に戻す場合は新 DB の差分の保全・整合を示す別の設計が要る |
| 成功 | `ACTIVATED` | 窓を再実行できない |
| ソース DB | 切替後も削除しない | 保持期間と削除は別途決める |

## 6. 未実証（実本番でのみ分かること）
- Neon 上で owner が実行時ロールのセッションを終了できるか（`pg_signal_backend`）。できなくても fence は残セッションが切れるのを最大 60 秒待ち、切れなければ境界の前に安全に戻る。
- SQL の `CREATE DATABASE` で作った DB への Neon API の接続 URI（`live-binding` が窓の前に確認する。取得できなければ窓に入らず、その範囲で正規経路を直す）。
- 実データ量での所要時間、Vercel の資格情報切替と公開の実機確認。
- 候補の**配信側の束縛**（新 DB の資格情報でアプリが実際に接続できること）は、実行時ロールが LOGIN になる窓の中でしか証明できない。`live-binding` はそれの代わりではない。

## 付録A. 窓前に追加した確認の範囲と、証明しないこと（TD #7223305214 / #7223508730）

### A-1. 独立復旧点（`production:cutover-backup-evidence`、prewindow-check で毎回オンライン再検証）
- **証明すること:** 定期バックアップ（GitHub Actions `production-backup.yml`）の直近の成功 run の `Run production backup` ステップが、**移行 0064 のコミット後に開始**し（= そのダンプは registry 64 を含む）、2 時間以内に完了し、暗号化オブジェクトの命名が、過去に復元ドリルが PASS した `restore-pass-pre-0064` と同一のパイプライン・同一形式であること。
- **証明しないこと:** **この run のバックアップを実際に復元したことは証明しない。** 復元には Owner の age 鍵が要り、再要求しない。復元の裏付けは、過去の pre-0064 ドリル（同一パイプライン）だけである。証跡ファイルの `restoreTested:false` がそれを明示する。バックアップ job の成功時刻だけを「全件復元できる」証拠とは扱わない。
- **実 object への結合（TD #7248999783 §1）:** object key は run の `created_at` ではなく、**`Run production backup` ステップのログに出る生産者の結果行**（`key`・暗号文 `sha256`・`bytes`・`generatedAt`）から取る。実 run では slot（scheduled_at）が created_at と数秒ずれる（2026-11-29 の実測：slot 01:17:11、created_at 01:17:13）。key が `generatedAt` から導出した値と一致しない、結果行が無い、hash/サイズが不正、slot が step の範囲と矛盾する場合は拒否する。R2 の暗号化 object を既存の読取専用ラッパーで取得できる場合は、その暗号文 SHA-256 がログと一致することも確認する（age 鍵は使わない・復元はしない）。保存済みの証跡は**その run 自身**（id 一致）が今も条件を満たし、保存した各項目が live から作り直した値と一致する場合だけ有効で、別の新しい run の成功では代替できない。tracking=on の場合も 0064 の canonical checksum を確認する。
- **読み戻しの比較値（初回の実読み戻しで判明した不具合の修正）:** 生産者の結果行の `sha256` は**平文**のハッシュで、保存された暗号文とは別の値である（`bytes` も平文のサイズ）。R2 から読み戻した暗号文のハッシュと比べるのは、結果行の **`ciphertextSha256`**（アップロードするファイルそのものを読んで計算。復号しない）だけである。このフィールドを出さない旧 run は不一致ではなく `BACKUP_CIPHERTEXT_HASH_NOT_LOGGED`（検証不能）で ABSENT になる。修正の取り込み後に、accepted main から手動実行したバックアップ run が最初の対象になる。
- 保存ファイルだけでは信用しない。手書きのファイル、別の run ID、失敗した run、0064 のコミット時刻が読めない場合は ABSENT で、prewindow は READY にならない。同一クラスタに残したソースの保持（RETAINED_SOURCE_COPY）は独立復旧点に数えない。

### A-2. 実接続の証明の範囲（prewindow の READY が意味すること）
- `production:cutover-live-binding` は **新 DB への owner 接続（host・role・DB・TLS）だけ**を証明する（`scope: TARGET_OWNER_CONNECTION_ONLY`）。
- 実行時ロール、receiver、worker、backup の資格情報での実接続は、ロールが NOLOGIN の間は確認できない（`runtimeCredentialsLiveBinding: NOT_VERIFIABLE_BEFORE_WINDOW(NOLOGIN)`）。候補 artifact の配信も窓前には確認できない。
- これらは**窓の中**で、LOGIN 付与の直後に stage attestation → 候補への 2 回の確認 → promote → post attestation で証明する。prewindow の READY は「窓前に確認できる項目が全部成立した」だけを意味し、全サービスの実接続 PASS を意味しない。

### A-3. 権限（ACL）の差分と `install-target-grants`
- 新 DB の bootstrap（`production-app-roles` の現行計画）と実本番の権限には、3 種類の差がある。**合計 29 件（source のみ 25、target のみ 4）**。
  1. **Neon 基盤の 14 件（説明のみ、適用しない）:** neon_superuser の database 権限 CONNECT/CREATE/TEMPORARY の 3、cloud_admin の public 既定権限（sequence の SELECT/UPDATE/USAGE の 3、relation の DELETE/INSERT/MAINTAIN/REFERENCES/SELECT/TRIGGER/TRUNCATE/UPDATE の 8）。Neon 自身が作る DB にだけ付く権限で、SQL の `CREATE DATABASE` では付かず、owner は付与できず、実行時の経路が使わない。説明は **正確な（種別・対象・grantee・権限・grant option）の固定リスト**で行い、「neon_superuser の全件」「既定権限の全件」「PUBLIC」を許す規則は置かない。業務表への neon_superuser の権限は説明されない。
  2. **不足 11 件（付与する）:** operations に `notification_due_normal`・`ops_refund_claim`・`ops_refund_observe`・`ops_refund_row` の EXECUTE、pay_projection に `payment_projection.normal_candidates`、pay_truth に `payment_reconciliation.claim_normal`、pay_dispatch に `payment_reconciliation.dispatch_normal` の EXECUTE、`public.provisional_model_bindings` の SELECT を group/hold/operations/pay_projection の 4 ロールへ。実本番の hotfix/activation installer が入れた権限で、無いと worker・返金・通知が動かない。**対象・権限・ロールを固定した計画（`TARGET_GRANT_PLAN`）を target にだけ**付与する（grantor は owner、owner が所有しないオブジェクトは拒否）。source の権限全体のコピーはしない。
  3. **target のみの 4 件（撤去する）:** `public.rental_preparations` の prepared_at/prepared_by/fit_evidence/version に対する operations の列 UPDATE。現行の bootstrap 計画（`production-app-roles.ts`）が付けるが、実本番の operations には一度も無かった。準備の書込み（`rental_preparations` の upsert）は `CustodyService` が custody ロールで行い（custody ロールは自分の列 UPDATE を持つ）、operations ロールの経路は読取のみで、実本番はこの権限なしで動いている。よって不要と判断し **target から REVOKE する**。`group_part_preparations`（0065 固有）の権限とは別で、変更しない。
- コマンド `production:cutover-install-target-grants`：target だけに 1 つの owner トランザクションで上の 2 と 3 を適用し、**同じトランザクション内**で (a) 構造ダイジェストが不変、(b) ACL の差分が計画と**ちょうど**一致、を確認してから COMMIT する。ロール・メンバーシップ・資格情報は変更しない。再実行しても何も変わらない。その後、source/target の ACL 全体を再比較して unexpected が 0 であることも要求する。
- **0065 の許容は object 名だけで決めない:** 0065 のオブジェクトに対する差も、(i) その DB のアプリロールか owner の通常権限であり、(ii) PUBLIC でなく、(iii) grant option でなく、(iv) 基盤ロールや他 DB のロールでない場合だけ説明される。それ以外は unexpected。
- **方向別の固定集合（TD #7248999783 4）:** source のみの差は Neon 基盤の 14 行だけ、target のみの差は 0065 の 23 行＋ 0066 の 2 行だけを説明とし、逆向き（0065/0066 の行が source 側、基盤の行が target 側）は unexpected。説明する行は**すべて存在すること**も要求する（不足も過剰も拒否）。最終の `verify-target` も同じ契約を使う。
- **prewindow-check と copy-and-switch の直前にも**同じ比較を行う。ACL に説明できない差があれば READY にならず、停止窓にも入らない。
- **schemaState ダイジェスト:** 計画の適用後の値へ更新するのは、構造ダイジェストが不変で、ACL の差分が計画と完全一致した場合だけ（上記の検査を通った場合のみ state を更新する）。基準値の単純な再登録で食い違いを隠すことはしない。
- **bootstrap 計画への反映:** `production-app-roles.ts` の 4 列 UPDATE の付与行と、11 件の欠落は、承認済みの bootstrap 計画（manifest/provenance）の中にある。計画そのものの改訂には manifest の再承認が要るため、この PR では**計画を変えず、installer で補正**している。次の新 DB でも同じ installer を `bootstrap-target` の後に実行すれば同じ結果になる（再発しない）。計画への恒久反映は別の承認つき変更として残る。
- **H の報告（12 + 17）と TD の実測（14 + 15）の違い:** 総数は同じ 29 件（source のみ 25、target のみ 4。または 基盤 14 + 業務 15）。H の内訳は、基盤の差を「source のみ」と「target のみ」の方向で数えた区分と、基盤か業務かの分類を混ぜていた誤りで、正しいのは **基盤 14（すべて source のみ）+ 業務 15（不足 11 = source のみ、追加 4 = target のみ）** である。

## 付録B. 運用の補足（独立レビューの指摘への対応）
- **資格情報発行のロック**（`.local/evidence/production-cutover/credentials.lock`）: 異常終了で残った場合、次の実行は `ALREADY_RUNNING` で止まる。実行中のプロセスが無いことを確認してから、このファイル1つだけを削除する（PID が書かれている）。状態ファイル `credentials-state.json` は消さない（再開の根拠）。
- **backup 切替の旧ロール**: 切替の最後に旧 backup ロールを封じる。窓の後に source へ戻す（rollback/recover）場合、source の backup は止まっているので、`arm(source)` に相当する再発行が必要。activation STARTED 後は FORWARD_FIX_ONLY で、backup だけ旧DBへ戻す処理はアプリの戻しとは別（新DBの backup 成功にはならない）。
- **target ロールの LOGIN 期限**: 新 backup ロールの LOGIN 期限は 130 分（次の定時実行を最大 80 分待つ場合も切れない）。成功後に `infinity` へ確定する。
