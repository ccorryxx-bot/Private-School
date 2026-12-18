# Runbook — Private School (owner ops)

Admin လုပ်ငန်းအားလုံး **main bot** တွင်သာ လုပ်သည်။ Admin မဟုတ်သော user ကို bot က
အကြောင်းမပြန်ဘူး (လျှို့ဝှက်ချက် မဟုတ်ပေမယ့် စည်းကမ်းအဖြစ် ထိုအတိုင်းထားသည်)။
Deploy အဆင့်များ: `apps/worker` တွင် `npm run deploy` (Worker) နှင့်
mini app (`private-school-app`) သည် **GitHub Actions** (`.github/workflows/deploy-app.yml`)
ဖြင့် main သို့ `apps/miniapp/**` push ရောက်တိုင်း auto-deploy ဖြစ်သည် (D22) — manual လုပ်စရာမလို။
Fallback (manual): `apps/miniapp` တွင် `VITE_API_BASE=https://private-school-api.ccorryxx.workers.dev`
ကို inline သတ်မှတ်ပြီး `npm run build` ပြီးနောက်
`npx wrangler deploy --name private-school-app --assets dist --compatibility-date 2025-09-01`
(mini app — config file မရှိသော assets-only worker; `VITE_API_BASE` မပါဘဲ build လုပ်လျှင် prod app
ပျက်သည် — `.env` ကို commit မလုပ်ပါ); `apps/admin` တွင်
`npm run build` ပြီးနောက် (`.env` ရှိ `VITE_API_BASE` ကို စစ်ပါ)
`npx wrangler deploy --name private-school-admin --assets dist --compatibility-date 2025-09-01`
(admin dashboard — assets-only worker)။ Migration အသစ်ရှိလျှင်
worker deploy မတိုင်မီ `npx wrangler d1 migrations apply private-school --remote`
ကို အရင် မောင်းပါ။

Admin dashboard သည် main သို့ `apps/admin/**` push လျှင် `.github/workflows/deploy-admin.yml`
ဖြင့် auto deploy ဖြစ်သည် (D41; mini app နှင့် secret `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
`API_BASE` တူတူသုံး)။ အထက်ပါ `private-school-admin` command သည် fallback သာ ဖြစ်သည်။

> `<...>` သည် ဖြည့်ရမည့် တန်ဖိုးဖြစ်သည်။ SQL များကို မပြောင်းလဲမီ အမြဲ
> `SELECT` ဖြင့် အရင်စစ်ပါ။

---

## 1. Top-up confirm / reject (နေ့တိုင်း)

မှတ်ချက် (wallet model, 2026-12-09): **ဗီဒီယို ဝယ်ခြင်းကို admin က confirm လုပ်ရန် မလိုတော့ပါ။**
User က balance ရှိလျှင် ချက်ချင်း ဝယ်နိုင်ပြီး စျေးကို balance မှ ဖြတ်သည်။
Admin က confirm/reject လုပ်ရသည်မှာ **Top Up** (balance ထည့်ခြင်း) နှင့် wallet မတိုင်မီက
legacy pending payment များသာ ဖြစ်သည်။

1. Bot တွင် `/pending` — စောင့်နေသော top-ups (`Pending top-ups:`) နှင့် legacy pending
   payments စာရင်းနှင့် Confirm/Reject buttons ပေါ်လာမည်။
2. **Wallet app (KBZPay/WavePay) တွင် txn id ကို အရင် တိုက်စစ်ပါ** (ငွေဝင်ရောက်မှု၊ ပမာဏ၊ အချိန်)။
3. Top Up မှန်လျှင် **Confirm** ခလုတ် (`tc:<id>`) သို့မဟုတ် `/tconfirm <topup id>` —
   balance ကို တစ်ကြိမ်တည်း ထည့်ပြီး user ကို "Top-up confirmed. Balance: N MMK." ပို့သည်။
   မှားလျှင် **Reject** ခလုတ် (`tr:<id>`) သို့မဟုတ် `/treject <topup id>` — balance မထည့်ပါ။
4. Legacy per-video pending payment (wallet မတိုင်မီက တင်ထားသော row) ရှိသေးလျှင်
   **Confirm/Reject** (`cf:<id>` / `rj:<id>`) သို့မဟုတ် `/confirm` `/reject` ကို သုံးပါ။
5. တစ်ခါ ဆုံးဖြတ်ပြီးသော top-up/payment ကို ထပ်နှိပ်လျှင် "already decided" ဟုသာ ပြပြီး
   balance/status/author မပြောင်းဘူး (နှစ်ယောက် ပြိုင်တူ နှိပ်လည်း တစ်ကြိမ်သာ အကျုံးဝင်သည် —
   top-up credit သည် တစ်ကြိမ်တည်း ဖြစ်သည်)။
6. User ကို bot message ပို့သည် — သို့သော် မပို့မိလျှင်လည်း mini app က state poll လုပ်ပြီး
   balance/entitlement ကို မှန်ကန်စွာ ပြပေးသည်။
7. Player ၏ Pay ခလုတ်မှ စသော Video pay ကို admin confirm လုပ်လျှင် ဗီဒီယိုကို အလိုအလျောက် ဝယ်ပေးသည်
   (အောက်က D33 အပိုင်း ကြည့်ပါ)။ Top Up ကိုမူ balance ထဲ ထည့်ပေးရုံသာ ဖြစ်သည်။

မှတ်ချက် (D33): Reject သို့မဟုတ် auto-cancel ဖြစ်သော request ၏ txn id ကို user က **ပြန် submit လုပ်နိုင်သည်**
(txn id တစ်ခုကို pending/confirmed row တစ်ခုတည်းတွင်သာ သုံးခွင့်ရှိသည်၊ legacy entitlement txn နှင့်လည်း မထပ်ရ)။

### Admin dashboard queue + auto-cancel (D33)

- Dashboard (`/admin` app) ၏ထိပ်တွင် **ငွေလွှဲ အတည်ပြုရန်** စာရင်း ရှိသည်။ Card တစ်ခုချင်းတွင်
  Account name (+ @username/id), Provider (KBZ Pay / Wave Money), Txn id, Amount,
  Video pay ဖြစ်လျှင် Video အမည် + Tier (Classic/Honors/AI Generation) + Profile photo နှင့်
  ကျန်ချိန် (mm:ss) ပါသည်။ ၅ စက္ကန့်တစ်ကြိမ် refresh လုပ်သည်။ **Confirm / Reject** သည် bot ၏ `tc:`/`tr:` နှင့်
  တူညီသော exactly-once decision ကို သုံးသည် (`decided_by = 0` = dashboard)။
- **Layer နှစ်ခု**: (1) Balance ခလုတ်မှ ဝင်လာသော **Top Up** — Confirm လုပ်လျှင် balance ထဲ ထည့်ပေးသည်။
  (2) Player ၏ ဝါဝါ Pay ခလုတ်မှ ဝင်လာသော **Video pay** — ပမာဏသည် ဗီဒီယိုဈေး (server က ဖတ်သည်)၊
  Confirm လုပ်လျှင် ထည့်ပေးပြီး **ထိုနေရာတွင်ပင် ဗီဒီယိုကို ဝယ်ယူပေးသည်** (ledger: topup +N, purchase −N,
  balance မပြောင်း)၊ user ၏ mini app က ထို ဗီဒီယိုသို့ ပြန်ရောက်ပြီး blur ပျောက်ကာ ဆက်ကြည့်သည်။
  ဝယ်လို့မရလျှင် (ဥပမာ ဗီဒီယို ပွင့်နေပြီးသား) ငွေကို balance အဖြစ်သာ ထားသည် — ငွေမပျောက်ပါ။
- **10 မိနစ်အတွင်း ဆုံးဖြတ်ခြင်းမရှိလျှင် auto-cancel** (`status = 'cancelled'`, `decided_by` NULL)။
  Cron မလို — user poll၊ admin queue ဖတ်ချိန်၊ decide ခေါ်ချိန်တို့တွင် sweep လုပ်သည်။ Cancel ပြီးသော row ကို
  admin က Confirm လုပ်၍မရတော့ပါ (\"auto-cancelled\" ဟုပြသည်)။ User ၏ mini app တွင် Reject/auto-cancel နှစ်ခုလုံး
  **Declined Your Request** alert ကို ၅ စက္ကန့်ပြပြီး auto ပျောက်သည်။
- Deploy: `db/migrations/0013_direct_pay.sql` သည် `deploy-worker.yml` ဖြင့် production D1 သို့ အလိုအလျောက် apply
  ဖြစ်သည် (topups table ကို rebuild လုပ်သည်၊ row အားလုံး ကူးယူသည်)။ Deploy မတိုင်မီ D1 export/backup ယူထားပါ။

## 2. Ban / unban

```
/ban <tg_id>
/unban <tg_id>
```

Ban လုပ်လိုက်သည်နှင့် နောက် request တိုင်းတွင် 403 banned ရသည်: catalog, state,
progress, `/play`, `/pay`, `/topups`, `/wallet` အပါအဝင်။
**ရှိပြီးသား stream token** သည် token TTL (entitled/blur ≤ 2 နာရီ၊ preview ≤ 15 မိနစ်) ကုန်သည်အထိ ဆက်အလုပ်လုပ်နိုင်သည်
— stream endpoint ကို ban check မလုပ်ပါ (token signed ဖြစ်ပြီး သက်တမ်းတိုသောကြောင့်)။
ချက်ချင်း ရပ်ချင်ပါက TTL ကုန်သည်အထိ စောင့်ပါ (မိနစ်အနည်းငယ်သာ)။

## 3. User / stats စစ်ရန်

```
/user <tg_id>     — user အချက်အလက်၊ totals, Balance: N MMK
/stats            — Users / Pending / Pending top-ups / Active / Videos အရေအတွက်
```

## 4. Extra bots (id only — token မတောင်းပါ)

```
/bots             — မှတ်ထားသော bot ids စာရင်း (active အရေအတွက် / 20)
/remove_bot <id>  — bot ကိုပိတ်ပါ (records မဖျက်ပါ)
/sync_menu        — menu buttons ကို ပြန် sync လုပ်ပါ
```

စည်းကမ်းများ: token **ဘယ်တော့မှ** မပို့ပါနှင့် (ရောက်လာလျှင် စနစ်က ဖျက်ပြီး ပယ်ချသည်);
extra bot များကို Telegram API call လုံးဝ မခေါ်ပါ; စုစုပေါင်း live bots 20 ကန့်သတ်သည်
(main အပါ)။ Extra bot မှ mini app ကိုဖွင့်လျှင် `?b=<bot_id>` ပါသော link ဖြင့်
ဖွင့်ရပြီး Ed25519 signature ဖြင့် verify လုပ်သည်။ Bot အသစ်ထည့်ခြင်း flow အတွက်
`/add_bots` command ၏ ညွှန်ကြားချက်ကို လိုက်နာပါ။

## 5. Refund (manual — wallet ပြန်လွှဲပြီး D1 တွင် status ပြောင်းရန်)

အလိုအလျောက် refund မရှိပါ (ဆုံးဖြတ်ချက် A4)။ Wallet model တွင် refund = **balance
ပြန် credit လုပ်ခြင်း + ledger entry** ဖြစ်သည်။ အဆင့်များ:

1. **Wallet app မှ ငွေကို အရင် ပြန်လွှဲပါ။** D1 ကို နောက်မှ ပြင်ပါ။
2. Refund လုပ်မည့် row ကို အရင် စစ်ပါ:

   ```sql
   SELECT id, tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at
   FROM entitlements WHERE id = <entitlement id>;
   ```

3. Window မစတင်သေးသော active (သို့မဟုတ် legacy pending) ကို ပယ်ချရန်:

   ```sql
   UPDATE entitlements SET status = 'rejected' WHERE id = <id> AND status IN ('pending','active');
   ```

4. 24h window စတင်ပြီးသော active ကိုပိတ်ရန် — `expired` ပြောင်းပြီး expiry ကို
   လက်ရှိအချိန်အဖြစ် သတ်မှတ်ပါ (မိနစ်အတွင်း token TTL ကုန်သည်အထိ ရနိုင်သေးသည်):

   ```sql
   UPDATE entitlements
      SET status = 'expired', expires_at = <now_epoch>
    WHERE id = <id> AND status = 'active';
   ```

   `<now_epoch>` = လက်ရှိ unix seconds (PowerShell:
   `[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()`)။
5. **Balance ပြန် credit + ledger entry** — balance မှ တကယ် ဖြတ်ထားသော ဝယ်ယူမှုကိုသာ
   ပြန်ပေးပါ (`amount` = entitlement amount; legacy pending ကို refund လုပ်လျှင် ဤအဆင့်ကို
   **မလုပ်ပါနှင့်** — ငွေ မပေးချေရသေးပါ):

   ```sql
   UPDATE users SET balance_mmk = balance_mmk + <amount> WHERE tg_id = <tg_id>;
   INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
   VALUES (<tg_id>, 'refund', <amount>,
           (SELECT balance_mmk FROM users WHERE tg_id = <tg_id>),
           'manual', <entitlement id>, <now_epoch>);
   ```

   Reject မှားသော top-up ကို ပြန်ပေးချင်လျှင် `topups` status ကို `'confirmed'` ပြောင်းပြီး
   အထက်ပါ credit + ledger ကို လုပ်ပါ (kind `'topup'`, ref_type `'topup'`,
   ref_id = topup id, amount = topup amount)။
6. Reconciliation — user တိုင်း၏ `users.balance_mmk` နှင့် ledger အနှစ်ချုပ် တူရမည်:

   ```sql
   SELECT u.tg_id, u.balance_mmk, COALESCE(SUM(w.amount_mmk), 0) AS ledger_sum
     FROM users u
     LEFT JOIN wallet_entries w ON w.tg_id = u.tg_id
    GROUP BY u.tg_id
   HAVING u.balance_mmk != COALESCE(SUM(w.amount_mmk), 0);
   -- row မရှိလျှင် အားလုံး ကိုက်ညီသည်
   ```

7. အထက်ပါ `SELECT` ကို ထပ်မေးကြည့်ပါ။ User က mini app တွင် နောက် poll တွင်
   အပြောင်းအလဲကို ချက်ချင်း မြင်ရမည်။
8. Refunded txn id ကို ပြန်၍ မသုံးနိုင်ပါ (burned)။

မှတ်ချက် (crash window): top-up confirm သည် guarded status flip ကို အရင် လုပ်ပြီး
နောက်မှ balance credit + ledger ကို လုပ်သည်။ Flip ပြီးမှ credit မရောက်မီ worker crash
ဖြစ်လျှင် top-up က 'confirmed' ဖြစ်နေသော်လည်း balance မရောက်နိုင်သည် — step 6
reconciliation တွင် ပေါ်လာလျှင် step 5 ပုံစံဖြင့် manual credit + ledger
(kind `'topup'`, ref_type `'topup'`, ref_id = topup id) ဖြည့်ပေးပါ။

Remote D1 run နည်း:

```
cd apps/worker
npx wrangler d1 execute private-school --remote --command "<SQL>"
```

## 6. Video အသစ် ထည့်ခြင်း (end-to-end)

1. Admin dashboard (https://private-school-admin.ccorryxx.workers.dev) တွင် login
   လုပ်ပါ (dashboard password)။
2. Video အသစ်ဖန်တီးပါ (title, price, currency, preview seconds)။
3. Full file ကို upload လုပ်ပါ — multipart upload သည် browser မှ R2 သို့ တိုက်ရိုက်
   ဖြစ်သည်; internet ပြတ်လျှင် resume လုပ်သည်။ Upload ပြီးလျှင် job သည်
   `needs_processing` ဖြစ်လာမည်။
4. **Processor ကို မောင်းပါ — primary: GitHub Actions** (ffmpeg သည် Worker တွင် မရပါ;
   owner PC router DNS က `r2.cloudflarestorage.com` lookup မှာ flaky ဖြစ်သောကြောင့်
   GitHub Actions Ubuntu runner က primary ဖြစ်သည်):

   - **Event-triggered pickup (primary)**: upload-complete ဖြင့် queued job
     တစ်ခု ဖန်တီးပြီးတိုင်း Worker က `process-videos.yml` ကို
     `workflow_dispatch` ဖြင့် ချက်ချင်း (စက္ကန့်အနည်းငယ်အတွင်း) စတင်ပေးသည်။
     Workflow run တစ်ခု = `--drain`: oldest queued job မှ စပြီး queue
     အကုန်သည်အထိ ဆက်တိုက် process လုပ်သည် (run တစ်ခု `MAX_JOBS` —
     default ၂၅ job — ထက် မကျော်ပါ; claim ၃ ကြိမ်ဆက် fail လျှင် ရပ်သည်)။
     Job တစ်ခု queued အကြာကြီး ကျန်နေလျှင် Actions tab တွင် run ရှိမရှိ အရင် စစ်ပါ။
   - **Cron backstop**: တစ်ရက်တစ်ကြိမ် `17 3 * * *` (UTC) auto-run ဖြစ်သည် (D52 — Worker dispatch + Worker cron `*/10` retry ရှိပြီးဖြစ်၍)
     (safety net — GitHub schedule သည် မိနစ် ၃၀ အထိ နောက်ကျနိုင်ပြီး
     tick လုံးဝ ပျောက်သွားတာလည်း ရှိသောကြောင့် event trigger က primary ဖြစ်သည်)။
     Dispatch fail လျှင်လည်း upload-complete က အောင်မြင်၍သာ ပြန်သည်
     (status ကို log သာ လုပ်သည်) — job ကို cron backstop က ဆက်ယူမည်။
   - **Manual run လည်း ရသေးသည်**: Repo **Actions** tab →
     **Process pending video** → **Run workflow**။ Logs ကိုလည်း အဲ့ဒီမှာပဲ ကြည့်ပါ။
   - **`GITHUB_DISPATCH_TOKEN` (Worker secret — အခုမှ ထည့်ရမည့် PAT)**: Token
     မရှိသေးလျှင် dispatch ကို silent skip လုပ်ပြီး cron backstop သာ အလုပ်လုပ်မည်
     (code ကို token မတိုင်မီ deploy လုပ်လည်း လုံခြုံသည်)။ Token တည်ဆောက်ရန်:
     1. GitHub → **Settings** → **Developer settings** →
        **Fine-grained personal access tokens** → **Generate new token**။
     2. **Owner = `ccorryxx-bot`**; **Repository access = Private-School only**
        (Only select repositories ဖြင့် repo တစ်ခုတည်းကိုသာ ရွေးပါ)။
     3. **Permissions → Repository permissions → Actions = Read and write**။
     4. **Expiration = 1 year** (recommended; သက်တမ်းကုန်လျှင် အသစ် ထုတ်၍
        အောက်ပါ secret ကို ပြန် update လုပ်ပါ)။
     5. Token တန်ဖိုးကို ထုတ်ပြီးသည်နှင့် `apps/worker` မှ အောက်ပါ command
        ဖြင့် Worker secret အဖြစ် ထည့်ပါ (value ကို prompt တွင်သာ ရိုက်ပါ —
        git/chat/doc/log တွင် မည်သည့်နေရာမှာမှ မထည့်ပါနှင့်):

        ```
        npx wrangler secret put GITHUB_DISPATCH_TOKEN
        ```
   - Secrets များကို repo **Secrets** တွင်သာ ထားသည် — အမည်များမှာ
     `PROCESSOR_TOKEN`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
     (တန်ဖိုးများကို git/chat/log တွင် မထည့်ပါ)။
   - Repo ကို **public** ပြောင်းပြီးသောကြောင့် (2026-12-13) GitHub-hosted runner
     minutes သည် အကန့်အသတ်မရှိ free ဖြစ်သည်။ Workflow က runner disk ကို ရှင်းပေးသည်
     (10 GiB source + output ဆန့်ရန်)၊ job limit 330 မိနစ်။
   - **Fallback (local)**: GitHub Actions မရလျှင် owner PC တွင် local processor
     ကို မောင်းပါ (env ၃ ခု: `API_BASE`, `PROCESSOR_TOKEN`, `RCLONE_REMOTE`):

   ```
   node scripts/process-pending.mjs --once
   ```

   Local တွင်လည်း queue အကုန်ကို တစ်ခါတည်း process လုပ်ချင်လျှင် `--once`
   အစား `--drain` ကို သုံးနိုင်သည် (`MAX_JOBS` cap default ၂၅/run)။

   Script သည် raw file ကို download လုပ်၍ source ကို probe လုပ်ပြီး **delivery profile
   သို့ re-encode** လုပ်သည် (D24 — အောက် 6b ကြည့်ပါ၊ source က profile နှင့် ကိုက်ပြီးသား
   ဆိုလျှင်သာ faststart remux)။ ထို့နောက် smooth blur (80px crush → ≤480px gblur, အသံမပါ) + poster ကို ထုတ်ပြီး
   ffprobe ဖြင့် duration နှင့် **exact `preview_bytes`** (preview_sec တွင် keyframe
   အတင်းထည့်ထားသဖြင့် ကွက်တိ) ကို တိုင်းကာ R2 သို့ ပြန် upload လုပ်သည်။
   Encoded duration သည် source နှင့် မကိုက်လျှင် (truncate ဖြစ်လျှင်) job fail ဖြစ်မည်။
   Raw original သည် R2 တွင် ဆက်ရှိနေမည်။
5. Job အောင်မြင်လျှင် dashboard တွင် duration/preview bytes/poster ကို စစ်ပါ။
   Fail လျှင် error tail ကို ကြည့်ပါ; ပြင်ပြီး job ကို retry လုပ်ပါ။
6. ကိုယ်တိုင် ကြည့်စမ်းပါ (preview → blur → pay → unlock flow)။
7. **Publish** လုပ်ပါ။ Publish မလုပ်မချင်း user မမြင်ရပါ။

စည်းကမ်းချက်: performer အားလုံးသည် အရွယ်ရောက်ပြီး သဘောတူညီမှု proof ရှိမှသာ
upload လုပ်ပါ။ Proof မရှိသော video ကို upload မလုပ်ပါနှင့် (မဖြစ်မနေ စည်းကမ်း)။

### 6b. Encode profile (D24) နှင့် ရှိပြီးသား video ကို re-process လုပ်ခြင်း

Low network တွင် 2 GB+ source ကို မဆွဲနိုင်သောကြောင့် processor က ယခု re-encode လုပ်သည်:

| အချက် | တန်ဖိုး |
|-------|---------|
| Video | H.264 high, yuv420p, short side <= 720 (portrait က portrait ပဲ၊ upscale မလုပ်) |
| Bitrate | capped CRF 23, `maxrate 1800k` (အများဆုံး ~0.8 GB/နာရီ) |
| fps | 30 အထက်ဆိုလျှင် 30 သို့ |
| GOP | 2 စက္ကန့်၊ scene-cut keyframe မရှိ၊ `preview_sec` တွင် keyframe အတင်း |
| Audio | AAC stereo 96k |
| ကျော်သည့်အခါ | source က profile နှင့် ကိုက်ပြီးသား (h264/yuv420p/aac, <= 720, <= 30fps, <= 2250 kbps) ဆိုလျှင် remux သာ (quality မကျ) |

Env knobs (မထည့်လည်းရ — default ရှိသည်၊ မှားထည့်လျှင် startup တွင် error):
`ENCODE_MODE=auto|always|never`, `ENCODE_PRESET` (default `medium`; Actions က `veryfast`),
`ENCODE_CRF` (16-32, ငယ်လျှင် ပိုကြည် ပိုကြီး), `ENCODE_MAXRATE_KBPS`, `ENCODE_MAX_SHORT_SIDE`။

**ရှိပြီးသား (fat) video ကို re-process လုပ်ရန်** — dashboard `retry` သည် failed job အတွက်သာ
ဖြစ်သောကြောင့် ready job ကို D1 မှ re-queue လုပ်ရသည်:

1. Raw ကျန်သေးလား စစ်ပါ: `rclone ls cf:private-school-media-apac/raw/<VIDEO_ID>/`
2. Video တစ်ခုကို အရင် စမ်းပါ (အကုန်မလုပ်ခင်)။ Published ဖြစ်နေလျှင် **unpublish** လုပ်ပါ
   (သို့) viewer မရှိသောအချိန် လုပ်ပါ — full file ကို အစားထိုးပြီး D1 `preview_bytes`
   update မဖြစ်မီ စက္ကန့်အနည်းငယ် offset ကွဲနိုင်သည်။
3. Re-queue (`apps/worker` ထဲမှ):

   ```
   npx wrangler d1 execute private-school --remote --command "UPDATE upload_jobs SET status='queued', error_text=NULL, started_at=NULL, finished_at=NULL, updated_at=CAST(strftime('%s','now') AS INTEGER) WHERE status='ready' AND video_id='<VIDEO_ID>'"
   ```
4. Actions → **Process pending video** → Run workflow (သို့) VPS processor ကို မောင်းပါ။
5. Dashboard တွင် duration စစ်ပြီး phone တွင် preview → blur → unlock ကို ကိုယ်တိုင်ကြည့်ပါ။
   Quality ကျေနပ်မှ ကျန် video များကို ဆက်လုပ်ပါ (မကျေနပ်လျှင် `ENCODE_CRF=21` ဖြင့် ထပ်စမ်း)။

**Optional: VPS (တစ်လသာ၊ encode ပြီးလျှင် ဖျက်မည် — Actions free ဖြစ်သောကြောင့် မဖြစ်မနေ မလို)**

1 GB RAM ရသည်၊ ဒါပေမဲ့ swap ထည့်ပါ၊ disk >= 30 GB၊ encode ကို `tmux` ထဲမှာ မောင်းပါ:

```
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
sudo apt-get update && sudo apt-get install -y ffmpeg git tmux curl
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs
curl https://rclone.org/install.sh | sudo bash
git clone https://github.com/ccorryxx-bot/Private-School.git && cd Private-School

# secrets ကို shell ထဲမှာပဲ ထည့်ပါ (file/git/chat ထဲ မထည့်ပါနှင့်)
export API_BASE=https://private-school-api.ccorryxx.workers.dev
export PROCESSOR_TOKEN=...
export RCLONE_REMOTE=cf:private-school-media-apac
export RCLONE_CONFIG_CF_TYPE=s3 RCLONE_CONFIG_CF_PROVIDER=Cloudflare RCLONE_CONFIG_CF_REGION=auto
export RCLONE_CONFIG_CF_ENDPOINT=https://ac7c5ee1bbfb2b5f18d214c4e3834325.r2.cloudflarestorage.com
export RCLONE_CONFIG_CF_ACCESS_KEY_ID=... RCLONE_CONFIG_CF_SECRET_ACCESS_KEY=...

tmux new -s enc
ENCODE_PRESET=faster node scripts/process-pending.mjs      # poll mode, job တစ်ခုချင်း
```

Job claim သည် atomic ဖြစ်သောကြောင့် Actions နှင့် VPS တစ်ပြိုင်နက် ရှိလည်း job ထပ်မယူပါ။
1 vCPU တွင် `faster` က `medium` ထက် ~2 ဆ မြန်သည် (ခန့်မှန်းချက် — video တစ်ခု စမ်းပြီး တိုင်းပါ)။
ပြီးလျှင် VPS ကို ဖျက်ပြီး R2 keys ကို rotate လုပ်ပါ (section 8)။

## 7. Backup / restore (D1)

Backup (export) — အသစ်ဖိုင်သာ ဖန်တီးသည်, ရှိပြီးသား ဖိုင်ကို overwrite မလုပ်ပါ:

```
cd apps/worker
node ../scripts/export-d1.mjs --remote
```

Output: `backups/private-school-<YYYYMMDD-HHMMSS>.sql` (size + SHA-256 ကို print
လုပ်ပေးသည် — ထို hash ကို မှတ်ထားပါ)။ `backups/` သည် gitignore ဖြစ်သည်; export
ဖိုင်များတွင် tg ids နှင့် txn ids ပါသောကြောင့် git/chat ထဲ **မတင်ပါနှင့်**။
Local export ကိုလိုချင်လျှင် `--remote` ကိုဖြုတ်ပါ (default local)။

Restore (သတိထားရန် — အမှန်တကယ် လိုအပ်မှသာ လုပ်ပါ):

1. အရင် လက်ရှိ DB ကို backup တစ်ခု ပိုထုတ်ပါ (`--remote` အသစ်)။
2. **Database အသစ်** တစ်ခုဖန်တီးပါ:
   `npx wrangler d1 create private-school-restore-test`
3. Export ဖိုင်ကို အသစ် DB ထဲ import လုပ်ပါ:
   `npx wrangler d1 execute private-school-restore-test --remote --file=<export path>`
4. Row counts ကို စစ်ပါ (`SELECT COUNT(*) FROM entitlements` စသည်တို့)။
5. Production ကိုပြောင်းရန် `apps/worker/wrangler.toml` ရှိ `database_id` ကို
   အသစ် DB id ဖြင့် အစားထိုး၍ deploy လုပ်ခြင်းဖြစ်သည် — **အဆင့် ၁–၄ ပြီးမှသာ**
   ပြောင်းပါ၊ မဟုတ်လျှင် data ဆုံးရှုံးနိုင်သည်။ (Export/restore လုပ်ငန်းစဉ်ကို
   local DB ဖြင့် စမ်းသပ်ထားပြီး ဖြစ်သည်; production restore ကိုမူ မစမ်းသပ်ရသေးပါ။)

## 8. R2 token rotation

R2 S3 keys သည် Worker secrets ဖြစ်သည် (`R2_S3_ACCESS_KEY_ID`,
`R2_S3_SECRET_ACCESS_KEY`; endpoint သည် `wrangler.toml` ရှိ `R2_S3_ENDPOINT`)။

1. Cloudflare dashboard → R2 → Manage R2 API Tokens → အသစ် token ဖန်တီး
   (Object Read & Write, `private-school-media-apac` bucket)။ အဟောင်း token ကို
   အသစ် အလုပ်လုပ်သည်ကို မစမ်းမချင်း မဖျက်ပါနှင့်။
2. Worker secrets များကို အစားထိုးပါ:
   `npx wrangler secret put R2_S3_ACCESS_KEY_ID` / `..._SECRET_ACCESS_KEY`
   (apps/worker မှ)၊ ပြီးနောက် `npm run deploy`။
3. Dashboard upload တစ်ခုဖြင့် စမ်းပါ (multipart init → complete)။
4. အဆင်ပြေလျှင် အဟောင်း token ကို delete လုပ်ပါ။

## 9. Monitoring / alerts (Cloudflare dashboard — paid tool မလိုပါ)

Observability logs သည် enabled ဖြစ်ပြီး head_sampling_rate = 1.0 ဖြစ်သည်
(`apps/worker/wrangler.toml`)။ Worker ၏ `console.*` logs များသည်
dashboard → Workers & Pages → `private-school-api` → Logs တွင် ပေါ်လာမည်
(`wrangler tail` ဖြင့်လည်း ကြည့်နိုင်သည်)။ အရေးကြီးသော events များ:

- `stream_in_use` (warn) — concurrent limit ဖြင့် ပယ်ချလိုက်သော play
- `pay_notify_failed`, `notify_admin_failed`, `notify_user_failed` (warn) —
  Telegram notify မရောက်ခြင်း (unlock ကို block မလုပ်ပါ)
- `unhandled` (error) — method/path/error name/message; **query string ကို
  log မလုပ်ပါ** (stream token များ ပါသောကြောင့်)
- token rejection များသည် log မလုပ်ပါ (401 သာ ပြန်သည်) — volume တိုးလာလျှင်
  Worker/R2 metrics တွင် မြင်ရမည်။

Notification / alert policy (dashboard တွင် ကိုယ်တိုင် သတ်မှတ်ရန်):

1. Dashboard → Workers & Pages → `private-school-api` → Metrics: requests,
   errors, duration graphs ကို ကြည့်ပါ; 5xx တက်လာလျှင် Logs တွင် `unhandled`
   ကို filter လုပ်ကြည့်ပါ။
2. Dashboard → Notifications → Create notification → Worker ရွေးပါ: errors
   spike နှင့် deployment failures အတွက် email alert သတ်မှတ်ပါ (သင့်အကောင့်ရှိ
   options အတိုင်း; exact menu အမည်များသည် Cloudflare UI update နှင့် ပြောင်းနိုင်
   သည် — verify in dashboard)။
3. R2 storage/egress နှင့် D1 usage ကိုလည်း Metrics တွင် အပါတ်စဉ် စစ်ပါ
   (free tier ကန့်သတ်ချက်အတွင်း ရှိနေရန်)။

## 10. Incident notes (သိထားရမည့် ကန့်သတ်ချက်များ)

- **Token revoke lag = TTL**: stream token သည် entitled/blur အတွက် 2 နာရီ၊ preview အတွက် 15 မိနစ် သက်တမ်းရှိသည် (D26)။
  Ban/refund/expire လုပ်ပြီးနောက်တွင်လည်း ရှိပြီးသား token သည် TTL ကုန်သည်အထိ
  ဆက်အလုပ်လုပ်နိုင်သည်။ Token သည် user + video + kind (+ session) နှင့် bound
  ထားသောကြောင့် တခြား user က ပြန်သုံးလျှင် 401 ရမည်။
- **Concurrent limit မရှိတော့ပါ** (owner decision D26, 2026-12-15): ဘယ် device မှာမဆို၊
  တစ်ပြိုင်နက် device အများကြီးမှာပါ ကြည့်နိုင်သည်။ `/play` က 409 `stream_in_use`
  မပေးတော့ပါ၊ mini app မှာ "တခြား device မှာ ကြည့်နေသည်" screen မရှိတော့ပါ။
  Heartbeat/release routes က cache ထဲက အဟောင်း mini app အတွက် no-op အဖြစ်သာ ကျန်သည်၊
  `stream_sessions` table (0006) က မသုံးတော့ပါ (နောက် migration တစ်ခုမှာ drop လုပ်နိုင်သည်)။
  Account sharing ကို user id watermark နှင့်သာ ဖော်ထုတ်နိုင်သည် (လက်ခံထားသော risk)။
- **Watermark**: player တွင် user id watermark (DOM overlay, corner drift) ပါဝင်သည် —
  screen recording ကို မတားနိုင်ပါ၊ leak ၏ source ကို ဖော်ထုတ်ရန်သာ ရည်ရွယ်သည်။
- Screen recording ကို လုံးဝ တား၍မရပါ (roadmap §11) — §12 ကို ကြည့်ပါ။

## 11. Soft-launch checklist (owner လုပ်ဆောင်ရန်)

- [ ] Admin dashboard ၏ Payment Settings တွင် KBZPay/WavePay label + နံပါတ် +
      instructions ကို ဖြည့်ထားသည် (ယခင် `PAYMENT_INFO` wrangler var ကို retire
      လုပ်ပြီးဖြစ်သည် — အချက်အလက်ကို D1 `settings` table တွင်သာ သိမ်းသည်);
      မဖြည့်မချင်း Top Up screen တွင် wallet အချက်အလက် မပေါ်ပါ။
- [ ] Test video တစ်ခု publish လုပ်ထားသည်။
- [ ] Main bot ၏ menu / Open button မှ mini app ဖွင့်နိုင်သည် (`/start` → Open)။
- [ ] Extra bot (ရှိလျှင်) မှ `?b=<bot_id>` link ဖြင့် login ဝင်နိုင်သည်။
- [ ] §12 device checklist ကို device အလိုက် လုပ်ပြီးဖြစ်သည်။
- [ ] D1 backup တစ်ခု ထုတ်ယူထားသည် (§7) နှင့် hash ကို မှတ်ထားသည်။
- [ ] Load probe (optional, owner token ဖြင့်; token TTL 180s — /play လုပ်ပြီး
      ချက်ချင်း မောင်းပါ; production quota သုံးသည်, concurrency 5 မှ စတင်ပါ):

      ```
      LOAD_TOKEN=<fresh full token> node scripts/load-range.mjs --base-url https://private-school-api.ccorryxx.workers.dev --video-id <id> --duration-sec 30 --concurrency 5 --allow-prod
      ```

Soft launch အဆင့်များ:

1. အဖွဲ့ငယ် (၅–၁၀ ယောက်) ကို ဖိတ်ပါ။
2. Payment flow ကို တကယ့် txn ဖြင့် စမ်းပါ (top-up submit → admin confirm → balance
   credit → ဝယ်ရန် → balance deduct စစ်ပါ)။
3. ပြဿနာများ (§9 logs) ကို ၂၄–၄၈ နာရီ စောင့်ကြည့်ပါ။
4. အဆင်ပြေလျှင် လူအရေအတွက်ကို တဖြည်းဖြည်း တိုးပါ။

## 12. Device verification checklist (Phase 6 — owner က device တွင် လုပ်ရန်)

ဤ checklist ကို **ဤ session တွင် မမောင်းရသေးပါ**။ Flow တစ်ခုချင်းစီတွင်:
catalog → player → preview→blur switch → pay → waiting → unlock (blur→clear) →
seek → pause/resume → app ပိတ်ပြီး ပြန်ဖွင့်လျှင် resume position။

### Android (Telegram Android app အတွင်း)

- [ ] Samsung (One UI) — WebView playback, seek, blur switch
- [ ] Xiaomi / Redmi (MIUI/HyperOS)
- [ ] Pixel / stock Android — autoplay (အသံပါ/မပါ)
- [ ] Low-end Android — video element ၂ ခု (blur underlying) အလုပ်လုပ်လား
- [ ] Screenshot + screen recording စမ်းပါ (ရလျှင် မှတ်တမ်းတင်ပါ)
- [ ] Watermark သည် recording ထဲတွင် ပေါ်လား၊ ဖတ်ရလွယ်လား

### iOS (Telegram iOS app — WKWebView)

- [ ] iPhone — inline playback, seek, blur switch
- [ ] Autoplay အသံသည် catalog tap နောက်တွင် စတင်ပါသလား (verify on device)
- [ ] Screenshot / screen recording စမ်းပါ
- [ ] Telegram မှထွက်ပြီး ပြန်ဝင်လျှင် session/player state

### Telegram Desktop

- [ ] Desktop app — layout, playback, seek
- [ ] Screen recording (OBS စသည်) — watermark ပေါ်လား

တွေ့ရှိချက်များကို ဤနေရာတွင် မှတ်တမ်းတင်ပါ (device, Telegram version, ရလဒ်):

(ဖြည့်ရန်)

### Screenshot/recording block အကြောင်း သုတေသန (2026-12-09)

**TL;DR: Telegram WebApp API တွင် screenshot/screen recording ကို block လုပ်သော
method လုံးဝ မရှိပါ** (platform တိုင်းတွင်)။ Mini app ဘက်မှ လုပ်နိုင်သောအရာ မရှိပါ —
အောက်ပါတွေ့ရှိချက်များအတိုင်း device ပေါ်တွင် အတည်ပြုရန် (§12 checklist) သာ
ကျန်ပါသည်။

1. **WebApp API surface တစ်ခုလုံးကို စစ်ထားသည်**: fields/methods/events
   (`initData`, `themeParams`, `requestFullscreen`, `lockOrientation`,
   `disableVerticalSwipes`, `HapticFeedback` စသည်) စာရင်းထဲတွင်
   screenshot/secure/capture နှင့် ဆိုင်သော method/property မရှိပါ။
   [Officially documented — https://core.telegram.org/bots/webapps#initializing-mini-apps]
   `telegram-web-app.js` SDK ထဲတွင်လည်း `screenshot`/`FLAG_SECURE`/`screen recording`
   စာလုံးများ မတွေ့ရပါ။ [Observed in source — https://telegram.org/js/telegram-web-app.js]
2. **Android**: `FLAG_SECURE` သည် host app က သတ်မှတ်သော native flag ဖြစ်သည်
   [https://developer.android.com/reference/android/view/WindowManager.LayoutParams]။
   Telegram Android သည် secret media/story/payment မျက်နှာပြင်များတွင် သုံးသော်လည်း
   Mini App host files (`BotWebViewContainer.java` စသည်) တွင် `FLAG_SECURE` လုံးဝ မတွေ့ပါ
   — ထို့ကြောင့် screenshots/recordings အောင်မြင်မည်ဟု မျှော်လင့်ရသည်။
   [Observed in Telegram-Android master source, 2026-12-09 — release build နှင့်
   ကွဲပြားနိုင်သည်; **verify on device**]
   Mini Apps သည် Chrome Custom Tab မဟုတ်ဘဲ Telegram ၏ in-app WebView တွင်သာ
   အလုပ်လုပ်သည်။ [Observed in source]
3. **iOS**: Telegram iOS တွင် `ScreenCaptureDetection` module (screenshot notification +
   `UIScreen.isCaptured`) ရှိသော်လည်း secret media/gallery အတွက်သာ သုံးပြီး
   WebUI/Mini Apps နှင့် မချိတ်ထားပါ; JS ဘက်သို့ expose မလုပ်ထားပါ။
   [Observed in Telegram-iOS master source] iOS screenshot signal သည် native-only
   ဖြစ်သည် [https://developer.apple.com/documentation/uikit/uiapplication/userdidtakescreenshotnotification.md]။
   Page `visibilitychange` သည် screenshot တွင် fire မလုပ်ပါ (document hidden
   ဖြစ်မှသာ) — [Officially documented definition —
   https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API;
   screenshot နှင့် မဆိုင်ကြောင်း inferred, **verify on device**]။
4. **Bot API `protect_content`** သည် native message (forward/save တားရန်) အတွက်သာ
   ဖြစ်သည်; WebApp page နှင့် မဆိုင်ပါ။
   [https://core.telegram.org/bots/api/methods/sendmessage.md]
5. **Autoplay**: Android Mini App WebView သည် first touch မတိုင်မီ
   `setMediaPlaybackRequiresUserGesture(true)` ထားသည် — catalog tap နောက်တွင်
   programmatic play စတင်နိုင်သည် (tap-to-play design နှင့် ကိုက်ညီသည်)။
   [Observed in source] iOS `WKWebView` သည် `allowsInlineMediaPlayback = true`,
   PiP disabled, mediaTypesRequiringUserActionForPlayback = [] ဖြစ်သည်။
   [Observed in source — runtime **verify on device**]
6. **Fullscreen/orientation**: `WebApp.requestFullscreen()` သည် DOM fullscreen
   မဟုတ်ဘဲ native expansion ဖြစ်သည် [Officially documented]။
   `lockOrientation()` သည် လက်ရှိ orientation ကိုသာ lock လုပ်ပြီး landscape ကို
   အတင်းပြောင်း၍ မရပါ (portrait တွင် lock လုပ်လျှင် portrait သာ lock ဖြစ်သည်)။
   [Officially documented + observed in source]
   `<video>` element fullscreen သည် Mini App host ပေါ်တွင် မူတည်ပြီး **verify on
   device** လိုသည် (Telegram Android တွင် `onShowCustomView` override မတွေ့ပါ)။
7. **Desktop** သည် Qt WebEngine မဟုတ်ဘဲ OS/engine ကွဲသည် (Windows WebView2,
   macOS WKWebView, Linux WebKitGTK) — autoplay/fullscreen defaults များကို
   engine အလိုက် စမ်းရန် လိုသည်။ [Observed in source]

ရင်းမြစ်များမှစစ်၍ မသေချာသော အရာများ (device တွင်သာ ဆုံးဖြတ်): screenshot/record
ရလဒ် အစစ်အမှန်၊ `visibilitychange` fire ပါသလား၊ DOM fullscreen အလုပ်လုပ်သလား၊
release build နှင့် master ကွာခြားမှု၊ desktop engine တစ်ခုချင်းစီ၏ autoplay default။

### Device တွင် စမ်းရန် အဆင့်တိကျသော စာရင်း (owner)

Android တစ်လုံး + iPhone တစ်လုံး + Desktop တစ်ခုပေါ်တွင်:
① playback အတွင်း screenshot ② playback အတွင်း screen recording
③ တူညီသော URL ကို system browser ဖြင့် ဖွင့်ပြီး ①② ထပ်စမ်း
④ tap မလုပ်မီ/နောက် အသံပါ play()
⑤ landscape လှည့်ပြီး fullscreen → orientation lock (portrait တွင်ပါ စမ်းပါ)
⑥ `<video controls>` fullscreen ခလုတ်
⑦ ①② အတွင်း `visibilitychange`/`blur`/Telegram `activated` events များ
log နှင့် တိုက်စစ်ခြင်း

## Custom domain (မြန်မာ network) နှင့် auto deploy

`*.workers.dev` သည် မြန်မာ network အချို့တွင် မဖွင့်ပါ။ Mini app နှင့် API နှစ်ခုလုံးကို custom domain ပေါ်တင်ပါ။

1. Cloudflare → Workers & Pages → `private-school-app` → Settings → Domains & Routes → Custom domain
   (ဥပမာ `app.<domain>`)။ `private-school-api` ကိုလည်း `api.<domain>` ထည့်ပါ။
2. GitHub repo → Settings → Secrets and variables → Actions → **Variables** တွင် `API_BASE = https://api.<domain>`
   (Deploy mini app workflow က ဒီ value ဖြင့် build လုပ်သည်; မရှိလျှင် workers.dev URL ကို သုံးသည်)။
3. `apps/worker/wrangler.toml` တွင် `MINI_APP_URL = "https://app.<domain>"`။ Worker သည် ဒီ URL ၏ origin ကို
   CORS တွင် အလိုအလျောက် ခွင့်ပြုသည် (`ALLOWED_ORIGIN` ထပ်ပြင်စရာမလို)။ Inline Open button နှင့်
   `/add_bots` ပြန်ပေးသော link များလည်း ဒီ domain ကို သုံးမည်။
4. BotFather → main bot Menu Button URL = `https://app.<domain>` (`?b=` မပါ); extra bot များ = `https://app.<domain>/?b=<bot_id>`။

Auto deploy: `main` သို့ push လုပ်လျှင် `apps/miniapp/**` ပြောင်းလျှင် *Deploy mini app*၊ `apps/worker/**` သို့မဟုတ်
`db/migrations/**` ပြောင်းလျှင် *Deploy worker* (typecheck + test → D1 migrations → deploy) အလိုအလျောက် run သည်။
`CLOUDFLARE_API_TOKEN` တွင် Workers Scripts Edit နှင့် **D1 Edit** permission ပါရမည်။ Secrets (`BOT_TOKEN` စသည်) ကို
deploy မထိပါ။ Admin dashboard ၏ `VITE_API_BASE` ကိုလည်း custom domain သို့ ပြောင်းလိုပါက သီးခြား build လုပ်ပါ။

