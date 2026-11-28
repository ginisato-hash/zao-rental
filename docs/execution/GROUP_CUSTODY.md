# 団体予約の貸出準備・貸出・返却への接続（custody 接続）

正本: Issue #47 コメント 7197143646（B4「承認で正式予約へ昇格」「貸出は既存の物理割当・適合確認と既存正規の精算方針」「既存予約・カレンダー・用品詳細・貸出/返却・帳票に連携」、C の「確約未払い・現物未検品/fit不成立・正常貸出/取消・実入金なしrefund0」）を、Owner最新訂正 7197417902（現地精算のみ・確約=CONFIRMED・未精算 PAY_ON_SITE/UNPAID）で上書きした内容。
土台は `GROUP_INVITE_CORE.md`。土台の「既知の限界: custody は booking と payment_state=SUCCESS を要求するため団体の貸出はまだできない」を、この変更で解消する。

## 1. 設計の要点
- **通常予約の gate は不変**。通常の貸出検証（`rental_validate_loan`・0049）は一文字も変えていない。変更は「そのトリガが団体の行を見なくなる」だけ（`WHEN (NEW.group_part_id IS NULL)`）。通常予約は従来どおり booking + `payment_state=SUCCESS` が必要。
- 団体専用の経路を **別の型・別のDB検証関数・別のservice** で用意した。
  - 型: `rental_loan_items.group_part_id`（団体 part 由来）。`booking_id` と `group_part_id` は **どちらか一方のみ**（`rental_loan_subject` CHECK）。`hold_id` は part の hold を複写（既存の読み手が団体テーブルなしで約束を引ける）。
  - DB guard: `rental_validate_group_loan`（団体の貸出行専用トリガ）、`group_custody_stage_ok`（hold の段階遷移の唯一の判定）、`group_custody_hold_update`（団体 hold に対する custody の狭い例外）。
  - service: `CustodyService.groupOverview / groupByNumber / groupCheckoutView / groupPrepare / groupCheckout`。
- 団体の貸出許可条件（限定的・通常予約と分離）: 団体が `CONFIRMED` かつ `confirmation_basis=GROUP_ADMIN_APPROVED`、part が有効（`active`）、hold が `ACTIVE`・`payment_state=NONE`（**SUCCESS を偽造しない**）・`transfer_attention` なし。そのうえで、通常予約と **同じ物理規則** をDBで再検査する: 提示された完全期間の資産証人、準備済み fit 証跡（`ZAO_PREP_V2`）、約束（variant/model）一致、店舗境界（貸出店舗＝hold 店舗）、PAIR 保存、在庫ブロック・移動・制約、貸出時間帯。
- 精算は貸出条件ではない（現地で精算する）。画面と概況には「現地精算 / 未精算 / 確定税込額」を団体番号つきで一貫表示する。
- **架空の Square attempt / receipt / provider event / payment SUCCESS / booking は一切作らない**（単体試験とPG試験で、貸出・返却・取消の前後で件数が不変なことを検査）。

## 2. 状態と遷移（貸出段階）
```
GROUP_RESERVED --(groupPrepare: 現物確認の準備記録)--> PREPARATION_FIXED --(groupCheckout: 全品目を貸出)--> RENTAL_FIXED
```
- 団体が確約（CONFIRMED）される前（REVIEW_HELD / CHANGES_REQUESTED）、および解除（RELEASED）・取消（CANCELLED）後は、準備も貸出も拒否される（service は `GROUP_CUSTODY_NOT_ALLOWED` / `CHECKOUT_NOT_ALLOWED`、DBは `CUSTODY_CHECKOUT_INVALID` / `GROUP_HOLD_PROTECTED`）。
- 段階が進んでも hold は期限を持たず（`expires_at` NULL のまま）、`payment_state=NONE` のまま。`group_consistency` は確約済み団体に限り 3 段階を許す。
- 貸出済み（`state='OUT'` の品目が1つでもある）団体は **正式取消できない**（通常予約と同じ規則。service が `GROUP_LOANS_OUT`、DBも `group_order_guard` で拒否）。先に返却する。
- 返却は既存の返却受付（バッチ→スキャン→確認→検品）をそのまま使う。団体の品目は候補・受領一覧で団体番号つきに表示される。受領時の claim 解除・実位置更新・transfer_attention 付与・PAIR の検品プール移動は既存関数（`rental_apply_receipt`）が行い、団体 part の hold で動くよう 1 点だけ拡張した（booking が無い場合は `group_order_parts.hold_id`）。

## 3. 現物未検品・fit 不成立
- 準備（`groupPrepare`）は通常と同じ構造化確認（`recordPreparation`）を要求する: 装備確認、BSL（実測）、ブーツ・ビンディング適合、DIN 参考値（スキーヤータイプ申告が必要）、ポール選択。1つでも欠ければ貸出不可（`PHYSICAL_CONFIRMATION_REQUIRED` 等）。
- 準備に使う資産・割当は hold の claim と完全一致が必要（`EXACT_FULL_PERIOD_ASSIGNMENT_REQUIRED`）。
- **MANUAL_FIT_REQUIRED**（`group_members.fit` の `status` / `kind` / `fit.kind`）の利用者は、準備時に店頭の現物試着の確認記録（`manualFit`: 利用者キー・確認済み・記録）が **ちょうどその利用者分** 必要。不足/過剰は `MANUAL_FIT_CONFIRMATION_REQUIRED`、「適合せず」（confirmed=false）は `FIT_NOT_CONFIRMED` で準備できない。記録は準備証跡に保存され、DB（`rental_validate_group_loan`）が貸出行ごとに再検査する（`CUSTODY_MANUAL_FIT_REQUIRED`）。管理者の確約（`fitAcknowledgedMemberIds`）は商業予約の確約であって貸出許可ではない。

## 4. consumer 棚卸し
| consumer | 団体 part の扱い | 対応 |
|---|---|---|
| `rental_validate_loan`（通常の貸出検証） | 団体の行は見ない | トリガを `WHEN group_part_id IS NULL` に限定（関数本体は不変）。団体は別トリガ。 |
| `rental_stage_guard`（段階遷移） | booking が無い | 団体分岐を追加（`group_custody_stage_ok`）。通常分岐は 0049 と同一。 |
| `group_hold_guard` | custody は GROUP_RESERVED を更新できない | custody / operations の狭い例外（`allocation_stage`・`version`・`transfer_attention` のみ、段階は `group_custody_stage_ok` を満たす場合のみ）。 |
| `rental_apply_receipt`（受領） | booking 取得が STRICT で失敗 | 団体は part の hold を使うよう分岐。他は不変。 |
| `rental_inventory_blocks`（受領後の検品待ち・期限超過のブロック） | booking 結合で団体が消える（**再利用を許す危険**） | 団体分岐を追加（hold から約束期間を取得）。 |
| 割当プランナの custody 制約（`allocation.ts`） | booking 結合で団体が消える（同上） | `LEFT JOIN` + `coalesce(b.hold_id,l.hold_id)`。通常予約の結果は同一。 |
| `rental_return_*` / 検品 / `returns()` | loan 単位で booking 非依存 | 変更なし。表示に団体番号を付与（団体の loan がある時だけ団体テーブルを引く）。 |
| カレンダー（`calendar-service`） | loan が booking 結合で出ない | `LEFT JOIN`。団体の予定・貸出・返却済みバーに団体番号（読取権限がある接続のみ）。店舗範囲外では団体名は出さない。 |
| 用品詳細（`inventory-read`） | loan 単位 | 変更なし（団体の貸出も OUT / 未検品として出る）。 |
| 通常の予約一覧・帳票（`orders-service` / `reports-service` / `manifest-service`） | booking 起点 | **変更なし（団体は出ない＝二重計上しない）**。団体の一覧・明細は団体番号から（C2 の管理画面と `/api/custody/group/:id`）。集計は C3 担当。 |
| 取消（`cancelConfirmed`） | 実入金0なら返金0 | 既存。OUT の品目があれば拒否を追加。返金・provider 行は作らない（試験で件数不変を検査）。 |
| `rental_complete_no_pickup`（未受取の契約終了） | booking 起点 | 団体は対象外（fail-closed、下記の限界）。 |

## 5. API / 画面
- `GET /api/custody/group-number/G-000001`（団体番号）、`GET /api/custody/group/<groupId>`（親の内訳）、`GET /api/custody/group-part/<partId>`（1 part の貸出ビュー）、`POST /api/custody/group-prepare`、`POST /api/custody/group-checkout`。既存と同じ認可（`BOOKING_VIEW` + `RENTAL_CHECKOUT` + 貸出店舗の範囲、毎回DBで再確認）・Origin/冪等キー。連絡先（氏名・メール・電話）は返さない（団体名/番号・利用者ラベルのみ）。
- 画面: スタッフの貸出画面（`/staff/rentals`）に「団体予約の貸出準備・貸出（団体番号）」を追加（`GroupCustodyPanel`）。団体番号 → 内訳（パート・利用者・用品・fit フラグ・貸出状態、現地精算/未精算）→ パートを開く → 既存の準備ワークベンチ（＋店頭 fit 確認）→ 貸出。返却は既存の返却受付。

## 6. 試験表
| 区分 | 試験 | 内容 |
|---|---|---|
| 実PG | `npm run test:group-custody`（12項目、`tests/group/custody.ts`） | 団体番号つき内訳・精算表示、確約前/解除後の拒否（service と SQL 直叩き）、準備記録なし/誤割当/物理確認なしの貸出拒否、確約済み未払い団体の準備→貸出→同一キー再実行、貸出中の取消拒否（service/DB）、確約後 protection は custody 規則以外で解除不可、**通常予約は SUCCESS 無しで貸出不可のまま（回帰）**、booking と group の排他、返却（団体番号表示・PAIR 保存・未検品ブロック・allocator が団体 loan を見る・二重受領なし）、MANUAL_FIT（準備拒否・DB再検査）、取消（準備済み/未準備、返金0・artefact 件数不変）、権限/店舗境界/付与剥奪、他店受領 |
| unit | `tests/unit/group-custody.test.ts`（5） | fit 述語、団体検証関数の条件（SUCCESS を受け入れない）、通常検証の無変更、service に支払 artefact の書込みが無いこと |
| 回帰 | `test:group` `test:custody` `test:wear` `test:late-pickup` `test:preparation` ほか | 結果は PR 本文 |

## 7. 限界・NOT_RUN（推測で緩めず fail-closed）
- **ウェア（WEAR_JACKET/PANTS）の貸出・返却**は 0066（下記「2026-11-28 ウェアの接続」）で接続した。0066 未適用のデータベースでは団体のウェア貸出・返却は `GROUP_WEAR_NOT_ACTIVATED`（409）で閉じ、団体の gear 貸出・返却は従来どおり動く（ウェアの在庫確保 wear_claims は団体の取消まで残る）。
- 未受取のまま契約終了（`rental_complete_no_pickup`）、貸出後の交換（amend/exchange）は団体では未対応（fail-closed）。団体の変更は承認 amend（確約前）のみ。
- 通常の予約一覧（`orders-service`）・帳票・マニフェスト（明日の準備表）は booking 起点のため団体は出ない。団体の内訳は団体番号の概況（API/画面）から。親の二重計上は発生しない（団体行は booking 集計に入らない）。
- 受領時の既存仕様: プール型（ポール）の受領は同じプールを使う他の約束に `transfer_attention` を付ける。団体の GROUP_RESERVED hold にも同じ付与が起きる（解放はされない）。付与された hold は再照合まで準備・貸出できない（`GROUP_CUSTODY_NOT_ALLOWED`）。
- 実ブラウザ試験（団体パネル）は **NOT_RUN**（型・lint・ビルドのみ）。
- 本番: custody 役割への団体テーブルの SELECT（`group_orders` `group_order_parts` `group_members` `group_payments`）と `group_part_preparations` の SELECT/INSERT/UPDATE(列)、operations 役割への同様の読取、および `rental_validate_group_loan` の所有者変更は、0064 適用時の正規 role delta 手順に含める必要がある（開発用 `scripts/custody-roles.ts` / `scripts/operations-roles.ts` には追加済み、本番DBへの適用は行っていない）。本番の custody 接続自体は従来どおり未接続（`DEVELOPMENT_CUSTODY_NOT_CONNECTED`）。
- 0064 を直接編集した（未適用・未merge のため）。`config/production/bootstrap-source-manifest.json` の 0064 の sha256 と `tests/fixtures/rewind-0064.ts`（0064 適用前の旧定義への巻き戻し）を更新した。

## 2026-11-27 分割（Owner決定・選択肢A）：団体コア 0064 と 貸出接続 0065
- 本書が述べる「貸出接続」（`rental_loan_items` の `group_part_id`/`hold_id`、`group_part_preparations`、`rental_validate_group_loan`、団体対応の `rental_apply_receipt`/`rental_stage_guard`/`rental_inventory_blocks`、完全な `group_custody_stage_ok`/`group_custody_hold_update`/`group_order_guard`/`group_consistency`）は、**`0065_group_custody_link.sql` に移した**。`0064_group_order_core.sql` は executor 所有オブジェクトに一切触れず、本番の `neondb_owner` だけで適用できる（`tests/operations/production-0057-owner-apply.ts` の実測）。
- 本番は 0064 だけで動く（0065 は特権経路が決まるまで未適用）。その間、団体の貸出・準備・返却の画面/API（`GroupCustodyPanel`、`CustodyService` の団体メソッド）は、DB の実体（列・準備表・検証関数・有効なトリガ。`packages/core/src/group/custody-link.ts`）から 0065 未適用を検知して **`GROUP_CUSTODY_NOT_ACTIVATED`（409）で閉じる**。環境変数は使わない。通常の個別貸出・返却・カレンダー・割当は group の列を読まず、影響を受けない（`ZAO_TEST_CUSTODY_LINK=0` の両状態試験）。
- 0064 のみの状態でも、通常の返却が団体 hold に付ける `transfer_attention`（上の「受領時の既存仕様」）は通る（`group_custody_hold_update` の 0064 版は stage を動かさない）。団体 hold の stage 変更は 0064 では常に拒否される。
- 本番の権限（custody/operations の団体表 SELECT・準備表、executor の SELECT）は 0065 側の権限であり、0064 の導入道具（`production-group-delta.ts`）は付与しない。`verify-group` は 0065 が登録されていれば別枠で読む（構造と、0065 が要る権限の完全一致）。
- 試験用の巻き戻し: `tests/fixtures/rewind-0065.ts`（0064 のみの状態）、`rewind-0064.ts`（0065 → 0064 → それ以前）。


## 2026-11-28 ウェアの接続（0066 `0066_group_wear_custody.sql`）
- **帰属**: `wear_loans.booking_id` を NULL 可にし、`group_part_id`（団体 part）と `hold_id`（part の約束）を追加。`wear_loan_subject` CHECK で「通常予約 XOR 団体 part」（団体は hold_id 必須・amendment なし）。団体は `UNIQUE(group_part_id, requirement_key)`。架空の booking / SUCCESS / Square 行は作らない。
- **DB gate** `wear_validate_group_loan`（owner 所有 SECURITY DEFINER、`wear_loans` の団体行 INSERT 専用トリガ）: 団体 CONFIRMED + `GROUP_ADMIN_APPROVED`、part 有効、hold ACTIVE・`payment_state=NONE`・`transfer_attention` なし・段階 PREPARATION_FIXED/RENTAL_FIXED、part の準備記録（同店）、約束（member/family/variant）一致、貸出店舗＝受取店舗、pool 店舗・variant・ready、期間全日分の claim、貸出時間帯、`RENTAL_CHECKOUT` の店舗権限。`wear_group_loan_complete`（遅延制約トリガ）: part の全ウェア行を同一トランザクションで貸出（半端な貸出は COMMIT で拒否）。
- **数量の二重計上防止**: 「貸出済み claim は論理保護から除く」判定を、通常予約は従来どおり（予約の貸出が1つでもあれば）、団体は「その hold の同じ requirement の loan」で行う。`wear_pool_guard` / `wear_claim_guard` / `provisional_receipt_claim_guard`（owner 所有）を CREATE OR REPLACE、`wear-capacity.ts` / `WearService.overview` の SQL も同じ述語（0066 未適用時は従来 SQL）。
- **取消**: 未返却のウェア（`returned<quantity`）がある団体は取消不可（service `GROUP_LOANS_OUT`、DB `group_order_guard`）。ウェアのみの part も保護済みと見なす（`group_consistency` が wear_claims / wear_loans を数える。0064/0065 は装備 claim だけ数えるためウェアのみ part は確約できなかった）。
- **service/API/画面**: `WearService.groupSummary/groupLoans/groupReceipts/groupCheckout`（operations 役割、BOOKING_VIEW + RENTAL_CHECKOUT/RETURN の店舗範囲、冪等キー・Origin）、`GET /api/wear/group-part|group-loans|group-receipts?partId=&store=`、`POST /api/wear/group-checkout`。団体パネルに「このパートのウェアを貸出」、ウェア画面は「団体パートID」で既存の返却（受領・別店舗・検品/清掃・バッチ）をそのまま使う。
- **owner のみで適用可能**: executor 所有物（`rental_validate_loan` / `rental_validate_group_loan` / `rental_apply_receipt` / `rental_stage_guard` / `rental_complete_no_pickup` / `ops_*`）に触れず、GRANT/OWNER TO なし、既存 ACL 不変（`wear_loans` は表単位 ACL なので新列は継承）。`tests/wear/group-custody.ts` の最初の check が実PGで定義・所有者・ACL の同一性を検証する。
- **試験**: `npm run test:wear`（`tests/wear/group-custody.ts`）。巻き戻し fixture: `tests/fixtures/rewind-0066.ts`（`rewind-0065` が先に 0066 を戻す）。
- **未実施/限界**: ブラウザ画面試験は NOT_RUN。団体の帳票・マニフェスト・予約一覧は従来どおり booking 起点（ウェア行は出ない。集計 `reports` の pickups/returns の wearPieces には団体分も入る＝gear の items と同じ扱い）。
