# Rubik OLL Trainer

Desktop app for training Rubik's cube cases, built with Tauri v2 (Rust) and plain HTML/CSS/JS.

## Features

- Training cases and an exam mode that reuses the training engine
- Friends with presence (online indicator) and one-to-one chat
- Built-in music bar (YouTube search/playback, Spotify links via embed)
- Sound effects with a settings toggle
- Self-hosted update check against a manifest stored in Firestore

## Screenshots

| Train | Exam | Tutorial |
|-------|------|----------|
| ![Train](screenshots/train.png) | ![Exam](screenshots/exam.png) | ![Tutorial](screenshots/tutorial.png) |

## Requirements

- Node.js and Rust (stable), plus the Tauri v2 prerequisites for Windows
- A Firebase project with Google sign-in and Firestore enabled

## Setup

1. Copy `src/auth-config.example.js` to `src/auth-config.js` and fill in your Firebase
   values, Google OAuth web client and `adminEmail`. This file is gitignored; never commit it.
2. Google sign-in uses a loopback PKCE flow. Register one loopback redirect URI per port in
   `OAUTH_PORTS` (`src-tauri/src/lib.rs`: 14579, 14580, 14581) on the OAuth web client.
3. Write and publish Firestore rules for your project (collections used: `users`, `public`,
   `friendRequests`, `friendships`, `notifications`, `chats`, `config`).

## Build

```
npm install
npm run tauri dev      # development
npm run tauri build    # NSIS installer
```

## Layout

| Path | Purpose |
|------|---------|
| `src/index.html` | Most of the app UI and logic |
| `src/auth.js` | Firebase auth and Firestore data layer |
| `src-tauri/src` | Rust side: OAuth loopback (PKCE), helpers |
| `src-tauri/tauri.conf.json` | Tauri configuration and bundle settings |

## License

MIT
