/* Mod Kota - unggahan komunitas tanpa token.
   Jalur Komunitas mengirim berkas ke Cloudflare Worker (lihat worker/README.md).
   Jalur Admin tetap memakai token seperti sebelumnya.

   Isi WORKER_URL setelah Worker di-deploy. Selama kosong, halaman berjalan seperti semula. */
(function () {
  var WORKER_URL = "";          // contoh: "https://mod-kota-upload.nama-akun.workers.dev"
  var TURNSTILE_SITEKEY = "";   // opsional: site key Cloudflare Turnstile
  var GH_BRANCH = "main";
  var UPLOAD_DIR = "uploads/community";

  function $(id) { return document.getElementById(id); }
  var form = $("upload-form");
  if (!form) return;
  var base = WORKER_URL.replace(/\/+$/, "");

  function isCommunity() {
    var b = document.querySelector('#route-tabs [data-route="gh_community"]');
    return !!b && b.getAttribute("aria-pressed") === "true";
  }

  /* Sembunyikan kolom token di Jalur Komunitas */
  function syncUI() {
    if (!base) return;
    var comm = isCommunity();
    $("admin-token-box").hidden = comm;
    if (comm) {
      $("route-desc").textContent = "Tanpa token. Berkas dikirim lewat server Mod Kota dan tampil di jalur Komunitas.";
      $("u-submit").textContent = "Unggah ke Komunitas";
      showCaptcha();
    } else {
      hideCaptcha();
    }
  }
  if (base) {
    var obs = new MutationObserver(syncUI);
    obs.observe($("u-title"), { childList: true, characterData: true, subtree: true });
    obs.observe($("route-tabs"), { attributes: true, subtree: true, attributeFilter: ["aria-pressed"] });
  }

  /* CAPTCHA Turnstile (opsional) */
  var captchaBox = null;
  var captchaId = null;
  function showCaptcha() {
    if (!TURNSTILE_SITEKEY) return;
    if (!captchaBox) {
      captchaBox = document.createElement("div");
      captchaBox.className = "field";
      form.insertBefore(captchaBox, $("up-progress-box"));
      var s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.async = true;
      s.onload = renderCaptcha;
      document.head.appendChild(s);
    }
    captchaBox.hidden = false;
    renderCaptcha();
  }
  function renderCaptcha() {
    if (captchaId !== null || !captchaBox || !window.turnstile) return;
    captchaId = window.turnstile.render(captchaBox, { sitekey: TURNSTILE_SITEKEY });
  }
  function hideCaptcha() { if (captchaBox) captchaBox.hidden = true; }

  /* Tampilan progres memakai elemen yang sudah ada di halaman */
  function fmtBytes(b) {
    if (!b || b <= 0) return "0 KB";
    if (b >= 1048576) return (b / 1048576).toFixed(2).replace(".", ",") + " MB";
    return Math.max(1, Math.round(b / 1024)) + " KB";
  }
  function step(n, label, pct, bytes, status, mode) {
    $("up-progress-box").hidden = false;
    $("up-stage-label").textContent = label;
    $("up-bar").className = "progress-fill" + (mode ? " " + mode : "");
    $("up-bar").style.width = Math.min(100, Math.max(0, pct)) + "%";
    $("up-pct").textContent = Math.round(pct) + "%";
    if (bytes != null) $("up-bytes").textContent = bytes;
    if (status != null) $("up-speed").textContent = status;
    [1, 2, 3].forEach(function (i) {
      $("step-" + i).className = "step-item" + (i < n ? " done" : (i === n ? " active" : ""));
    });
  }
  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    setTimeout(function () { t.hidden = true; }, 3500);
  }

  function cleanName(name) {
    var s = String(name || "file").replace(/[^a-zA-Z0-9._-]+/g, "_");
    if (s.length > 80) {
      var dot = s.lastIndexOf(".");
      var ext = dot > 0 ? s.slice(dot).slice(0, 10) : "";
      s = s.slice(0, 80 - ext.length) + ext;
    }
    return s;
  }

  function readBase64(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () {
        var res = String(r.result || "");
        var i = res.indexOf(",");
        resolve(i === -1 ? res : res.slice(i + 1));
      };
      r.onerror = function () { reject(new Error("Gagal membaca berkas dari perangkat.")); };
      r.readAsDataURL(file);
    });
  }

  function send(path, headers, body, onProgress) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open("POST", base + path);
      Object.keys(headers || {}).forEach(function (k) { x.setRequestHeader(k, headers[k]); });
      if (onProgress) x.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded, e.total); };
      x.onload = function () {
        var data = {};
        try { data = JSON.parse(x.responseText); } catch (e) {}
        if (x.status >= 200 && x.status < 300) resolve(data);
        else reject(new Error(data.error || "Server unggahan menolak permintaan (HTTP " + x.status + ")."));
      };
      x.onerror = function () { reject(new Error("Tidak bisa terhubung ke server unggahan. Periksa koneksi internet.")); };
      x.send(body);
    });
  }

  async function getTicket() {
    if (!TURNSTILE_SITEKEY) return "";
    var token = window.turnstile && captchaId !== null ? window.turnstile.getResponse(captchaId) : "";
    if (!token) throw new Error("Selesaikan verifikasi 'saya bukan robot' dulu.");
    var res = await send("/ticket", { "Content-Type": "application/json" }, JSON.stringify({ token: token }));
    try { window.turnstile.reset(captchaId); } catch (e) {}
    return res.ticket || "";
  }

  async function uploadOne(file, kind, stamp, title, ticket, done, total) {
    var b64 = await readBase64(file);
    var path = UPLOAD_DIR + "/" + kind + "_" + stamp + "_" + cleanName(file.name);
    var body = new Blob([
      '{"message":' + JSON.stringify("Unggahan komunitas: " + title) + ',"branch":' + JSON.stringify(GH_BRANCH) + ',"content":"',
      b64,
      '"}'
    ]);
    var headers = { "Content-Type": "application/json", "X-Path": path };
    if (ticket) headers["X-Ticket"] = ticket;
    await send("/file", headers, body, function (loaded, size) {
      var sent = done + (loaded / size) * file.size;
      step(2, kind === "img" ? "Mengunggah gambar pratinjau…" : "Mengunggah berkas mod…",
        8 + (sent / total) * 80, fmtBytes(sent) + " / " + fmtBytes(total), "Mengirim…");
    });
    return path;
  }

  async function onSubmit(e) {
    if (!base || !isCommunity()) return; // biarkan alur lama (jalur Admin) berjalan
    e.preventDefault();
    e.stopImmediatePropagation();

    var msg = $("u-msg");
    msg.textContent = "";
    var title = $("m-title").value.trim();
    var author = $("m-author").value.trim() || "Komunitas";
    var desc = $("m-desc").value.trim();
    var link = $("m-link").value.trim();
    var f = $("m-file").files[0];
    var p = $("m-preview").files[0];

    if (title.length < 3) { msg.textContent = "Judul minimal 3 karakter."; return; }
    if (!f && !link) { msg.textContent = "Pilih berkas mod atau isi tautan unduhan eksternal."; return; }
    if (link && !/^https?:\/\/\S+$/.test(link)) { msg.textContent = "Tautan harus diawali http:// atau https://."; return; }
    if (f && f.size > 25 * 1024 * 1024) { msg.textContent = "Ukuran file maksimal 25 MB."; return; }
    if (p && p.size > 5 * 1024 * 1024) { msg.textContent = "Ukuran gambar pratinjau maksimal 5 MB."; return; }

    var btn = $("u-submit");
    var label = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Mengunggah…";
    try {
      step(1, "Menyiapkan unggahan…", 3, "", "Memeriksa…");
      var ticket = await getTicket();
      var stamp = Date.now();
      var total = (f ? f.size : 0) + (p ? p.size : 0) || 1;
      var done = 0;
      var previewPath = "";
      var filePath = "";
      if (p) { previewPath = await uploadOne(p, "img", stamp, title, ticket, done, total); done += p.size; }
      if (f) { filePath = await uploadOne(f, "mod", stamp, title, ticket, done, total); done += f.size; }

      step(3, "Menerbitkan ke katalog komunitas…", 94, "Menyimpan data", "Sinkronisasi…");
      var headers = { "Content-Type": "application/json" };
      if (ticket) headers["X-Ticket"] = ticket;
      await send("/entry", headers, JSON.stringify({
        title: title, game: $("m-game").value, cat: $("m-cat").value, author: author, desc: desc,
        link: filePath ? "" : link, filePath: filePath, previewPath: previewPath, fileName: f ? f.name : ""
      }));

      step(3, "Selesai! Mod tampil di jalur Komunitas", 100, "Tersimpan di GitHub", "Berhasil", "done");
      toast("Berhasil! Mod komunitas tersimpan.");
      setTimeout(function () { location.reload(); }, 1500);
    } catch (err) {
      step(2, "Unggahan gagal", 100, "Terhenti", "Gagal", "err");
      msg.textContent = "Gagal: " + (err.message || "terjadi kesalahan.");
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  // Fase capture agar berjalan sebelum penangan lama di halaman
  form.addEventListener("submit", onSubmit, true);
})();
