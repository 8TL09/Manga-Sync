"use strict";

const LIB_STORAGE_KEY = "mmr_pwa_library_v1";
const SYNC_STORAGE_KEY = "mmr_pwa_sync_v1";
const LANG_KEY = "mmr_pwa_lang_v1";

const I18N = {
  ar: {
    appTitle: "مزامنة المانجا (PWA)",
    syncBtn: "☁ مزامنة",
    connected: "متصل • آخر مزامنة: ",
    disconnected: "غير متصل بالسحاب",
    pairTitle: "ربط الحساب الثانوي / مسح QR",
    scanQr: "📷 مسح QR",
    pasteLink: "📋 لصق رابط الربط",
    savePair: "حفظ ومزامنة (LWW)",
    disconnect: "فصل",
    exportJson: "⬇ تصدير JSON",
    importJson: "⬆ استيراد JSON",
    empty: "لا توجد أعمال محفوظة بعد. اربط حسابك الثانوي أو أضف عملاً.",
    syncOk: "تمت المزامنة (LWW) ✓",
    syncNeedCfg: "أدخل بيانات الحساب الثانوي أولاً.",
    linkedOk: "تم ربط الحساب الثانوي بنجاح ✓",
    nextChap: "+1 فصل",
    readInApp: "📖 قراءة",
    open: "فتح",
    chap: "فصل",
    page: "صفحة"
  },
  en: {
    appTitle: "Manga Sync (PWA)",
    syncBtn: "☁ Sync",
    connected: "Connected • Last sync: ",
    disconnected: "Not connected",
    pairTitle: "Secondary Account & QR Pairing",
    scanQr: "📷 Scan QR",
    pasteLink: "📋 Paste Link",
    savePair: "Save & Sync (LWW)",
    disconnect: "Disconnect",
    exportJson: "⬇ Export JSON",
    importJson: "⬆ Import JSON",
    empty: "No series yet. Pair your secondary account or add one.",
    syncOk: "LWW Sync Complete ✓",
    syncNeedCfg: "Enter secondary sync details first.",
    linkedOk: "Secondary account paired ✓",
    nextChap: "+1 Ch",
    readInApp: "📖 Read",
    open: "Open",
    chap: "Ch",
    page: "Pg"
  }
};

let lang = localStorage.getItem(LANG_KEY) === "en" ? "en" : "ar";
let activeFilter = "all";
let library = [];
let syncCfg = { enabled: false, mode: "gist", endpointUrl: "", accountId: "", syncToken: "", gistId: "", gistEtag: "", rateLimitUntil: 0, readerProxyUrl: "", lastSyncAt: 0 };
const MANGA_GIST_FILENAME = "my-manga-reader-sync.json";
let activeReaderItem = null;
let readerPrevUrl = "";
let readerNextUrl = "";
let readerScrollSaveTimer = null;
let readerImagesList = [];
let readerProxyBase = "";
let readerChapterUrl = "";
let readerMode = "strip"; // "strip" | "paged"
let readerCurPage = 1;
let readerWidthPct = 100;
let readerBrightPct = 100;
let readerAutoNext = localStorage.getItem("mmr_pwa_autonext_v1") !== "0";
let autoNextTriggered = false;
let autoNextTimer = null;
let syncQueue = Promise.resolve();
let lastScrollCloudPushAt = 0;
let mediaStream = null;

const el = (id) => document.getElementById(id);

function setStatus(msg, isError = false) {
  const bar = el("statusBar");
  if (!msg) {
    bar.classList.add("hidden");
    bar.textContent = "";
    return;
  }
  bar.textContent = msg;
  bar.className = isError ? "status-bar error" : "status-bar";
}

function loadLocal() {
  try {
    library = JSON.parse(localStorage.getItem(LIB_STORAGE_KEY) || "[]");
    if (!Array.isArray(library)) library = [];
  } catch {
    library = [];
  }
  try {
    const saved = JSON.parse(localStorage.getItem(SYNC_STORAGE_KEY) || "{}");
    syncCfg = { enabled: false, endpointUrl: "", accountId: "", syncToken: "", readerProxyUrl: "", lastSyncAt: 0, ...saved };
  } catch {
    syncCfg = { enabled: false, endpointUrl: "", accountId: "", syncToken: "", readerProxyUrl: "", lastSyncAt: 0 };
  }
}

function saveLocalLibrary() {
  localStorage.setItem(LIB_STORAGE_KEY, JSON.stringify(library));
}

function saveLocalSync() {
  localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(syncCfg));
}

function isSafeGithubRawUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "gist.githubusercontent.com" || h === "api.github.com";
  } catch {
    return false;
  }
}

function getSeriesPrefix(rawUrl) {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    const decoded = decodeURIComponent(u.pathname);
    const m = decoded.match(/^(\/(?:manga|series|comic|title|webtoon)\/[^/]+)/i);
    return m ? `${u.origin}${m[1].toLowerCase()}` : "";
  } catch {
    return "";
  }
}

function computeSeriesKey(item) {
  if (item?.seriesKey) return item.seriesKey;
  let dom = String(item?.domain || "").replace(/^www\./i, "").toLowerCase();
  if (!dom) {
    try {
      dom = new URL(item?.seriesUrl || item?.lastUrl || "").hostname.replace(/^www\./i, "").toLowerCase();
    } catch {
      dom = "local";
    }
  }
  const pref = getSeriesPrefix(item?.seriesUrl || item?.lastUrl || "");
  if (pref) return `${dom}::${pref.toLowerCase()}`;
  const titleSlug = String(item?.title || "").toLowerCase().trim().replace(/\s+/g, "-");
  return `${dom}::${titleSlug || item?.id || "series"}`;
}

function mergeLww(localList, remoteList) {
  const map = new Map();
  for (const item of Array.isArray(localList) ? localList : []) {
    if (!item || !item.title) continue;
    const key = computeSeriesKey(item);
    map.set(key, { ...item, seriesKey: key });
  }
  for (const r of Array.isArray(remoteList) ? remoteList : []) {
    if (!r || !r.title) continue;
    const key = computeSeriesKey(r);
    const local = map.get(key);
    const rTime = Number(r.updatedAt) || 0;
    const lTime = Number(local?.updatedAt) || 0;
    if (!local || rTime > lTime) {
      map.set(key, {
        id: local?.id || `${rTime || Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        seriesKey: key,
        title: r.title,
        chapter: Number(r.chapter) || 1,
        maxChapter: Math.max(Number(local?.maxChapter || 0), Number(r.maxChapter || r.chapter || 1)),
        page: Number(r.page) || 0,
        scrollRatio: Number(r.scrollRatio) || 0,
        status: r.status || "reading",
        lastUrl: r.lastUrl || local?.lastUrl || "",
        seriesUrl: r.seriesUrl || local?.seriesUrl || "",
        domain: r.domain || local?.domain || "",
        cover: r.cover || local?.cover || "",
        deleted: Boolean(r.deleted),
        updatedAt: rTime || Date.now()
      });
    }
  }
  const cutoff = Date.now() - 30 * 86400000;
  return Array.from(map.values())
    .filter((x) => !x.deleted || (Number(x.updatedAt) || 0) > cutoff)
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

async function githubGistApi(path, token, method = "GET", body = null, etag = "") {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  if (method === "GET" && etag) {
    headers["If-None-Match"] = etag;
  }
  const opts = { method, headers, signal: AbortSignal.timeout(10000) };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(`https://api.github.com${path}`, opts);
  if (resp.status === 304) {
    return { notModified: true, etag };
  }
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    const errMsg =
      resp.status === 403 || resp.status === 429
        ? "تم تجاوز حد طلبات GitHub مؤقتاً — انتظر قليلاً."
        : data?.message || `GitHub HTTP ${resp.status}`;
    const err = new Error(errMsg);
    err.status = resp.status;
    throw err;
  }
  return { data, etag: resp.headers.get("etag") || "" };
}

async function runCloudSync(throwOnError = true) {
  const exec = async () => {
    const t = I18N[lang] || I18N.ar;
    const mode = syncCfg.mode === "api" ? "api" : "gist";
    if (!syncCfg.enabled || !syncCfg.syncToken || (mode === "api" && (!syncCfg.endpointUrl || !syncCfg.accountId))) {
      if (throwOnError) setStatus(t.syncNeedCfg, true);
      return false;
    }
    if (!throwOnError && syncCfg.rateLimitUntil && Date.now() < syncCfg.rateLimitUntil) {
      return false;
    }
    try {
      if (mode === "gist") {
        let gist = null;
        let nextEtag = syncCfg.gistEtag || "";
        let notModified = false;
        if (syncCfg.gistId) {
          try {
            const r = await githubGistApi(`/gists/${encodeURIComponent(syncCfg.gistId)}`, syncCfg.syncToken, "GET", null, nextEtag);
            if (r.notModified) {
              notModified = true;
            } else {
              gist = r.data;
              nextEtag = r.etag || nextEtag;
            }
          } catch (err) {
            if (err?.status === 403 || err?.status === 429) {
              syncCfg.rateLimitUntil = Date.now() + 60000;
              saveLocalSync();
              throw err;
            }
            if (err?.status !== 404) throw err;
          }
        }
        if (!gist && !notModified) {
          const listRes = await githubGistApi("/gists?per_page=30", syncCfg.syncToken, "GET");
          const list = listRes.data;
          const found = Array.isArray(list)
            ? list.find((g) => g?.files && Object.prototype.hasOwnProperty.call(g.files, MANGA_GIST_FILENAME))
            : null;
          if (found?.id) {
            const gRes = await githubGistApi(`/gists/${encodeURIComponent(found.id)}`, syncCfg.syncToken, "GET");
            gist = gRes.data;
            nextEtag = gRes.etag || "";
          }
        }
        let remoteItems = [];
        if (gist?.files?.[MANGA_GIST_FILENAME]) {
          const f = gist.files[MANGA_GIST_FILENAME];
          let raw = f.content || "";
          if (f.truncated && f.raw_url && isSafeGithubRawUrl(f.raw_url)) {
            const r = await fetch(f.raw_url, { headers: { Authorization: `Bearer ${syncCfg.syncToken}` }, signal: AbortSignal.timeout(10000) });
            if (r.ok) raw = await r.text();
          }
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) remoteItems = parsed;
            else if (Array.isArray(parsed?.items)) remoteItems = parsed.items;
          } catch {}
        }
        if (!notModified) {
          library = mergeLww(library, remoteItems);
        }
        const remoteByKey = new Map(remoteItems.map((x) => [computeSeriesKey(x), Number(x.updatedAt) || 0]));
        const needsPush = notModified
          ? library.some((item) => (Number(item.updatedAt) || 0) > (syncCfg.lastSyncAt || 0))
          : !gist?.id ||
            library.some((item) => (Number(item.updatedAt) || 0) > (remoteByKey.get(computeSeriesKey(item)) || 0));

        let saved = gist;
        if (needsPush) {
          const filesPayload = {
            [MANGA_GIST_FILENAME]: {
              content: JSON.stringify(
                { updatedAt: Date.now(), items: library.map((x) => ({ ...x, seriesKey: computeSeriesKey(x) })) },
                null,
                2
              )
            }
          };
          const targetId = gist?.id || syncCfg.gistId;
          const writeRes = targetId
            ? await githubGistApi(`/gists/${encodeURIComponent(targetId)}`, syncCfg.syncToken, "PATCH", {
                description: "My Manga Reader Cross-Device Sync (LWW)",
                files: filesPayload
              })
            : await githubGistApi("/gists", syncCfg.syncToken, "POST", {
                description: "My Manga Reader Cross-Device Sync (LWW)",
                public: false,
                files: filesPayload
              });
          saved = writeRes.data;
          nextEtag = writeRes.etag || nextEtag;
        }
        syncCfg.gistId = saved?.id || gist?.id || syncCfg.gistId || "";
        syncCfg.gistEtag = nextEtag;
        syncCfg.rateLimitUntil = 0;
        syncCfg.lastSyncAt = Date.now();
        saveLocalLibrary();
        saveLocalSync();
        renderAll();
        if (throwOnError) setStatus(t.syncOk);
        return true;
      }

      const resp = await fetch(syncCfg.endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sync-Account": syncCfg.accountId,
          "X-Sync-Token": syncCfg.syncToken
        },
        body: JSON.stringify({
          action: "sync",
          items: library.map((x) => ({ ...x, seriesKey: computeSeriesKey(x) }))
        }),
        signal: AbortSignal.timeout(10000)
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
      library = mergeLww(library, data.items || []);
      syncCfg.lastSyncAt = Date.now();
      saveLocalLibrary();
      saveLocalSync();
      renderAll();
      if (throwOnError) setStatus(t.syncOk);
      return true;
    } catch (err) {
      if (mode === "gist" && (err?.status === 403 || err?.status === 429)) {
        syncCfg.rateLimitUntil = Date.now() + 60000;
        saveLocalSync();
      }
      if (throwOnError) setStatus(err?.message || "Sync failed", true);
      return false;
    }
  };
  const next = syncQueue.catch(() => false).then(exec);
  syncQueue = next.catch(() => false);
  return next;
}

function decodePairingString(raw) {
  let tokenPart = String(raw || "").trim();
  if (tokenPart.includes("#link=")) tokenPart = tokenPart.split("#link=")[1];
  else if (tokenPart.startsWith("mmrsync://")) tokenPart = tokenPart.slice("mmrsync://".length);
  const b64 = tokenPart.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (parsed?.m === "gist" && parsed?.t) {
    return { mode: "gist", endpointUrl: "", accountId: "", syncToken: parsed.t, gistId: parsed.g || "" };
  }
  if (!parsed?.e || !parsed?.a || !parsed?.t) throw new Error("Invalid pairing code");
  return { mode: "api", endpointUrl: parsed.e, accountId: parsed.a, syncToken: parsed.t, gistId: "" };
}

async function applyPairingLink(raw) {
  const t = I18N[lang] || I18N.ar;
  const creds = decodePairingString(raw);
  syncCfg = {
    enabled: true,
    ...creds,
    readerProxyUrl: creds.readerProxyUrl || syncCfg.readerProxyUrl || "",
    lastSyncAt: 0
  };
  saveLocalSync();
  el("modeSelect").value = syncCfg.mode === "api" ? "api" : "gist";
  el("endpointInput").classList.toggle("hidden", syncCfg.mode !== "api");
  el("accountRow").classList.toggle("hidden", syncCfg.mode !== "api");
  el("endpointInput").value = syncCfg.endpointUrl || "";
  el("accountInput").value = syncCfg.accountId || "";
  el("tokenInput").value = syncCfg.syncToken || "";
  el("readerProxyInput").value = syncCfg.readerProxyUrl || "";
  el("autoNextCheck").checked = readerAutoNext;
  setStatus(t.linkedOk);
  await runCloudSync(true);
}

function stopQrScanner() {
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) track.stop();
    mediaStream = null;
  }
  el("scannerBox").classList.add("hidden");
}

async function startQrScanner() {
  if (!("BarcodeDetector" in window)) {
    setStatus("متصفح الهاتف لا يدعم BarcodeDetector؛ استخدم زر لصق رابط الربط.", true);
    return;
  }
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    const video = el("qrVideo");
    video.srcObject = mediaStream;
    await video.play();
    el("scannerBox").classList.remove("hidden");
    const detector = new BarcodeDetector({ formats: ["qr_code"] });
    const scanLoop = async () => {
      if (!mediaStream) return;
      try {
        const codes = await detector.detect(video);
        if (codes.length > 0 && codes[0].rawValue) {
          stopQrScanner();
          await applyPairingLink(codes[0].rawValue);
          return;
        }
      } catch {}
      setTimeout(scanLoop, 300);
    };
    setTimeout(scanLoop, 300);
  } catch {
    setStatus("تعذر فتح الكاميرا — استخدم لصق رابط الربط.", true);
  }
}

function renderReaderImages() {
  const container = el("readerImages");
  const total = readerImagesList.length;
  el("readerPagedNav").classList.toggle("hidden", readerMode !== "paged");
  el("modeStripBtn").classList.toggle("active-mode", readerMode === "strip");
  el("modePagedBtn").classList.toggle("active-mode", readerMode === "paged");
  container.style.maxWidth = `${Math.round((760 * readerWidthPct) / 100)}px`;
  container.style.filter = `brightness(${readerBrightPct}%)`;

  const listToShow = readerMode === "paged" ? [readerImagesList[Math.max(0, readerCurPage - 1)]].filter(Boolean) : readerImagesList;
  container.replaceChildren(
    ...listToShow.map((imgUrl) => {
      const img = document.createElement("img");
      img.className = "reader-page-img";
      img.loading = readerMode === "strip" ? "lazy" : "eager";
      img.decoding = "async";
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      img.src = `${readerProxyBase}/?mode=img&url=${encodeURIComponent(imgUrl)}&ref=${encodeURIComponent(readerChapterUrl)}`;
      img.addEventListener(
        "error",
        () => {
          if (img.dataset.fallbackDone) return;
          img.dataset.fallbackDone = "1";
          img.referrerPolicy = "no-referrer";
          img.src = imgUrl;
        },
        { once: true }
      );
      return img;
    })
  );

  const pct = total > 0 ? Math.round((readerCurPage / total) * 100) : 0;
  el("readerProgressBar").style.width = `${pct}%`;
  el("readerPageInfo").textContent = `${(I18N[lang] || I18N.ar).chap} ${activeReaderItem?.chapter || 1} • ${readerCurPage}/${total || 1}`;
}

async function openInAppReader(item, chapterUrl) {
  const t = I18N[lang] || I18N.ar;
  const proxyBase = (syncCfg.readerProxyUrl || el("readerProxyInput")?.value || "").trim().replace(/\/+$/, "");
  if (!proxyBase) {
    el("accountCard").classList.remove("hidden");
    setStatus("أدخل رابط Reader Worker URL في الإعدادات (⚙) لتشغيل القارئ داخل التطبيق، أو اضغط فتح لـ Safari.", true);
    return;
  }

  activeReaderItem = item;
  readerProxyBase = proxyBase;
  readerChapterUrl = chapterUrl;
  readerPrevUrl = "";
  readerNextUrl = "";
  readerImagesList = [];
  readerCurPage = Math.max(1, Number(item.page) || 1);
  autoNextTriggered = false;
  if (autoNextTimer) {
    clearTimeout(autoNextTimer);
    autoNextTimer = null;
  }
  el("readerOverlay").classList.remove("hidden");
  el("readerTopBar").classList.remove("hidden");
  el("readerBottomBar").classList.remove("hidden");
  el("readerOptsBox").classList.add("hidden");
  el("readerTitle").textContent = item.title || "Manga";
  el("readerPageInfo").textContent = `${t.chap} ${item.chapter}`;
  el("readerPrevBtn").disabled = true;
  el("readerNextBtn").disabled = true;
  el("readerImages").replaceChildren();

  const rStatus = el("readerStatus");
  rStatus.className = "reader-status";
  rStatus.textContent = lang === "ar" ? "جاري تحميل صور الفصل..." : "Loading chapter images...";

  try {
    const apiUrl = `${proxyBase}/?mode=chapter&url=${encodeURIComponent(chapterUrl)}`;
    const resp = await fetch(apiUrl, { signal: AbortSignal.timeout(15000) });
    const data = await resp.json().catch(() => null);
    if (!data) {
      throw new Error("استجابة غير صالحة من الـ Worker — تأكد من لصق كود cloudflare-worker.js والضغط على Deploy.");
    }
    if (!resp.ok || !data?.ok) {
      throw new Error(data?.error === "CLOUDFLARE_CHALLENGE" ? "الموقع محمي بـ Cloudflare — استخدم زر ↗" : data?.error || `HTTP ${resp.status}`);
    }
    readerPrevUrl = data.prevUrl || "";
    readerNextUrl = data.nextUrl || "";
    el("readerPrevBtn").disabled = !readerPrevUrl;
    el("readerNextBtn").disabled = !readerNextUrl;

    const imgs = Array.isArray(data.images) ? data.images : [];
    if (imgs.length === 0) {
      throw new Error(lang === "ar" ? "لم يتم العثور على صور في هذه الصفحة — جرّب ↗" : "No images found — try ↗");
    }

    readerImagesList = imgs;
    if (readerCurPage > imgs.length) readerCurPage = 1;
    rStatus.classList.add("hidden");
    renderReaderImages();
    el("readerScrollArea").scrollTop = 0;
  } catch (err) {
    rStatus.className = "reader-status error";
    rStatus.textContent = err?.message || "Failed to load chapter";
  }
}

function renderAll() {
  const t = I18N[lang] || I18N.ar;
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
  el("appTitle").textContent = t.appTitle;
  el("syncNowBtn").textContent = t.syncBtn;
  el("langBtn").textContent = lang === "ar" ? "EN" : "AR";
  el("pairTitle").textContent = t.pairTitle;
  el("scanQrBtn").textContent = t.scanQr;
  el("pasteLinkBtn").textContent = t.pasteLink;
  el("savePairBtn").textContent = t.savePair;
  el("disconnectBtn").textContent = t.disconnect;
  el("exportJsonBtn").textContent = t.exportJson;
  el("importJsonBtn").textContent = t.importJson;

  el("syncMeta").textContent = syncCfg.enabled
    ? `${t.connected}${syncCfg.lastSyncAt ? new Date(syncCfg.lastSyncAt).toLocaleTimeString() : "-"}`
    : t.disconnected;

  const q = el("searchInput").value.trim().toLowerCase();
  const filtered = library.filter((item) => {
    if (item.deleted) return false;
    if (activeFilter !== "all" && item.status !== activeFilter) return false;
    if (q && !(item.title || "").toLowerCase().includes(q)) return false;
    return true;
  });

  const grid = el("libraryGrid");
  if (filtered.length === 0) {
    const em = document.createElement("div");
    em.className = "empty-msg";
    em.textContent = t.empty;
    grid.replaceChildren(em);
    return;
  }

  grid.replaceChildren(
    ...filtered.map((item) => {
      const card = document.createElement("article");
      card.className = "series-card";

      if (item.cover && (item.cover.startsWith("http://") || item.cover.startsWith("https://"))) {
        const cov = document.createElement("img");
        cov.className = "series-cover";
        cov.loading = "lazy";
        cov.decoding = "async";
        cov.alt = "";
        const proxyBase = (syncCfg.readerProxyUrl || "").trim().replace(/\/+$/, "");
        cov.src = proxyBase
          ? `${proxyBase}/?mode=img&url=${encodeURIComponent(item.cover)}&ref=${encodeURIComponent(item.seriesUrl || item.lastUrl || item.cover)}`
          : item.cover;
        cov.addEventListener("error", () => {
          cov.classList.add("hidden");
        });
        card.appendChild(cov);
      }

      const title = document.createElement("div");
      title.className = "series-title";
      title.textContent = item.title;

      const meta = document.createElement("div");
      meta.className = "series-meta";
      meta.textContent = `${t.chap} ${item.chapter} • ${t.page} ${item.page || 0}`;

      const headRow = document.createElement("div");
      headRow.className = "series-head-row";
      const statusSel = document.createElement("select");
      statusSel.className = "series-status-sel";
      for (const [val, lbl] of [
        ["reading", lang === "ar" ? "أقرأ" : "Reading"],
        ["completed", lang === "ar" ? "مكتمل" : "Completed"],
        ["plan", lang === "ar" ? "مخطط" : "Plan"]
      ]) {
        const op = document.createElement("option");
        op.value = val;
        op.textContent = lbl;
        if ((item.status || "reading") === val) op.selected = true;
        statusSel.appendChild(op);
      }
      statusSel.addEventListener("change", () => {
        item.status = statusSel.value;
        item.updatedAt = Date.now();
        saveLocalLibrary();
        renderAll();
        runCloudSync(false);
      });
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "mini-btn del";
      delBtn.textContent = "×";
      delBtn.addEventListener("click", () => {
        item.deleted = true;
        item.updatedAt = Date.now();
        saveLocalLibrary();
        renderAll();
        runCloudSync(false);
      });
      headRow.append(statusSel, delBtn);

      const acts = document.createElement("div");
      acts.className = "series-actions";

      const plusBtn = document.createElement("button");
      plusBtn.type = "button";
      plusBtn.className = "mini-btn accent";
      plusBtn.textContent = t.nextChap;
      plusBtn.addEventListener("click", () => {
        item.chapter = Number(item.chapter || 0) + 1;
        item.maxChapter = Math.max(Number(item.maxChapter || 0), item.chapter);
        item.page = 0;
        item.updatedAt = Date.now();
        saveLocalLibrary();
        renderAll();
        runCloudSync(false);
      });

      const pageBtn = document.createElement("button");
      pageBtn.type = "button";
      pageBtn.className = "mini-btn";
      pageBtn.textContent = `+1 ${t.page}`;
      pageBtn.addEventListener("click", () => {
        item.page = Number(item.page || 0) + 1;
        item.updatedAt = Date.now();
        saveLocalLibrary();
        renderAll();
        runCloudSync(false);
      });

      acts.append(plusBtn, pageBtn);

      if (item.lastUrl && (item.lastUrl.startsWith("http://") || item.lastUrl.startsWith("https://"))) {
        const readBtn = document.createElement("button");
        readBtn.type = "button";
        readBtn.className = "mini-btn accent";
        readBtn.textContent = t.readInApp;
        readBtn.addEventListener("click", () => openInAppReader(item, item.lastUrl));
        acts.appendChild(readBtn);

        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "mini-btn";
        openBtn.textContent = t.open;
        openBtn.addEventListener("click", () => {
          window.open(item.lastUrl, "_blank", "noopener,noreferrer");
        });
        acts.appendChild(openBtn);
      }

      card.append(title, meta, headRow, acts);
      return card;
    })
  );
}

async function init() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  loadLocal();
  const updateModeUi = () => {
    const isApi = el("modeSelect").value === "api";
    el("endpointInput").classList.toggle("hidden", !isApi);
    el("accountRow").classList.toggle("hidden", !isApi);
  };
  el("modeSelect").value = syncCfg.mode === "api" ? "api" : "gist";
  updateModeUi();
  el("modeSelect").addEventListener("change", updateModeUi);
  el("endpointInput").value = syncCfg.endpointUrl || "";
  el("accountInput").value = syncCfg.accountId || "";
  el("tokenInput").value = syncCfg.syncToken || "";
  el("readerProxyInput").value = syncCfg.readerProxyUrl || "";
  el("autoNextCheck").checked = readerAutoNext;

  if (location.hash.includes("#link=")) {
    try {
      await applyPairingLink(location.hash);
      history.replaceState(null, "", location.pathname + location.search);
    } catch {
      setStatus("Invalid QR pairing link", true);
    }
  } else if (syncCfg.enabled) {
    runCloudSync(false);
  }

  renderAll();

  el("langBtn").addEventListener("click", () => {
    lang = lang === "ar" ? "en" : "ar";
    localStorage.setItem(LANG_KEY, lang);
    renderAll();
  });

  el("accountToggleBtn").addEventListener("click", () => {
    el("accountCard").classList.toggle("hidden");
  });

  el("syncNowBtn").addEventListener("click", () => runCloudSync(true));
  el("scanQrBtn").addEventListener("click", startQrScanner);
  el("stopScanBtn").addEventListener("click", stopQrScanner);

  el("pasteLinkBtn").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      await applyPairingLink(text);
    } catch {
      setStatus("انسخ رابط الربط أولاً ثم أعد المحاولة.", true);
    }
  });

  el("genCredsBtn").addEventListener("click", () => {
    const rnd = new Uint8Array(12);
    crypto.getRandomValues(rnd);
    const hex = Array.from(rnd, (b) => b.toString(16).padStart(2, "0")).join("");
    el("accountInput").value = `mmr_${hex.slice(0, 10)}`;
    el("tokenInput").value = `tok_${hex.slice(10)}`;
  });

  el("savePairBtn").addEventListener("click", async () => {
    const mode = el("modeSelect").value === "api" ? "api" : "gist";
    syncCfg = {
      enabled: true,
      mode,
      endpointUrl: el("endpointInput").value.trim(),
      accountId: el("accountInput").value.trim(),
      syncToken: el("tokenInput").value.trim(),
      gistId: syncCfg.gistId || "",
      readerProxyUrl: el("readerProxyInput").value.trim(),
      lastSyncAt: syncCfg.lastSyncAt || 0
    };
    saveLocalSync();
    await runCloudSync(true);
  });

  el("readerProxyInput").addEventListener("change", () => {
    syncCfg.readerProxyUrl = el("readerProxyInput").value.trim();
    saveLocalSync();
  });

  el("readerCloseBtn").addEventListener("click", () => {
    if (autoNextTimer) {
      clearTimeout(autoNextTimer);
      autoNextTimer = null;
    }
    if (readerScrollSaveTimer) {
      clearTimeout(readerScrollSaveTimer);
      readerScrollSaveTimer = null;
    }
    autoNextTriggered = false;
    el("readerOverlay").classList.add("hidden");
    el("readerImages").replaceChildren();
    activeReaderItem = null;
    runCloudSync(false);
  });

  el("readerOptsBtn").addEventListener("click", () => {
    el("readerOptsBox").classList.toggle("hidden");
  });
  el("modeStripBtn").addEventListener("click", () => {
    readerMode = "strip";
    renderReaderImages();
  });
  el("modePagedBtn").addEventListener("click", () => {
    readerMode = "paged";
    renderReaderImages();
  });
  el("readerWidthSlider").addEventListener("input", () => {
    readerWidthPct = Number(el("readerWidthSlider").value) || 100;
    el("readerWidthVal").textContent = `${readerWidthPct}%`;
    el("readerImages").style.maxWidth = `${Math.round((760 * readerWidthPct) / 100)}px`;
  });
  el("readerBrightSlider").addEventListener("input", () => {
    readerBrightPct = Number(el("readerBrightSlider").value) || 100;
    el("readerBrightVal").textContent = `${readerBrightPct}%`;
    el("readerImages").style.filter = `brightness(${readerBrightPct}%)`;
  });
  el("pagePrevBtn").addEventListener("click", () => {
    if (readerCurPage > 1) {
      readerCurPage--;
      renderReaderImages();
      el("readerScrollArea").scrollTop = 0;
    }
  });
  el("pageNextBtn").addEventListener("click", () => {
    if (readerCurPage < readerImagesList.length) {
      readerCurPage++;
      renderReaderImages();
      el("readerScrollArea").scrollTop = 0;
    } else if (readerAutoNext && readerNextUrl) {
      advanceToNextChapter();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && syncCfg.enabled) {
      runCloudSync(false);
    }
  });

  el("readerExternalBtn").addEventListener("click", () => {
    if (activeReaderItem?.lastUrl) {
      window.open(activeReaderItem.lastUrl, "_blank", "noopener,noreferrer");
    }
  });

  el("readerPrevBtn").addEventListener("click", () => {
    if (activeReaderItem && readerPrevUrl) {
      activeReaderItem.chapter = Math.max(1, Number(activeReaderItem.chapter || 1) - 1);
      activeReaderItem.lastUrl = readerPrevUrl;
      activeReaderItem.page = 0;
      activeReaderItem.updatedAt = Date.now();
      saveLocalLibrary();
      renderAll();
      openInAppReader(activeReaderItem, readerPrevUrl);
      runCloudSync(false);
    }
  });

  el("autoNextCheck").addEventListener("change", () => {
    readerAutoNext = el("autoNextCheck").checked;
    localStorage.setItem("mmr_pwa_autonext_v1", readerAutoNext ? "1" : "0");
  });

  function advanceToNextChapter() {
    if (!activeReaderItem || !readerNextUrl) return;
    activeReaderItem.chapter = Number(activeReaderItem.chapter || 0) + 1;
    activeReaderItem.maxChapter = Math.max(Number(activeReaderItem.maxChapter || 0), activeReaderItem.chapter);
    activeReaderItem.lastUrl = readerNextUrl;
    activeReaderItem.page = 0;
    activeReaderItem.updatedAt = Date.now();
    saveLocalLibrary();
    renderAll();
    openInAppReader(activeReaderItem, readerNextUrl);
    runCloudSync(false);
  }

  el("readerNextBtn").addEventListener("click", advanceToNextChapter);

  el("readerImages").addEventListener("click", () => {
    el("readerTopBar").classList.toggle("hidden");
    el("readerBottomBar").classList.toggle("hidden");
  });

  el("readerScrollArea").addEventListener(
    "scroll",
    () => {
      if (!activeReaderItem || readerMode !== "strip") return;
      const area = el("readerScrollArea");
      const maxScroll = Math.max(1, area.scrollHeight - area.clientHeight);
      const ratio = Math.min(1, Math.max(0, area.scrollTop / maxScroll));
      const imgs = el("readerImages").querySelectorAll("img");
      let curPage = 1;
      const mid = area.scrollTop + area.clientHeight * 0.4;
      for (let i = 0; i < imgs.length; i++) {
        if (imgs[i].offsetTop <= mid) curPage = i + 1;
      }
      const pct = imgs.length > 0 ? Math.round((curPage / imgs.length) * 100) : 0;
      el("readerProgressBar").style.width = `${pct}%`;
      el("readerPageInfo").textContent = `${I18N[lang].chap} ${activeReaderItem.chapter} • ${curPage}/${imgs.length || 1}`;
      if (
        readerMode === "strip" &&
        readerAutoNext &&
        readerNextUrl &&
        !autoNextTriggered &&
        imgs.length > 0 &&
        area.scrollHeight > area.clientHeight + 40 &&
        area.scrollTop + area.clientHeight >= area.scrollHeight - 40
      ) {
        autoNextTriggered = true;
        const rStatus = el("readerStatus");
        rStatus.className = "reader-status";
        rStatus.textContent = lang === "ar" ? "جاري الانتقال تلقائياً للفصل التالي..." : "Auto-advancing to next chapter...";
        autoNextTimer = setTimeout(() => {
          autoNextTimer = null;
          advanceToNextChapter();
        }, 700);
      }
      if (readerScrollSaveTimer) clearTimeout(readerScrollSaveTimer);
      readerScrollSaveTimer = setTimeout(() => {
        if (!activeReaderItem) return;
        activeReaderItem.page = curPage;
        activeReaderItem.scrollRatio = ratio;
        activeReaderItem.updatedAt = Date.now();
        saveLocalLibrary();
        renderAll();
        if (Date.now() - lastScrollCloudPushAt > 20000) {
          lastScrollCloudPushAt = Date.now();
          runCloudSync(false);
        }
      }, 1400);
    },
    { passive: true }
  );

  el("disconnectBtn").addEventListener("click", () => {
    syncCfg = {
      enabled: false,
      endpointUrl: "",
      accountId: "",
      syncToken: "",
      readerProxyUrl: syncCfg.readerProxyUrl || "",
      lastSyncAt: 0
    };
    saveLocalSync();
    renderAll();
  });

  el("exportJsonBtn").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(library, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `manga_mobile_backup_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  });

  el("importJsonBtn").addEventListener("click", () => el("importJsonFile").click());
  el("importJsonFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (Array.isArray(parsed)) {
        library = mergeLww(library, parsed);
        saveLocalLibrary();
        renderAll();
        await runCloudSync(false);
      }
    } catch {
      setStatus("Invalid JSON file", true);
    } finally {
      e.target.value = "";
    }
  });

  el("searchInput").addEventListener("input", renderAll);
  document.querySelectorAll(".filter-btn").forEach((b) => {
    b.addEventListener("click", () => {
      activeFilter = b.dataset.filter || "all";
      document.querySelectorAll(".filter-btn").forEach((x) => x.classList.toggle("active", x === b));
      renderAll();
    });
  });

  el("addManualBtn").addEventListener("click", () => el("addDrawer").classList.toggle("hidden"));
  el("addSaveBtn").addEventListener("click", () => {
    const title = el("addTitleInput").value.trim();
    if (!title) return;
    const item = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title,
      chapter: Number(el("addChapInput").value) || 1,
      maxChapter: Number(el("addChapInput").value) || 1,
      page: Number(el("addPageInput").value) || 0,
      scrollRatio: 0,
      status: "reading",
      lastUrl: el("addUrlInput").value.trim(),
      seriesUrl: "",
      domain: "",
      updatedAt: Date.now()
    };
    item.seriesKey = computeSeriesKey(item);
    library = mergeLww(library, [item]);
    saveLocalLibrary();
    el("addTitleInput").value = "";
    el("addUrlInput").value = "";
    el("addDrawer").classList.add("hidden");
    renderAll();
    runCloudSync(false);
  });
}

document.addEventListener("DOMContentLoaded", () => {
  init().catch(() => {});
});
