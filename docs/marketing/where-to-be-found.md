# 會在哪裡被找到、從哪裡開始讓人看到

草稿，未發佈。這裡只列方向，不排時程。
社群規則和價格是 2026-12-23 查的，多數來自第三方頁面，動手前各自再看一次當下的版規。

## 先知道的一件事

「本機影片、沒有字幕、在自己電腦上轉出字幕」**已經有人做了**：

| 工具 | 跟 ReVid 重疊的 | ReVid 多的 |
|---|---|---|
| PotPlayer | 內建 Whisper 產生字幕、即時翻譯雙語顯示；中文教學文章很多 | 點字查離線字典、整個資料夾的台詞搜尋 |
| LLPlayer | Windows、免費、為語言學習做的；本機 Whisper、雙語字幕、字幕側欄 | 它自己的說明寫著目前不能查字典；ReVid 有內建英漢字典 |
| asbplayer、mpvacious | 本機檔案＋字幕學習 | 它們需要現成的字幕檔 |
| Language Reactor、Trancy、Migaku | 雙語字幕、點字查詢 | 它們主要做串流和 YouTube，多數要訂閱 |

沒看到別人做的（查不到不等於沒有）：離線英漢字典點字即查、整個資料夾跨集搜尋、同一個網路的手機直接接著看。
所以對外不講「只有我有」，講「這幾件事放在同一個播放器裡」。

## 會被搜到的地方

現在實際搜這幾句，看到的是：

- 「自動產生字幕 本機 影片 whisper 播放器」→ 幾乎都是 PotPlayer 教學。這個詞被它佔著。
- 「看影集學英文 軟體 本機影片 雙語字幕」→ iOS app、Mac 播放器、Netflix 擴充套件的文章。**沒有 Windows 本機檔案的工具排上來**，這是空位。
- "dual subtitles local video player language learning whisper offline" → LLPlayer 的 GitHub。

README 和落地頁裡該出現的字（現在落地頁整頁只有一行提到字幕）：
看影集學英文、雙語字幕、中英字幕、自動產生字幕、沒有字幕、本機影片、點字查單字、逐字稿、Whisper；
英文：learn English with TV shows, dual subtitles, local video, auto subtitles, whisper, click-to-translate。

## 可以開始的幾個方向

1. **先把自己的門面修好，再去別的地方。** 現在有人點進來會看到的是：落地頁還在賣「影片檢視器／編輯器／線上課程劇院」，GitHub 上的 README 沒有截圖，topics 是 crop、webcodecs，release notes 從 0.10.0 起都是空的。清單在 `README.md` 的「門面」一節。這一步不需要任何人同意。

2. **AlternativeTo 登錄。** 免費、有審核。把 ReVid 掛成 LLPlayer、asbplayer、Language Reactor 的替代品，之後有人搜那些名字就會看到。一次做完，長期有效。

3. **PTT EZsoft 的自製軟體文。** 標題慣例是「[推薦][自製]」。內容就是介紹文加兩張圖。版規只查到很舊的版本，貼之前看置底。

4. **一支 30 秒的示範影片。** 打開沒字幕的影片 → 字幕一行一行出來 → 點一個字 → 搜尋一句台詞跳過去。這支影片 Threads、Facebook 英文學習社團、Reddit 都用得到，比文字有用。Dcard 全站禁止貼 app 下載連結和品牌宣傳連結，那邊只能放影片和說明，不放連結。

5. **Reddit r/languagelearning。** 允許有限度的自我宣傳，要表明是自己做的、先讀它的宣傳規則。r/opensource 對自我宣傳比較嚴。英文貼文要先有英文版的示範。

6. **Show HN。** 條件是別人能直接跑、是你做的、不用註冊。GitHub release 符合。要等英文 README 和安裝檔都是新版再發，機會只有一次。

7. **寫過 PotPlayer Whisper 字幕的媒體和部落格**（T客邦、香港01、unwire.hk、koc.com.tw）。他們已經證明會寫這個題目。沒查到投稿管道，只能寄信；免費資源網路社群有 Telegram 頻道。

8. **自己的其他專案互相連。** RePic 和 subtitle-overlay-kit 的 README 目前沒有提到 ReVid；revid-web 有。三個倉庫的首頁網址欄也都空著。

## 還不建議做的

- Product Hunt：誰都能發，但英文門面沒好之前發了也留不住人。
- 任何要花錢的曝光。
