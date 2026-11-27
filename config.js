// 照片篩選 PWA — 設定
//
// CLIENT_ID:Google Cloud Console 建立的「OAuth 用戶端 ID」(網頁應用程式類型)。
//   這個值本來就是公開的(任何人看網頁原始碼都看得到),放進公開 repo 沒問題。
//   它只能在你登記過的網址上使用,且專案在「測試中」狀態時只有你加入的測試使用者能登入。
//   ⚠️ 千萬不要把「用戶端密鑰 (client secret)」放進來 —— 這個 App 用不到它。
//
// 照片資料夾 ID 不寫在這裡:第一次打開 App 時在設定畫面貼上,存在你自己的裝置上。
export const CLIENT_ID = '1076368487568-565c0t45p3mhgkd74l71adkaanucsh08.apps.googleusercontent.com';
