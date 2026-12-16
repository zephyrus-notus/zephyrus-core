import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATABASE_URL = 'https://zephyrus-f1a79-default-rtdb.asia-southeast1.firebasedatabase.app';

function findServiceAccountPath() {
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
        return process.env.GOOGLE_APPLICATION_CREDENTIALS;
    }
    const direct = path.resolve('./serviceAccountKey.json');
    if (fs.existsSync(direct)) return direct;

    const files = fs.readdirSync(process.cwd());
    const match = files.find((f) => f.includes('firebase-adminsdk') && f.endsWith('.json'));
    if (match) return path.resolve(match);

    return null;
}

function base64UrlEncode(input) {
    return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getAccessToken(serviceAccount) {
    const now = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64UrlEncode(JSON.stringify({
        iss: serviceAccount.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600
    }));

    const signingInput = `${header}.${payload}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    const signature = signer.sign(serviceAccount.private_key, 'base64')
        .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

    const jwt = `${signingInput}.${signature}`;

    const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: jwt
        })
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
        throw new Error(`OAuth token error: ${JSON.stringify(data)}`);
    }
    return data.access_token;
}

async function rtdbGet(nodePath, token) {
    const res = await fetch(`${DATABASE_URL}/${nodePath}.json?access_token=${encodeURIComponent(token)}`);
    if (!res.ok) throw new Error(`GET ${nodePath} failed: ${res.status}`);
    return res.json();
}

async function rtdbPut(nodePath, value, token) {
    const res = await fetch(`${DATABASE_URL}/${nodePath}.json?access_token=${encodeURIComponent(token)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value)
    });
    if (!res.ok) throw new Error(`PUT ${nodePath} failed: ${res.status}`);
    return res.json();
}

async function run() {
    const credPath = findServiceAccountPath();
    if (!credPath) {
        console.error('No Firebase Admin JSON key found in the project folder.');
        console.error('Save the downloaded Firebase key as ./serviceAccountKey.json (or keep its *-firebase-adminsdk-*.json filename in this folder).');
        process.exit(1);
    }

    console.log('Using credential file:', path.basename(credPath));
    const serviceAccount = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const token = await getAccessToken(serviceAccount);
    console.log('Authenticated with Firebase RTDB:', DATABASE_URL);

    const [rootLogs, legacyLogs, lastTel, cleanLogs, keralaWeather, sysMonitor] = await Promise.all([
        rtdbGet('log_monit', token),
        rtdbGet('admin_acess/log_monit', token),
        rtdbGet('last_telemetry', token),
        rtdbGet('weather_data_logs/records', token),
        rtdbGet('kerala_weather', token),
        rtdbGet('system_monitor', token)
    ]);

    // 1. Non-destructive migration of existing logs into weather_data_logs/records
    if (!cleanLogs) {
        const merged = {
            ...(legacyLogs && typeof legacyLogs === 'object' ? legacyLogs : {}),
            ...(rootLogs && typeof rootLogs === 'object' ? rootLogs : {})
        };
        if (Object.keys(merged).length > 0) {
            await rtdbPut('weather_data_logs/records', merged, token);
            console.log(`Migrated ${Object.keys(merged).length} log entries into weather_data_logs/records.`);
        } else {
            await rtdbPut('weather_data_logs', { records: { _init: { note: 'ESP32 + Muvattupuzha logs will appear here' } } }, token);
            console.log('Created weather_data_logs/records folder.');
        }
    } else {
        console.log('weather_data_logs/records already exists — preserved.');
    }

    // 2. Initialize kerala_weather subfolders
    if (!keralaWeather) {
        await rtdbPut('kerala_weather', {
            district_collector_alerts: {
                ernakulam: {
                    level: 'green',
                    message: 'No special warning active.',
                    updatedAt: Date.now(),
                    updatedBy: 'init-script'
                }
            },
            rain_holiday_pending: {
                headline: '',
                link: '',
                status: 'Clear',
                detectedAt: 0
            },
            news_headlines: {
                updatedAt: 0,
                articles: []
            },
            severe_event_archive: {}
        }, token);
        console.log('Created kerala_weather subfolders.');
    } else {
        console.log('kerala_weather already exists — preserved.');
    }

    // 3. Initialize system_monitor subfolders
    if (!sysMonitor) {
        const prev = lastTel && typeof lastTel === 'object' ? lastTel : {};
        await rtdbPut('system_monitor', {
            sensor_health: {
                espOnline: false,
                status: 'healthy',
                anomalies: [],
                checkedAt: Date.now()
            },
            alert_cooldowns: {
                is_severe: prev.is_severe ?? false,
                temperature: prev.temperature ?? null,
                weather_code: prev.weather_code ?? 0,
                timestamp: prev.timestamp ?? Date.now(),
                lastLoggedEspTime: prev.lastLoggedEspTime ?? 0,
                lastRainAlertTime: prev.lastRainAlertTime ?? 0,
                lastHeatAlertTime: prev.lastHeatAlertTime ?? 0,
                lastWindAlertTime: prev.lastWindAlertTime ?? 0,
                lastGreetingTime: prev.lastGreetingTime ?? 0,
                lastMalfunctionEmailTime: prev.lastMalfunctionEmailTime ?? 0,
                lastGovAlertId: prev.lastGovAlertId ?? ''
            }
        }, token);
        console.log('Created system_monitor subfolders.');
    } else {
        console.log('system_monitor already exists — preserved.');
    }

    console.log('Complete! Existing admin_acess, parameters, and tokens were preserved.');
}

run().catch((err) => {
    console.error('Setup failed:', err.message);
    process.exit(1);
});
