/*
 * ============================================================================
 *  ZEPHYRUS WEATHER CORE — ESP32-S3 TELEMETRY FIRMWARE
 *  Department of Physics, Nirmala College Muvattupuzha (Autonomous)
 * ============================================================================
 *  Board Target : ESP32-S3 (ESP32S3 Dev Module)
 *  Wi-Fi        : "Nirmala College" (Hardware MAC already registered on server)
 *  Firebase RTDB: https://zephyrus-f1a79-default-rtdb.asia-southeast1.firebasedatabase.app
 *
 *  MODULAR SENSOR SWITCHES:
 *  - Keep ENABLE_DHT22 = 1 for your current DHT22 setup (GPIO 4).
 *  - Whenever you wire a new sensor later, change its flag from 0 -> 1.
 *  - Unwired sensors push "--" / false so Zephyrus keeps Open-Meteo active
 *    for those parameters without triggering false alerts.
 * ============================================================================
 */

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <time.h>
#include <DHT.h>

// ============================================================================
// 1. SENSOR MODULE SWITCHES (1 = Connected Now, 0 = Add Later)
// ============================================================================
#define ENABLE_DHT22            1   // Temperature + Humidity (Active now)
#define ENABLE_BMP280           0   // Atmospheric Pressure (hPa) via I2C (0x76 / 0x77)
#define ENABLE_UV_VEML6075      0   // UV Index via I2C (VEML6075)
#define ENABLE_UV_GUVA_ANALOG   0   // UV Index via Analog ADC (GUVA-S12SD)
#define ENABLE_AQI_PMS5003      0   // Air Quality PM2.5 -> US-AQI via UART (PMS5003)
#define ENABLE_AQI_MQ135        0   // Air Quality Gas via Analog ADC (MQ-135)
#define ENABLE_RAIN_GAUGE       0   // Tipping-Bucket Rain Gauge (mm) + YL-83 Plate
#define ENABLE_LIGHTNING_AS3935 0   // AS3935 RF Lightning Detector (I2C + IRQ)

// Optional sensor libraries (used only when matching flag above is set to 1)
#if ENABLE_BMP280
  #include <Adafruit_BMP280.h>
  Adafruit_BMP280 bmp;
  bool bmpReady = false;
#endif

#if ENABLE_UV_VEML6075
  #include <Adafruit_VEML6075.h>
  Adafruit_VEML6075 veml;
  bool vemlReady = false;
#endif

#if ENABLE_LIGHTNING_AS3935
  #include "SparkFun_AS3935.h"
  #define AS3935_ADDR 0x03
  SparkFun_AS3935 lightning(AS3935_ADDR);
  bool as3935Ready = false;
#endif

// ============================================================================
// 2. COLLEGE WI-FI CONFIGURATION ("Nirmala College" — MAC Already Registered)
// ============================================================================
const char* WIFI_SSID     = "Nirmala College";
const char* WIFI_PASSWORD = "";   // Leave "" for open MAC-registered Wi-Fi

// ============================================================================
// 3. FIREBASE REALTIME DATABASE CONFIG (zephyrus-f1a79)
// ============================================================================
const char* FIREBASE_RTDB_HOST = "https://zephyrus-f1a79-default-rtdb.asia-southeast1.firebasedatabase.app";
const char* FIREBASE_DB_AUTH   = ""; // Leave empty (public write rules active on /parameters & /admin_acess)

// Push interval: 5 minutes (stays well inside 30-min online window & Spark free tier)
const unsigned long PUSH_INTERVAL_MS  = 5UL * 60UL * 1000UL;
const unsigned long RETRY_INTERVAL_MS = 30UL * 1000UL;

// ============================================================================
// 4. SAFE ESP32-S3 GPIO PINOUT (Avoids Flash/PSRAM GPIO 26-37 & USB 19-20)
// ============================================================================
#define PIN_DHT22       4     // DHT22 Data pin (use 4.7k-10k ohm pull-up to 3.3V)
#define DHT_TYPE        DHT22

#define PIN_I2C_SDA     8     // Shared I2C bus: BMP280, VEML6075, AS3935
#define PIN_I2C_SCL     9

#define PIN_UV_ANALOG   5     // ADC1_CH4: GUVA-S12SD analog UV
#define PIN_MQ135_ADC   6     // ADC1_CH5: MQ-135 (step down 5V AO to <= 3.3V!)
#define PIN_RAIN_TIP    7     // Tipping-bucket reed switch -> GND (INPUT_PULLUP)
#define PIN_RAIN_PLATE  15    // YL-83 rain plate digital DO (LOW = rain/wet)
#define PIN_AS3935_IRQ  16    // AS3935 lightning interrupt pin
#define PIN_PMS_RX      17    // ESP32-S3 UART1 RX <- PMS5003 TX
#define PIN_PMS_TX      18    // ESP32-S3 UART1 TX -> PMS5003 RX

// ============================================================================
// 5. GLOBALS & INTERRUPT HANDLERS
// ============================================================================
DHT dht(PIN_DHT22, DHT_TYPE);

volatile unsigned long rainTipCount = 0;
volatile unsigned long lastTipMicros = 0;
const float MM_PER_TIP = 0.2794f; // Standard tipping-bucket calibration (mm per tip)

volatile bool lightningFlag = false;
int lastLightningDistKm = -1;
unsigned long lastLightningTriggerMs = 0;
const unsigned long LIGHTNING_HOLD_MS = 15UL * 60UL * 1000UL;

unsigned long lastPushMs = 0;
bool firstBootPushDone = false;

#if ENABLE_RAIN_GAUGE
void IRAM_ATTR onRainTipISR() {
  unsigned long nowUs = micros();
  if (nowUs - lastTipMicros > 50000UL) { // 50 ms reed-switch debounce
    rainTipCount++;
    lastTipMicros = nowUs;
  }
}
#endif

#if ENABLE_LIGHTNING_AS3935
void IRAM_ATTR onLightningISR() {
  lightningFlag = true;
}
#endif

// ============================================================================
// NTP TIME SYNC (IST +05:30 -> 13-digit Unix Epoch Milliseconds)
// ============================================================================
void syncNtpTime() {
  configTime(19800, 0, "pool.ntp.org", "time.nist.gov", "time.google.com");
  Serial.print("[TIME] Syncing NTP");
  time_t now = time(nullptr);
  int tries = 0;
  while (now < 1700000000 && tries < 25) {
    delay(400);
    Serial.print(".");
    now = time(nullptr);
    tries++;
  }
  Serial.println(now >= 1700000000 ? " OK" : " Failed (will retry)");
}

uint64_t getEpochMs() {
  time_t now = time(nullptr);
  if (now < 1700000000) return 0ULL;
  return ((uint64_t)now) * 1000ULL;
}

// ============================================================================
// WI-FI CONNECTION ("Nirmala College" MAC-Registered Server)
// ============================================================================
void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);         // Keep Wi-Fi radio awake for reliable campus AP link
  WiFi.setAutoReconnect(true);

  Serial.print("[WIFI] Hardware MAC: ");
  Serial.println(WiFi.macAddress());
  Serial.print("[WIFI] Connecting to ");
  Serial.println(WIFI_SSID);

  if (strlen(WIFI_PASSWORD) > 0) {
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  } else {
    WiFi.begin(WIFI_SSID);
  }

  unsigned long startMs = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startMs < 25000UL) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WIFI] Connected! IP: ");
    Serial.println(WiFi.localIP());
    Serial.print("[WIFI] Signal RSSI: ");
    Serial.print(WiFi.RSSI());
    Serial.println(" dBm");
  } else {
    Serial.println("[WIFI] Retry in next cycle...");
  }
}

// ============================================================================
// OPTIONAL PMS5003 PARTICULATE -> US-AQI CONVERTER
// ============================================================================
#if ENABLE_AQI_PMS5003
int readPms5003Aqi() {
  uint8_t buf[32];
  unsigned long t0 = millis();
  while (Serial1.available() >= 32 || (millis() - t0 < 1200)) {
    if (Serial1.available() >= 2 && Serial1.peek() == 0x42) {
      Serial1.readBytes(buf, 32);
      if (buf[0] == 0x42 && buf[1] == 0x4D) {
        uint16_t pm25 = (buf[12] << 8) | buf[13];
        if (pm25 <= 12) return map(pm25, 0, 12, 0, 50);
        if (pm25 <= 35) return map(pm25, 13, 35, 51, 100);
        if (pm25 <= 55) return map(pm25, 36, 55, 101, 150);
        if (pm25 <= 150) return map(pm25, 56, 150, 151, 200);
        return min(500, (int)map(pm25, 151, 500, 201, 500));
      }
    } else if (Serial1.available()) {
      Serial1.read();
    } else {
      delay(20);
    }
  }
  return -1;
}
#endif

// ============================================================================
// FIREBASE RTDB HTTPS REST PATCH HELPER
// ============================================================================
bool firebasePatch(const char* path, const String& jsonPayload) {
  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient https;
  String url = String(FIREBASE_RTDB_HOST) + path;
  if (strlen(FIREBASE_DB_AUTH) > 0) {
    url += "?auth=" + String(FIREBASE_DB_AUTH);
  }

  if (!https.begin(client, url)) {
    Serial.println("[FIREBASE] HTTPS begin failed");
    return false;
  }

  https.addHeader("Content-Type", "application/json");
  int code = https.PATCH(jsonPayload);
  String resp = https.getString();
  https.end();

  if (code >= 200 && code < 300) {
    Serial.printf("[FIREBASE] PATCH %s -> %d OK\n", path, code);
    return true;
  } else {
    Serial.printf("[FIREBASE] PATCH %s -> ERR %d: %s\n", path, code, resp.c_str());
    return false;
  }
}

// ============================================================================
// READ SENSORS & PUSH TO ZEPHYRUS FIREBASE RTDB
// ============================================================================
bool readAndPushTelemetry() {
  uint64_t epochMs = getEpochMs();
  if (epochMs == 0ULL) {
    syncNtpTime();
    epochMs = getEpochMs();
    if (epochMs == 0ULL) return false;
  }

  // 1. Temperature & Humidity (DHT22)
  bool hasTemp = false, hasHum = false;
  float tempVal = 0.0f, humVal = 0.0f;

#if ENABLE_DHT22
  float t = dht.readTemperature();
  float h = dht.readHumidity();
  if (isnan(t) || isnan(h)) {
    delay(2100);
    t = dht.readTemperature();
    h = dht.readHumidity();
  }
  if (!isnan(t) && t >= -10.0f && t <= 65.0f) {
    hasTemp = true;
    tempVal = t;
  }
  if (!isnan(h) && h >= 0.0f && h <= 100.0f) {
    hasHum = true;
    humVal = h;
  }
#endif

  // 2. Atmospheric Pressure (BMP280)
  bool hasPress = false;
  float pressVal = 0.0f;
#if ENABLE_BMP280
  if (bmpReady) {
    float p = bmp.readPressure() / 100.0f;
    if (!isnan(p) && p >= 850.0f && p <= 1100.0f) {
      hasPress = true;
      pressVal = p;
      if (!hasTemp) {
        float bt = bmp.readTemperature();
        if (!isnan(bt)) { hasTemp = true; tempVal = bt; }
      }
    }
  }
#endif

  // 3. UV Radiation Index (VEML6075 or GUVA-S12SD)
  bool hasUv = false;
  float uvVal = 0.0f;
#if ENABLE_UV_VEML6075
  if (vemlReady) {
    float u = veml.readUVI();
    if (!isnan(u) && u >= 0.0f && u <= 20.0f) {
      hasUv = true;
      uvVal = u;
    }
  }
#elif ENABLE_UV_GUVA_ANALOG
  {
    uint32_t mv = analogReadMilliVolts(PIN_UV_ANALOG);
    float u = (mv > 50) ? ((mv - 50) / 100.0f) : 0.0f;
    if (u <= 20.0f) { hasUv = true; uvVal = u; }
  }
#endif

  // 4. Air Quality Index (PMS5003 or MQ-135)
  bool hasAqi = false;
  int aqiVal = 0;
#if ENABLE_AQI_PMS5003
  {
    int pms = readPms5003Aqi();
    if (pms >= 0) { hasAqi = true; aqiVal = pms; }
  }
#elif ENABLE_AQI_MQ135
  {
    int raw = analogRead(PIN_MQ135_ADC);
    aqiVal = constrain(map(raw, 250, 3200, 15, 350), 0, 500);
    hasAqi = true;
  }
#endif

  // 5. Rain Gauge & Rain Plate
  bool hasRainGauge = false;
  float rainMmVal = 0.0f;
  bool rainDetected = false;
#if ENABLE_RAIN_GAUGE
  hasRainGauge = true;
  noInterrupts();
  unsigned long tips = rainTipCount;
  interrupts();
  rainMmVal = tips * MM_PER_TIP;
  bool plateWet = (digitalRead(PIN_RAIN_PLATE) == LOW);
  rainDetected = plateWet || (tips > 0);
#endif

  // 6. Thunderstorm & Lightning Detector (AS3935)
  bool lightningActive = false;
  bool hasLightningDist = false;
  int lightningDistVal = 0;
#if ENABLE_LIGHTNING_AS3935
  if (millis() - lastLightningTriggerMs <= LIGHTNING_HOLD_MS && lastLightningTriggerMs > 0) {
    lightningActive = true;
    if (lastLightningDistKm >= 0) {
      hasLightningDist = true;
      lightningDistVal = lastLightningDistKm;
    }
  }
#endif

  // Format numeric readings or "--" placeholders for unwired sensors
  char tempBuf[16], humBuf[16], uvBuf[16], aqiBuf[16], pressBuf[16], rainBuf[16], distBuf[16];
  if (hasTemp)          snprintf(tempBuf,  sizeof(tempBuf),  "%.1f", tempVal);         else snprintf(tempBuf,  sizeof(tempBuf),  "\"--\"");
  if (hasHum)           snprintf(humBuf,   sizeof(humBuf),   "%.1f", humVal);          else snprintf(humBuf,   sizeof(humBuf),   "\"--\"");
  if (hasUv)            snprintf(uvBuf,    sizeof(uvBuf),    "%.1f", uvVal);           else snprintf(uvBuf,    sizeof(uvBuf),    "\"--\"");
  if (hasAqi)           snprintf(aqiBuf,   sizeof(aqiBuf),   "%d",   aqiVal);          else snprintf(aqiBuf,   sizeof(aqiBuf),   "\"--\"");
  if (hasPress)         snprintf(pressBuf, sizeof(pressBuf), "%.1f", pressVal);        else snprintf(pressBuf, sizeof(pressBuf), "\"--\"");
  if (hasRainGauge)     snprintf(rainBuf,  sizeof(rainBuf),  "%.2f", rainMmVal);       else snprintf(rainBuf,  sizeof(rainBuf),  "\"--\"");
  if (hasLightningDist) snprintf(distBuf,  sizeof(distBuf),  "%d",   lightningDistVal); else snprintf(distBuf,  sizeof(distBuf),  "\"--\"");

  char tsBuf[24];
  snprintf(tsBuf, sizeof(tsBuf), "%llu", (unsigned long long)epochMs);

  // Build /parameters JSON payload
  String paramsJson = "{";
  paramsJson += "\"temperature\":" + String(tempBuf) + ",";
  paramsJson += "\"humidity\":" + String(humBuf) + ",";
  paramsJson += "\"uv\":" + String(uvBuf) + ",";
  paramsJson += "\"air_quality\":" + String(aqiBuf) + ",";
  paramsJson += "\"pressure\":" + String(pressBuf) + ",";
  paramsJson += "\"rain_gauge\":" + String(rainBuf) + ",";
  paramsJson += "\"rain_sensor\":" + String(rainDetected ? "true" : "false") + ",";
  paramsJson += "\"thunderstorm\":" + String(lightningActive ? "true" : "false") + ",";
  paramsJson += "\"lightning_distance\":" + String(distBuf) + ",";
  paramsJson += "\"timestamp\":" + String(tsBuf) + ",";
  paramsJson += "\"sensor_names\":{";
  paramsJson += "\"temperature\":\"DHT22 (ESP32-S3)\",";
  paramsJson += "\"humidity\":\"DHT22 (ESP32-S3)\",";
  paramsJson += "\"uv\":\"" + String(ENABLE_UV_VEML6075 ? "VEML6075" : (ENABLE_UV_GUVA_ANALOG ? "GUVA-S12SD" : "VEML6075 / GUVA-S12SD")) + "\",";
  paramsJson += "\"aqi\":\"" + String(ENABLE_AQI_PMS5003 ? "PMS5003" : (ENABLE_AQI_MQ135 ? "MQ-135" : "PMS5003 / MQ-135")) + "\",";
  paramsJson += "\"pressure\":\"BMP280 / BME280\",";
  paramsJson += "\"rain_gauge\":\"Tipping Bucket + YL-83\",";
  paramsJson += "\"lightning\":\"AS3935 RF Detector\"";
  paramsJson += "}}";

  String adminJson = "{\"is_online\":true,\"last_seen\":" + String(tsBuf) + "}";

  Serial.println("[DATA] " + paramsJson);
  bool okParams = firebasePatch("/parameters.json", paramsJson);
  bool okAdmin  = firebasePatch("/admin_acess.json", adminJson);

  return okParams && okAdmin;
}

// ============================================================================
// SETUP & LOOP
// ============================================================================
void setup() {
  Serial.begin(115200);
  delay(1000);
  Serial.println("\n=== ZEPHYRUS ESP32-S3 NODE (NIRMALA COLLEGE) ===");

#if ENABLE_DHT22
  dht.begin();
#endif

#if ENABLE_BMP280 || ENABLE_UV_VEML6075 || ENABLE_LIGHTNING_AS3935
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
#endif

#if ENABLE_BMP280
  bmpReady = bmp.begin(0x76) || bmp.begin(0x77);
  Serial.println(bmpReady ? "[SENSOR] BMP280 OK" : "[SENSOR] BMP280 not detected");
#endif

#if ENABLE_UV_VEML6075
  vemlReady = veml.begin();
  Serial.println(vemlReady ? "[SENSOR] VEML6075 OK" : "[SENSOR] VEML6075 not detected");
#endif

#if ENABLE_AQI_PMS5003
  Serial1.begin(9600, SERIAL_8N1, PIN_PMS_RX, PIN_PMS_TX);
#endif

#if ENABLE_RAIN_GAUGE
  pinMode(PIN_RAIN_TIP, INPUT_PULLUP);
  pinMode(PIN_RAIN_PLATE, INPUT);
  attachInterrupt(digitalPinToInterrupt(PIN_RAIN_TIP), onRainTipISR, FALLING);
#endif

#if ENABLE_LIGHTNING_AS3935
  pinMode(PIN_AS3935_IRQ, INPUT);
  as3935Ready = lightning.begin();
  if (as3935Ready) {
    lightning.setIndoorOutdoor(OUTDOOR);
    attachInterrupt(digitalPinToInterrupt(PIN_AS3935_IRQ), onLightningISR, RISING);
    Serial.println("[SENSOR] AS3935 Lightning Sensor OK");
  }
#endif

  connectWiFi();
  if (WiFi.status() == WL_CONNECTED) {
    syncNtpTime();
  }
}

void loop() {
  connectWiFi();

#if ENABLE_LIGHTNING_AS3935
  if (lightningFlag && as3935Ready) {
    lightningFlag = false;
    delay(2);
    int intVal = lightning.readInterruptReg();
    if (intVal == 0x08) {
      lastLightningDistKm = lightning.distanceToStorm();
      lastLightningTriggerMs = millis();
      Serial.printf("[LIGHTNING] Strike detected (%d km) -> pushing urgent alert\n", lastLightningDistKm);
      if (WiFi.status() == WL_CONNECTED) {
        readAndPushTelemetry();
        lastPushMs = millis();
      }
    }
  }
#endif

  unsigned long interval = firstBootPushDone ? PUSH_INTERVAL_MS : RETRY_INTERVAL_MS;
  if (!firstBootPushDone || (millis() - lastPushMs >= interval)) {
    if (WiFi.status() == WL_CONNECTED) {
      bool ok = readAndPushTelemetry();
      if (ok) {
        firstBootPushDone = true;
        lastPushMs = millis();
      } else {
        lastPushMs = millis() - (interval - RETRY_INTERVAL_MS);
      }
    } else {
      lastPushMs = millis();
    }
  }

  delay(250);
}
