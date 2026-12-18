// Import Firebase Compat scripts for the Service Worker (v10.12.0)
importScripts('https://www.gstatic.com/firebasejs/10.12.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyCLHONONZskj2xfmom9Vt5UBSfMwpWazGc",
  authDomain: "zephyrus-f1a79.firebaseapp.com",
  databaseURL: "https://zephyrus-f1a79-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "zephyrus-f1a79",
  storageBucket: "zephyrus-f1a79.firebasestorage.app",
  messagingSenderId: "972646489913",
  appId: "1:972646489913:web:6007af6811635b02b352e8",
  measurementId: "G-TDTEKWQ2B9"
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage(async (payload) => {
  // Delete any previous Zephyrus notifications before showing the new one
  try {
    const existing = await self.registration.getNotifications();
    existing.forEach((n) => n.close());
  } catch {}

  const rawTitle = payload.notification?.title || "Zephyrus Weather 🌤️";
  const rawBody = payload.notification?.body || "New campus weather update.";
  const hasNirmalite = `${rawTitle} ${rawBody}`.toLowerCase().includes("nirmalite");
  const notificationTitle = rawTitle;
  const notificationOptions = {
    body: hasNirmalite ? rawBody : `Hey Nirmalite — ${rawBody}`,
    icon: "/zephyrus-logo.png",
    badge: "/logo.webp",
    tag: "weather-update",
    renotify: true
  };

  return self.registration.showNotification(notificationTitle, notificationOptions);
});
