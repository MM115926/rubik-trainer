// Copy to auth-config.js and fill in your values. auth-config.js is gitignored.
window.RK_AUTH_CONFIG = {
  firebase: {
    apiKey: "...",
    authDomain: "<project>.firebaseapp.com",
    projectId: "<project>",
    storageBucket: "<project>.firebasestorage.app",
    messagingSenderId: "...",
    appId: "...",
  },
  googleClientId: "<id>.apps.googleusercontent.com",
  googleClientSecret: "GOCSPX-...",
  adminEmail: "admin@example.com", // who sees the admin panel (also set it in firestore.rules)
};
