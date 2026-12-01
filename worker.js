// Mod Kota - penerima unggahan komunitas (Cloudflare Worker)
//
// Pengunjung mengirim berkas ke Worker ini. Worker yang menyimpan token GitHub,
// lalu meng-commit berkas ke uploads/community/ dan menambah entri ke
// community_mods.json. Pengunjung tidak pernah memegang token.
//
// Wajib diisi di dashboard Cloudflare (Settings > Variables and secrets):
//   GITHUB_TOKEN     (Secret)  token fine-grained, hanya repo ini, izin Contents: Read and write
// Opsional (untuk CAPTCHA Cloudflare Turnstile):
//   TURNSTILE_SECRET (Secret)  secret key Turnstile. Jika kosong, CAPTCHA tidak dipakai.

const GH_OWNER = "mugayatsyahddr2-boop";
const GH_REPO = "penyimpanan-";
const GH_BRANCH = "main";
const CATALOG = "community_mods.json";
const ALLOWED_ORIGIN = "https://mugayatsyahddr2-boop.github.io";

const MAX_FILE = 25 * 1024 * 1024; // 25 MB (sebelum base64)
const MAX_IMG = 5 * 1024 * 1024;   // 5 MB
// Sengaja TANPA html, js, svg, xml: GitHub Pages akan menjalankannya di domain situs.
const FILE_EXT = ["zip", "rar", "7z", "asi", "cs", "lua", "dff", "txd", "img", "pdf", "txt", "ttf", "mp4", "webm", "png", "jpg", "jpeg", "gif", "webp"];
const IMG_EXT = ["png", "jpg", "jpeg", "gif", "webp"];
const GAMES = ["GTA 6", "GTA 5", "GTA San Andreas", "GTA Vice City", "GTA 4", "GTA 3", "Red Dead Redemption 2"];
const CATS = ["Mobil", "Skrip", "Plugin ASI", "Program", "Grafis", "Peta", "Skin", "Bus", "Lainnya"];
const PATH_RE = /^uploads\/community\/(mod|img)_(\d{13})_([A-Za-z0-9._-]{1,100})$/;
const TICKET_TTL_MS = 10 * 60 * 1000;

const enc = new TextEncoder();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function cors(request) {
  const h = { "Vary": "Origin" };
  if (request.headers.get("Origin") === ALLOWED_ORIGIN) {
    h["Access-Control-Allow-Origin"] = ALLOWED_ORIGIN;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type, X-Path, X-Ticket";
    h["Access-Control-Max-Age"] = "86400";
  }
  return h;
}

function json(request, data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json" }, cors(request))
  });
}

function ghHeaders(env) {
  return {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "Accept": "application/vnd.github+json",
    "User-Agent": "modkota-upload-worker",
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

function ghUrl(path) {
  return "https://api.github.com/repos/" + GH_OWNER + "/" + GH_REPO + "/contents/" + path;
}

function rawUrl(path) {
  return "https://raw.githubusercontent.com/" + GH_OWNER + "/" + GH_REPO + "/" + GH_BRANCH + "/" + path;
}

function utf8ToB64(str) {
  const bytes = enc.encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function b64ToUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function fmtBytes(b) {
  if (b >= 1048576) return (b / 1048576).toFixed(2).replace(".", ",") + " MB";
  return Math.max(1, Math.round(b / 1024)) + " KB";
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ---- Tiket CAPTCHA (opsional) ----
   Token Turnstile hanya bisa dipakai sekali, sedangkan satu unggahan butuh beberapa permintaan.
   Jadi token diverifikasi sekali di /ticket, lalu Worker memberi tiket bertanda tangan 10 menit. */
async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
  return Array.from(sig).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
}

async function checkTicket(request, env) {
  if (!env.TURNSTILE_SECRET) return;
  const t = request.headers.get("X-Ticket") || "";
  const dot = t.indexOf(".");
  const exp = Number(t.slice(0, dot));
  if (dot < 1 || !exp || exp < Date.now()) throw new HttpError(403, "Verifikasi kedaluwarsa. Selesaikan verifikasi lagi.");
  const expected = await hmacHex(env.TURNSTILE_SECRET, String(exp));
  if (t.slice(dot + 1) !== expected) throw new HttpError(403, "Verifikasi tidak valid.");
}

async function handleTicket(request, env) {
  if (!env.TURNSTILE_SECRET) return json(request, { ticket: "" });
  let body;
  try { body = await request.json(); } catch (e) { throw new HttpError(400, "Permintaan tidak valid."); }
  const form = new URLSearchParams();
  form.set("secret", env.TURNSTILE_SECRET);
  form.set("response", String((body && body.token) || ""));
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.set("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const data = await r.json();
  if (!data.success) throw new HttpError(403, "Verifikasi gagal. Muat ulang dan coba lagi.");
  const exp = Date.now() + TICKET_TTL_MS;
  return json(request, { ticket: exp + "." + (await hmacHex(env.TURNSTILE_SECRET, String(exp))) });
}

/* ---- /file: terima satu berkas, teruskan langsung ke GitHub tanpa dibaca ----
   Isi permintaan adalah JSON untuk GitHub Contents API yang disusun halaman web
   ({message, content (base64), branch}). Worker hanya memeriksa path, ekstensi, dan ukuran. */
async function handleFile(request, env, ctx) {
  await checkTicket(request, env);
  const path = request.headers.get("X-Path") || "";
  const m = PATH_RE.exec(path);
  if (!m) throw new HttpError(400, "Nama berkas tidak valid.");
  const kind = m[1];
  const name = m[3];
  const ext = name.indexOf(".") === -1 ? "" : name.split(".").pop().toLowerCase();
  if ((kind === "img" ? IMG_EXT : FILE_EXT).indexOf(ext) === -1) {
    throw new HttpError(400, "Jenis berkas ." + (ext || "?") + " tidak diizinkan.");
  }
  const len = Number(request.headers.get("Content-Length") || 0);
  const limit = Math.ceil((kind === "img" ? MAX_IMG : MAX_FILE) * 4 / 3) + 2048;
  if (!len || !request.body) throw new HttpError(411, "Ukuran berkas tidak diketahui.");
  if (len > limit) throw new HttpError(413, "Berkas terlalu besar.");

  let outBody = request.body;
  if (typeof FixedLengthStream !== "undefined") {
    const fls = new FixedLengthStream(len);
    ctx.waitUntil(request.body.pipeTo(fls.writable).catch(function () {}));
    outBody = fls.readable;
  }
  const r = await fetch(ghUrl(path), {
    method: "PUT",
    headers: Object.assign({ "Content-Type": "application/json" }, ghHeaders(env)),
    body: outBody,
    duplex: "half"
  });
  if (!r.ok) {
    let msg = "";
    try { msg = (await r.json()).message || ""; } catch (e) {}
    if (r.status === 401 || r.status === 403) throw new HttpError(502, "Server unggahan belum diizinkan menulis ke GitHub (token).");
    if (r.status === 409 || r.status === 422) throw new HttpError(409, "Berkas dengan nama itu sudah ada atau GitHub sedang sibuk. Coba lagi.");
    throw new HttpError(502, msg || "Gagal menyimpan ke GitHub (HTTP " + r.status + ").");
  }
  return json(request, { ok: true, path: path });
}

/* ---- /entry: tambahkan satu entri ke community_mods.json ---- */
async function fileInfo(env, path, kind) {
  const m = PATH_RE.exec(path || "");
  if (!m || m[1] !== kind) throw new HttpError(400, "Path berkas tidak valid.");
  const r = await fetch(ghUrl(path) + "?ref=" + GH_BRANCH, { headers: ghHeaders(env) });
  if (r.status === 404) throw new HttpError(400, "Berkas belum terunggah.");
  if (!r.ok) throw new HttpError(502, "Gagal memeriksa berkas di GitHub.");
  const j = await r.json();
  return { size: Number(j.size || 0) };
}

async function addToCatalog(env, entry) {
  const url = ghUrl(CATALOG);
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url + "?ref=" + GH_BRANCH, { headers: ghHeaders(env) });
    let sha;
    let items = [];
    if (r.status === 200) {
      const j = await r.json();
      sha = j.sha;
      if (!j.content) throw new HttpError(502, "Katalog terlalu besar untuk diperbarui otomatis.");
      try { items = JSON.parse(b64ToUtf8(j.content)); } catch (e) { throw new HttpError(502, "Katalog komunitas rusak. Dibatalkan agar data tidak hilang."); }
      if (!Array.isArray(items)) throw new HttpError(502, "Format katalog komunitas tidak dikenali.");
    } else if (r.status !== 404) {
      throw new HttpError(502, "Gagal membaca katalog (HTTP " + r.status + ").");
    }
    items.unshift(entry);
    const body = { message: "Komunitas: " + entry.t, content: utf8ToB64(JSON.stringify(items, null, 2)), branch: GH_BRANCH };
    if (sha) body.sha = sha;
    const put = await fetch(url, {
      method: "PUT",
      headers: Object.assign({ "Content-Type": "application/json" }, ghHeaders(env)),
      body: JSON.stringify(body)
    });
    if (put.ok) return;
    if (put.status === 409 || put.status === 422) { await sleep(300 * (i + 1)); continue; }
    throw new HttpError(502, "Gagal menyimpan katalog (HTTP " + put.status + ").");
  }
  throw new HttpError(503, "Katalog sedang sibuk. Coba lagi sebentar lagi.");
}

async function handleEntry(request, env) {
  await checkTicket(request, env);
  let b;
  try { b = await request.json(); } catch (e) { throw new HttpError(400, "Permintaan tidak valid."); }
  const str = function (v, max) { return String(v == null ? "" : v).trim().slice(0, max); };
  const title = str(b.title, 80);
  const author = str(b.author, 40) || "Komunitas";
  const desc = str(b.desc, 1500);
  const link = str(b.link, 500);
  if (title.length < 3) throw new HttpError(400, "Judul minimal 3 karakter.");
  if (GAMES.indexOf(b.game) === -1) throw new HttpError(400, "Game tidak dikenali.");
  if (CATS.indexOf(b.cat) === -1) throw new HttpError(400, "Kategori tidak dikenali.");
  if (!b.filePath && !link) throw new HttpError(400, "Berkas atau tautan unduhan wajib diisi.");
  if (link && !/^https?:\/\/[^\s"'<>]+$/.test(link)) throw new HttpError(400, "Tautan harus diawali http:// atau https://.");

  const ts = Date.now();
  const entry = { id: "comm_" + ts, t: title, g: b.game, c: b.cat, a: author, desc: desc, link: link, previewUrl: "", filePath: "", fileName: "", fileSize: "", ts: ts, dl: 0 };
  if (b.filePath) {
    const info = await fileInfo(env, b.filePath, "mod");
    entry.filePath = b.filePath;
    entry.link = rawUrl(b.filePath);
    entry.fileName = str(b.fileName, 120) || PATH_RE.exec(b.filePath)[3];
    entry.fileSize = fmtBytes(info.size);
  }
  if (b.previewPath) {
    await fileInfo(env, b.previewPath, "img");
    entry.previewUrl = rawUrl(b.previewPath);
  }
  await addToCatalog(env, entry);
  return json(request, { ok: true, id: entry.id });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
    try {
      if (request.method !== "POST") throw new HttpError(405, "Metode tidak diizinkan.");
      if (!env.GITHUB_TOKEN) throw new HttpError(500, "Server unggahan belum dikonfigurasi (GITHUB_TOKEN kosong).");
      if (request.headers.get("Origin") !== ALLOWED_ORIGIN) throw new HttpError(403, "Asal permintaan tidak diizinkan.");
      const route = new URL(request.url).pathname;
      if (route === "/ticket") return await handleTicket(request, env);
      if (route === "/file") return await handleFile(request, env, ctx);
      if (route === "/entry") return await handleEntry(request, env);
      throw new HttpError(404, "Tidak ditemukan.");
    } catch (e) {
      if (e instanceof HttpError) return json(request, { error: e.message }, e.status);
      return json(request, { error: "Terjadi kesalahan di server unggahan." }, 500);
    }
  }
};
