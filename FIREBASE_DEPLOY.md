# Zephyrus Zero-Cost Hybrid Setup (No Credit Card Required)

Zephyrus runs completely free using the **Split-Brain Architecture**:

1. **Storage, Auth & Push Delivery — Firebase Spark Plan (100% Free, No Card Needed)**
   - **Firebase Hosting**: Serves `public/index.html` and `public/firebase-messaging-sw.js`.
   - **Firebase Realtime Database**: Stores ESP32 `parameters`, `kerala_alerts`, `rain_holidays`, `weather_news`, `alertArchive`, `sensor_health`, and `tokens`.
   - **Firebase Authentication (Email/Password)**: Protects log deletion (after export) and Collector Red Alert publishing.
     - In **Firebase Console -> Authentication -> Sign-in method**, enable **Email/Password** and add your admin email under **Users**.
   - **Firebase Cloud Messaging (FCM)**: Free unlimited web push notifications.

2. **Logic, AI Alerts & Malfunction Email Checks — Free External Backend (`api/cron.js` on Vercel Free Tier)**
   - Set these Environment Variables in **Vercel -> Settings -> Environment Variables**:
     - `FIREBASE_PROJECT_ID`
     - `FIREBASE_CLIENT_EMAIL`
     - `FIREBASE_PRIVATE_KEY`
     - `FIREBASE_DATABASE_URL`
     - `GEMINI_API_KEY` (Google AI Studio free tier)
     - `CRON_SECRET` (random secret token)
     - **Sensor Malfunction Email Alerts** (set `ADMIN_ALERT_EMAIL` + any one free provider):
       - `EMAIL_WEBHOOK_URL` (e.g., a free Google Apps Script Gmail Web App URL), OR
       - `RESEND_API_KEY`, OR
       - `BREVO_API_KEY`

3. **Free Scheduler — GitHub Actions or cron-job.org**
   - Included workflow: `.github/workflows/zephyrus-cron.yml` (runs every 30 minutes).
   - Add GitHub repository secrets `ZEPHYRUS_CRON_URL` and `CRON_SECRET`, OR set a free 15–30 min job on **cron-job.org** sending header `Authorization: Bearer <CRON_SECRET>`.
