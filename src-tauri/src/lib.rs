// Rubik app — Google OAuth (desktop loopback + PKCE) backed by a tiny self-hosted
// localhost listener. No external OAuth plugin: keeps the frontend bundler-free.
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Mutex;
use tauri::{Manager, State};

/// Holds the one-shot loopback listener between `oauth_start` and `oauth_wait`.
struct OAuthServer(Mutex<Option<TcpListener>>);

/// Fixed loopback ports. Google "Web" OAuth clients require an exact
/// redirect-URI match (incl. port), so these must be registered in the
/// Cloud Console as authorized redirect URIs (http://127.0.0.1:<port>).
const OAUTH_PORTS: [u16; 3] = [14579, 14580, 14581];

/// Bind a loopback server on the first free fixed port. Returns it so the
/// frontend builds `redirect_uri = http://127.0.0.1:<port>`.
#[tauri::command]
fn oauth_start(state: State<OAuthServer>) -> Result<u16, String> {
    for port in OAUTH_PORTS {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            *state.0.lock().map_err(|e| e.to_string())? = Some(listener);
            return Ok(port);
        }
    }
    Err(format!(
        "no se pudo abrir ningún puerto de login ({:?}); cierra la app que los use",
        OAUTH_PORTS
    ))
}

/// Wait for Google to redirect back to the loopback. Accepts one HTTP request,
/// returns the raw query string (e.g. "code=...&scope=..." or "error=...").
#[tauri::command]
async fn oauth_wait(state: State<'_, OAuthServer>) -> Result<String, String> {
    let listener = {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        guard.take().ok_or_else(|| "oauth server not started".to_string())?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (mut stream, _) = listener.accept().map_err(|e| e.to_string())?;
        let mut buf = [0u8; 8192];
        let n = stream.read(&mut buf).map_err(|e| e.to_string())?;
        let req = String::from_utf8_lossy(&buf[..n]);
        // First request line: "GET /?code=...&state=... HTTP/1.1"
        let path = req
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("");
        let body = "<!doctype html><html><head><meta charset='utf-8'><title>Rubik</title></head>\
            <body style='font-family:system-ui,sans-serif;background:#0a0a0f;color:#f0f0f5;text-align:center;padding-top:90px'>\
            <h2 style='color:#7c6fff'>\u{2705} Sesi\u{f3}n iniciada</h2>\
            <p>Puedes cerrar esta pesta\u{f1}a y volver a la app.</p></body></html>";
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
        let query = path.splitn(2, '?').nth(1).unwrap_or("").to_string();
        Ok::<String, String>(query)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Exchange an authorization code for an OpenID id_token (PKCE).
/// Done in Rust to avoid browser CORS limits on Google's token endpoint.
#[tauri::command]
async fn oauth_exchange(
    code: String,
    code_verifier: String,
    redirect_uri: String,
    client_id: String,
    client_secret: String,
) -> Result<String, String> {
    let client = reqwest::Client::new();
    let params = [
        ("code", code.as_str()),
        ("client_id", client_id.as_str()),
        ("client_secret", client_secret.as_str()),
        ("redirect_uri", redirect_uri.as_str()),
        ("grant_type", "authorization_code"),
        ("code_verifier", code_verifier.as_str()),
    ];
    let resp = client
        .post("https://oauth2.googleapis.com/token")
        .form(&params)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("token endpoint {}: {}", status, text));
    }
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    v.get("id_token")
        .and_then(|t| t.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("no id_token in response: {}", text))
}

/// Fetch a Spotify page server-side (avoids the WebView CORS wall) so the
/// frontend can read a public playlist/album/track tracklist. Restricted to
/// the spotify host to keep it from being a generic SSRF tool.
#[tauri::command]
async fn fetch_text(url: String) -> Result<String, String> {
    if !url.starts_with("https://open.spotify.com/") {
        return Err("host no permitido".into());
    }
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("spotify {}", status));
    }
    Ok(text)
}

/// Download an update installer to a temp file and return its path.
/// Follows redirects (GitHub release assets 302 to a CDN). HTTPS only.
#[tauri::command]
async fn download_update(url: String) -> Result<String, String> {
    if !url.starts_with("https://") {
        return Err("La URL del instalador debe ser https://".into());
    }
    let client = reqwest::Client::builder()
        .user_agent("rubik-updater")
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("descarga falló (HTTP {})", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    // Un instalador NSIS/PE empieza por "MZ". Si no, el enlace no es un .exe directo.
    if bytes.len() < 2000 || &bytes[0..2] != b"MZ" {
        return Err(
            "El enlace no apunta a un instalador .exe directo (¿es una página web?). \
             Usa el enlace directo de descarga del .exe."
                .into(),
        );
    }
    let mut path = std::env::temp_dir();
    path.push("rubik-trainer-update-setup.exe");
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// Run the downloaded NSIS installer silently (replaces the install in place and
/// relaunches), then quit so it can overwrite files.
#[tauri::command]
fn run_installer(app: tauri::AppHandle, path: String) -> Result<(), String> {
    if !std::path::Path::new(&path).exists() {
        return Err("instalador no encontrado".into());
    }
    // "/S" = instalación silenciosa NSIS; cierra la app vieja, instala y relanza.
    let launched = match std::process::Command::new(&path).arg("/S").spawn() {
        Ok(_) => true,
        Err(_) => {
            // El instalador pide elevación (instalación per-machine). Relanzar con UAC.
            std::process::Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    &format!("Start-Process -FilePath '{}' -ArgumentList '/S' -Verb RunAs", path),
                ])
                .spawn()
                .is_ok()
        }
    };
    if !launched {
        return Err("no se pudo lanzar el instalador".into());
    }
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(900));
        app.exit(0);
    });
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            app.manage(OAuthServer(Mutex::new(None)));
            // Tras una actualización, la app puede relanzarse minimizada/sin foco:
            // fuerza mostrarla al frente.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
                // truco para saltar el bloqueo de primer plano de Windows
                let _ = w.set_always_on_top(true);
                let _ = w.set_always_on_top(false);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            oauth_start,
            oauth_wait,
            oauth_exchange,
            fetch_text,
            download_update,
            run_installer
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
