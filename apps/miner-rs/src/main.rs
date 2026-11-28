//! NexChain external miner — keyless, stateless, RPC-only.
//!
//! Loop: `nex_getWork` → cari nonce → `nex_submitWork` → ulangi. Tidak ada
//! database, wallet, seed, atau private key: node yang memverifikasi ulang
//! setiap submit. Miner ini hanya membantu mencari nonce.
//!
//! Preimage adalah byte payload kanonik dari `nex_getWork.payload` (lowercase
//! hex, lihat `docs/POW_PAYLOAD_FORMAT.md`) dengan nonce uint32 little-endian
//! di 4 byte terakhir, di-hash SHA256d. Miner tidak pernah membangun ulang
//! payload dari metadata.
//!
//! Penggunaan:
//!   nex-miner --address NxC... [--rpc http://localhost:8000/rpc] [--threads N]
//!
//! Kredensial (kalau node memakai `RPC_USER`/`RPC_PASSWORD`):
//!   username: `--user` atau `NEX_RPC_USER`
//!   password: `NEX_RPC_PASS` atau prompt tersembunyi saat node membalas 401.
//!   Tidak ada flag `--password` — password di argumen bocor ke process list
//!   dan riwayat shell.

mod difficulty;
mod midstate;

use std::io::{IsTerminal, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use difficulty::meets_difficulty;
use midstate::{to_hex, PowHasher, MAX_NONCE};
use serde_json::{json, Value};

const DEFAULT_RPC: &str = "http://localhost:8000/rpc";
/// Nonce per pengambilan dari cursor atomik: cukup besar untuk throughput,
/// cukup kecil agar thread lain berhenti cepat setelah solusi ditemukan.
const CHUNK: u64 = 1 << 16;
const RETRY_MS: u64 = 3_000;
const HASHRATE_MS: u64 = 5_000;
/// Lama request long-poll ditahan node. Node menjepit 5–60 detik.
const LONG_POLL_MS: u64 = 25_000;
/// Timeout HTTP watcher harus DI ATAS `LONG_POLL_MS`.
const LONG_POLL_TIMEOUT_SECS: u64 = 40;
/// Laporan hashrate tidak boleh menahan loop mining lama-lama.
const REPORT_TIMEOUT_SECS: u64 = 2;

struct Args {
    rpc: String,
    address: String,
    threads: usize,
    user: Option<String>,
    /// Tambang SATU blok lalu keluar (dipakai gate `check:all`).
    once: bool,
}

fn usage() -> &'static str {
    "nex-miner — miner PoW NexChain SHA256d (RPC-only, tanpa key)\n\
	 \n\
	 Pemakaian:\n\
	   nex-miner --address NxC... [opsi]\n\
	 \n\
	 Opsi:\n\
	   --address <alamat>   alamat penerima hadiah (wajib, NxC + 40 hex = 43 char)\n\
	   --rpc <url>          endpoint JSON-RPC (default: NEX_RPC_URL atau\n\
	                        http://localhost:8000/rpc)\n\
	   --threads <n>        jumlah thread hashing (default: jumlah CPU logis)\n\
	   --user <nama>        username Basic Auth (atau env NEX_RPC_USER)\n\
	   --once               tambang SATU blok lalu keluar (untuk gate)\n\
	   -h, --help           tampilkan bantuan\n\
	 \n\
	 Password TIDAK lewat flag: pakai env NEX_RPC_PASS atau prompt tersembunyi.\n"
}

fn read_one_line(prompt: &str) -> Result<String, String> {
    print!("{prompt}");
    std::io::stdout()
        .flush()
        .map_err(|e| format!("gagal menulis prompt: {e}"))?;
    let mut line = String::new();
    std::io::stdin()
        .read_line(&mut line)
        .map_err(|e| format!("gagal membaca input: {e}"))?;
    Ok(line.trim().to_string())
}

fn next_value(args: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    args.next()
        .ok_or_else(|| format!("{flag} butuh nilai (pakai --help)"))
}

fn parse_args() -> Result<Args, String> {
    let mut rpc = std::env::var("NEX_RPC_URL").ok();
    let mut address: Option<String> = None;
    let mut threads: Option<usize> = None;
    let mut user = std::env::var("NEX_RPC_USER").ok();
    let mut once = false;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--rpc" => rpc = Some(next_value(&mut args, "--rpc")?),
            "--address" => address = Some(next_value(&mut args, "--address")?),
            "--threads" => {
                let raw = next_value(&mut args, "--threads")?;
                threads = Some(
                    raw.parse::<usize>()
                        .map_err(|_| format!("--threads harus angka, bukan {raw:?}"))?,
                );
            }
            "--user" => user = Some(next_value(&mut args, "--user")?),
            "--once" => once = true,
            "-h" | "--help" => {
                print!("{}", usage());
                std::process::exit(0);
            }
            other => return Err(format!("argumen tidak dikenal: {other:?} (pakai --help)")),
        }
    }

    let address = match address {
        Some(value) => value,
        None if std::io::stdin().is_terminal() => {
            read_one_line("Alamat wallet (penerima hadiah) : ")?
        }
        None => return Err("--address wajib diisi (pakai --help)".to_string()),
    };
    let address = normalize_address(&address);
    if !is_valid_address(&address) {
        return Err(format!(
            "alamat tidak valid: {address:?} - harus NxC + 40 hex (43 karakter)"
        ));
    }

    if std::env::var("NEX_RPC_PASS").is_ok_and(|p| !p.is_empty()) && user.is_none() {
        return Err(
            "NEX_RPC_PASS diset tapi NEX_RPC_USER kosong — isi keduanya atau keduanya kosong"
                .to_string(),
        );
    }

    let default_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let threads = threads.unwrap_or(default_threads).clamp(1, 256);

    Ok(Args {
        rpc: rpc.unwrap_or_else(|| DEFAULT_RPC.to_string()),
        address,
        threads,
        user,
        once,
    })
}

/// Terima `NxC`/`nxc` dengan hex apa pun; hasil selalu `NxC` + hex lowercase.
fn normalize_address(address: &str) -> String {
    let trimmed = address.trim();
    match trimmed.get(..3) {
        Some(prefix) if prefix.eq_ignore_ascii_case("NxC") =>
            format!("NxC{}", trimmed[3..].to_lowercase()),
        _ => trimmed.to_lowercase(),
    }
}

/// Salinan `isValidAddress` node: `NxC` + 40 hex lowercase.
fn is_valid_address(address: &str) -> bool {
    if !address.starts_with("NxC") {
        return false;
    }
    let hex = &address[3..];
    hex.len() == 40
        && hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_rate(hashes_per_second: f64) -> String {
    if hashes_per_second >= 1_000_000.0 {
        format!("{:.2} MH/s", hashes_per_second / 1_000_000.0)
    } else {
        format!("{:.1} kH/s", hashes_per_second / 1_000.0)
    }
}

/// Tentukan nasib `getWork`: ulangi sebentar lagi, atau berhenti karena
/// konfigurasi auth tidak akan pernah berhasil dengan sendirinya (password
/// salah / tidak ada terminal untuk prompt) — loop tak berujung hanya
/// menyembunyikan salah ketik.
enum GetWorkError {
    Retry(String),
    Fatal(String),
}

/// Base64 standar untuk header Basic Auth (tanpa crate tambahan).
fn base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(b2 & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// Header `Authorization` siap pakai.
fn basic_auth(user: &str, password: &str) -> String {
    format!("Basic {}", base64(format!("{user}:{password}").as_bytes()))
}

#[derive(Debug)]
enum RpcError {
    Unauthorized,
    /// Kredensial tidak bisa didapat atau ditolak — mengulang tidak menolong.
    AuthFailed(String),
    Other(String),
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RpcError::Unauthorized => write!(f, "butuh kredensial node (401/403)"),
            RpcError::AuthFailed(message) => write!(f, "{message}"),
            RpcError::Other(message) => write!(f, "{message}"),
        }
    }
}

struct Rpc {
    agent: ureq::Agent,
    url: String,
    id: u64,
    auth: Option<String>,
    user: Option<String>,
}

impl Rpc {
    fn new(args: &Args) -> Self {
        Self::new_with_timeout(args, Duration::from_secs(15))
    }

    fn new_with_timeout(args: &Args, timeout: Duration) -> Self {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(timeout))
            .http_status_as_error(false)
            .build()
            .into();
        // Password dari env dipakai lebih dulu supaya headless (systemd/VPS)
        // tidak pernah menunggu prompt. Tanpa itu, prompt hanya saat 401.
        let auth = match (
            args.user.as_deref(),
            std::env::var("NEX_RPC_PASS").ok().filter(|p| !p.is_empty()),
        ) {
            (Some(user), Some(password)) => Some(basic_auth(user, &password)),
            _ => None,
        };
        Self {
            agent,
            url: args.rpc.clone(),
            id: 0,
            auth,
            user: args.user.clone(),
        }
    }

    /// Salinan koneksi untuk thread lain (watcher long-poll / reporter).
    /// `auth` disalin supaya tidak memicu prompt dari thread non-interaktif.
    fn clone_with_timeout(&self, timeout: Duration) -> Self {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(timeout))
            .http_status_as_error(false)
            .build()
            .into();
        Self {
            agent,
            url: self.url.clone(),
            id: 0,
            auth: self.auth.clone(),
            user: self.user.clone(),
        }
    }

    fn call(&mut self, method: &str, params: Option<Value>) -> Result<Value, RpcError> {
        self.id += 1;
        let mut body = json!({ "jsonrpc": "2.0", "id": self.id, "method": method });
        if let Some(params) = params {
            body["params"] = params;
        }

        let mut request = self
            .agent
            .post(&self.url)
            .header("content-type", "application/json");
        if let Some(auth) = &self.auth {
            request = request.header("authorization", auth);
        }

        let mut response = request
            .send_json(&body)
            .map_err(|e| RpcError::Other(format!("HTTP: {e}")))?;
        let status = response.status().as_u16();
        if status == 401 || status == 403 {
            return Err(RpcError::Unauthorized);
        }
        if status >= 400 {
            let text = response.body_mut().read_to_string().unwrap_or_default();
            return Err(RpcError::Other(format!("HTTP {status}: {}", text.trim())));
        }

        let value: Value = response
            .body_mut()
            .read_json()
            .map_err(|e| RpcError::Other(format!("respons bukan JSON: {e}")))?;
        if let Some(error) = value.get("error") {
            let message = error
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("JSON-RPC error");
            return Err(RpcError::Other(message.to_string()));
        }
        Ok(value.get("result").cloned().unwrap_or(Value::Null))
    }

    /// Kirim satu panggilan; kalau node menuntut kredensial dan kita belum
    /// punya, tanya sekali (username dari flag/env, password tersembunyi).
    fn call_auth(&mut self, method: &str, params: Option<Value>) -> Result<Value, RpcError> {
        match self.call(method, params.clone()) {
            Err(RpcError::Unauthorized) => {
                if self.auth.is_some() {
                    return Err(RpcError::AuthFailed(
                        "kredensial ditolak node (401/403) — periksa NEX_RPC_USER/NEX_RPC_PASS"
                            .to_string(),
                    ));
                }
                self.prompt_auth()?;
                match self.call(method, params) {
                    Err(RpcError::Unauthorized) => Err(RpcError::AuthFailed(
                        "kredensial ditolak node (401/403) — periksa NEX_RPC_USER/NEX_RPC_PASS"
                            .to_string(),
                    )),
                    other => other,
                }
            }
            other => other,
        }
    }

    fn prompt_auth(&mut self) -> Result<(), RpcError> {
        // Tanpa terminal, `read_line` langsung mengembalikan string kosong dan
        // prompt berulang selamanya — lebih baik berhenti dengan instruksi.
        if !std::io::stdin().is_terminal() {
            return Err(RpcError::AuthFailed(
				"node butuh kredensial tapi stdin bukan terminal — set NEX_RPC_USER dan NEX_RPC_PASS"
					.to_string(),
			));
        }
        println!("getWork butuh kredensial node");
        let user = match self.user.clone() {
            Some(user) => user,
            None => {
                let user = read_one_line("  username : ").map_err(RpcError::AuthFailed)?;
                if user.is_empty() {
                    return Err(RpcError::AuthFailed("username kosong".to_string()));
                }
                self.user = Some(user.clone());
                user
            }
        };
        let password = rpassword::prompt_password("  password : ")
            .map_err(|e| RpcError::AuthFailed(format!("gagal membaca password: {e}")))?;
        self.auth = Some(basic_auth(&user, &password));
        Ok(())
    }
}

#[derive(Debug)]
struct Work {
    job_id: String,
    /// Byte payload kanonik yang sudah divalidasi (bukan hex, bukan metadata).
    payload: Vec<u8>,
    difficulty: u32,
    height: u64,
    expires_at: u64,
}

/// `difficulty` dari RPC selalu compact bits hex 8 digit — sama dengan
/// `formatBits` di `src/core/consensus/difficulty.ts` (parity dicek di sini).
fn parse_difficulty_hex(value: &Value) -> Result<u32, String> {
    let raw = value
        .as_str()
        .ok_or_else(|| "difficulty bukan string hex".to_string())?;
    let digits = raw
        .strip_prefix("0x")
        .ok_or_else(|| "difficulty tanpa awalan 0x".to_string())?;
    if digits.len() != 8 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("difficulty bukan hex uint32 8 digit".to_string());
    }
    u32::from_str_radix(digits, 16).map_err(|_| "difficulty bukan uint32".to_string())
}

/// Decode `nex_getWork.payload` secara ketat: hanya hex lowercase, panjang
/// genap. Validasi magic/layout/panjang dilakukan `PowHasher::new` setelahnya.
fn decode_payload_hex(value: &str) -> Result<Vec<u8>, String> {
    let bytes = value.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err(format!("payload hex panjangnya ganjil ({} digit)", bytes.len()));
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        out.push((hex_nibble(pair[0])? << 4) | hex_nibble(pair[1])?);
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Result<u8, String> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        _ => Err(format!(
            "payload hex bukan lowercase hex (byte 0x{byte:02x})"
        )),
    }
}

fn get_work(
    rpc: &mut Rpc,
    address: &str,
    long_poll: Option<(&str, u64)>,
) -> Result<Work, GetWorkError> {
    let mut params = json!({ "minerAddress": address });
    if let Some((job_id, timeout_ms)) = long_poll {
        params["longPoll"] = json!(true);
        params["jobId"] = json!(job_id);
        params["timeoutMs"] = json!(timeout_ms);
    }
    let result = match rpc.call_auth("nex_getWork", Some(params)) {
        Ok(result) => result,
        Err(RpcError::AuthFailed(message)) => return Err(GetWorkError::Fatal(message)),
        Err(other) => return Err(GetWorkError::Retry(other.to_string())),
    };

    if result.get("status").and_then(Value::as_bool) != Some(true) {
        let reason = result
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("respons tidak lengkap");
        return Err(GetWorkError::Retry(reason.to_string()));
    }

    let field = |name: &str| {
        result
            .get(name)
            .cloned()
            .ok_or_else(|| format!("respons getWork tanpa {name}"))
    };

    let job_id = field("jobId")
        .map_err(GetWorkError::Retry)?
        .as_str()
        .ok_or_else(|| GetWorkError::Retry("jobId bukan string".to_string()))?
        .to_string();

    let payload_hex = field("payload")
        .map_err(GetWorkError::Retry)?
        .as_str()
        .ok_or_else(|| GetWorkError::Retry("payload bukan string".to_string()))?
        .to_string();
    let payload = decode_payload_hex(&payload_hex).map_err(GetWorkError::Retry)?;
    PowHasher::new(&payload)
        .map_err(|reason| GetWorkError::Retry(format!("payload tidak valid: {reason}")))?;

    let difficulty = parse_difficulty_hex(&field("difficulty").map_err(GetWorkError::Retry)?)
        .map_err(GetWorkError::Retry)?;
    let height = field("height")
        .map_err(GetWorkError::Retry)?
        .as_u64()
        .ok_or_else(|| GetWorkError::Retry("height bukan angka".to_string()))?;
    let expires_at = field("expiresAt")
        .map_err(GetWorkError::Retry)?
        .as_u64()
        .ok_or_else(|| GetWorkError::Retry("expiresAt bukan angka".to_string()))?;

    Ok(Work {
        job_id,
        payload,
        difficulty,
        height,
        expires_at,
    })
}

fn submit(rpc: &mut Rpc, work: &Work, nonce: u32, hash_hex: &str) -> Result<(), String> {
    let result = rpc
        .call_auth(
            "nex_submitWork",
            Some(json!({ "jobId": work.job_id, "nonce": nonce, "hash": hash_hex })),
        )
        .map_err(|e| e.to_string())?;

    if result.get("status").and_then(Value::as_bool) == Some(true) {
        let height = result
            .get("height")
            .and_then(Value::as_u64)
            .unwrap_or(work.height);
        let hash = result
            .get("hash")
            .and_then(Value::as_str)
            .unwrap_or(hash_hex);
        println!("Blok #{height} DITERIMA: {hash}\n");
        Ok(())
    } else {
        let reason = result
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        Err(reason.to_string())
    }
}

fn report_hashrate(rpc: &mut Rpc, address: &str, work: &Work, hash_rate: f64) {
    // Telemetry best-effort: gagal lapor tidak boleh menghentikan mining.
    let _ = rpc.call(
        "nex_reportMining",
        Some(json!({
            "minerAddress": address,
            "hashRate": hash_rate,
            "jobId": work.job_id,
            "height": work.height,
        })),
    );
}

/// Thread long-poll: menunggu tip berubah, lalu menyerahkan job baru ke loop
/// utama. Koneksi RPC-nya SENDIRI supaya submit di thread utama tidak diblokir
/// oleh request yang sedang ditahan node.
struct WorkWatcher {
    stop: Arc<AtomicBool>,
    changed: Arc<AtomicBool>,
    next: Arc<Mutex<Option<Work>>>,
    _handle: JoinHandle<()>,
}

impl WorkWatcher {
    fn spawn(
        mut rpc: Rpc,
        address: String,
        job_id: String,
        generation: u64,
        current_generation: Arc<AtomicU64>,
    ) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let changed = Arc::new(AtomicBool::new(false));
        let next = Arc::new(Mutex::new(None));

        let thread_stop = Arc::clone(&stop);
        let thread_changed = Arc::clone(&changed);
        let thread_next = Arc::clone(&next);
        let thread_generation = Arc::clone(&current_generation);

        let handle = std::thread::spawn(move || {
            let watching = job_id;
            while !thread_stop.load(Ordering::Relaxed)
                && thread_generation.load(Ordering::Relaxed) == generation
            {
                let started = Instant::now();
                match get_work(&mut rpc, &address, Some((&watching, LONG_POLL_MS))) {
                    Ok(work) => {
                        if thread_stop.load(Ordering::Relaxed)
                            || thread_generation.load(Ordering::Relaxed) != generation
                        {
                            return;
                        }
                        if work.job_id != watching {
                            let mut slot = thread_next.lock().unwrap();
                            *slot = Some(work);
                            drop(slot);
                            thread_changed.store(true, Ordering::Relaxed);
                            return;
                        }
                        // Node lama mengabaikan `longPoll` dan membalas job
                        // yang sama seketika. Jangan hammer request.
                        if started.elapsed() < Duration::from_secs(1) {
                            sleep_interruptible(&thread_stop, Duration::from_secs(1));
                        }
                    }
                    Err(GetWorkError::Retry(reason)) => {
                        if thread_stop.load(Ordering::Relaxed) {
                            return;
                        }
                        eprintln!(
                            "long-poll getWork gagal: {reason} — coba lagi {}s",
                            RETRY_MS / 1000
                        );
                        sleep_interruptible(&thread_stop, Duration::from_millis(RETRY_MS));
                    }
                    Err(GetWorkError::Fatal(reason)) => {
                        eprintln!("long-poll berhenti: {reason}");
                        return;
                    }
                }
            }
        });

        Self {
            stop,
            changed,
            next,
            _handle: handle,
        }
    }

    fn take_next(&self) -> Option<Work> {
        if !self.changed.swap(false, Ordering::Relaxed) {
            return None;
        }
        self.next.lock().unwrap().take()
    }

    fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn sleep_interruptible(stop: &AtomicBool, duration: Duration) {
    let until = Instant::now() + duration;
    while Instant::now() < until {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

struct Outcome {
    nonce: u32,
    hash: [u8; 32],
}

/// Cari satu nonce. Return `(solusi, total hash, detik)`.
///
/// `external_stop` dinyalakan watcher long-poll saat tip berubah; worker
/// berhenti pada batas chunk berikutnya. `report_rpc` hanya dipakai thread
/// monitor (tiap 5 detik), jadi tidak pernah menyentuh worker hashing.
fn mine(
    work: &Work,
    threads: usize,
    external_stop: Option<&AtomicBool>,
    mut report_rpc: Option<&mut Rpc>,
    address: &str,
) -> (Option<Outcome>, u64, f64) {
    // Payload sudah divalidasi `get_work`; kalau tetap gagal, jangan panic —
    // kembalikan tanpa solusi supaya loop meminta job baru.
    let template = match PowHasher::new(&work.payload) {
        Ok(hasher) => hasher,
        Err(_) => return (None, 0, 0.0),
    };

    let cursor = AtomicU64::new(0);
    let stop = AtomicBool::new(false);
    let done = AtomicBool::new(false);
    let hashes = AtomicU64::new(0);
    let solution: Mutex<Option<Outcome>> = Mutex::new(None);
    let started = Instant::now();

    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                let mut hasher = template.clone();
                loop {
                    if stop.load(Ordering::Relaxed)
                        || external_stop.is_some_and(|flag| flag.load(Ordering::Relaxed))
                    {
                        return;
                    }
                    let start = cursor.fetch_add(CHUNK, Ordering::Relaxed);
                    if start >= MAX_NONCE {
                        stop.store(true, Ordering::Relaxed);
                        return;
                    }
                    let end = (start + CHUNK).min(MAX_NONCE);
                    let mut local = 0u64;
                    for nonce in start..end {
                        local += 1;
                        let digest = hasher.hash(nonce as u32);
                        if meets_difficulty(&digest, work.difficulty) {
                            let mut guard = solution.lock().unwrap();
                            if guard.is_none() {
                                *guard = Some(Outcome {
                                    nonce: nonce as u32,
                                    hash: digest,
                                });
                            }
                            drop(guard);
                            done.store(true, Ordering::Relaxed);
                            stop.store(true, Ordering::Relaxed);
                            hashes.fetch_add(local, Ordering::Relaxed);
                            return;
                        }
                    }
                    hashes.fetch_add(local, Ordering::Relaxed);
                }
            });
        }

        let mut last_report = Instant::now();
        let mut last_total = 0u64;
        while !done.load(Ordering::Relaxed) {
            if external_stop.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                stop.store(true, Ordering::Relaxed);
                break;
            }
            if now_ms() >= work.expires_at {
                stop.store(true, Ordering::Relaxed);
                break;
            }
            if last_report.elapsed() >= Duration::from_millis(HASHRATE_MS) {
                let total = hashes.load(Ordering::Relaxed);
                let rate = (total - last_total) as f64 / last_report.elapsed().as_secs_f64();
                println!("  ... {} ({} hash)", format_rate(rate), total);
                if let Some(rpc) = report_rpc.as_deref_mut() {
                    report_hashrate(rpc, address, work, rate);
                }
                last_report = Instant::now();
                last_total = total;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        stop.store(true, Ordering::Relaxed);
    });

    let total = hashes.load(Ordering::Relaxed);
    let elapsed = started.elapsed().as_secs_f64();
    (solution.into_inner().unwrap(), total, elapsed)
}

/// Ambil job biasa (bukan long-poll), dengan retry yang sama seperti loop
/// lama: error sementara ditunggu, error auth/config berhenti.
fn fetch_work_blocking(rpc: &mut Rpc, address: &str) -> Result<Work, String> {
    loop {
        match get_work(rpc, address, None) {
            Ok(work) => return Ok(work),
            Err(GetWorkError::Retry(reason)) => {
                eprintln!("getWork ditolak: {reason} — coba lagi {}s", RETRY_MS / 1000);
                std::thread::sleep(Duration::from_millis(RETRY_MS));
            }
            Err(GetWorkError::Fatal(reason)) => return Err(reason),
        }
    }
}

fn run() -> Result<(), String> {
    // Fail fast sebelum parse argumen/prompt: binary atau CPU yang salah harus
    // berhenti di sini, bukan setelah nonce ditemukan lalu ditolak node.
    if !midstate::self_check() {
        return Err(
            "FATAL: hasher SHA256d (payload byte kanonik) tidak identik dengan node:crypto — miner dihentikan."
                .to_string(),
        );
    }

    let args = parse_args()?;

    let mut rpc = Rpc::new(&args);

    let chain_id = rpc
        .call("nex_getChainId", None)
        .map_err(|e| format!("node tidak terjangkau ({}): {e}", args.rpc))?;
    let tip = rpc.call("nex_getRecentBlocks", Some(json!({ "count": 1 })));

    let tip_height = tip
        .ok()
        .and_then(|v| v.as_array().and_then(|a| a.first().cloned()))
        .and_then(|b| b.get("height").and_then(Value::as_u64));

    println!("NexChain miner (Rust)");
    println!("  address : {}", args.address);
    println!("  rpc     : {}", args.rpc);
    println!(
        "  auth    : {}",
        if rpc.auth.is_some() {
            "Basic dari NEX_RPC_USER/NEX_RPC_PASS"
        } else if args.user.is_some() {
            "Basic, password diminta saat node menolak"
        } else {
            "tanpa kredensial"
        }
    );
    println!("  threads : {}", args.threads);
    println!("  pow     : SHA256d, nonce uint32");
    println!(
        "  node    : OK — chainId {}{}\n",
        chain_id
            .as_u64()
            .map(|id| id.to_string())
            .unwrap_or_else(|| "?".to_string()),
        tip_height
            .map(|h| format!(", tip #{h}"))
            .unwrap_or_default()
    );

    let generation_counter = Arc::new(AtomicU64::new(0));
    let mut report_rpc = rpc.clone_with_timeout(Duration::from_secs(REPORT_TIMEOUT_SECS));
    let mut work = fetch_work_blocking(&mut rpc, &args.address)?;

    loop {
        println!(
            "Job {} | height #{} | difficulty 0x{:08x} | SHA256d",
            work.job_id, work.height, work.difficulty
        );

        // Setiap sesi mining punya watcher sendiri. Generasi mencegah watcher
        // lama (yang masih tertahan di HTTP) menimpa job sesi berikutnya.
        let generation = generation_counter.fetch_add(1, Ordering::Relaxed) + 1;
        let watcher = if args.once {
            None
        } else {
            Some(WorkWatcher::spawn(
                rpc.clone_with_timeout(Duration::from_secs(LONG_POLL_TIMEOUT_SECS)),
                args.address.clone(),
                work.job_id.clone(),
                generation,
                Arc::clone(&generation_counter),
            ))
        };
        let changed = watcher.as_ref().map(|w| Arc::clone(&w.changed));
        report_rpc.auth = rpc.auth.clone();
        report_rpc.user = rpc.user.clone();

        let (solution, hashes, elapsed) = mine(
            &work,
            args.threads,
            changed.as_deref(),
            Some(&mut report_rpc),
            &args.address,
        );
        if let Some(watcher) = &watcher {
            watcher.stop();
        }

        if let Some(solution) = solution {
            let hash_hex = to_hex(&solution.hash);
            let rate = hashes as f64 / elapsed.max(0.001);
            println!(
                "Solusi: nonce {} (uint32) hash {} ({:.1}s @ {}) — submit...",
                solution.nonce,
                hash_hex,
                elapsed,
                format_rate(rate)
            );

            match submit(&mut rpc, &work, solution.nonce, &hash_hex) {
                Ok(()) => {
                    if args.once {
                        // Gate butuh sinyal keluar yang jelas: submit diterima = sukses.
                        return Ok(());
                    }
                    work = fetch_work_blocking(&mut rpc, &args.address)?;
                    continue;
                }
                Err(reason) => {
                    if args.once {
                        return Err(format!("submit ditolak: {reason}"));
                    }
                    eprintln!("Ditolak: {reason} — ambil job baru...\n");
                    // Watcher mungkin sudah membawa job di atas tip baru.
                    if let Some(next) = watcher.as_ref().and_then(WorkWatcher::take_next) {
                        println!(
                            "Tip berubah — pakai job {} height #{}",
                            next.job_id, next.height
                        );
                        work = next;
                        continue;
                    }
                    work = fetch_work_blocking(&mut rpc, &args.address)?;
                    continue;
                }
            }
        }

        // Tanpa solusi: kalau tip berubah, watcher sudah membawa job baru.
        if let Some(next) = watcher.as_ref().and_then(WorkWatcher::take_next) {
            println!(
                "Tip berubah — job baru {} height #{}",
                next.job_id, next.height
            );
            work = next;
            continue;
        }

        println!("Nonce uint32 habis atau job kedaluwarsa tanpa solusi — minta job baru...");
        work = fetch_work_blocking(&mut rpc, &args.address)?;
    }
}

fn main() {
    if let Err(message) = run() {
        eprintln!("{message}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_reference() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"user:pass"), "dXNlcjpwYXNz");
    }

    #[test]
    fn difficulty_hex_matches_node() {
        assert_eq!(
            parse_difficulty_hex(&json!("0x1e100000")).unwrap(),
            0x1e100000
        );
        assert_eq!(
            parse_difficulty_hex(&json!("0x1E100000")).unwrap(),
            0x1e100000
        );
        for bad in ["1e100000", "0x1e10000", "0xzz000000", "0x1g000000"] {
            assert!(
                parse_difficulty_hex(&json!(bad)).is_err(),
                "{bad} harus ditolak"
            );
        }
        assert!(parse_difficulty_hex(&json!(504365056)).is_err());
    }

    #[test]
    fn address_rule_matches_node() {
        let good_x = format!("NxC{}", "a".repeat(40));
        assert_eq!(good_x.len(), 43);
        assert!(is_valid_address(&good_x));
        assert_eq!(normalize_address(" NxC00AB "), "NxC00ab");
        assert_eq!(normalize_address("nXc00AB"), "NxC00ab");
        assert!(!is_valid_address(&format!("NxC{}", "A".repeat(40))));
        assert!(!is_valid_address(&format!("NxC{}", "g".repeat(40))));
        assert!(!is_valid_address(&format!("NxS{}", "b".repeat(40))));
        assert!(!is_valid_address("NxC"));
        assert!(!is_valid_address(&format!("NxC{}", "a".repeat(41))));
        assert!(!is_valid_address(&format!("NxA{}", "a".repeat(40))));
    }

    #[test]
    fn payload_hex_is_strict_lowercase() {
        assert_eq!(decode_payload_hex("00ff").unwrap(), vec![0x00, 0xff]);
        for bad in ["0", "0g", "0A", "FF", "0x00", " abc"] {
            assert!(decode_payload_hex(bad).is_err(), "{bad:?} harus ditolak");
        }
    }

    #[test]
    fn payload_validation_rejects_bad_magic_and_length() {
        let mut payload = decode_payload_hex(midstate::PARITY_VECTORS[0].0).unwrap();
        assert!(PowHasher::new(&payload).is_ok());

        payload[0] ^= 0xff;
        assert!(PowHasher::new(&payload).is_err());

        let valid = decode_payload_hex(midstate::PARITY_VECTORS[0].0).unwrap();
        assert!(PowHasher::new(&valid[..valid.len() - 1]).is_err());
    }
}
