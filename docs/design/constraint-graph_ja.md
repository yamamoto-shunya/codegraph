# 制約グラフ

CodeGraph は、プロジェクトがフィールドに課しているルールを読み取り、同じフィールドをレイヤー間で結びつけます。
1 つのルールを変更するときに、他のルールとの整合を確認できるようにするためです。AST から決定論的に読み取り、LLM は使いません。

## 読み取るもの

| レイヤー | 読み取り元 | `origin` |
|---|---|---|
| value | TypeScript/JS の `if` ガード(throw またはエラーステータスを返すもの) | `if-guard` |
| value | Zod チェーン、JSX の `<input>` 属性 | `zod`, `jsx-attr` |
| type | 文字列リテラルのユニオン型 | `union-type` |
| type | Kotlin Bean Validation(`@Size`, `@Min`, `@Pattern`, `@NotBlank` など) | `bean-validation` |
| value | Kotlin の `require` / `check` / `requireNotNull` / `when … else -> throw` | `require`, `check`, `when` |
| db | MySQL の `CREATE TABLE`、`ALTER TABLE`(ADD / MODIFY / CHANGE / RENAME / DROP COLUMN、ADD CHECK)、`DROP TABLE`、`RENAME TABLE` | `ddl` |
| db | jOOQ の `createField(...)` と `constraint(...).check(...)` | `jooq` |
| db | jOOQ が生成する enum クラス(`asEnumDataType` 列の許容値) | `jooq-enum` |

Python/Pydantic は読み取りません。

## データモデル

- ノード種別 `constraint`。id は `constraint:<hash>`。詳細は side table `constraint_metadata(node_id → nodes, metadata JSON)` に
  保存します(`nodes` に metadata 列が無いため)。`v_constraints` が両者を結合します。constraint ノードは、
  シンボルの一覧・検索のすべてから除外されます。
- エッジ: `constrains`(ルール → フィールドの所有シンボル)、`validates`(バリデータ → 検証される関数)、
  `deviates_to`(ルール → 違反経路を持つ関数)、`maps_to`(ルール ↔ ルール、レイヤー間)。
- 2 つの種別リストは追記のみで、`codegraph-kernel/src/buffers.rs` とバイト単位で一致させる必要があります。

## 抽出

`src/extraction/constraints/`。どちらのエンジンでも `extractFromSource` の内部で、2 回目のパースから実行します。
対象は、`mayHoldConstraints`(`shapes.ts`、テキストの読み取りのみ)がルールを持ちうると判断し、かつ 512 KB 未満のファイルだけです。
そのファイルでは、カーネルの raw バッファ高速パスをスキップします。Rust カーネルへの移植は**まだ行っておらず**、
今後の課題です。2 つのエンジンの出力比較(`kernel-tsjs-parity.test.ts`)は、constraint ノードを除いて行います。
DDL の列はシンボルにしません(テーブルごとに `id` という `field` を作ると、一般的な名前がリゾルバの曖昧さ上限を超えるため)。
テーブルもシンボルにしません。SQL ファイルが作るのは constraint ノードと `file` ノードだけなので、通常の `codegraph_explore` が
`.sql` のソースを表示することはありません。

読み取る規則: TypeScript のガード(上限が別ファイルの定数のときは、規則を読む時点でプロジェクト内の同名の定数から数値を取る。`exceedMaxRows: rows.length > 19` のように比較からフラグを立てる書き方もガードとして読む)、Zod と yup(`string().max(n)` は長さ、`number().max(n)` は上下限、`required()`、`oneOf`、`matches`。所有者はスキーマの変数名で、変数名が手がかりにならないときは、名前に意味のある最も近いフォルダ名)、ユニオン、JSX 属性、react-hook-form の `rules` / `register`、MUI の `inputProps` / `slotProps`、GraphQL の `input` のフィールド(必須か任意か。`.graphql`、`.graphqls`、`.gql`)、`yup.addMethod` で足したメソッドのパターン。Kotlin の Bean Validation、`require` / `check` / `when`、
Valiktor(`validate(X::p).hasSize(a, b)`、`isBetween`、`isNotBlank`、`isLessThan…`、`matches`、`isIn`。引数はリテラルか
同一ファイルの `const val`)。MySQL の列・CHECK・キー(`PRIMARY KEY`、`UNIQUE [KEY|INDEX]`、`ADD CONSTRAINT … UNIQUE`、
`CREATE UNIQUE INDEX` と、それらの `DROP`)。jOOQ の列・CHECK・enum と `createUniqueKey` のキー(定数は同一ファイルの
`createField` で列名に戻し、戻せない列を含むキーは捨てます)。キーは `ruleKind` が `unique` / `primary_key` で、
`keyColumns` と `keyName` を持ち、境界値は持たず、レイヤー間では結合しません。

## データベースの規則はどれが正か

`src/graph/constraint-tiers.ts`。テーブルごとに 1 つのソースだけを、次の順で採用します。

1. jOOQ(宣言しているすべてのテーブル。スキーマから生成され、コードがリンクする名前でもあるため)
2. スキーマスナップショットファイル(`schema-snapshot.sql` などのダンプ)。プロジェクトが持っている場合
3. マイグレーションをバージョン順(自然順: `V10` は `V9` の後)に畳み込んだ結果

キーも列と同じ規則に従います。列を削除すると、その列を含むキーも消えます。`DROP INDEX`、`DROP KEY`、`DROP PRIMARY KEY` はキーを取り除きます。

## レイヤー間の結合

`src/resolution/constraint-tier-synthesizer.ts`。`SYNTH_PASSES` に `constraintTierEdges` として登録しています。
同一性は `normalizedTarget`(`invoiceCode` も `invoice_code` も `invoice_code`)で判定します。汎用的な名前(`id`、
`status`、`name` など)は、owner が同じ意味を持つ場合(`InvoiceRequest` ~ `invoices`)にだけ結合します。
1 つのルールが結合する相手は最大 6 件です。エッジには `synthesizedBy: 'constraint-tier'` が付くため、合成の更新のたびに
全体が書き直され、sync 後も実際のファイルと一致します。ルールを持ちうるファイルは、合成の入力として扱います(`hasSynthesisPattern`)。

`src/graph/constraint-mismatch.ts` は、ルールとリンクから不整合をクエリ時に導きます。境界値や許容値の食い違いは `ERROR`、
DB に長さの制限があり、他のレイヤーに同じ制限が無い場合は `WARNING` です。owner が一致しない、多数のテーブルが共有する名前は報告しません。
jOOQ の enum 列は、`VARCHAR(n)` の保存幅ではなく許容値で比較します。

## MCP

`codegraph_explore` と `codegraph_impact` は `includeConstraints` と `summaryOnly` を受け取ります(どちらも既定は false で、
既存の回答は変わりません)。explore は、ソース回答を作る前に、予算の 25%(1,500〜6,000 文字)を確保します。
セクション(`src/graph/constraint-report.ts`)の並びは、不整合(確保枠の最大 3 分の 1)、DB → TYPE → VALUE の規則
(各レイヤーが最初の 3 件を先に取り、その後に残りを配分)、違反経路、バリデータとの結びつきです。省略した項目があれば、
末尾に Completeness Note を付けます。規則が 0 件でも `isError` にはせず、文を返します。秘密のような名前のフィールドは値を伏せます。
セクションの対象は、回答に含まれるファイルではなく質問(クエリの単語 `terms`)で決まります。規則が 40 件を超えるファイル
(スナップショット、長いマイグレーション)の規則は、そのテーブルやフィールドが質問に現れたときだけ表示し、残りは末尾の
1 行で件数を示します。質問が指すテーブル、または対象に規則があるテーブルは、回答にそのファイルが無くても、採用された
単一のソースが示す状態(キーを含む)を丸ごと表示します。`indexed_with_extraction_version` がエンジンより古いインデックスでは、
それを伝える 1 行を付け、再インデックス(ユーザーの判断)で取り込めることを示します。
explore の `summaryOnly` は、explore を実行せず検索で対象ファイルを決めます。explore を実行すると、渡していないソースが
配信済みとして記録されるためです。

## 既知の制限

- TypeScript の `if` ガードはノイズが多く(`i < 0` などの小さな比較)、件数では最大の `origin` です。
- `requireNotNull` は null 可否しか持たず、同名の列と結合します。
- 手書きの DDL パーサのため、`CREATE TABLE … LIKE`、パーティション句、トリガー、外部キーは扱いません。
- 値クラスの `value` への規則(`SegmentNameJa::value`)は、クラス名(`segment_name_ja`、`valueObject: true`)で名づけ、同じ名前の所有者の、末尾が一致するフィールド(`name_ja`)と結合します。yup の `.test(...)` / `.when(...)` のコールバックの中身は読みません(`customChecks` として印だけ付けます)。GraphQL の enum の値は比較しません。
  引数がリテラルでも同一ファイルの `const val` でもない場合は、その規則を読みません。
