# 新聞雷達

每 5 分鐘依關鍵字搜尋一次 Google News（有設定 Naver API 時也會一起搜尋），把各家媒體報導的同一則新聞歸成一組，
找出**最早發布的那篇（第一手）**，只把新出現的新聞推到 **LINE**（也支援 Discord）。

## 運作方式

1. **抓取**：Google News RSS（韓文版）；有設定 Naver API 金鑰時也會加上 Naver 新聞搜尋
2. **去重**
   - 同一個網址只處理一次
   - 標題相似度 ≥ 0.55 且發布時間相差 72 小時以內 → 當作同一則新聞
   - 每組裡最早發布的那篇 = 第一手
   - 標題有 `[단독]` 的會標成 ⭐ 獨家（橘色卡片）
3. **翻譯＋大綱**：用 Claude API 把標題翻成繁體中文，並寫 1～2 句中文大綱（會先抓原文頁面的摘要，內容比只看標題完整）。翻過的會存起來，不會重複翻
4. **通知**：同一批新聞合成**一則** LINE 訊息（可左右滑的卡片），每張卡片有中文標題、中文大綱、原標題、第一手媒體、發布時間（台北時間）、跟進家數、「閱讀原文」按鈕
5. **紀錄**：存在 GitHub Actions 的快取裡（不會寫進 repo，別人看不到），14 天前的紀錄會自動清掉

關鍵字放在 GitHub Secrets，程式碼、設定檔、執行紀錄裡都不會出現追蹤的對象。

第一次執行只推送最近 24 小時的新聞，避免一次洗版。

## LINE 額度怎麼控制

LINE 官方帳號免費方案（輕用量）每月只有 200 則，而且不能加購。程式有兩種模式，會自動切換：

- **即時模式**（平常）：有新的就馬上推。每次執行最多推 1 則，同一次抓到的新聞全部放在同一則裡（最多 60 張卡片）
- **省額度模式**：當本月剩下的額度（扣掉保留的 10 則）不夠「之後每天至少推 3 次」時自動切換。
  剩餘額度平均分到這個月剩下的天數，每天最少也會推 1 次彙整；用完當天次數的新聞會留到下次一起推，不會丟掉

沒有新新聞的時候不會推，所以實際用量通常比上限少很多。

## 設定步驟

### 1. 建立 LINE 官方帳號 + Messaging API
1. 到 https://entry.line.biz/start/tw/ 用自己的 LINE 帳號登入，建立一個「LINE 官方帳號」（免費方案）
2. 到 https://manager.line.biz/ 進入這個官方帳號 → 右上角「設定」→ 左側「Messaging API」→「啟用 Messaging API」
   - 第一次會要求填開發者姓名、Email
   - 服務提供者（Provider）選「建立新的」，名稱隨意（例如自己的名字）
   - 隱私權政策、服務條款網址可以留空
3. 到 https://developers.line.biz/console/ → 點剛剛的 Provider → 點這個官方帳號的 channel：
   - **Basic settings** 分頁最下面的 **Your user ID**（U 開頭）→ 這就是 `LINE_USER_ID`
   - **Messaging API** 分頁最下面 **Channel access token (long-lived)** 按 Issue → 這就是 `LINE_CHANNEL_ACCESS_TOKEN`
   - 同一頁掃 QR code，**用自己的 LINE 把這個官方帳號加為好友**（沒加好友收不到）
4. 回到 LINE Official Account Manager →「設定」→「回應設定」，把「自動回應訊息」關掉，免得你傳訊息給它時一直收到罐頭回覆

### 2. Claude API 金鑰
到 https://console.anthropic.com/ → API Keys 建立一把金鑰。
翻譯用的是便宜又快的 Haiku 模型，每次只翻新出現的新聞，用量很小。

> 沒設定金鑰也能跑，卡片會直接顯示韓文原文。

### 3. 放到 GitHub
1. 新增一個 **public（公開）** repo。每 5 分鐘跑一次，private repo 會超過免費的 2,000 分鐘；
   公開 repo 的執行時間不限、完全免費。API 金鑰都放在 Secrets 裡，別人看不到，把整個資料夾推上去（記得包含 `.github/workflows/tracker.yml`）
2. Repo → Settings → Secrets and variables → Actions → New repository secret，新增四個：
   - `KEYWORDS`：要追蹤的關鍵字，格式 `韓文=中文譯名`，多個用逗號分隔，例如 `홍길동=洪吉童`
   - `LINE_CHANNEL_ACCESS_TOKEN`
   - `LINE_USER_ID`
   - `ANTHROPIC_API_KEY`
3. 到 Actions 分頁 → 選 `news radar` → **Run workflow** 手動跑第一次

之後每 5 分鐘會自動執行。GitHub 的排程在尖峰時段可能延遲幾分鐘，這是 GitHub 本身的限制。

## 在自己電腦上測試

```bash
npm install
# 只印出結果，不會真的推送、不動正式紀錄
KEYWORDS='홍길동=洪吉童' npm test
```

## 可以調整的地方

| 想改什麼 | 改哪裡 |
|---|---|
| 追蹤更多關鍵字 | Secrets 裡的 `KEYWORDS`，用逗號分隔，例如 `홍길동=洪吉童,김철수=金哲洙` |
| 執行頻率 | workflow 裡的 `cron`（`*/5 * * * *` = 每 5 分鐘，這是 GitHub 允許的最短間隔） |
| 即時模式的門檻 | 環境變數 `LINE_SAFE_PER_DAY`（預設 3：剩餘額度夠每天推 3 次就維持即時） |
| 每月保留幾則 LINE 額度 | 環境變數 `LINE_RESERVE`（預設 10） |
| 歸組太鬆／太嚴 | 環境變數 `SIMILARITY`（調高 = 更嚴格） |

| 翻譯用的模型 | 環境變數 `CLAUDE_MODEL`（預設 `claude-haiku-5-5`） |
| 翻譯語氣、大綱長度 | `tracker.js` 裡 `translate()` 的 prompt |
| 媒體名稱顯示 | `tracker.js` 裡的 `OUTLETS` 對照表 |
