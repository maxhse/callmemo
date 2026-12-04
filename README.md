# Call Memo 搜尋網站（加密）

- 資料來源：LINE 機器人 → Google Sheet → Apps Script 匯出
- `build.mjs`：GitHub Actions 執行，拿資料 → gzip → AES-256-GCM 加密 → 部署到 GitHub Pages
- `site/index.html`：靜態網站，輸入密碼後在瀏覽器裡解密、搜尋
- 明文資料不會 commit 進這個 repo，也不會印在 Actions log 裡

需要的 Secrets（Settings → Secrets and variables → Actions）：
`APPS_SCRIPT_URL`、`EXPORT_TOKEN`、`SITE_PASSWORD`
