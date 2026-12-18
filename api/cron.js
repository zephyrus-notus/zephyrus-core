import admin from 'firebase-admin';
import axios from 'axios';
import { GoogleGenAI } from '@google/genai';

let db = null;
let messaging = null;

function ensureFirebaseInit() {
    if (!admin.apps.length) {
        const missing = [];
        if (!process.env.FIREBASE_PROJECT_ID) missing.push('FIREBASE_PROJECT_ID');
        if (!process.env.FIREBASE_CLIENT_EMAIL) missing.push('FIREBASE_CLIENT_EMAIL');
        if (!process.env.FIREBASE_PRIVATE_KEY) missing.push('FIREBASE_PRIVATE_KEY');
        if (!process.env.FIREBASE_DATABASE_URL) missing.push('FIREBASE_DATABASE_URL');
        if (missing.length) {
            throw new Error(`Missing Vercel environment variables: ${missing.join(', ')}`);
        }
        admin.initializeApp({
            credential: admin.credential.cert({
                projectId: process.env.FIREBASE_PROJECT_ID,
                clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
                privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
            }),
            databaseURL: process.env.FIREBASE_DATABASE_URL
        });
    }
    if (!db) db = admin.database();
    if (!messaging) messaging = admin.messaging();
}

const ai = process.env.GEMINI_API_KEY
    ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
    : null;

const CAMPUS_LAT = 9.982;
const CAMPUS_LON = 76.591;
const ESP_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_SUBSCRIBERS = 1000; // Hard cap to stay within Spark limits (target <= 500-1000 users)
const FCM_BATCH_SIZE = 500;   // Firebase sendEachForMulticast limit per request

const STANDARD_THRESHOLDS = {
    tempMax: 34.5,
    humMax: 88,
    uvMax: 7.0,
    aqiMax: 100,
    windStormSpeed: 28,
    lightRainProb: 60
};

const COMPATIBLE_TOLERANCE = {
    temperature: { maxDiff: 6.0, minValid: -10, maxValid: 65, unit: "°C" },
    humidity: { maxDiff: 25, minValid: 0, maxValid: 100, unit: "%" },
    uv: { maxDiff: 5.0, minValid: 0, maxValid: 20, unit: "" },
    pressure: { maxDiff: 18, minValid: 850, maxValid: 1100, unit: "hPa" },
    aqi: { maxDiff: 75, minValid: 0, maxValid: 500, unit: "" }
};

const KERALA_DISTRICTS = [
    { key: "kasaragod", name: "Kasaragod", lat: 12.50, lon: 74.99 },
    { key: "kannur", name: "Kannur", lat: 11.87, lon: 75.37 },
    { key: "wayanad", name: "Wayanad", lat: 11.68, lon: 76.13 },
    { key: "kozhikode", name: "Kozhikode", lat: 11.25, lon: 75.78 },
    { key: "malappuram", name: "Malappuram", lat: 11.05, lon: 76.07 },
    { key: "palakkad", name: "Palakkad", lat: 10.78, lon: 76.65 },
    { key: "thrissur", name: "Thrissur", lat: 10.52, lon: 76.21 },
    { key: "ernakulam", name: "Ernakulam", lat: 9.98, lon: 76.59 },
    { key: "idukki", name: "Idukki", lat: 9.85, lon: 76.97 },
    { key: "kottayam", name: "Kottayam", lat: 9.59, lon: 76.52 },
    { key: "alappuzha", name: "Alappuzha", lat: 9.49, lon: 76.33 },
    { key: "pathanamthitta", name: "Pathanamthitta", lat: 9.26, lon: 76.78 },
    { key: "kollam", name: "Kollam", lat: 8.89, lon: 76.61 },
    { key: "thiruvananthapuram", name: "Thiruvananthapuram", lat: 8.52, lon: 76.93 }
];

const ALERT_TEMPLATES = {
    morning: [
        { title: "☕ Good Morning, Nirmalite!", body: "Sky’s behaving—for now. Enjoy your morning chaya before it picks a mood! 🌤️" },
        { title: "⚡ Rise & Shine, Nirmalite!", body: "100% chance of coffee, slight chance of an afternoon plot twist. ☕🌦️" },
        { title: "🌿 Fresh Start, Nirmalite", body: "Step out for fresh hill air before the sun turns up the heat! ☀️" },
        { title: "🌤️ Morning Check-In, Nirmalite", body: "Calm skies and a gentle campus breeze. Smooth day ahead! ✨" }
    ],
    pleasant: [
        { title: "🧺 Picnic Weather, Nirmalite!", body: "Cool breeze, soft sun, zero drama. Best excuse to step outdoors! 🌿" },
        { title: "✨ Rare Kerala Weather, Nirmalites", body: "Neither roasting nor flooding right now. Enjoy it while it lasts! 😎" },
        { title: "😎 Main-Character Weather, Nirmalite", body: "Clear skies & comfy temps. Leave the umbrella home and soak it in! ☀️" },
        { title: "🌇 Golden Hour Ready, Nirmalites", body: "Crisp air and clear horizons—prime evening hangout weather! ✨" }
    ],
    scorching: [
        { title: "🔥 Sun Is Personal Today, Nirmalite", body: "Scorching out there! Carry water, find shade & stay cool. 💧" },
        { title: "💧 Hydration Check, Nirmalite!", body: "Too hot to function without water. Take a sip right now! 🥤" },
        { title: "🕶️ High UV Alert, Nirmalites", body: "Shades, sunscreen & water bottle—dodge that afternoon sun! ☀️" },
        { title: "🥵 Sauna Humidity, Nirmalite!", body: "Even shade feels warm today. Wear light & keep sipping water! 💦" }
    ],
    lightRain: [
        { title: "🌦️ Kerala Plot Twist, Nirmalite", body: "Sunny now, drizzle in 20 mins. Toss an umbrella in your bag! ☂️" },
        { title: "☂️ Umbrella Check, Nirmalite", body: "Sneaky light showers ahead—save your outfit, carry one! 💧" },
        { title: "☁️ Don't Trust the Sky, Nirmalites", body: "Scattered clouds are scheming. Grab an umbrella before stepping out! ☔" },
        { title: "🌧️ Soft Drizzle Ahead, Nirmalite", body: "Great campus vibe, mildly annoying without an umbrella! 😉" }
    ],
    heavyRain: [
        { title: "🌊 Full Monsoon Drama, Nirmalites", body: "Sky opened the floodgates! Skip flimsy umbrellas—raincoat time. 🧥" },
        { title: "☕ Chaya & Snacks Weather, Nirmalite", body: "Heavy rain incoming! Cozy indoors, drive slow if you're out. 🌧️" },
        { title: "🧥 Raincoat Mandatory, Nirmalite", body: "Downpour nearby! Watch for waterlogged roads & keep tech dry. ⚡" },
        { title: "⛈️ Serious Rain Ahead, Nirmalites", body: "This rain means business. Plan travel smart and stay dry! ☔" }
    ],
    windStorm: [
        { title: "💨 Hold Your Umbrella, Nirmalite", body: "Gusty winds love flipping umbrellas inside out. Wait indoors! 🌬️" },
        { title: "⚡ Thunderstorm Rolling In, Nirmalites", body: "Sound-and-light show starting! Unplug gear & stay inside. ⛈️" },
        { title: "🌬️ Breezy & Wild, Nirmalite", body: "Strong gusts picked up on campus! Secure loose balcony items. 💨" }
    ],
    redAlert: [
        { title: "🚨 Red Alert Active, Nirmalites", body: "Weather isn’t joking today! Stay indoors & keep phones charged. ⚡" },
        { title: "🎉 Official Rain Holiday, Nirmalites!", body: "District Collector has spoken! Stay safe, dry & enjoy the break. ☔" },
        { title: "⚠️ Severe Weather Notice, Nirmalite", body: "Intense rainfall in your district. Check the live map & stay safe! 🗺️" }
    ]
};

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function ensureNirmaliteMention(payload) {
    if (!payload) return payload;
    const combined = `${payload.title || ''} ${payload.body || ''}`.toLowerCase();
    if (!combined.includes('nirmalite')) {
        payload.body = `Hey Nirmalite — ${payload.body || 'Stay safe and check Zephyrus.'}`;
    }
    return payload;
}

function getCategoryFallback(category, collectorMessage = null, morningStats = null) {
    if (category === "redAlert" && collectorMessage) {
        return ensureNirmaliteMention({ title: "🚨 Red Alert · Nirmalites", body: collectorMessage.slice(0, 110) });
    }
    if (category === "morning" && morningStats) {
        const hi = morningStats.maxTemp !== null ? `${Math.round(morningStats.maxTemp)}°C` : "warm";
        const rainP = morningStats.rainProbMax ?? 0;
        if (rainP >= 60) {
            return { title: "☕ Good Morning, Nirmalite! ☔", body: `High ${hi} & ${rainP}% rain chance today — toss an umbrella in your bag before heading out!` };
        }
        if (morningStats.maxTemp >= 33) {
            return { title: "☀️ Rise & Shine, Nirmalite! 💧", body: `Heading up to ${hi} today — carry your water bottle & find shade at midday.` };
        }
        return pick(ALERT_TEMPLATES.morning);
    }
    return ensureNirmaliteMention(pick(ALERT_TEMPLATES[category] || ALERT_TEMPLATES.pleasant));
}

function toFiniteNum(v) {
    if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function toBoolFlag(v) {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v > 0;
    if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        return ["true", "1", "detected", "storm", "active", "yes", "wet", "rain"].includes(s);
    }
    return false;
}

function crossCheckSensors(espValues, meteoValues) {
    const anomalies = [];
    const verified = {};

    for (const [key, rule] of Object.entries(COMPATIBLE_TOLERANCE)) {
        const espVal = espValues[key];
        const refVal = meteoValues[key];

        if (espVal === null || espVal === undefined || Number.isNaN(Number(espVal))) {
            verified[key] = refVal;
            continue;
        }

        const numEsp = Number(espVal);
        const outOfBounds = numEsp < rule.minValid || numEsp > rule.maxValid;
        const diff = (refVal !== null && refVal !== undefined) ? Math.abs(numEsp - Number(refVal)) : 0;
        const exceedsDiff = (refVal !== null && refVal !== undefined) && diff > rule.maxDiff;

        if (outOfBounds || exceedsDiff) {
            anomalies.push({
                parameter: key,
                espValue: numEsp,
                regionalValue: refVal,
                difference: Number(diff.toFixed(2)),
                tolerance: rule.maxDiff,
                unit: rule.unit,
                reason: outOfBounds ? "Out of valid sensor range" : `Differs by ${diff.toFixed(1)}${rule.unit} (exceeds ±${rule.maxDiff}${rule.unit})`
            });
            // Keep physically valid ESP32 readings; only fall back if out of valid hardware bounds
            verified[key] = outOfBounds ? (refVal !== null && refVal !== undefined ? refVal : numEsp) : numEsp;
        } else {
            verified[key] = numEsp;
        }
    }

    return { anomalies, verified };
}

async function sendMalfunctionEmailAlert(anomalies) {
    if (!anomalies.length) return false;
    const adminEmail = process.env.ADMIN_ALERT_EMAIL;
    const subject = `⚠️ Zephyrus Sensor Check Alert (${anomalies.map(a => a.parameter).join(', ')})`;
    const lines = anomalies.map(a =>
        `• ${a.parameter.toUpperCase()}: ESP32=${a.espValue}${a.unit} vs Regional=${a.regionalValue ?? 'N/A'}${a.unit} — ${a.reason}`
    ).join('\n');
    const textBody = `Zephyrus Campus Sensor Cross-Check detected a possible sensor fault or drift:\n\n${lines}\n\nRegional data is used until the sensor is inspected.\nTime: ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`;

    try {
        if (process.env.EMAIL_WEBHOOK_URL) {
            await axios.post(process.env.EMAIL_WEBHOOK_URL, { to: adminEmail, subject, body: textBody, anomalies }, { timeout: 6000 });
            return true;
        }
        if (process.env.RESEND_API_KEY && adminEmail) {
            await axios.post("https://api.resend.com/emails", {
                from: process.env.RESEND_FROM_EMAIL || "Zephyrus <onboarding@resend.dev>",
                to: [adminEmail], subject, text: textBody
            }, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, timeout: 6000 });
            return true;
        }
        if (process.env.BREVO_API_KEY && adminEmail) {
            await axios.post("https://api.brevo.com/v3/smtp/email", {
                sender: { name: "Zephyrus Core", email: process.env.BREVO_FROM_EMAIL || adminEmail },
                to: [{ email: adminEmail }], subject, textContent: textBody
            }, { headers: { "api-key": process.env.BREVO_API_KEY }, timeout: 6000 });
            return true;
        }
    } catch (err) {
        console.warn("Malfunction email dispatch failed:", err.message);
    }
    return false;
}

async function generateGeminiAlert(category, telemetry, collectorMessage = null, morningStats = null) {
    if (!ai) return getCategoryFallback(category, collectorMessage, morningStats);

    const examplePool = (ALERT_TEMPLATES[category] || ALERT_TEMPLATES.pleasant)
        .map(t => `- "${t.title} — ${t.body}"`).join('\n');

    const prompt = `
You are Zephyrus, the witty, classy weather companion for Nirmala College, Muvattupuzha (Kerala).
Generate ONE short, eye-catching push notification for category "${category}".

LIVE TELEMETRY:
- Temp: ${telemetry.temp ?? 'N/A'}°C | Humidity: ${telemetry.hum ?? 'N/A'}% | UV: ${telemetry.uv ?? 'N/A'}
- Wind: ${telemetry.windSpeed ?? 0} km/h | Rain Prob: ${telemetry.precipProb ?? 0}% | WMO: ${telemetry.wmoCode}
${morningStats ? `- Today Forecast High: ${morningStats.maxTemp}°C, Low: ${morningStats.minTemp}°C, Max Rain Chance: ${morningStats.rainProbMax}%` : ''}
${collectorMessage ? `- Collector Notice: ${collectorMessage}` : ''}

STYLE EXAMPLES FOR THIS MODE:
${examplePool}

RULES:
1. Keep title under 6 words with 1-2 eye-catching emojis.
2. Keep body ultra-short (max 15-18 words) with casual Kerala warmth & practical care (umbrella / water bottle / raincoat / chaya).
3. ALWAYS address the user warmly as "Nirmalite" (or "Nirmalites") inside either the title or body.
4. Return ONLY valid JSON: {"title":"...","body":"..."}`;

    try {
        const response = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: prompt,
            config: {
                responseMimeType: "application/json",
                temperature: category === "redAlert" || category === "windStorm" ? 0.3 : 0.85
            }
        });
        const parsed = JSON.parse(response.text);
        if (parsed?.title && parsed?.body) return ensureNirmaliteMention(parsed);
    } catch (err) {
        console.warn("Gemini fallback triggered:", err.message);
    }
    return getCategoryFallback(category, collectorMessage, morningStats);
}

function parseRssItems(xml, regionLabel) {
    const items = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let match;
    while ((match = itemRegex.exec(xml)) !== null && items.length < 6) {
        const block = match[1];
        const title = (block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/i) || [])[1]
            || (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || "";
        const link = (block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || "";
        const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || "";
        const cleanTitle = title.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim();
        if (cleanTitle) items.push({ title: cleanTitle, link: link.trim(), pubDate: pubDate.trim(), region: regionLabel });
    }
    return items;
}

const WEATHER_KEYWORDS = [
    "weather", "rain", "monsoon", "storm", "thunderstorm", "lightning", "flood",
    "landslide", "mudslide", "cloudburst", "cyclone", "heatwave", "heat wave",
    "imd", "red alert", "orange alert", "yellow alert", "collector", "holiday",
    "dam", "shutter", "wind", "hail", "drizzle", "temperature", "uv", "aqi", "climate"
];

function isWeatherOnlyHeadline(title) {
    const t = title.toLowerCase();
    return WEATHER_KEYWORDS.some(k => t.includes(k));
}

async function syncWeatherNewsAndHolidays() {
    try {
        const feeds = [
            { url: "https://news.google.com/rss/search?q=Ernakulam+OR+Idukki+OR+Wayanad+OR+Kerala+landslide+OR+flood+OR+rain+alert+OR+Collector&hl=en-IN&gl=IN&ceid=IN:en", region: "Local" },
            { url: "https://news.google.com/rss/search?q=IMD+Kerala+weather+monsoon+cyclone+heatwave+warning&hl=en-IN&gl=IN&ceid=IN:en", region: "State" },
            { url: "https://news.google.com/rss/search?q=WMO+extreme+weather+cyclone+flood+heatwave+warning&hl=en&gl=US&ceid=US:en", region: "Global" }
        ];
        const results = await Promise.allSettled(feeds.map(f => axios.get(f.url, { timeout: 5500 })));
        const combined = [];
        results.forEach((res, idx) => {
            if (res.status === "fulfilled" && typeof res.value.data === "string") {
                const weatherOnly = parseRssItems(res.value.data, feeds[idx].region)
                    .filter(item => isWeatherOnlyHeadline(item.title));
                combined.push(...weatherOnly);
            }
        });

        if (combined.length > 0) {
            await db.ref("kerala_weather/news_headlines").set({ updatedAt: Date.now(), articles: combined.slice(0, 15) });

            const holidayCandidate = combined.find(a => {
                const t = a.title.toLowerCase();
                return (t.includes("collector") || t.includes("holiday")) &&
                    (t.includes("rain") || t.includes("red alert") || t.includes("orange alert")) &&
                    (t.includes("ernakulam") || t.includes("kerala"));
            });
            if (holidayCandidate) {
                await db.ref("kerala_weather/rain_holiday_pending").set({
                    headline: holidayCandidate.title,
                    link: holidayCandidate.link,
                    status: "Pending Verification",
                    detectedAt: Date.now()
                });
                return holidayCandidate;
            }
        }
    } catch (e) {
        console.warn("RSS sync skipped:", e.message);
    }
    return null;
}

function computeDistrictSeverity(wmoCode, tempC, windSpeed, precipMm) {
    if (wmoCode >= 95 || precipMm >= 12 || windSpeed >= 45) return "red";
    if ([65, 67, 82].includes(wmoCode) || precipMm >= 4 || tempC >= 37) return "orange";
    if ([51, 53, 55, 61, 63, 80, 81].includes(wmoCode) || precipMm >= 0.5 || tempC >= 34) return "yellow";
    return "green";
}

// Send FCM in batches of 500 (supports up to 1,000 subscribers cleanly)
async function sendBatchedNotifications(tokens, title, body) {
    let totalSent = 0;
    const tokensToRemove = [];

    for (let i = 0; i < tokens.length; i += FCM_BATCH_SIZE) {
        const batch = tokens.slice(i, i + FCM_BATCH_SIZE);
        const response = await messaging.sendEachForMulticast({
            notification: { title, body },
            webpush: {
                notification: {
                    icon: "https://zephyrus-f1a79.web.app/zephyrus-logo.png",
                    tag: "weather-update",
                    renotify: true
                }
            },
            tokens: batch
        });
        totalSent += response.successCount;

        response.responses.forEach((resp, idx) => {
            if (!resp.success) {
                const errCode = resp.error?.code;
                if (errCode === 'messaging/invalid-registration-token' || errCode === 'messaging/registration-token-not-registered') {
                    const tokenKey = batch[idx].replace(/[^a-zA-Z0-9]/g, "").slice(-64);
                    tokensToRemove.push(db.ref(`tokens/${tokenKey}`).remove());
                }
            }
        });
    }

    await Promise.all(tokensToRemove);
    return { totalSent, removedCount: tokensToRemove.length };
}

export default async function handler(req, res) {
    if (!process.env.CRON_SECRET) {
        return res.status(500).json({ error: 'CRON_SECRET is not configured in Vercel Environment Variables' });
    }
    const authHeader = req.headers['authorization'];
    if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
        ensureFirebaseInit();
    } catch (initErr) {
        return res.status(500).json({ error: initErr.message });
    }

    const nowMs = Date.now();
    const localDate = new Date(new Date(nowMs).toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const currentHour = localDate.getHours();
    const currentMinute = localDate.getMinutes();
    const todayKey = localDate.toISOString().slice(0, 10);
    const isQuiet = currentHour >= 21 || currentHour < 6;

    try {
        // ============================================================
        // 15-MINUTE CHECK: Gov of Kerala Collector Alerts + RSS Feeds
        // ============================================================
        const [govSnap, lastSnap, holidayMatch] = await Promise.all([
            db.ref('kerala_weather/district_collector_alerts').once('value'),
            db.ref('system_monitor/alert_cooldowns').once('value'),
            syncWeatherNewsAndHolidays()
        ]);

        const govAlerts = govSnap.exists() ? govSnap.val() : {};
        const last = lastSnap.exists() ? lastSnap.val() : {};

        const ernAlert = govAlerts.ernakulam;
        const govAlertId = ernAlert?.updatedAt ? `ern_${ernAlert.level}_${ernAlert.updatedAt}` : null;
        const isNewGovAlert = ernAlert && (ernAlert.level === "red" || ernAlert.level === "orange") && govAlertId !== last.lastGovAlertId;

        // Determine if it is time for the 30-MINUTE CHECK or COMPULSORY 6:00 AM PREDICTION
        const minsSince30mCheck = (nowMs - (last.last30MinCheckTime || 0)) / 60000;
        const isCompulsory6AmSlot = (currentHour === 6 && currentMinute < 30 && last.lastMorningPredictionDate !== todayKey);
        const run30MinFullCheck = isCompulsory6AmSlot || minsSince30mCheck >= 27;

        let category = null;
        let cooldownField = null;
        let morningStats = null;
        let loggedNewEspRow = false;
        let anomaliesCount = 0;
        let telemetryForAI = { temp: last.temperature ?? null, hum: null, uv: null, windSpeed: 0, precipProb: 0, wmoCode: last.weather_code ?? 0 };
        let updateTelemetry = { ...last, timestamp: nowMs };

        // Priority 1: Immediate 15-min Gov of Kerala / Collector Alert
        if (isNewGovAlert) {
            category = "redAlert";
            cooldownField = "lastGovAlertId";
        }

        // ============================================================
        // 30-MINUTE CHECK: Full Weather, ESP Cross-Check, Logging & 6 AM Prediction
        // ============================================================
        if (run30MinFullCheck) {
            const campusUrl = `https://api.open-meteo.com/v1/forecast?latitude=${CAMPUS_LAT}&longitude=${CAMPUS_LON}&current=temperature_2m,relative_humidity_2m,weather_code,surface_pressure,uv_index,wind_speed_10m,precipitation&hourly=precipitation_probability&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=1&timezone=auto`;
            const aqiUrl = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${CAMPUS_LAT}&longitude=${CAMPUS_LON}&current=us_aqi`;
            const lats = KERALA_DISTRICTS.map(d => d.lat).join(',');
            const lons = KERALA_DISTRICTS.map(d => d.lon).join(',');
            const keralaUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}&current=temperature_2m,weather_code,precipitation,wind_speed_10m&timezone=auto`;

            const [campusRes, aqiRes, keralaRes, paramSnap, adminAccessSnap] = await Promise.all([
                axios.get(campusUrl, { timeout: 7000 }),
                axios.get(aqiUrl, { timeout: 7000 }).catch(() => ({ data: {} })),
                axios.get(keralaUrl, { timeout: 7000 }).catch(() => ({ data: [] })),
                db.ref('parameters').once('value'),
                db.ref('admin_acess').once('value')
            ]);

            const cur = campusRes.data.current || {};
            const precipProb = campusRes.data.hourly?.precipitation_probability?.[currentHour] ?? 0;
            morningStats = {
                maxTemp: campusRes.data.daily?.temperature_2m_max?.[0] ?? null,
                minTemp: campusRes.data.daily?.temperature_2m_min?.[0] ?? null,
                rainProbMax: campusRes.data.daily?.precipitation_probability_max?.[0] ?? precipProb
            };

            const meteoAqi = aqiRes.data?.current?.us_aqi ?? null;
            const p = paramSnap.exists() ? paramSnap.val() : {};
            const adminData = adminAccessSnap.exists() ? adminAccessSnap.val() : {};
            const lastSeen = Math.max(Number(adminData.last_seen) || 0, toFiniteNum(p.timestamp) || 0);
            const espOnline = lastSeen > 0 && (nowMs - lastSeen) <= ESP_TIMEOUT_MS;

            if (adminData.is_online !== espOnline) {
                await db.ref('admin_acess/is_online').set(espOnline);
            }

            const meteoValues = {
                temperature: cur.temperature_2m ?? null,
                humidity: cur.relative_humidity_2m ?? null,
                uv: cur.uv_index ?? null,
                pressure: cur.surface_pressure ?? null,
                aqi: meteoAqi
            };

            let rawEspPress = toFiniteNum(p.pressure ?? p.atmospheric_pressure ?? p.press);
            if (rawEspPress !== null && rawEspPress > 2000) rawEspPress = rawEspPress / 100;

            const espRainGauge = toFiniteNum(p.rain_gauge ?? p.rain_water_gauge ?? p.rainfall ?? p.rain_mm);
            const espRainSensor = toBoolFlag(p.rain_sensor ?? p.is_raining ?? p.rain_detected);
            const espThunderstorm = toBoolFlag(p.thunderstorm ?? p.thunderstorm_alert ?? p.lightning ?? p.lightning_detector);

            const espValues = espOnline ? {
                temperature: toFiniteNum(p.temperature ?? p.temp),
                humidity: toFiniteNum(p.humidity ?? p.hum),
                uv: toFiniteNum(p.uv ?? p.uv_index ?? p.uvi),
                pressure: rawEspPress,
                aqi: toFiniteNum(p.air_quality ?? p.aqi ?? p.us_aqi)
            } : { temperature: null, humidity: null, uv: null, pressure: null, aqi: null };

            const { anomalies, verified } = crossCheckSensors(espValues, meteoValues);
            anomaliesCount = anomalies.length;

            await db.ref('system_monitor/sensor_health').set({
                espOnline,
                status: anomalies.length > 0 ? "check_required" : "healthy",
                anomalies,
                checkedAt: nowMs
            });

            const minsSinceEmail = (nowMs - (last.lastMalfunctionEmailTime || 0)) / 60000;
            if (anomalies.length > 0 && minsSinceEmail >= 360) {
                const emailSent = await sendMalfunctionEmailAlert(anomalies);
                if (emailSent) updateTelemetry.lastMalfunctionEmailTime = nowMs;
            }

            // Log ONLY when ESP32 pushed new data
            const lastLoggedEspTime = Number(last.lastLoggedEspTime) || 0;
            if (espOnline && lastSeen > lastLoggedEspTime && espValues.temperature !== null) {
                await db.ref('weather_data_logs/records').push({
                    timestamp: lastSeen,
                    logged_at: nowMs,
                    esp_temp: espValues.temperature,
                    esp_hum: espValues.humidity,
                    esp_uv: espValues.uv,
                    esp_aqi: espValues.aqi,
                    esp_pressure: espValues.pressure,
                    esp_rain_gauge: espRainGauge,
                    esp_rain_detected: espRainSensor,
                    esp_thunderstorm: espThunderstorm,
                    meteo_temp: meteoValues.temperature,
                    meteo_hum: meteoValues.humidity,
                    meteo_precip_mm: cur.precipitation ?? 0,
                    meteo_uv: meteoValues.uv,
                    meteo_pressure: meteoValues.pressure,
                    meteo_aqi: meteoValues.aqi
                });
                loggedNewEspRow = true;
                updateTelemetry.lastLoggedEspTime = lastSeen;
            }

            // Archive Red/Orange District Events
            const keralaArr = Array.isArray(keralaRes.data) ? keralaRes.data : [];
            const archivePromises = [];
            keralaArr.forEach((distData, idx) => {
                const dist = KERALA_DISTRICTS[idx];
                const dc = distData?.current || {};
                const autoLvl = computeDistrictSeverity(dc.weather_code ?? 0, dc.temperature_2m ?? 28, dc.wind_speed_10m ?? 0, dc.precipitation ?? 0);
                const finalLvl = govAlerts[dist.key]?.level || autoLvl;
                if (finalLvl === "red" || finalLvl === "orange") {
                    archivePromises.push(db.ref(`kerala_weather/severe_event_archive/${todayKey}_${dist.key}_${finalLvl}`).set({
                        date: todayKey,
                        district: dist.name,
                        severity: finalLvl,
                        temp: dc.temperature_2m ?? null,
                        wind: dc.wind_speed_10m ?? null,
                        message: govAlerts[dist.key]?.message || `${finalLvl.toUpperCase()} weather condition recorded.`,
                        timestamp: nowMs
                    }));
                }
            });
            await Promise.all(archivePromises);

            const activeTemp = verified.temperature;
            const activeHum = verified.humidity;
            const activeUv = verified.uv;
            const wmoCode = cur.weather_code ?? 0;
            const windSpeed = cur.wind_speed_10m ?? 0;
            const lightningOn = (espOnline && Boolean(espThunderstorm)) || [95, 96, 99].includes(wmoCode);
            const espRaining = espOnline && (Boolean(espRainSensor) || (espRainGauge !== null && Number(espRainGauge) > 0));

            telemetryForAI = { temp: activeTemp, hum: activeHum, uv: activeUv, windSpeed, precipProb, wmoCode };
            updateTelemetry.temperature = activeTemp;
            updateTelemetry.weather_code = wmoCode;
            updateTelemetry.is_severe = lightningOn || Boolean(isNewGovAlert);
            updateTelemetry.last30MinCheckTime = nowMs;

            if (!category) {
                const minsSinceRain = (nowMs - (last.lastRainAlertTime || 0)) / 60000;
                const minsSinceHeat = (nowMs - (last.lastHeatAlertTime || 0)) / 60000;
                const minsSinceWind = (nowMs - (last.lastWindAlertTime || 0)) / 60000;

                const isHeavyRain = [63, 65, 67, 81, 82].includes(wmoCode) || (cur.precipitation ?? 0) >= 4 || (espRainGauge !== null && Number(espRainGauge) >= 5);
                const isLightRain = espRaining || [51, 53, 55, 61, 80].includes(wmoCode) || precipProb >= STANDARD_THRESHOLDS.lightRainProb;
                const isWindStorm = lightningOn || windSpeed >= STANDARD_THRESHOLDS.windStormSpeed || [95, 96, 99].includes(wmoCode);
                const isScorching = (activeTemp !== null && activeTemp >= STANDARD_THRESHOLDS.tempMax) || (activeUv !== null && activeUv >= STANDARD_THRESHOLDS.uvMax);

                if (isCompulsory6AmSlot) {
                    category = "morning";
                    cooldownField = "lastMorningPredictionDate";
                } else if (isWindStorm && minsSinceWind >= 60) {
                    category = "windStorm";
                    cooldownField = "lastWindAlertTime";
                } else if (!isQuiet) {
                    if (isHeavyRain && minsSinceRain >= 90) {
                        category = "heavyRain";
                        cooldownField = "lastRainAlertTime";
                    } else if (isLightRain && minsSinceRain >= 120) {
                        category = "lightRain";
                        cooldownField = "lastRainAlertTime";
                    } else if (isScorching && minsSinceHeat >= 150) {
                        category = "scorching";
                        cooldownField = "lastHeatAlertTime";
                    }
                }
            }
        }

        if (!category) {
            await db.ref('system_monitor/alert_cooldowns').set(updateTelemetry);
            return res.status(200).json({
                message: run30MinFullCheck ? "30-min check complete." : "15-min Gov alert check complete.",
                loggedNewEspRow,
                anomaliesCount,
                holidayDetected: Boolean(holidayMatch)
            });
        }

        const payload = await generateGeminiAlert(category, telemetryForAI, ernAlert?.message, morningStats);

        // Fetch up to MAX_SUBSCRIBERS (1000) tokens
        const tokensSnap = await db.ref('tokens').limitToFirst(MAX_SUBSCRIBERS).once('value');
        if (!tokensSnap.exists()) {
            await db.ref('system_monitor/alert_cooldowns').set(updateTelemetry);
            return res.status(200).json({ message: "No subscribers.", category, loggedNewEspRow });
        }

        const tokens = [];
        tokensSnap.forEach((child) => { if (child.val()?.token) tokens.push(child.val().token); });

        const { totalSent, removedCount } = await sendBatchedNotifications(tokens, payload.title, payload.body);

        if (cooldownField === "lastGovAlertId") updateTelemetry.lastGovAlertId = govAlertId;
        else if (cooldownField === "lastMorningPredictionDate") updateTelemetry.lastMorningPredictionDate = todayKey;
        else if (cooldownField) updateTelemetry[cooldownField] = nowMs;

        await db.ref('system_monitor/alert_cooldowns').set(updateTelemetry);

        return res.status(200).json({
            success: true,
            category,
            title: payload.title,
            subscriberCount: tokens.length,
            sentCount: totalSent,
            removedCount,
            loggedNewEspRow
        });
    } catch (error) {
        console.error("Cron Execution Error:", error);
        return res.status(500).json({ error: 'Internal Server Error' });
    }
}
