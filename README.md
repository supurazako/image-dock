# Image Dock

自分の画像と動画のための個人用ライブラリです。画像は共有用の公開URL、動画は普段は非公開で保存し、必要なときだけ共有URLを発行できます。

- URLコピー：Discordなどでリンクを共有
- アップロード後に画像名を変更可能。公開URLは変わらず、ライブラリ上の表示と検索対象だけが変わります
- Markdownコピー：Dynalistなどへ `![](URL)` として貼り付け
- 画像コピー：PNGに変換してクリップボードへ。Xなどへ画像を貼り付ける用途（アニメーションは静止画）
- 静止画はWebP化、縦横比を維持して長辺2560px以内に縮小、EXIFを除去。透過を維持
- アニメーションGIF／WebPは元ファイルを配信。変換・縮小・メタデータ除去は行わない
- HEIC（iPhone写真など）は `heif-convert` のFFmpegデコーダでデコードしてWebP化。元のHEICは原本として保存
- 原本はPCの `data/originals/YYYY-MM-DD/ID.ext` に非公開で保存
- 動画は `/videos` の別ページ。非公開R2バケットへ保存し、MP4（H.264）に変換。元ファイルは変換後に削除
- 動画はブラウザからR2へ直接アップロードし、ダウンロードは期限付きURL。Tunnelの100MB制限を通らない
- 変換済みのMP4は「再変換しない」チェックでそのまま保存可能。二重圧縮を避けたいとき用
- 動画は変換後に「共有する」で公開URLを発行可能。共有停止・動画削除で公開コピーを削除
- Cloudflare Access認証、JWT署名・issuer・audience・有効期限の検証、同一Originの書き込み制限

## 認証：Cloudflare Access

管理画面のログインはCloudflare Accessに任せます。アプリ独自のパスワード・ログインAPI・セッションCookieはありません。

1. Cloudflare Zero TrustでSelf-hostedのAccessアプリケーションを作成し、管理画面の `upload.supurazako.com` 全体を対象にします（パスによる保護漏れを作らない）。
2. Allowポリシーで自分のメールアドレスなど、利用者を限定します。Cloudflareアカウント、メールのワンタイムPIN、設定済みのGoogleなどのIdPを利用できます。
3. チームドメインと、そのアプリのApplication Audience（AUD）Tagを確認します。
4. `.env` に以下を設定します。これらは公開識別子であり、パスワードではありません。

```dotenv
AUTH_MODE=access
APP_ORIGIN=https://upload.supurazako.com
CF_ACCESS_TEAM_DOMAIN=https://YOUR_TEAM.cloudflareaccess.com
CF_ACCESS_AUD=YOUR_APPLICATION_AUD_TAG
```

Accessが付ける `Cf-Access-Jwt-Assertion` をCloudflareの公開鍵（JWKS）で検証します。RS256署名・チームissuer・アプリaudience・期限を検証し、ヘッダーのメールアドレスだけでは認証しません。公開鍵はキャッシュし、鍵のローテーション時に更新します。設定不足では起動しません。トークンがない／無効な場合は管理画面・静的アセット・API・ローカル配信ファイルを401で拒否します。

Accessは `img.supurazako.com` のR2画像には付けないでください。外部サービスから参照する画像は公開し、操作用ホストだけをAccessで保護します。ローカル保存モードの画像をAccess保護された管理画面ドメインから配信しても、外部サービスからは表示できません。

ログアウトはCloudflareの `/cdn-cgi/access/logout` を利用します。認証期限が切れたらページを再読み込みして再認証してください。

公式手順：[Access JWT検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

## 起動

Node.js 24以降（node:sqliteを利用）。このPCではNode.js 26で検証しています。動画機能には `ffmpeg` と `ffprobe`、HEIC対応には `heif-convert` と `libheif-plugin-ffmpegdec` も必要です。

```bash
cd ~/workspace/image-dock
npm ci
cp .env.example .env
chmod 600 .env
```

HEIC対応のため、Debian/Ubuntuでは `sudo apt install libheif-examples libheif-plugin-ffmpegdec` を実行して `heif-convert` とFFmpegデコーダプラグインを用意します。PATHやプラグインディレクトリが標準外の場合は `.env` の `HEIF_CONVERT_PATH` / `LIBHEIF_PLUGIN_PATH` に絶対パスを設定してください。

Access・R2・Tunnelの設定を行ってから `npm start` で起動し、`https://upload.supurazako.com` を開きます。Cloudflare Access側でログインした後にライブラリが開きます。

### localhostでの開発

Accessを通さずローカル開発する場合だけ、`.env` に以下を明示します。

```dotenv
AUTH_MODE=local
APP_ORIGIN=http://localhost:3080
HOST=127.0.0.1
STORAGE_MODE=local
```

`npm start` 後、`http://localhost:3080` を開きます。このモードにはログインはありません。loopbackのHTTP Origin・待受ホスト・接続元・Hostヘッダーを制限し、公開ホスト名でのリクエストは拒否します。公開運用では必ず `AUTH_MODE=access` に戻してください。Tunnel側でもlocalhostへHostを書き換えて開発モードを公開しないでください。

既存のローカル画像URLはR2に切り替えるだけでは移行されません。

## R2と独自ドメイン

1. Cloudflare R2でStandardのバケットを2つ作成します。
   - `image-dock`：画像用。公開カスタムドメインを接続
   - `video-dock`：動画用。非公開のまま、公開ドメインは接続しない
2. `image-dock` のCustom Domainsに `img.supurazako.com` を接続。管理画面と画像のホスト名は分けてください。
3. 両方のバケットにObject Read & WriteできるR2 APIトークンを作成します。
4. `.env` を設定。

```dotenv
STORAGE_MODE=r2
R2_ENDPOINT=https://YOUR_ACCOUNT_ID.r2.cloudflarestorage.com
R2_BUCKET=image-dock
R2_VIDEO_BUCKET=video-dock
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
PUBLIC_BASE_URL=https://img.supurazako.com
APP_ORIGIN=https://upload.supurazako.com
MAX_VIDEO_BYTES=5368709120
```

APIキーはPC側のみで使用し、ブラウザには送信しません。保存キーは8文字の英数字ID（例：`https://img.supurazako.com/Ab3dE9xK.webp`）で、アップロードごとに新しいURLになります。期限付き署名URLは使いません。ファイル名を変えても既存URLは変化しません。

以前の日付＋UUIDのURLもR2上に残しているため、共有済みのリンクはそのまま使えます。ライブラリ内のURLだけを短い形式へ移行する場合は `node --env-file=.env scripts/shorten-r2-urls.js --apply` を実行します。

### 画像コピー用のCORS

URL共有・画像表示だけでなく「画像をコピー」を使う場合は、R2バケットのCORSを設定してください。`deploy/r2-cors.json` のホスト名を実際の管理画面に置き換えて、バケットのCORS policyへ設定します。カスタムドメインですでにキャッシュされた画像はパージが必要な場合があります。

```json
[
  {
    "AllowedOrigins": ["https://upload.supurazako.com"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 3600
  }
]
```

ブラウザのクリップボードAPIはHTTPSまたはlocalhostで使えます。貼り付け先の対応によって挙動が異なります。Dynalistは「Display images inline」をオンにしてください。外部URLのプレビューは貼り付け先の仕様にも依存します。

### 動画用のCORS

`video-dock` バケットには、管理画面から直接PUTできるCORSを設定します。`deploy/r2-video-cors.json` のホスト名を実際の管理画面に置き換えてください。

```json
[
  {
    "AllowedOrigins": ["https://upload.supurazako.com"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

## 動画

`/videos` ページで動画をアップロードし、一覧からダウンロードできます。通常は `video-dock` の非公開バケットに保存し、共有しない限り公開URLは発行されません。

1. `ffmpeg` と `ffprobe` をPCにインストールします。
2. `video-dock` バケットを作成し、公開アクセスとカスタムドメインを有効にしない。
3. `deploy/r2-video-cors.json` のCORSを設定。
4. `.env` の `R2_VIDEO_BUCKET=video-dock` と `MAX_VIDEO_BYTES` を設定。

アップロードはブラウザからR2へ**presigned PUTで直接**送信します。Tunnelを経由しないため、Cloudflareの100MBリクエスト上限を受けません。アップロードURLの有効期限は12時間です。長い動画は変換に時間がかかり、変換中はCPUを使用します。アップロード完了後、サーバーが原本をR2から取得し、MP4（H.264／AAC、長辺1920px、CRF 23）に変換します。**変換版だけを保存し、元ファイルは変換成功後に削除します。** 変換に失敗した場合は原本を残すので、一覧の「再試行」からやり直せます。動画を削除すると、原本と変換版の両方をR2から削除します。

変換済みのMP4をそのまま保存したい場合は、アップロード前に「変換済みのMP4は再変換せず、そのまま保存する」をオンにします。サーバーはffmpegで再変換せず、R2内で最終キーへコピーするだけです。5GB上限とMP4形式は通常アップロードと同じです。

ダウンロードはAccess認証を通したうえで、5分間有効なpresigned URLへリダイレクトします。バケット自体は非公開なので、URLを知っているだけでは一覧できません。

### 動画を共有する

変換が完了した動画の一覧で「共有する」を押すと、公開用のコピーを `image-dock` バケットの `shared-videos/` に作成します。公開URLは次の形式です。

```text
https://img.supurazako.com/shared-videos/<20文字のランダムID>.mp4
```

- 共有URLはCloudflare Accessの外にあり、URLを知っている人は誰でも視聴・ダウンロードできます
- 「リンクをコピー」でURLをコピーできます
- 「共有停止」で公開コピーを削除し、元の非公開動画だけを残します
- 動画を削除すると、非公開ファイルと公開コピーの両方を削除します
- 公開コピーは `Content-Disposition: inline`、キャッシュ5分で配信します。共有停止後も、外部サービスのキャッシュには少しの間残る場合があります

共有動画は `img.supurazako.com`（R2公開カスタムドメイン）経由で配信されます。個人の共有用途を想定しており、大量配信や動画ホスティング用途はCloudflareの規約・プランに注意してください。

変換中の一時ファイルは `data/video-work-*` に置かれ、完了時に自動削除されます。`MAX_VIDEO_BYTES` の初期値は5GBです。5GBを超える動画はmultipartアップロードが必要なため、現在は扱えません。

## Cloudflare Tunnel

既存のTunnelを使うか、新しい名前付きTunnelを作り、Public hostnameを以下に設定します。

- ホスト名：`upload.supurazako.com`
- サービス：`http://127.0.0.1:3080`

ローカル管理のTunnelを使う場合の設定例は `deploy/cloudflared.example.yml`。`deploy/cloudflared.yml` にコピーし、Tunnel ID・credentials-file・ホスト名を自分の値に置き換えてください。`deploy/cloudflared.yml` はGit対象外です。既存の設定を上書きせず、必要なingressだけ追加してください。`APP_ORIGIN` はブラウザで開くHTTPSのURLに完全一致させ、`AUTH_MODE=access` とAccessのチーム・AUDを設定してアプリを再起動します。

サーバーは初期設定で127.0.0.1だけで待ち受けます。管理画面の認証はCloudflare Accessで行い、アプリ側でもJWTを検証します。画像用ドメインには認証を付けないでください。動画用バケットには公開ドメインを付けず、presigned URLだけを使います。

## 常駐

`deploy/image-dock.service` を `~/.config/systemd/user/image-dock.service` にコピーし、Node.jsのパス・WorkingDirectoryが自分の環境に合うことを確認してから：

```bash
systemctl --user daemon-reload
systemctl --user enable --now image-dock
journalctl --user -u image-dock -f
```

ログアウト後も起動するにはユーザーのlinger設定が必要です。Tunnel側も別途常駐させます。このリポジトリでは既存のサービス・Tunnel設定を自動変更しません。

## 設定・保存とバックアップ

- `MAX_DIMENSION=2560`：静止画の最大辺（64〜16384）
- `WEBP_QUALITY=85`：WebP画質（1〜100）。非可逆圧縮。スクリーンショットの文字など、用途に合わせて調整してください
- 小さい画像は拡大しません。WebPが元画像より大きくなる場合もあります
- 1枚20MB、入力8000万画素まで。同時アップロード処理は2件
- `HEIF_CONVERT_PATH=heif-convert`：HEICのデコードに使うコマンド。PATHにない場合は絶対パス
- `HEIF_DECODER=ffmpeg`：HEICのデコーダ。libde265は10-bit 4:4:4のタイル画像で色が壊れることがあるためFFmpegを使う
- `LIBHEIF_PLUGIN_PATH=`：`libheif-ffmpegdec.so` が標準のプラグインディレクトリにない場合の場所
- `MAX_VIDEO_BYTES=5368709120`：動画1本の上限（初期値5GB、最大5GB）
- `VIDEO_THREADS=0`：ffmpegのスレッド数。0は自動。`8`などにすると変換中もPCを操作しやすい
- `R2_VIDEO_BUCKET=video-dock`：動画用の非公開R2バケット
- `data/library.sqlite`：画像名・公開URL、動画名・変換状態・サイズ・日時
- `data/originals/`：画像の加工前原本（PNG・JPEG・WebP・GIF・HEIC）。メタデータも含めてそのまま残るため非公開で保管
- `data/images/`：ローカル保存モードの配信ファイル
- `data/video-work-*`：動画変換中の一時ディレクトリ。完了時に自動削除
- `.env`：秘密情報。Git対象外。画像・動画データもGit対象外

`data/` 全体をバックアップしてください。稼働中のSQLiteはSQLite backup APIなどで整合性のあるバックアップを取るか、アプリを停止してからコピーします。R2への保存成功後にSQLiteへの記録が失敗した場合、履歴にないオブジェクトが残ることがあります。

セッション期間や許可するユーザーはCloudflare Accessのアプリケーション・ポリシー側で管理します。

R2モードでは画像本体をR2へ置くため、PC停止中も既存画像の参照は可能です。動画のダウンロードはpresigned URLの発行が必要なため、PCが起動している必要があります。アップロード・履歴操作にはPCが必要です。

## 検証

```bash
npm test
npm audit --omit=dev
```

Accessで保護された画面・API・配信、Origin制限、画像形式の検証、WebP変換、原本保存、履歴の永続化、動画のpresign入力検証とCSP、HEICからWebPへの変換と原本保存をHTTP経由で確認します。JWTの署名・issuer・audience・期限・nbf・必須claimの拒否と、開発モードのloopback制限も検証します。動画は実際のR2でアップロード・MP4変換・ダウンロード・原本削除まで確認済みです。DNS・Tunnel接続とブラウザのクリップボード動作は、それぞれの環境設定後に確認が必要です。

## このPCで使用する公開先

- 管理画面：`https://upload.supurazako.com`（Cloudflare Access必須）
- 動画ページ：`https://upload.supurazako.com/videos`（Cloudflare Access必須）
- 画像配信：`https://img.supurazako.com`（R2公開バケット）
- 動画保存：`video-dock`（R2非公開バケット。公開ドメインなし）
- 共有動画：`https://img.supurazako.com/shared-videos/...`（共有したコピーだけ公開）
- 再利用するTunnel：`supurazako-local`（IDは `.env` の `CF_TUNNEL_ID`）
- Tunnel専用のingress：`deploy/cloudflared.yml`（Git対象外。`deploy/cloudflared.example.yml` から作成）
- 常駐設定：`deploy/image-dock-tunnel.service`

AccessとR2が未設定の状態では公開用サービスを有効化しないでください。既存の `~/.cloudflared/config.yml` は書き換えず、上記の専用設定で管理画面ホストだけを配信します。同じTunnelを別の設定で同時起動するとルーティングが不整合になるため、このTunnelのコネクターは専用サービスから起動してください。

### Cloudflare設定の進捗

管理画面用Accessアプリと、Cloudflareアカウント（またはメールのワンタイムPIN）でログインできる再利用ポリシーを作成済みです。CloudflareのリソースIDは `.env` に、設定の記録はローカルの `data/cloudflare-state.json` に保存しています。どちらもGit対象外です。

R2バケット `image-dock`、画像用カスタムドメイン、CORS、管理画面用DNSルートを設定済みです。動画用の非公開バケット `video-dock` と、ブラウザから直接PUTするためのCORSも設定済みです。`image-dock.service` と `image-dock-tunnel.service` はユーザーsystemdで自動起動を有効にして稼働しています。lingerも有効です。現在の `.env` は `AUTH_MODE=access`、`STORAGE_MODE=r2` です。

管理画面のAccessログインへの転送と、直接アクセスの認証拒否を確認済み。隔離した試験用HTTPリスナーから実際のR2へ画像をアップロードし、公開ドメインからWebPを取得・復号、CORS応答も確認しました。動画も同じく実R2へpresigned PUTし、CORSプリフライト、MP4変換、期限付きURLからのダウンロード、原本削除まで確認済みです。共有も、公開コピー作成、Accessなしでの公開URL取得、共有停止後の公開コピー削除まで確認済みです。Cloudflareのブラウザログイン後の一連の操作は、本人による確認が必要です。ライブラリに「接続確認.png」という試験画像を1枚登録しています。

現在のS3認証情報は設定用APIトークンから公式の方法で導出しています。そのトークンを失効・更新する場合は、先にアプリのS3認証情報も差し替えてください。認証情報は `.env` だけに保存し、Gitには含めていません。

HEIC変換用の `heif-convert` はこのPCの `~/.local/bin/heif-convert`、FFmpegデコーダプラグインは `~/.local/lib/libheif/plugins/libheif-ffmpegdec.so` に配置し、`.env` の `HEIF_CONVERT_PATH` / `HEIF_DECODER` / `LIBHEIF_PLUGIN_PATH` から参照しています。

## デザイン

AppleのHuman Interface Guidelinesの[レイアウト](https://developer.apple.com/design/human-interface-guidelines/layout)、[タイポグラフィ](https://developer.apple.com/design/human-interface-guidelines/typography)、[色](https://developer.apple.com/design/human-interface-guidelines/color)、[マテリアル](https://developer.apple.com/design/human-interface-guidelines/materials)を参考にしています。

ライブラリを中心に、サイドバー、検索・追加ツールバー、画像グリッドを配置。システムフォント、明確な文字階層、ニュートラルな背景、主要操作だけの青色を使用します。補助のコピー形式はメニューにまとめ、ダークモード・狭い画面・キーボード操作・動きの低減にも対応しています。動画ページはファイル単位の行リストで、変換状態とダウンロードを表示します。ネイティブのLiquid Glassを再現するものではなく、Web上で控えめな半透明ツールバーを使っています。
