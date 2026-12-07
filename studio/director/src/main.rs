//! Race On Stream studio director.
//!
//! Runs on the cloud VM. A signed-in member presses "Go live" on the account page;
//! the director checks their Supabase session, reads the Twitch stream key that the
//! `twitch-key` edge function stored when they linked Twitch, then runs:
//!
//!   Xvfb (virtual 1280x720 screen)
//!     -> Chromium in kiosk mode showing race/?twitch=<their channel>&demo=0
//!     -> FFmpeg: x11grab + the browser's sound (PulseAudio null sink) -> H.264/AAC -> RTMP
//!
//! If any of the three exits, all are restarted with a growing back-off.
//! The stream key never leaves the server and is masked in every log line.

use axum::{
    extract::State,
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::VecDeque, env, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::{watch, Mutex},
    time::{sleep, Instant},
};
use tower_http::cors::CorsLayer;

#[derive(Clone)]
struct Config {
    supabase_url: String,
    service_key: String,
    allowed_users: Vec<String>,
    race_url: String,
    ingest: String,
    chrome: String,
    display: String,
    fps: u32,
    bitrate_k: u32,
    port: u16,
    origin: String,
    dev_token: Option<String>,
    dev_key: Option<String>,
    audio: bool,
}

impl Config {
    fn from_env() -> Self {
        let get = |k: &str, d: &str| env::var(k).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| d.to_string());
        Config {
            supabase_url: get("SUPABASE_URL", "").trim_end_matches('/').to_string(),
            service_key: get("SUPABASE_SERVICE_KEY", ""),
            allowed_users: get("ALLOWED_USERS", "")
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            race_url: get("RACE_URL", "https://timothyrmccaslin-sys.github.io/RoS/race/"),
            ingest: get("INGEST_URL", "rtmp://ingest.global-contribute.live-video.net/app"),
            chrome: get("CHROME_BIN", "chromium"),
            display: get("DISPLAY_NUM", "99"),
            fps: get("FPS", "30").parse().unwrap_or(30),
            bitrate_k: get("VIDEO_KBPS", "4500").parse().unwrap_or(4500),
            port: get("PORT", "8080").parse().unwrap_or(8080),
            origin: get("ALLOWED_ORIGIN", "https://timothyrmccaslin-sys.github.io"),
            dev_token: env::var("DEV_TOKEN").ok().filter(|v| !v.is_empty()),
            dev_key: env::var("DEV_STREAM_KEY").ok().filter(|v| !v.is_empty()),
            audio: get("AUDIO", "pulse") != "none",
        }
    }
}

#[derive(Default, Clone, serde::Serialize)]
struct Status {
    live: bool,
    channel: Option<String>,
    circuit: Option<String>,
    since: Option<u64>,
    restarts: u32,
    stage: String,
    last_error: Option<String>,
    log: VecDeque<String>,
}

struct App {
    cfg: Config,
    http: reqwest::Client,
    status: Mutex<Status>,
    stop: Mutex<Option<watch::Sender<bool>>>,
}
type Shared = Arc<App>;

#[tokio::main]
async fn main() {
    let cfg = Config::from_env();
    if cfg.dev_token.is_none() && (cfg.supabase_url.is_empty() || cfg.service_key.is_empty()) {
        eprintln!("Set SUPABASE_URL and SUPABASE_SERVICE_KEY (see studio/README.md).");
        std::process::exit(2);
    }
    let origin: HeaderValue = cfg.origin.parse().expect("ALLOWED_ORIGIN");
    let cors = CorsLayer::new()
        .allow_origin(origin)
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([axum::http::header::AUTHORIZATION, axum::http::header::CONTENT_TYPE]);
    let port = cfg.port;
    let app: Shared = Arc::new(App {
        cfg,
        http: reqwest::Client::builder().timeout(Duration::from_secs(10)).build().unwrap(),
        status: Mutex::new(Status { stage: "idle".into(), ..Default::default() }),
        stop: Mutex::new(None),
    });
    let router = Router::new()
        .route("/api/health", get(health))
        .route("/api/status", get(status))
        .route("/api/live", post(go_live))
        .route("/api/stop", post(stop))
        .layer(cors)
        .with_state(app.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.expect("bind");
    println!("ros-studio listening on 127.0.0.1:{port}");
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            if let Some(tx) = app.stop.lock().await.take() {
                let _ = tx.send(true);
                sleep(Duration::from_millis(500)).await;
            }
        })
        .await
        .unwrap();
}

fn err(code: StatusCode, msg: &str) -> Response {
    (code, Json(json!({ "error": msg }))).into_response()
}

async fn health(State(app): State<Shared>) -> Json<Value> {
    let s = app.status.lock().await;
    Json(json!({ "ok": true, "live": s.live }))
}

async fn status(State(app): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(e) = auth(&app, &headers).await {
        return e;
    }
    Json(app.status.lock().await.clone()).into_response()
}

#[derive(Deserialize, Default)]
struct LiveReq {
    circuit: Option<String>,
}

async fn go_live(State(app): State<Shared>, headers: HeaderMap, body: Option<Json<LiveReq>>) -> Response {
    let user = match auth(&app, &headers).await {
        Ok(u) => u,
        Err(e) => return e,
    };
    if app.stop.lock().await.is_some() {
        return err(StatusCode::CONFLICT, "The studio is already live. Stop it first.");
    }
    let (key, login) = match stream_key(&app, &user).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let circuit = body.and_then(|b| b.0.circuit).filter(|c| c.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-'));
    let (tx, rx) = watch::channel(false);
    *app.stop.lock().await = Some(tx);
    {
        let mut s = app.status.lock().await;
        *s = Status {
            live: true,
            channel: Some(login.clone()),
            circuit: circuit.clone(),
            since: Some(now_secs()),
            stage: "starting".into(),
            ..Default::default()
        };
    }
    tokio::spawn(supervise(app.clone(), key, login.clone(), circuit, rx));
    Json(json!({ "live": true, "channel": login })).into_response()
}

async fn stop(State(app): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(e) = auth(&app, &headers).await {
        return e;
    }
    match app.stop.lock().await.take() {
        Some(tx) => {
            let _ = tx.send(true);
            Json(json!({ "live": false })).into_response()
        }
        None => Json(json!({ "live": false, "note": "was not live" })).into_response(),
    }
}

/// Checks the member's Supabase session and returns their user id.
async fn auth(app: &App, headers: &HeaderMap) -> Result<String, Response> {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "Sign in first."))?;
    if let Some(dev) = &app.cfg.dev_token {
        return if token == dev { Ok("dev".into()) } else { Err(err(StatusCode::UNAUTHORIZED, "Bad dev token.")) };
    }
    let res = app
        .http
        .get(format!("{}/auth/v1/user", app.cfg.supabase_url))
        .header("apikey", &app.cfg.service_key)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| err(StatusCode::BAD_GATEWAY, "Couldn't reach Supabase."))?;
    if !res.status().is_success() {
        return Err(err(StatusCode::UNAUTHORIZED, "Your session has expired. Sign in again."));
    }
    let user: Value = res.json().await.map_err(|_| err(StatusCode::BAD_GATEWAY, "Bad reply from Supabase."))?;
    let id = user["id"].as_str().unwrap_or_default().to_string();
    if id.is_empty() {
        return Err(err(StatusCode::UNAUTHORIZED, "Sign in first."));
    }
    if !app.cfg.allowed_users.is_empty() && !app.cfg.allowed_users.contains(&id) {
        return Err(err(StatusCode::FORBIDDEN, "This studio isn't set up for your account."));
    }
    Ok(id)
}

/// Reads the member's Twitch stream key and channel name (service role only).
async fn stream_key(app: &App, user: &str) -> Result<(String, String), Response> {
    if let Some(k) = &app.cfg.dev_key {
        return Ok((k.clone(), env::var("DEV_LOGIN").unwrap_or_else(|_| "dev".into())));
    }
    let url = format!(
        "{}/rest/v1/platform_tokens?select=stream_key,username&platform=eq.twitch&user_id=eq.{}",
        app.cfg.supabase_url, user
    );
    let rows: Value = app
        .http
        .get(url)
        .header("apikey", &app.cfg.service_key)
        .bearer_auth(&app.cfg.service_key)
        .send()
        .await
        .map_err(|_| err(StatusCode::BAD_GATEWAY, "Couldn't reach Supabase."))?
        .json()
        .await
        .map_err(|_| err(StatusCode::BAD_GATEWAY, "Bad reply from Supabase."))?;
    let row = &rows[0];
    match (row["stream_key"].as_str(), row["username"].as_str()) {
        (Some(k), Some(u)) if !k.is_empty() => Ok((k.to_string(), u.to_string())),
        _ => Err(err(
            StatusCode::PRECONDITION_FAILED,
            "No Twitch stream key yet. Press \"Allow streaming\" next to Twitch first.",
        )),
    }
}

/// Starts the user's PulseAudio if needed and makes sure the "ros" null sink exists.
async fn pulse_ready() -> bool {
    let ok = |c: &mut Command| {
        let fut = c.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
        async move { fut.await.map(|s| s.success()).unwrap_or(false) }
    };
    if !ok(Command::new("pulseaudio").arg("--check")).await
        && !ok(Command::new("pulseaudio").args(["--start", "--exit-idle-time=-1"])).await
    {
        return false;
    }
    let sinks = Command::new("pactl").args(["list", "short", "sinks"]).output().await;
    let has = sinks.map(|o| String::from_utf8_lossy(&o.stdout).lines().any(|l| l.split('\t').nth(1) == Some("ros"))).unwrap_or(false);
    if !has
        && !ok(Command::new("pactl").args(["load-module", "module-null-sink", "sink_name=ros", "sink_properties=device.description=ros"])).await
    {
        return false;
    }
    ok(Command::new("pactl").args(["set-default-sink", "ros"])).await
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

async fn note(app: &App, line: String) {
    let mut s = app.status.lock().await;
    s.log.push_back(line);
    while s.log.len() > 30 {
        s.log.pop_front();
    }
}

/// Keeps Xvfb, Chromium and FFmpeg running until told to stop.
async fn supervise(app: Shared, key: String, login: String, circuit: Option<String>, mut stop: watch::Receiver<bool>) {
    let mut backoff = 2u64;
    loop {
        let started = Instant::now();
        let reason = tokio::select! {
            r = run_once(&app, &key, &login, circuit.as_deref()) => r,
            _ = stop.changed() => "stopped".to_string(),
        };
        // run_once's children are kill_on_drop, so leaving the select! ends them
        if *stop.borrow() {
            break;
        }
        let masked = reason.replace(&key, "****");
        note(&app, format!("pipeline ended: {masked}")).await;
        {
            let mut s = app.status.lock().await;
            s.restarts += 1;
            s.last_error = Some(masked);
            s.stage = "restarting".into();
        }
        if started.elapsed() > Duration::from_secs(300) {
            backoff = 2;
        }
        tokio::select! {
            _ = sleep(Duration::from_secs(backoff)) => {},
            _ = stop.changed() => break,
        }
        backoff = (backoff * 2).min(60);
    }
    let mut s = app.status.lock().await;
    s.live = false;
    s.stage = "idle".into();
    drop(s);
    note(&app, "stopped".into()).await;
}

async fn run_once(app: &Shared, key: &str, login: &str, circuit: Option<&str>) -> String {
    let cfg = &app.cfg;
    let disp = format!(":{}", cfg.display);
    let set_stage = |s: &str| {
        let app = app.clone();
        let s = s.to_string();
        async move { app.status.lock().await.stage = s }
    };

    set_stage("screen").await;
    let _ = std::fs::remove_file(format!("/tmp/.X{}-lock", cfg.display));
    let mut xvfb = match Command::new("Xvfb")
        .args([disp.as_str(), "-screen", "0", "1280x720x24", "-nolisten", "tcp"])
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => return format!("Xvfb failed to start: {e}"),
    };
    sleep(Duration::from_secs(1)).await;

    // Audio: the browser plays into a PulseAudio null sink; FFmpeg records its monitor.
    let audio = cfg.audio && pulse_ready().await;
    if cfg.audio && !audio {
        note(app, "PulseAudio unavailable, streaming silence".into()).await;
    }

    set_stage("browser").await;
    let mut url = format!("{}?twitch={}&demo=0&autoplay", cfg.race_url, login);
    if let Some(c) = circuit {
        url.push_str(&format!("&circuit={c}"));
    }
    let profile = env::var("CHROME_PROFILE").unwrap_or_else(|_| "/tmp/ros-studio-chrome".into());
    let mut chrome = match Command::new(&cfg.chrome)
        .env("DISPLAY", &disp)
        .env("PULSE_SINK", "ros")
        .args([
            "--kiosk",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-infobars",
            "--disable-session-crashed-bubble",
            "--disable-features=Translate,MediaRouter",
            "--autoplay-policy=no-user-gesture-required",
            "--window-position=0,0",
            "--window-size=1280,720",
            "--force-device-scale-factor=1",
            "--use-gl=angle",
            "--use-angle=swiftshader",
            "--enable-unsafe-swiftshader",
            "--password-store=basic",
            &format!("--user-data-dir={profile}"),
            &format!("--app={url}"),
        ])
        .args(env::var("CHROME_FLAGS").unwrap_or_default().split_whitespace())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => return format!("Chromium failed to start ({}): {e}", cfg.chrome),
    };
    note(app, format!("browser opened {url}")).await;
    sleep(Duration::from_secs(8)).await; // let the map and fonts load before going on air

    set_stage("encoder").await;
    let out = if cfg.ingest.starts_with("rtmp") { format!("{}/{}", cfg.ingest, key) } else { cfg.ingest.clone() };
    let fps = cfg.fps.to_string();
    let gop = (cfg.fps * 2).to_string();
    let (b, buf) = (format!("{}k", cfg.bitrate_k), format!("{}k", cfg.bitrate_k * 2));
    let mut ff = match Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "warning", "-stats_period", "30", "-nostdin", "-y"])
        .args(["-thread_queue_size", "512", "-f", "x11grab", "-draw_mouse", "0", "-framerate", &fps])
        .args(["-video_size", "1280x720", "-i", &format!("{disp}.0")])
        .args(if audio {
            vec!["-thread_queue_size", "1024", "-f", "pulse", "-i", "ros.monitor"]
        } else {
            vec!["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
        })
        .args(["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"])
        .args(["-b:v", &b, "-maxrate", &b, "-bufsize", &buf, "-g", &gop, "-keyint_min", &gop, "-sc_threshold", "0"])
        .args(["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-f", "flv", &out])
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => return format!("FFmpeg failed to start: {e}"),
    };
    if let Some(err) = ff.stderr.take() {
        let app = app.clone();
        let key = key.to_string();
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                note(&app, format!("ffmpeg: {}", l.replace(&key, "****"))).await;
            }
        });
    }
    set_stage("live").await;
    note(app, format!("streaming to twitch.tv/{login}")).await;

    async fn ended(c: &mut Child, what: &str) -> String {
        match c.wait().await {
            Ok(s) => format!("{what} exited ({s})"),
            Err(e) => format!("{what} failed: {e}"),
        }
    }
    tokio::select! {
        r = ended(&mut xvfb, "Xvfb") => r,
        r = ended(&mut chrome, "Chromium") => r,
        r = ended(&mut ff, "FFmpeg") => r,
    }
}
