/**
 * SynapNote v3 Mobile PWA Application
 * - 4-Theme Design System synced with SynapNote v3
 * - Offline-first IndexedDB storage (preserves existing v1 store keys)
 * - GAS Bridge API communication (POST text/plain to bypass CORS preflight)
 * - Hierarchical tag filtering, Bio DB metadata card (Primer seq copy / Part / Plasmid)
 * - Smarter Gemini AI Search (gemini-flash-latest, filter-aware & non-Primer prioritized)
 * - Experiment Templates (Induction OD600 multi-sample matrix & DH5a/BL21/Gel Photo)
 */
(function () {
  const DB = window.SynapMobileDB;
  const DRAFT_KEY = "synapnote-mobile-compose-draft";

  function normalizeRefKey(raw) {
    return String(raw || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "")
      .replace(/\.0+(\d+)$/, ".$1");
  }

  function decodeBase64UrlUtf8(encoded) {
    const b64 = String(encoded || "").replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(encoded || "").length / 4) * 4, "=");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function parseSetupHash(raw) {
    const m = String(raw || "").match(/#setup=([A-Za-z0-9\-_]+)/);
    if (!m) return null;
    try {
      const p = JSON.parse(decodeBase64UrlUtf8(m[1]));
      const gasUrl = typeof p.g === "string" ? p.g.trim() : "";
      const token = typeof p.t === "string" ? p.t.trim() : "";
      if (!gasUrl || !token) return null;
      return {
        gasUrl,
        token,
        theme: typeof p.th === "string" ? p.th : "",
        geminiApiKey: typeof p.k === "string" ? p.k : "",
      };
    } catch (_e) {
      return null;
    }
  }

  function saveComposeDraft() {
    try {
      const title = $("composeTitle") ? $("composeTitle").value : "";
      const body = $("composeBody") ? $("composeBody").value : "";
      if (!title && !body) localStorage.removeItem(DRAFT_KEY);
      else localStorage.setItem(DRAFT_KEY, JSON.stringify({ title, body }));
    } catch (_e) {}
  }

  function restoreComposeDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (d.title && !$("composeTitle").value) $("composeTitle").value = d.title;
      if (d.body && !$("composeBody").value) $("composeBody").value = d.body;
    } catch (_e) {}
  }

  function clearComposeDraft() {
    try { localStorage.removeItem(DRAFT_KEY); } catch (_e) {}
  }

  function findPrimerByRef(refNo) {
    const key = normalizeRefKey(refNo);
    if (!key) return null;
    return (state.cache.notes || []).find(
      (n) => n.bioMeta && n.bioMeta.role === "primer" && normalizeRefKey(n.bioMeta.refNo) === key
    ) || null;
  }

  async function applySetupPayload(parsed) {
    state.config = {
      ...state.config,
      gasUrl: parsed.gasUrl,
      token: parsed.token,
      ...(parsed.theme && THEME_META_COLOR[parsed.theme] ? { theme: parsed.theme } : {}),
      ...(parsed.geminiApiKey ? { geminiApiKey: parsed.geminiApiKey } : {}),
    };
    await DB.kvSet("config", state.config);
    applyTheme(state.config.theme);
    showToast("接続設定を取り込みました。同期中...");
    await syncFromDrive(false);
  }

  async function runTubeCameraSearch(file) {
    if (!file) return;
    if (!state.config.geminiApiKey) {
      showToast("設定画面で Gemini API キーを登録するとカメラ検索が使えます", 3200);
      return;
    }
    if (!navigator.onLine) {
      showToast("カメラ検索にはインターネット接続が必要です");
      return;
    }
    const btn = $("cameraSearchBtn");
    btn.classList.add("busy");
    showToast("チューブ写真を解析中...", 4000);
    try {
      const att = await compressImageFile(file, 1200, 0.8);
      const raw = await callGemini([
        { text: 'この写真（プライマーチューブのラベルまたは納品書）から Ref No.（受付番号/注文番号）とプライマー名を読み取り、JSON のみで返してください。形式: {"refNo":"","primerName":"","query":""}（読めた最も確実な検索語を query に入れること）' },
        { inlineData: { mimeType: att.mimeType || "image/jpeg", data: att.base64 } },
      ]);
      const m = raw.match(/\{[\s\S]*\}/);
      let refNo = "", primerName = "", query = "";
      if (m) {
        try {
          const obj = JSON.parse(m[0]);
          refNo = String(obj.refNo || "").trim();
          primerName = String(obj.primerName || "").trim();
          query = String(obj.query || refNo || primerName || "").trim();
        } catch (_e) { query = raw.slice(0, 40).trim(); }
      } else {
        query = raw.slice(0, 40).trim();
      }
      if (!query) { showToast("文字を読み取れませんでした"); return; }
      const primerDb = (state.cache.databases || []).find((d) => d.specialRole === "primer");
      if (primerDb) state.browse.dbFilter = primerDb.id;
      state.browse.parentTagFilter = "ALL";
      state.browse.tagFilter = "ALL";
      state.browse.aiMode = false;
      state.browse.aiMatchedIds = null;
      state.browse.query = refNo || primerName || query;
      $("searchInput").value = state.browse.query;
      renderBrowseTab();

      const exactRef = refNo ? findPrimerByRef(refNo) : null;
      const matches = getFilteredBrowseNotes(false);
      if (exactRef) {
        openNoteDetail(exactRef.id);
        showToast(`一致: ${exactRef.title}`);
      } else if (matches.length === 1) {
        openNoteDetail(matches[0].id);
        showToast(`一致: ${matches[0].title}`);
      } else {
        showToast(`検索語「${state.browse.query}」で ${matches.length} 件ヒット`);
      }
    } catch (err) {
      showToast("カメラ検索失敗: " + err.message, 3500);
    } finally {
      btn.classList.remove("busy");
    }
  }

  const THEME_META_COLOR = {
    default: "#f8f7fa",
    calm_white: "#f8f7f4",
    vintage_paper: "#f3ede2",
    dark: "#1a1d21",
  };

  const LUCIDE_PATHS = {
    "file-text": '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/>',
    "flask-conical": '<path d="M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2"/><path d="M8.5 2h7"/><path d="M7 16h10"/>',
    dna: '<path d="m10 16 1.5 1.5"/><path d="m14 8-1.5-1.5"/><path d="M15 2c-1.798 1.998-2.518 3.995-2.807 5.993"/><path d="m16.5 10.5 1 1"/><path d="m17 6-2.891-2.891"/><path d="M2 15c6.667-6 13.333 0 20-6"/><path d="m20 9 .891.891"/><path d="M3.109 14.109 4 15"/><path d="m6.5 12.5 1 1"/><path d="m7 18 2.891 2.891"/><path d="M9 22c1.798-1.998 2.518-3.995 2.807-5.993"/>',
    "circle-dot": '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="2"/>',
    puzzle: '<path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
    "book-open": '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    microscope: '<path d="M6 18h8"/><path d="M3 22h18"/><path d="M14 22a7 7 0 1 0 0-14h-1"/><path d="M9 14h2"/><path d="M9 12a2 2 0 0 1-2-2V6h6v4a2 2 0 0 1-2 2Z"/><path d="M12 6V3a1 1 0 0 0-1-1H9a1 1 0 0 0-1 1v3"/>',
    beaker: '<path d="M4.5 3h15"/><path d="M6 3v16a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V3"/><path d="M6 14h12"/>',
    "test-tube-2": '<path d="M21 7 6.82 21.18a2.83 2.83 0 0 1-3.99-.01a2.83 2.83 0 0 1 0-4L17 3"/><path d="m16 2 6 6"/><path d="M12 16H4"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
    atom: '<circle cx="12" cy="12" r="1"/><path d="M20.2 20.2c2.04-2.03.02-7.36-4.5-11.9-4.54-4.52-9.87-6.54-11.9-4.5-2.04 2.03-.02 7.36 4.5 11.9 4.54 4.52 9.87 6.54 11.9 4.5Z"/><path d="M15.7 15.7c4.52-4.54 6.54-9.87 4.5-11.9-2.03-2.04-7.36-.02-11.9 4.5-4.52 4.54-6.54 9.87-4.5 11.9 2.03 2.04 7.36.02 11.9-4.5Z"/>',
    inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  };

  const EXP_PHOTO_TYPES = [
    "exp_pcr",
    "exp_trans_dh5a",
    "exp_cpcr",
    "exp_trans_bl21",
    "exp_wb",
    "exp_cbb",
    "exp_sds_page",
  ];

  const state = {
    config: {
      gasUrl: "",
      token: "",
      geminiApiKey: "",
      defaultDbId: "",
      defaultTags: [],
      promptWhenUnset: false,
      theme: "default",
    },
    cache: {
      databases: [],
      masterTags: [],
      notes: [],
      inboxItems: [],
      syncedAt: "",
    },
    outbox: [],
    compose: {
      dbId: "",
      tags: [],
      tagQuery: "",
      userTouchedMeta: false,
      attachments: [],
    },
    browse: {
      dbFilter: "ALL",
      parentTagFilter: "ALL",
      tagFilter: "ALL",
      tagQuery: "",
      query: "",
      aiMode: false,
      aiMatchedIds: null,
    },
    confirmTagQuery: "",
    editInbox: null,
    activeNote: null,
    commentAttachments: [],
    expPhotoAttachment: null,
    sketchTarget: "compose",
    activeVoiceTarget: null,
    speechRecognition: null,
    syncing: false,
  };

  function $(id) { return document.getElementById(id); }

  let toastTimer = null;
  function showToast(msg, ms = 2400) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), ms);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderIconSvg(iconKey, size = 14) {
    const key = String(iconKey || "file-text").trim();
    const path = LUCIDE_PATHS[key];
    if (path) {
      return `<svg class="sn-ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
    }
    if (/^[a-z0-9-]+$/.test(key)) {
      return `<svg class="sn-ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${LUCIDE_PATHS["file-text"]}</svg>`;
    }
    return `<span>${escapeHtml(key)}</span>`;
  }

  function applyTheme(themeId) {
    const t = THEME_META_COLOR[themeId] ? themeId : "default";
    document.documentElement.dataset.theme = t;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", THEME_META_COLOR[t]);
    document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.themePick === t);
    });
  }

  function formatShortDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 10);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function getDb(dbId) {
    return state.cache.databases.find((d) => d.id === dbId) || null;
  }

  function getDbName(dbId) {
    const found = getDb(dbId);
    return found ? found.name : dbId || "メインDB";
  }

  function allAvailableTags() {
    const set = new Set();
    for (const t of state.cache.masterTags || []) {
      const name = typeof t === "string" ? t : t && t.name;
      if (name) set.add(name);
    }
    for (const n of state.cache.notes || []) {
      for (const t of n.tags || []) set.add(t);
    }
    for (const t of state.config.defaultTags || []) set.add(t);
    for (const t of state.compose.tags || []) set.add(t);
    return Array.from(set);
  }

  function getTagParents(tags) {
    const parents = new Set();
    for (const t of tags) {
      const dot = String(t).indexOf(".");
      if (dot > 0) parents.add(t.slice(0, dot));
    }
    return Array.from(parents).sort();
  }

  function matchesParentTag(noteTags, parentPrefix) {
    if (!parentPrefix || parentPrefix === "ALL") return true;
    const prefix = parentPrefix + ".";
    return (noteTags || []).some((t) => t === parentPrefix || String(t).startsWith(prefix));
  }

  function filterTagsWithSelected(allTags, selectedTags, query) {
    const q = String(query || "").trim().toLowerCase().replace(/^#/, "");
    const selectedSet = new Set(selectedTags || []);
    const merged = Array.from(new Set([...(selectedTags || []), ...allTags]));
    if (!q) return merged;
    return [
      ...merged.filter((t) => selectedSet.has(t)),
      ...merged.filter((t) => !selectedSet.has(t) && t.toLowerCase().includes(q)),
    ];
  }

  function copyText(text, okMsg = "コピーしました") {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(okMsg),
        () => showToast("コピーに失敗しました")
      );
      return;
    }
    showToast("クリップボード非対応です");
  }

  // =========================================================================
  // GAS API Client
  // =========================================================================
  async function callGas(action, payload = {}) {
    const gasUrl = (state.config.gasUrl || "").trim();
    const token = (state.config.token || "").trim();
    if (!gasUrl || !token) throw new Error("設定画面で GAS URL と秘密トークンを設定してください。");
    const res = await fetch(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ token, action, payload }),
      redirect: "follow",
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch (_e) {
      throw new Error("GAS からの応答を解析できませんでした（デプロイ設定を確認してください）。");
    }
    if (!json.ok) throw new Error(json.error || "GAS 通信エラー");
    return json;
  }

  // =========================================================================
  // Image Compression & Gemini API
  // =========================================================================
  function compressImageFile(file, maxDim = 1600, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("画像の読み込みに失敗しました"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("画像デコードに失敗しました"));
        img.onload = () => {
          let w = img.width, h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) { h = Math.round((h * maxDim) / w); w = maxDim; }
            else { w = Math.round((w * maxDim) / h); h = maxDim; }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w; canvas.height = h;
          canvas.getContext("2d").drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL("image/jpeg", quality);
          resolve({
            id: "att-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
            mimeType: "image/jpeg",
            dataUrl,
            base64: dataUrl.split(",")[1],
            caption: "",
            source: "photo",
          });
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function callGemini(parts) {
    const apiKey = (state.config.geminiApiKey || "").trim();
    if (!apiKey) throw new Error("設定画面で Gemini API キーを登録してください。");
    const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=" + encodeURIComponent(apiKey);
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts }] }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || "Gemini API エラー (" + res.status + ")");
    return data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("\n").trim() || "";
  }

  async function runPhotoOcr(att, targetTextareaId) {
    if (!state.config.geminiApiKey) { showToast("設定で Gemini API キーを登録すると OCR が使えます"); return; }
    showToast("画像から文字を読み取り中...", 4000);
    try {
      const text = await callGemini([
        { text: "この画像に写っている文字・数値・試薬名・手書きメモを正確に読み取り、簡潔な日本語テキストで出力してください。余計な前置きは不要です。" },
        { inlineData: { mimeType: att.mimeType || "image/jpeg", data: att.base64 } },
      ]);
      if (!text) { showToast("文字を検出できませんでした"); return; }
      const ta = $(targetTextareaId);
      if (ta) ta.value = ta.value ? `${ta.value}\n\n【OCR読み取り】\n${text}` : text;
      if (!att.caption) att.caption = text.split("\n")[0].slice(0, 60);
      renderComposeAttachments();
      renderCommentAttachments();
      showToast("OCRテキストを本文へ挿入しました");
    } catch (err) {
      showToast("OCR失敗: " + err.message, 3500);
    }
  }

  // =========================================================================
  // Network & Sync Engine
  // =========================================================================
  function updateNetworkBadge() {
    const badge = $("netBadge");
    badge.textContent = navigator.onLine ? "オンライン" : "オフライン";
    badge.className = "pill-badge " + (navigator.onLine ? "online" : "offline");
    const qBtn = $("queueBadgeBtn");
    if (state.outbox.length > 0) {
      qBtn.style.display = "inline-flex";
      $("queueCount").textContent = String(state.outbox.length);
    } else {
      qBtn.style.display = "none";
    }
  }

  async function flushOutbox(silent = false) {
    if (!navigator.onLine) { if (!silent) showToast("オフラインのため端末内に保存中です"); return; }
    if (!state.config.gasUrl || !state.config.token) { if (!silent) showToast("設定から GAS 接続情報を入力してください"); return; }
    if (state.outbox.length === 0) { if (!silent) showToast("未送信のメモはありません"); return; }
    let sentCount = 0;
    for (const item of [...state.outbox].reverse()) {
      try {
        const res = await callGas("submit_item", item);
        await DB.outboxDelete(item.id);
        state.outbox = state.outbox.filter((x) => x.id !== item.id);
        if (res.item) state.cache.inboxItems = [res.item, ...(state.cache.inboxItems || []).filter((x) => x.id !== res.item.id)];
        sentCount += 1;
      } catch (err) {
        if (!silent) showToast("送信失敗（端末に保護済）: " + err.message, 3200);
        break;
      }
    }
    await DB.kvSet("cache", state.cache);
    updateNetworkBadge();
    renderQueueAndInbox();
    if (sentCount > 0 && !silent) showToast(`${sentCount}件を Drive (mobile-inbox) へ送信しました`);
  }

  async function syncFromDrive(silent = false) {
    if (state.syncing) return;
    if (!navigator.onLine) { if (!silent) showToast("オフラインです（キャッシュを表示中）"); return; }
    if (!state.config.gasUrl || !state.config.token) { if (!silent) openSettings(); return; }
    state.syncing = true;
    $("syncBtn").classList.add("spin");
    try {
      if (state.outbox.length > 0) await flushOutbox(true);
      const data = await callGas("sync_read");
      state.cache = {
        databases: Array.isArray(data.databases) ? data.databases : [],
        masterTags: Array.isArray(data.masterTags) ? data.masterTags : [],
        notes: Array.isArray(data.notes) ? data.notes : [],
        inboxItems: Array.isArray(data.inboxItems) ? data.inboxItems : [],
        syncedAt: data.syncedAt || new Date().toISOString(),
      };
      await DB.kvSet("cache", state.cache);
      if (!state.compose.dbId && state.cache.databases.length > 0) {
        state.compose.dbId = state.config.defaultDbId || state.cache.databases[0].id;
      }
      renderAll();
      if (!silent) showToast(`同期完了（公開ノート ${state.cache.notes.length}件）`);
    } catch (err) {
      if (!silent) showToast("同期エラー: " + err.message, 3500);
    } finally {
      state.syncing = false;
      $("syncBtn").classList.remove("spin");
    }
  }

  async function enqueueAndTrySend(item) {
    await DB.outboxPut(item);
    state.outbox = [item, ...state.outbox.filter((x) => x.id !== item.id)];
    updateNetworkBadge();
    renderQueueAndInbox();
    if (navigator.onLine && state.config.gasUrl && state.config.token) {
      showToast("送信中...", 1500);
      await flushOutbox(false);
    } else {
      showToast("オフライン保存しました（復帰後に自動送信）", 2800);
    }
  }

  // =========================================================================
  // Voice Input
  // =========================================================================
  function toggleVoiceInput(textareaId, buttonId) {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) { showToast("このブラウザは音声認識非対応です", 3000); return; }
    if (state.speechRecognition) {
      state.speechRecognition.stop();
      state.speechRecognition = null;
      if (state.activeVoiceTarget) {
        $(state.activeVoiceTarget.buttonId).classList.remove("active");
        $(state.activeVoiceTarget.buttonId).textContent = state.activeVoiceTarget.defaultLabel;
      }
      state.activeVoiceTarget = null;
      return;
    }
    const btn = $(buttonId);
    const defaultLabel = btn.textContent;
    const rec = new SpeechRec();
    rec.lang = "ja-JP"; rec.continuous = true; rec.interimResults = false;
    rec.onstart = () => { btn.classList.add("active"); btn.textContent = "停止"; showToast("音声入力中..."); };
    rec.onresult = (event) => {
      let tr = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) tr += event.results[i][0].transcript;
      }
      if (tr.trim()) {
        const ta = $(textareaId);
        ta.value = ta.value ? `${ta.value}\n${tr.trim()}` : tr.trim();
      }
    };
    rec.onerror = (e) => showToast("音声入力エラー: " + (e.error || "不明"));
    rec.onend = () => {
      btn.classList.remove("active"); btn.textContent = defaultLabel;
      state.speechRecognition = null; state.activeVoiceTarget = null;
    };
    state.speechRecognition = rec;
    state.activeVoiceTarget = { textareaId, buttonId, defaultLabel };
    try { rec.start(); } catch (_e) { state.speechRecognition = null; }
  }

  // =========================================================================
  // Rendering: Compose & Queue
  // =========================================================================
  function renderDbSelect(selectEl, selectedId) {
    const dbs = state.cache.databases.length > 0
      ? state.cache.databases
      : [{ id: "db-main", name: "メインデータベース（未同期）" }];
    selectEl.innerHTML = dbs
      .map((db) => `<option value="${escapeHtml(db.id)}" ${db.id === selectedId ? "selected" : ""}>${escapeHtml(db.name)}</option>`)
      .join("");
  }

  function renderComposeMeta() {
    const defaultDb = state.compose.dbId || state.config.defaultDbId || (state.cache.databases[0] ? state.cache.databases[0].id : "db-main");
    state.compose.dbId = defaultDb;
    renderDbSelect($("composeDbSelect"), defaultDb);
    const chipsWrap = $("composeTagChips");
    const quickAddWrap = $("composeTagQuickAdd");
    const tags = allAvailableTags();
    const visibleTags = filterTagsWithSelected(tags, state.compose.tags, state.compose.tagQuery);
    const qRaw = String(state.compose.tagQuery || "").trim().replace(/^#/, "");
    chipsWrap.innerHTML = tags.length === 0
      ? `<span style="font-size:12px;color:var(--sn-text-muted)">同期するとタグが表示されます</span>`
      : visibleTags.length === 0
        ? `<span style="font-size:12px;color:var(--sn-text-muted)">一致するタグがありません</span>`
        : visibleTags.map((t) => `<button type="button" class="chip ${state.compose.tags.includes(t) ? "selected" : ""}" data-compose-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`).join("");
    if (quickAddWrap) {
      const exactExists = qRaw && tags.some((t) => t.toLowerCase() === qRaw.toLowerCase());
      if (qRaw && !exactExists) {
        quickAddWrap.style.display = "block";
        quickAddWrap.innerHTML = `<button type="button" class="mini-btn" id="quickAddSearchedTagBtn">＋ #${escapeHtml(qRaw)} を追加して選択</button>`;
        $("quickAddSearchedTagBtn").addEventListener("click", () => {
          if (!state.compose.tags.includes(qRaw)) state.compose.tags.push(qRaw);
          state.compose.tagQuery = "";
          $("composeTagSearch").value = "";
          state.compose.userTouchedMeta = true;
          renderComposeMeta();
        });
      } else {
        quickAddWrap.style.display = "none";
        quickAddWrap.innerHTML = "";
      }
    }
  }

  function renderAttachmentList(containerEl, list, targetTextareaId) {
    if (!list || list.length === 0) { containerEl.innerHTML = ""; return; }
    containerEl.innerHTML = list.map((att, idx) => `
      <div class="att-item">
        <img class="att-thumb" src="${att.dataUrl}" alt="添付" />
        <div class="att-meta">
          <input class="input" style="padding:6px 8px;font-size:13px" type="text" placeholder="写真の注釈（任意）" value="${escapeHtml(att.caption)}" data-att-caption-idx="${idx}" />
          <div class="att-actions">
            <button type="button" class="mini-btn" data-att-ocr-idx="${idx}">AI OCR</button>
            <button type="button" class="mini-btn" style="color:var(--sn-danger)" data-att-del-idx="${idx}">削除</button>
          </div>
        </div>
      </div>`).join("");
    containerEl.querySelectorAll("[data-att-caption-idx]").forEach((inp) => {
      inp.addEventListener("input", (e) => { if (list[Number(e.target.dataset.attCaptionIdx)]) list[Number(e.target.dataset.attCaptionIdx)].caption = e.target.value; });
    });
    containerEl.querySelectorAll("[data-att-ocr-idx]").forEach((btn) => {
      btn.addEventListener("click", () => { const a = list[Number(btn.dataset.attOcrIdx)]; if (a) runPhotoOcr(a, targetTextareaId); });
    });
    containerEl.querySelectorAll("[data-att-del-idx]").forEach((btn) => {
      btn.addEventListener("click", () => { list.splice(Number(btn.dataset.attDelIdx), 1); renderAttachmentList(containerEl, list, targetTextareaId); });
    });
  }

  function renderComposeAttachments() { renderAttachmentList($("composeAttList"), state.compose.attachments, "composeBody"); }
  function renderCommentAttachments() { renderAttachmentList($("commentAttList"), state.commentAttachments, "commentBody"); }

  function kindLabel(kind) {
    return { new_note: "新規メモ", note_comment: "ノート追記", exp_induction_od: "過剰発現 OD600", exp_block_image: "実験写真" }[kind] || "メモ";
  }

  function renderQueueAndInbox() {
    const outboxEl = $("outboxList");
    if (state.outbox.length === 0) {
      outboxEl.innerHTML = `<div class="muted-box">未送信メモはありません</div>`;
    } else {
      outboxEl.innerHTML = state.outbox.map((item) => `
        <div class="queue-item">
          <div class="row" style="justify-content:space-between;margin-bottom:4px">
            <span class="badge-kind warn">未送信・${kindLabel(item.kind)}</span>
            <span style="font-size:11px;color:var(--sn-text-muted)">${formatShortDate(item.createdAt)}</span>
          </div>
          <div style="font-weight:700;font-size:13px;margin-bottom:3px">${escapeHtml(item.title || item.targetNoteTitle || "(無題)")}</div>
          <div style="font-size:11.5px;color:var(--sn-text-muted);margin-bottom:6px">${escapeHtml((item.bodyMarkdown || "").slice(0, 80))}${item.attachments?.length ? ` [画像 ${item.attachments.length}枚]` : ""}</div>
          <div class="row" style="justify-content:flex-end;gap:6px">
            <button type="button" class="mini-btn" data-edit-outbox="${escapeHtml(item.id)}">編集</button>
            <button type="button" class="btn-danger-outline" data-del-outbox="${escapeHtml(item.id)}">削除</button>
          </div>
        </div>`).join("");
      outboxEl.querySelectorAll("[data-edit-outbox]").forEach((btn) => {
        btn.addEventListener("click", () => { const f = state.outbox.find((x) => x.id === btn.dataset.editOutbox); if (f) openEditInboxSheet("outbox", f); });
      });
      outboxEl.querySelectorAll("[data-del-outbox]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.dataset.delOutbox;
          const found = state.outbox.find((x) => x.id === id);
          if (!window.confirm(`未送信メモ「${(found && (found.title || found.targetNoteTitle)) || "このメモ"}」を削除しますか？`)) return;
          await DB.outboxDelete(id);
          state.outbox = state.outbox.filter((x) => x.id !== id);
          updateNetworkBadge(); renderQueueAndInbox(); showToast("未送信メモを削除しました");
        });
      });
    }

    const remoteEl = $("remoteInboxSection");
    const remoteItems = state.cache.inboxItems || [];
    if (remoteItems.length === 0) { remoteEl.innerHTML = ""; return; }
    remoteEl.innerHTML = `<div style="font-size:11.5px;font-weight:700;color:var(--sn-text-muted);margin-bottom:6px">Drive 送信済み（PC取込待ち: ${remoteItems.length}件）</div>` +
      remoteItems.map((item) => `
        <div class="queue-item remote">
          <div class="row" style="justify-content:space-between;margin-bottom:4px">
            <span class="badge-kind">${kindLabel(item.kind)}</span>
            <span style="font-size:11px;color:var(--sn-text-muted)">${formatShortDate(item.createdAt)}</span>
          </div>
          <div style="font-weight:700;font-size:13px">${escapeHtml(item.title || item.targetNoteTitle || "(無題)")}</div>
          <div style="font-size:11.5px;color:var(--sn-text-muted);margin:3px 0 6px">${escapeHtml((item.bodyMarkdown || "").slice(0, 80))}${item.attachments?.length ? ` [画像 ${item.attachments.length}枚]` : ""}</div>
          <div class="row" style="justify-content:flex-end;gap:6px">
            <button type="button" class="mini-btn" data-edit-remote="${escapeHtml(item.fileName || item.id)}">編集</button>
            <button type="button" class="mini-btn" style="color:var(--sn-danger)" data-del-remote="${escapeHtml(item.fileName || item.id)}">取り消し</button>
          </div>
        </div>`).join("");
    remoteEl.querySelectorAll("[data-edit-remote]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const f = remoteItems.find((x) => x.fileName === btn.dataset.editRemote || x.id === btn.dataset.editRemote);
        if (f) openEditInboxSheet("remote", f);
      });
    });
    remoteEl.querySelectorAll("[data-del-remote]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!navigator.onLine) { showToast("オフラインのため取り消しできません"); return; }
        const target = btn.dataset.delRemote;
        if (!window.confirm("Drive に送信済みのメモを取り消しますか？")) return;
        try {
          await callGas("delete_inbox_item", { fileName: target, id: target });
          state.cache.inboxItems = remoteItems.filter((x) => x.fileName !== target && x.id !== target);
          await DB.kvSet("cache", state.cache); renderQueueAndInbox(); showToast("送信済みメモを取り消しました");
        } catch (err) { showToast("取り消し失敗: " + err.message); }
      });
    });
  }

  // =========================================================================
  // Save / Edit Memo & Confirm Popup
  // =========================================================================
  async function executeSaveRegularMemo(overrideDbId, overrideTags) {
    const titleInput = $("composeTitle").value.trim();
    const bodyInput = $("composeBody").value.trim();
    const atts = state.compose.attachments;
    if (!titleInput && !bodyInput && atts.length === 0) { showToast("メモ内容または画像を入力してください"); return; }
    const dbId = overrideDbId || state.compose.dbId || "db-main";
    const autoTitle = titleInput || (bodyInput ? bodyInput.split("\n")[0].replace(/^#+\s*/, "").slice(0, 40) : "") || `モバイルメモ (${formatShortDate(new Date().toISOString())})`;
    const item = {
      id: "mob-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
      kind: "new_note",
      createdAt: new Date().toISOString(),
      title: autoTitle,
      bodyMarkdown: bodyInput,
      targetDatabaseId: dbId,
      targetDatabaseName: getDbName(dbId),
      tags: Array.isArray(overrideTags) ? overrideTags : [...state.compose.tags],
      attachments: atts.map((a) => ({ base64: a.base64, mimeType: a.mimeType, caption: a.caption || "", source: a.source || "photo" })),
    };
    $("composeTitle").value = ""; $("composeBody").value = "";
    clearComposeDraft();
    state.compose.attachments = []; state.compose.userTouchedMeta = false;
    renderComposeAttachments();
    await enqueueAndTrySend(item);
  }

  function renderConfirmTags(selList) {
    const sel = selList || state.compose.tags;
    $("confirmTagChips").innerHTML = filterTagsWithSelected(allAvailableTags(), sel, state.confirmTagQuery)
      .map((t) => `<button type="button" class="chip ${sel.includes(t) ? "selected" : ""}" data-confirm-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`).join("");
  }

  function renderEditInboxTags() {
    if (!state.editInbox) return;
    const tags = filterTagsWithSelected(allAvailableTags(), state.editInbox.tags || [], state.editInbox.tagQuery);
    $("editInboxTagChips").innerHTML = tags.length === 0
      ? `<span style="font-size:12px;color:var(--sn-text-muted)">一致するタグがありません</span>`
      : tags.map((t) => `<button type="button" class="chip ${state.editInbox.tags.includes(t) ? "selected" : ""}" data-edit-inbox-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`).join("");
  }

  function openEditInboxSheet(source, item) {
    const defaultDb = item.targetDatabaseId || (state.cache.databases[0] ? state.cache.databases[0].id : "db-main");
    state.editInbox = { source, original: item, dbId: defaultDb, tags: Array.isArray(item.tags) ? [...item.tags] : [], tagQuery: "" };
    renderDbSelect($("editInboxDbSelect"), defaultDb);
    $("editInboxTagSearch").value = "";
    $("editInboxTitle").value = item.title || "";
    $("editInboxBody").value = item.bodyMarkdown || "";
    renderEditInboxTags();
    $("editInboxOverlay").classList.add("open");
  }

  async function saveEditedInboxItem() {
    if (!state.editInbox) return;
    const { source, original } = state.editInbox;
    const title = $("editInboxTitle").value.trim();
    const bodyMarkdown = $("editInboxBody").value.trim();
    const dbId = $("editInboxDbSelect").value || original.targetDatabaseId || "db-main";
    const dbName = getDbName(dbId);
    const tags = [...state.editInbox.tags];
    if (source === "outbox") {
      const updated = { ...original, title: title || (bodyMarkdown ? bodyMarkdown.split("\n")[0].slice(0, 40) : "(無題)"), bodyMarkdown, targetDatabaseId: dbId, targetDatabaseName: dbName, tags };
      await DB.outboxPut(updated);
      state.outbox = state.outbox.map((x) => (x.id === original.id ? updated : x));
      $("editInboxOverlay").classList.remove("open"); state.editInbox = null;
      renderQueueAndInbox(); showToast("未送信メモを更新しました"); return;
    }
    if (!navigator.onLine) { showToast("オフラインのため編集できません"); return; }
    const btn = $("saveEditInboxBtn"); btn.disabled = true;
    try {
      const payload = { fileName: original.fileName, id: original.id, title: title || original.title || "", bodyMarkdown, targetDatabaseId: dbId, targetDatabaseName: dbName, tags };
      const res = await callGas("update_inbox_item", payload);
      const updatedItem = res.item || { ...original, ...payload };
      state.cache.inboxItems = (state.cache.inboxItems || []).map((x) =>
        x.fileName === original.fileName || x.id === original.id ? { ...x, ...updatedItem, fileName: updatedItem.fileName || x.fileName } : x
      );
      await DB.kvSet("cache", state.cache);
      $("editInboxOverlay").classList.remove("open"); state.editInbox = null;
      renderQueueAndInbox(); showToast("送信済みメモを更新しました");
    } catch (err) { showToast("更新失敗: " + err.message, 3200); }
    finally { btn.disabled = false; }
  }

  function handleSaveMemoClick() {
    if (!$("composeTitle").value.trim() && !$("composeBody").value.trim() && state.compose.attachments.length === 0) {
      showToast("メモ内容または画像を入力してください"); return;
    }
    if (state.config.promptWhenUnset && !state.compose.userTouchedMeta) {
      renderDbSelect($("confirmDbSelect"), state.compose.dbId);
      state.confirmTagQuery = ""; $("confirmTagSearch").value = "";
      renderConfirmTags([...state.compose.tags]);
      $("confirmDestOverlay").classList.add("open"); return;
    }
    executeSaveRegularMemo();
  }

  // =========================================================================
  // Browse Tab (Hierarchical Tags, Bio DB metadata, Smart AI Search)
  // =========================================================================
  function getFilteredBrowseNotes(ignoreSearch = false) {
    const q = state.browse.query.trim().toLowerCase();
    return (state.cache.notes || []).filter((n) => {
      if (state.browse.dbFilter !== "ALL" && n.databaseId !== state.browse.dbFilter) return false;
      if (!matchesParentTag(n.tags, state.browse.parentTagFilter)) return false;
      if (state.browse.tagFilter !== "ALL" && !(n.tags || []).includes(state.browse.tagFilter)) return false;
      if (ignoreSearch) return true;
      if (state.browse.aiMode && Array.isArray(state.browse.aiMatchedIds)) return state.browse.aiMatchedIds.includes(n.id);
      if (!q) return true;
      const bm = n.bioMeta || {};
      const hay = `${n.title || ""}\n${(n.tags || []).join(" ")}\n${bm.refNo || ""}\n${bm.sequence || ""}\n${bm.family || ""}\n${n.contentMarkdown || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function renderBioBadges(note) {
    const bm = note.bioMeta;
    if (!bm) return "";
    if (bm.role === "primer") {
      const dnu = bm.status === "deprecated" ? `<span class="tag-mini danger">DNU</span>` : "";
      const ref = bm.refNo ? `<span class="tag-mini accent sn-mono">${escapeHtml(bm.refNo)}</span>` : "";
      const tm = bm.tm ? `<span class="tag-mini sn-mono">Tm ${escapeHtml(bm.tm)}℃</span>` : "";
      return `${dnu}${ref}${tm}`;
    }
    if (bm.role === "part") {
      return `${bm.family ? `<span class="tag-mini accent">${escapeHtml(bm.family)}</span>` : ""}${bm.codonHost ? `<span class="tag-mini">${escapeHtml(bm.codonHost)}</span>` : ""}`;
    }
    if (bm.role === "plasmid") {
      return `<span class="tag-mini accent sn-mono">${escapeHtml(bm.lengthBp)} bp</span>`;
    }
    return "";
  }

  function renderBrowseTab() {
    const dbs = state.cache.databases || [];
    $("browseDbChips").innerHTML =
      `<button type="button" class="chip ${state.browse.dbFilter === "ALL" ? "selected" : ""}" data-browse-db="ALL">すべて</button>` +
      dbs.map((db) => `<button type="button" class="chip ${state.browse.dbFilter === db.id ? "selected" : ""}" data-browse-db="${escapeHtml(db.id)}">${renderIconSvg(db.icon, 13)}<span>${escapeHtml(db.name)}</span></button>`).join("");

    const allTags = allAvailableTags();
    const parents = getTagParents(allTags);
    const parentEl = $("browseParentTagChips");
    parentEl.style.display = parents.length > 0 ? "flex" : "none";
    parentEl.innerHTML = parents.length === 0 ? "" :
      `<button type="button" class="chip parent-chip ${state.browse.parentTagFilter === "ALL" ? "selected" : ""}" data-browse-parent="ALL">全カテゴリ</button>` +
      parents.map((p) => `<button type="button" class="chip parent-chip ${state.browse.parentTagFilter === p ? "selected" : ""}" data-browse-parent="${escapeHtml(p)}">#${escapeHtml(p)}.*</button>`).join("");

    const scopedTags = state.browse.parentTagFilter === "ALL"
      ? allTags
      : allTags.filter((t) => t === state.browse.parentTagFilter || t.startsWith(state.browse.parentTagFilter + "."));
    const selTag = state.browse.tagFilter !== "ALL" ? [state.browse.tagFilter] : [];
    const tagList = filterTagsWithSelected(scopedTags, selTag, state.browse.tagQuery);
    const visibleTags = state.browse.tagQuery.trim() ? tagList : tagList.slice(0, 25);
    $("browseTagChips").innerHTML = scopedTags.length === 0 ? "" :
      `<button type="button" class="chip ${state.browse.tagFilter === "ALL" ? "selected" : ""}" data-browse-tag="ALL">全タグ</button>` +
      visibleTags.map((t) => `<button type="button" class="chip ${state.browse.tagFilter === t ? "selected" : ""}" data-browse-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`).join("");

    const filtered = getFilteredBrowseNotes(false);
    $("browseCountLabel").textContent = `${filtered.length}件の公開ノート`;
    $("lastSyncedLabel").textContent = state.cache.syncedAt ? `同期: ${formatShortDate(state.cache.syncedAt)}` : "未同期";

    const listEl = $("notesCardList");
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="muted-box">${state.cache.notes.length === 0 ? "まだ公開ノートが同期されていません。右上の同期ボタンを押してください。" : "条件に一致するノートが見つかりませんでした。"}</div>`;
      return;
    }

    listEl.innerHTML = filtered.slice(0, 150).map((n) => {
      const excerpt = String(n.contentMarkdown || "").replace(/[#>*`]/g, "").replace(/\s+/g, " ").trim().slice(0, 100);
      const expBadge = n.experimentBlocks?.length ? `<span class="tag-mini accent">実験 ${n.experimentBlocks.length}</span>` : "";
      return `
        <article class="note-card" data-open-note="${escapeHtml(n.id)}">
          <div class="note-card-head">
            <div class="note-card-title">${renderIconSvg(n.icon, 15)}<span>${escapeHtml(n.title)}</span></div>
            ${n.isFavorite ? `<span style="font-size:11px;color:var(--sn-accent)">★</span>` : ""}
          </div>
          ${excerpt ? `<div class="note-card-excerpt">${escapeHtml(excerpt)}</div>` : ""}
          <div class="note-card-foot">
            <div class="row-wrap">
              <span class="tag-mini">${escapeHtml(getDbName(n.databaseId))}</span>
              ${renderBioBadges(n)}
              ${expBadge}
              ${(n.tags || []).slice(0, 2).map((t) => `<span class="tag-mini">#${escapeHtml(t)}</span>`).join("")}
            </div>
            <span>${formatShortDate(n.updatedAt)}</span>
          </div>
        </article>`;
    }).join("");
  }

  async function executeAiSearch() {
    const query = $("searchInput").value.trim();
    if (!query) { showToast("AI検索したい質問やキーワードを入力してください"); return; }
    if (!state.config.geminiApiKey) { showToast("設定で Gemini API キーを登録してください"); return; }
    if (!navigator.onLine) { showToast("AI検索にはインターネット接続が必要です"); return; }

    const box = $("aiAnswerBox");
    box.style.display = "block";
    box.textContent = "Gemini が表示中の公開DBを検索中...";
    try {
      const terms = query.toLowerCase().split(/[\s　,、]+/).filter(Boolean);
      const pool = getFilteredBrowseNotes(true);
      const scored = pool.map((n) => {
        const hay = `${n.title || ""} ${(n.tags || []).join(" ")} ${n.bioMeta?.refNo || ""} ${n.contentMarkdown || ""}`.toLowerCase();
        let score = 0;
        for (const t of terms) if (hay.includes(t)) score += 10;
        if (state.browse.dbFilter === "ALL" && n.bioMeta?.role !== "primer") score += 3;
        return { n, score };
      });
      scored.sort((a, b) => b.score - a.score);

      const compactIndex = scored.slice(0, 80).map(({ n }) => ({
        id: n.id,
        title: n.title,
        db: getDbName(n.databaseId),
        tags: n.tags || [],
        updatedAt: String(n.updatedAt || "").slice(0, 10),
        bio: n.bioMeta || undefined,
        excerpt: String(n.contentMarkdown || "").slice(0, 240),
      }));

      const prompt = `あなたは SynapNote v3 の研究ノート検索アシスタントです。以下の公開ノート一覧からユーザーの質問に関連するノートを特定し、簡潔な回答と該当ノートIDを JSON で返してください。
必ず以下の JSON 形式のみで返答してください（コードブロック不要）:
{"answer": "簡潔な日本語回答", "matchedIds": ["note-id-1", "note-id-2"]}

ユーザーの質問: ${query}

公開ノート一覧:
${JSON.stringify(compactIndex)}`;

      const raw = await callGemini([{ text: prompt }]);
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        box.textContent = "AI回答:\n" + (parsed.answer || raw);
        state.browse.aiMatchedIds = Array.isArray(parsed.matchedIds) ? parsed.matchedIds : null;
      } else {
        box.textContent = "AI回答:\n" + raw;
        state.browse.aiMatchedIds = null;
      }
      renderBrowseTab();
    } catch (err) {
      box.textContent = "AI検索エラー: " + err.message;
    }
  }

  // =========================================================================
  // Note Detail & Bio DB Card & Action Sheet
  // =========================================================================
  function openNoteDetail(noteId) {
    const note = (state.cache.notes || []).find((n) => n.id === noteId);
    if (!note) return;
    state.activeNote = note;
    $("detailTitle").innerHTML = `${renderIconSvg(note.icon, 16)}<span>${escapeHtml(note.title)}</span>`;
    $("detailMeta").innerHTML = `
      <span class="tag-mini">${escapeHtml(getDbName(note.databaseId))}</span>
      ${(note.tags || []).map((t) => `<span class="tag-mini">#${escapeHtml(t)}</span>`).join("")}
      <span>更新: ${formatShortDate(note.updatedAt)}</span>`;

    const bioEl = $("detailBioCard");
    const bm = note.bioMeta;
    if (bm && bm.role === "primer") {
      const jumpHtml = [];
      if (bm.replacementRef) jumpHtml.push(`<button type="button" class="sn-ref-jump" data-jump-ref="${escapeHtml(bm.replacementRef)}">→ 修正版 ${escapeHtml(bm.replacementRef)}</button>`);
      if (bm.replacesRef) jumpHtml.push(`<button type="button" class="sn-ref-jump" data-jump-ref="${escapeHtml(bm.replacesRef)}">← 旧版 ${escapeHtml(bm.replacesRef)}</button>`);
      bioEl.innerHTML = `
        <div class="sn-bio-card">
          <div class="sn-bio-head">
            <span>Primer 情報 ${bm.refNo ? `(${escapeHtml(bm.refNo)})` : ""}</span>
            <span class="row-wrap">
              ${bm.status === "deprecated" ? `<span class="tag-mini danger">使用禁止 / DNU</span>` : ""}
              ${bm.length ? `<span class="tag-mini sn-mono">${escapeHtml(bm.length)} nt</span>` : ""}
              ${bm.tm ? `<span class="tag-mini sn-mono">Tm ${escapeHtml(bm.tm)}℃</span>` : ""}
            </span>
          </div>
          ${bm.sequence ? `<div class="sn-seq-box"><code class="sn-mono">${escapeHtml(bm.sequence)}</code><button type="button" id="copyPrimerSeqBtn" class="mini-btn">配列コピー</button></div>` : ""}
          ${jumpHtml.length ? `<div class="row-wrap">${jumpHtml.join("")}</div>` : ""}
        </div>`;
      const cpBtn = $("copyPrimerSeqBtn");
      if (cpBtn) cpBtn.addEventListener("click", () => copyText(bm.sequence, "塩基配列をコピーしました"));
      bioEl.querySelectorAll("[data-jump-ref]").forEach((jBtn) => {
        jBtn.addEventListener("click", () => {
          const target = findPrimerByRef(jBtn.dataset.jumpRef);
          if (target) openNoteDetail(target.id);
          else showToast(`Ref ${jBtn.dataset.jumpRef} が公開DB内に見つかりません`);
        });
      });
    } else if (bm && bm.role === "part") {
      bioEl.innerHTML = `
        <div class="sn-bio-card">
          <div class="sn-bio-head">
            <span>Part 情報</span>
            <span class="row-wrap">
              ${bm.family ? `<span class="tag-mini accent">Family: ${escapeHtml(bm.family)}</span>` : ""}
              ${bm.codonHost ? `<span class="tag-mini">${escapeHtml(bm.codonHost)}</span>` : ""}
              ${bm.length ? `<span class="tag-mini sn-mono">${escapeHtml(bm.length)} bp/aa</span>` : ""}
            </span>
          </div>
        </div>`;
    } else if (bm && bm.role === "plasmid") {
      bioEl.innerHTML = `
        <div class="sn-bio-card">
          <div class="sn-bio-head">
            <span>Plasmid 情報</span>
            <span class="row-wrap">
              <span class="tag-mini accent sn-mono">${escapeHtml(bm.lengthBp)} bp</span>
              <span class="tag-mini">${escapeHtml(bm.topology)}</span>
              <span class="tag-mini">${escapeHtml(bm.featureCount)} features</span>
            </span>
          </div>
        </div>`;
    } else {
      bioEl.innerHTML = "";
    }

    const expEl = $("detailExpBlocks");
    expEl.innerHTML = note.experimentBlocks?.length
      ? note.experimentBlocks.map((blk) => blk.type === "exp_induction"
          ? `<div class="queue-item" style="background:var(--sn-accent-soft)"><div style="font-weight:700;font-size:12px;color:var(--sn-accent-text)">${escapeHtml(blk.label)}</div><div style="font-size:11px;color:var(--sn-text-muted);margin-top:2px">サンプル: ${(blk.samples || []).map((s) => escapeHtml(s.plasmidName)).join(", ") || "未登録"}</div></div>`
          : `<div class="queue-item remote"><div style="font-weight:700;font-size:12px">${escapeHtml(blk.label)}</div></div>`).join("")
      : "";

    $("detailBody").textContent = note.contentMarkdown || "(本文なし)";
    $("noteDetailOverlay").classList.add("open");
  }

  function switchNoteActionMode(mode) {
    document.querySelectorAll("[data-action-mode]").forEach((btn) => btn.classList.toggle("selected", btn.dataset.actionMode === mode));
    $("modeCommentPane").style.display = mode === "comment" ? "block" : "none";
    $("modeExpOdPane").style.display = mode === "exp_od" ? "block" : "none";
    $("modeExpPhotoPane").style.display = mode === "exp_photo" ? "block" : "none";
  }

  function populateTargetNoteSelect(selectEl, selectedNoteId) {
    const expDbIds = new Set((state.cache.databases || []).filter((d) => d.specialRole === "experiment").map((d) => d.id));
    const notes = (state.cache.notes || [])
      .filter((n) => n.bioMeta?.role !== "primer")
      .sort((a, b) => {
        const aExp = expDbIds.has(a.databaseId) || (a.experimentBlocks && a.experimentBlocks.length > 0) ? 0 : 1;
        const bExp = expDbIds.has(b.databaseId) || (b.experimentBlocks && b.experimentBlocks.length > 0) ? 0 : 1;
        if (aExp !== bExp) return aExp - bExp;
        return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
      })
      .slice(0, 120);
    selectEl.innerHTML = `<option value="">（指定なし：PCで後から転記先を選択）</option>` +
      notes.map((n) => `<option value="${escapeHtml(n.id)}" ${n.id === selectedNoteId ? "selected" : ""}>${escapeHtml(n.title)}</option>`).join("");
  }

  function fillOdSampleRows(samples) {
    const tbody = $("odRowsBody");
    const rows = samples?.length ? samples : [{ plasmidName: "Sample #1" }];
    tbody.innerHTML = rows.map((s) => `
      <tr>
        <td><input type="text" class="od-sample-name" value="${escapeHtml(s.plasmidName || "")}" placeholder="サンプル名" /></td>
        <td><input type="number" step="0.001" inputmode="decimal" class="od-sample-val" placeholder="0.60" /></td>
        <td style="text-align:center"><button type="button" class="mini-btn od-del-row">×</button></td>
      </tr>`).join("");
    tbody.querySelectorAll(".od-del-row").forEach((btn) => btn.addEventListener("click", () => btn.closest("tr").remove()));
  }

  function populateOdBlocksAndSamples(noteId) {
    const note = (state.cache.notes || []).find((n) => n.id === noteId);
    const indBlocks = note?.experimentBlocks?.filter((b) => b.type === "exp_induction") || [];
    const wrap = $("odTargetBlockWrap");
    const sel = $("odTargetBlockSelect");
    if (indBlocks.length > 0) {
      wrap.style.display = "block";
      sel.innerHTML = indBlocks.map((b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.label)}</option>`).join("");
      fillOdSampleRows(indBlocks[0].samples || []);
    } else {
      wrap.style.display = "none"; sel.innerHTML = "";
      fillOdSampleRows([{ plasmidName: "Sample #1" }, { plasmidName: "Sample #2" }]);
    }
  }

  function populateExpPhotoBlocks(noteId) {
    const note = (state.cache.notes || []).find((n) => n.id === noteId);
    const blocks = note?.experimentBlocks?.filter((b) => EXP_PHOTO_TYPES.includes(b.type)) || [];
    $("expPhotoBlockSelect").innerHTML = `<option value="">ノート末尾に通常画像ブロックとして追加</option>` +
      blocks.map((b) => `<option value="${escapeHtml(b.id)}|${escapeHtml(b.type)}|${escapeHtml(b.label)}">${escapeHtml(b.label)}</option>`).join("");
  }

  function openNoteActionSheet(initialMode, targetNote) {
    const note = targetNote || null;
    state.activeNote = note;
    const banner = $("noteActionTargetBanner");
    if (note) {
      banner.style.display = "block";
      banner.textContent = `対象ノート: ${note.title}`;
      $("noteActionTitle").textContent = "ノートへ追記・実験記録";
    } else {
      banner.style.display = "none";
      $("noteActionTitle").textContent = "実験記録テンプレ";
    }
    const noteId = note ? note.id : "";
    populateTargetNoteSelect($("odTargetNoteSelect"), noteId);
    populateOdBlocksAndSamples(noteId);
    populateTargetNoteSelect($("expPhotoNoteSelect"), noteId);
    populateExpPhotoBlocks(noteId);
    const now = new Date();
    if (!$("odTimeLabel").value) $("odTimeLabel").value = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    switchNoteActionMode(initialMode);
    $("noteActionOverlay").classList.add("open");
  }

  // =========================================================================
  // Sketch Canvas
  // =========================================================================
  let sketchCtx = null, sketchDrawing = false, sketchColor = "#1a1c1e";
  function initSketchCanvas() {
    const canvas = $("sketchCanvas");
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(300, Math.floor(rect.width * dpr));
    canvas.height = Math.max(240, Math.floor(rect.height * dpr));
    sketchCtx = canvas.getContext("2d");
    sketchCtx.scale(dpr, dpr);
    sketchCtx.fillStyle = "#ffffff"; sketchCtx.fillRect(0, 0, rect.width, rect.height);
    sketchCtx.lineCap = "round"; sketchCtx.lineJoin = "round";
  }

  function openSketchModal(target) {
    state.sketchTarget = target; $("sketchCaption").value = "";
    $("sketchOverlay").classList.add("open"); requestAnimationFrame(initSketchCanvas);
  }

  function bindSketchEvents() {
    const canvas = $("sketchCanvas");
    const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    canvas.addEventListener("pointerdown", (e) => {
      e.preventDefault(); if (!sketchCtx) return; sketchDrawing = true;
      const p = pos(e); sketchCtx.beginPath(); sketchCtx.moveTo(p.x, p.y);
      sketchCtx.strokeStyle = sketchColor; sketchCtx.lineWidth = sketchColor === "#ffffff" ? 16 : 3;
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!sketchDrawing || !sketchCtx) return; e.preventDefault();
      const p = pos(e); sketchCtx.lineTo(p.x, p.y); sketchCtx.stroke();
    });
    canvas.addEventListener("pointerup", () => { sketchDrawing = false; });
    canvas.addEventListener("pointercancel", () => { sketchDrawing = false; });
    document.querySelectorAll(".sketch-color").forEach((btn) => {
      btn.addEventListener("click", () => { sketchColor = btn.dataset.color; });
    });
    $("clearSketchBtn").addEventListener("click", initSketchCanvas);
    $("saveSketchBtn").addEventListener("click", () => {
      const dataUrl = canvas.toDataURL("image/png");
      const att = { id: "sk-" + Date.now(), mimeType: "image/png", dataUrl, base64: dataUrl.split(",")[1], caption: $("sketchCaption").value.trim() || "手書きメモ", source: "sketch" };
      if (state.sketchTarget === "comment") { state.commentAttachments.push(att); renderCommentAttachments(); }
      else { state.compose.attachments.push(att); renderComposeAttachments(); }
      $("sketchOverlay").classList.remove("open"); showToast("手書き画像を添付しました");
    });
  }

  // =========================================================================
  // Settings
  // =========================================================================
  function openSettings() {
    $("cfgGasUrl").value = state.config.gasUrl || "";
    $("cfgToken").value = state.config.token || "";
    $("cfgGeminiKey").value = state.config.geminiApiKey || "";
    renderDbSelect($("cfgDefaultDb"), state.config.defaultDbId || state.compose.dbId);
    $("cfgDefaultTags").value = (state.config.defaultTags || []).join(", ");
    $("cfgPromptUnset").checked = Boolean(state.config.promptWhenUnset);
    applyTheme(state.config.theme);
    $("settingsStatusText").textContent = state.cache.syncedAt
      ? `最終同期: ${formatShortDate(state.cache.syncedAt)} / 公開ノート ${state.cache.notes.length}件キャッシュ済み`
      : "まだ Google Drive と接続されていません。";
    $("settingsOverlay").classList.add("open");
  }

  async function saveSettingsAndTest() {
    state.config = {
      ...state.config,
      gasUrl: $("cfgGasUrl").value.trim(),
      token: $("cfgToken").value.trim(),
      geminiApiKey: $("cfgGeminiKey").value.trim(),
      defaultDbId: $("cfgDefaultDb").value,
      defaultTags: $("cfgDefaultTags").value.split(/[,、]/).map((s) => s.trim()).filter(Boolean),
      promptWhenUnset: $("cfgPromptUnset").checked,
    };
    await DB.kvSet("config", state.config);
    if (state.config.defaultDbId) state.compose.dbId = state.config.defaultDbId;
    state.compose.tags = [...state.config.defaultTags];
    renderComposeMeta();
    if (!state.config.gasUrl || !state.config.token) {
      $("settingsStatusText").textContent = "設定を保存しました（GAS URL とトークンを入力すると同期できます）。";
      showToast("設定を保存しました"); return;
    }
    $("settingsStatusText").textContent = "GAS へ接続テスト中...";
    try {
      const ping = await callGas("ping");
      $("settingsStatusText").textContent = `接続成功 (${ping.folderPath}) — 同期中...`;
      await syncFromDrive(true);
      $("settingsStatusText").textContent = `同期完了: 公開ノート ${state.cache.notes.length}件 / DB ${state.cache.databases.length}個`;
      showToast("接続・同期に成功しました");
      renderDbSelect($("cfgDefaultDb"), state.config.defaultDbId || state.compose.dbId);
    } catch (err) {
      $("settingsStatusText").textContent = "接続エラー: " + err.message;
      showToast("接続テスト失敗", 3000);
    }
  }

  // =========================================================================
  // Master Render & Events
  // =========================================================================
  function renderAll() {
    updateNetworkBadge(); renderComposeMeta(); renderComposeAttachments(); renderQueueAndInbox(); renderBrowseTab();
  }

  function bindEvents() {
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.tab;
        document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
        $("tabCompose").classList.toggle("active", tab === "compose");
        $("tabBrowse").classList.toggle("active", tab === "browse");
      });
    });

    document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        state.config.theme = btn.dataset.themePick;
        applyTheme(state.config.theme);
        await DB.kvSet("config", state.config);
      });
    });

    $("syncBtn").addEventListener("click", () => syncFromDrive(false));
    $("queueBadgeBtn").addEventListener("click", () => flushOutbox(false));
    $("flushQueueBtn").addEventListener("click", () => flushOutbox(false));
    $("settingsBtn").addEventListener("click", openSettings);
    $("closeSettingsBtn").addEventListener("click", () => $("settingsOverlay").classList.remove("open"));
    $("saveSettingsBtn").addEventListener("click", saveSettingsAndTest);
    $("applySetupLinkBtn").addEventListener("click", async () => {
      const parsed = parseSetupHash($("cfgSetupLinkInput").value.trim());
      if (!parsed) { showToast("有効な #setup= 接続リンクが見つかりません"); return; }
      $("cfgSetupLinkInput").value = "";
      $("settingsOverlay").classList.remove("open");
      await applySetupPayload(parsed);
    });
    $("checkPwaUpdateBtn").addEventListener("click", async () => {
      showToast("最新バージョンを確認中...");
      try {
        if ("caches" in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
        if ("serviceWorker" in navigator) {
          const reg = await navigator.serviceWorker.getRegistration();
          if (reg) await reg.update();
        }
      } catch (_e) {}
      window.location.reload();
    });
    $("composeTitle").addEventListener("input", saveComposeDraft);
    $("composeBody").addEventListener("input", saveComposeDraft);
    $("cameraSearchBtn").addEventListener("click", () => $("tubeCameraInput").click());
    $("tubeCameraInput").addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = "";
      if (f) await runTubeCameraSearch(f);
    });

    $("composeDbSelect").addEventListener("change", (e) => { state.compose.dbId = e.target.value; state.compose.userTouchedMeta = true; });
    $("composeTagSearch").addEventListener("input", (e) => { state.compose.tagQuery = e.target.value; renderComposeMeta(); });
    $("composeTagChips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-compose-tag]"); if (!btn) return;
      const t = btn.dataset.composeTag;
      state.compose.tags = state.compose.tags.includes(t) ? state.compose.tags.filter((x) => x !== t) : [...state.compose.tags, t];
      state.compose.userTouchedMeta = true; renderComposeMeta();
    });
    $("addCustomTagBtn").addEventListener("click", () => {
      const tag = window.prompt("追加するタグ名を入力してください");
      if (tag && tag.trim()) {
        const clean = tag.trim().replace(/^#/, "");
        if (!state.compose.tags.includes(clean)) state.compose.tags.push(clean);
        state.compose.userTouchedMeta = true; renderComposeMeta();
      }
    });

    const handlePhotoInputs = async (files, targetArr, renderFn) => {
      for (const file of Array.from(files || [])) {
        try { targetArr.push(await compressImageFile(file)); } catch (err) { showToast(err.message); }
      }
      renderFn();
    };
    $("voiceBtn").addEventListener("click", () => toggleVoiceInput("composeBody", "voiceBtn"));
    $("cameraBtn").addEventListener("click", () => $("cameraFileInput").click());
    $("galleryBtn").addEventListener("click", () => $("galleryFileInput").click());
    $("sketchBtn").addEventListener("click", () => openSketchModal("compose"));
    $("openExpOdBtn").addEventListener("click", () => openNoteActionSheet("exp_od", null));
    $("openExpPhotoBtn").addEventListener("click", () => openNoteActionSheet("exp_photo", null));
    $("cameraFileInput").addEventListener("change", async (e) => { await handlePhotoInputs(e.target.files, state.compose.attachments, renderComposeAttachments); e.target.value = ""; });
    $("galleryFileInput").addEventListener("change", async (e) => { await handlePhotoInputs(e.target.files, state.compose.attachments, renderComposeAttachments); e.target.value = ""; });
    $("saveMemoBtn").addEventListener("click", handleSaveMemoClick);

    $("closeConfirmDestBtn").addEventListener("click", () => $("confirmDestOverlay").classList.remove("open"));
    $("cancelConfirmDestBtn").addEventListener("click", () => $("confirmDestOverlay").classList.remove("open"));
    $("confirmTagSearch").addEventListener("input", (e) => {
      const sel = Array.from($("confirmTagChips").querySelectorAll(".chip.selected")).map((el) => el.dataset.confirmTag);
      state.confirmTagQuery = e.target.value; renderConfirmTags(sel);
    });
    $("confirmTagChips").addEventListener("click", (e) => { const btn = e.target.closest("[data-confirm-tag]"); if (btn) btn.classList.toggle("selected"); });
    $("proceedConfirmDestBtn").addEventListener("click", async () => {
      const db = $("confirmDbSelect").value;
      const tags = Array.from($("confirmTagChips").querySelectorAll(".chip.selected")).map((el) => el.dataset.confirmTag);
      $("confirmDestOverlay").classList.remove("open");
      await executeSaveRegularMemo(db, tags);
    });

    $("closeEditInboxBtn").addEventListener("click", () => { state.editInbox = null; $("editInboxOverlay").classList.remove("open"); });
    $("cancelEditInboxBtn").addEventListener("click", () => { state.editInbox = null; $("editInboxOverlay").classList.remove("open"); });
    $("editInboxTagSearch").addEventListener("input", (e) => { if (!state.editInbox) return; state.editInbox.tagQuery = e.target.value; renderEditInboxTags(); });
    $("editInboxTagChips").addEventListener("click", (e) => {
      if (!state.editInbox) return;
      const btn = e.target.closest("[data-edit-inbox-tag]"); if (!btn) return;
      const t = btn.dataset.editInboxTag;
      state.editInbox.tags = state.editInbox.tags.includes(t) ? state.editInbox.tags.filter((x) => x !== t) : [...state.editInbox.tags, t];
      renderEditInboxTags();
    });
    $("saveEditInboxBtn").addEventListener("click", saveEditedInboxItem);

    $("browseTagSearch").addEventListener("input", (e) => { state.browse.tagQuery = e.target.value; renderBrowseTab(); });
    $("searchInput").addEventListener("input", (e) => { state.browse.query = e.target.value; if (!state.browse.aiMode) renderBrowseTab(); });
    $("searchInput").addEventListener("keydown", (e) => { if (e.key === "Enter" && state.browse.aiMode) executeAiSearch(); });
    $("aiSearchToggleBtn").addEventListener("click", () => {
      state.browse.aiMode = !state.browse.aiMode;
      $("aiSearchToggleBtn").classList.toggle("active", state.browse.aiMode);
      $("aiSearchRunRow").style.display = state.browse.aiMode ? "block" : "none";
      if (!state.browse.aiMode) { state.browse.aiMatchedIds = null; $("aiAnswerBox").style.display = "none"; renderBrowseTab(); }
    });
    $("runAiSearchBtn").addEventListener("click", executeAiSearch);
    $("browseDbChips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-browse-db]"); if (!btn) return;
      state.browse.dbFilter = btn.dataset.browseDb; state.browse.aiMatchedIds = null; renderBrowseTab();
    });
    $("browseParentTagChips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-browse-parent]"); if (!btn) return;
      state.browse.parentTagFilter = btn.dataset.browseParent; state.browse.tagFilter = "ALL"; renderBrowseTab();
    });
    $("browseTagChips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-browse-tag]"); if (!btn) return;
      state.browse.tagFilter = btn.dataset.browseTag; renderBrowseTab();
    });
    $("notesCardList").addEventListener("click", (e) => {
      const card = e.target.closest("[data-open-note]"); if (card) openNoteDetail(card.dataset.openNote);
    });

    $("closeDetailBtn").addEventListener("click", () => $("noteDetailOverlay").classList.remove("open"));
    $("openNoteCommentFab").addEventListener("click", () => openNoteActionSheet("comment", state.activeNote));
    $("closeNoteActionBtn").addEventListener("click", () => $("noteActionOverlay").classList.remove("open"));
    document.querySelectorAll("[data-action-mode]").forEach((btn) => btn.addEventListener("click", () => switchNoteActionMode(btn.dataset.actionMode)));

    $("commentVoiceBtn").addEventListener("click", () => toggleVoiceInput("commentBody", "commentVoiceBtn"));
    $("commentCameraBtn").addEventListener("click", () => $("commentCameraInput").click());
    $("commentGalleryBtn").addEventListener("click", () => $("commentGalleryInput").click());
    $("commentSketchBtn").addEventListener("click", () => openSketchModal("comment"));
    $("commentCameraInput").addEventListener("change", async (e) => { await handlePhotoInputs(e.target.files, state.commentAttachments, renderCommentAttachments); e.target.value = ""; });
    $("commentGalleryInput").addEventListener("change", async (e) => { await handlePhotoInputs(e.target.files, state.commentAttachments, renderCommentAttachments); e.target.value = ""; });
    $("submitCommentBtn").addEventListener("click", async () => {
      const text = $("commentBody").value.trim();
      if (!text && state.commentAttachments.length === 0) { showToast("コメントまたは画像を入力してください"); return; }
      const note = state.activeNote;
      const item = {
        id: "mob-cmt-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        kind: note ? "note_comment" : "new_note",
        createdAt: new Date().toISOString(),
        title: note ? `追記: ${note.title}` : text.split("\n")[0].slice(0, 40),
        bodyMarkdown: text,
        targetDatabaseId: note ? note.databaseId : state.compose.dbId,
        targetDatabaseName: getDbName(note ? note.databaseId : state.compose.dbId),
        targetNoteId: note ? note.id : "",
        targetNoteTitle: note ? note.title : "",
        tags: [],
        attachments: state.commentAttachments.map((a) => ({ base64: a.base64, mimeType: a.mimeType, caption: a.caption || "", source: a.source || "photo" })),
      };
      $("commentBody").value = ""; state.commentAttachments = []; renderCommentAttachments();
      $("noteActionOverlay").classList.remove("open");
      await enqueueAndTrySend(item);
    });

    $("odTargetNoteSelect").addEventListener("change", (e) => populateOdBlocksAndSamples(e.target.value));
    $("odTargetBlockSelect").addEventListener("change", (e) => {
      const note = (state.cache.notes || []).find((n) => n.id === $("odTargetNoteSelect").value);
      const blk = note?.experimentBlocks?.find((b) => b.id === e.target.value);
      if (blk?.samples) fillOdSampleRows(blk.samples);
    });
    $("odNowBtn").addEventListener("click", () => {
      const now = new Date();
      $("odTimeLabel").value = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    });
    $("odAddRowBtn").addEventListener("click", () => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td><input type="text" class="od-sample-name" placeholder="サンプル名" /></td><td><input type="number" step="0.001" inputmode="decimal" class="od-sample-val" placeholder="0.60" /></td><td style="text-align:center"><button type="button" class="mini-btn od-del-row">×</button></td>`;
      tr.querySelector(".od-del-row").addEventListener("click", () => tr.remove());
      $("odRowsBody").appendChild(tr);
    });
    $("submitExpOdBtn").addEventListener("click", async () => {
      const timeLabel = $("odTimeLabel").value.trim();
      const temperature = $("odTempInput").value.trim() || "37℃";
      const entries = [];
      $("odRowsBody").querySelectorAll("tr").forEach((tr) => {
        const sampleName = tr.querySelector(".od-sample-name").value.trim();
        const od600 = tr.querySelector(".od-sample-val").value.trim();
        if (sampleName && od600 !== "") entries.push({ sampleName, od600 });
      });
      if (!timeLabel || entries.length === 0) { showToast("時刻ラベルと1件以上の OD600 数値を入力してください"); return; }
      const targetNoteId = $("odTargetNoteSelect").value;
      const targetNote = (state.cache.notes || []).find((n) => n.id === targetNoteId);
      const noteMemo = $("odMemoInput").value.trim();
      const mdLines = [`### 過剰発現 OD600 記録 (${timeLabel} / ${temperature})`, ...entries.map((e) => `- **${e.sampleName}**: OD600 = \`${e.od600}\``)];
      if (noteMemo) mdLines.push(`\n備考: ${noteMemo}`);
      const item = {
        id: "mob-od-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        kind: "exp_induction_od",
        createdAt: new Date().toISOString(),
        title: `OD600 (${timeLabel})${targetNote ? " - " + targetNote.title : ""}`,
        bodyMarkdown: mdLines.join("\n"),
        targetDatabaseId: targetNote ? targetNote.databaseId : state.compose.dbId,
        targetDatabaseName: getDbName(targetNote ? targetNote.databaseId : state.compose.dbId),
        targetNoteId,
        targetNoteTitle: targetNote ? targetNote.title : "",
        targetBlockId: $("odTargetBlockSelect").value || "",
        targetBlockType: "exp_induction",
        inductionPayload: { timeLabel, temperature, entries, note: noteMemo },
        tags: ["LAB.experiment", "OD600"],
        attachments: [],
      };
      $("odMemoInput").value = ""; $("noteActionOverlay").classList.remove("open");
      await enqueueAndTrySend(item);
    });

    $("expPhotoNoteSelect").addEventListener("change", (e) => populateExpPhotoBlocks(e.target.value));
    $("expPhotoCameraBtn").addEventListener("click", () => $("expPhotoCameraInput").click());
    $("expPhotoGalleryBtn").addEventListener("click", () => $("expPhotoGalleryInput").click());
    const handleExpPhotoSelect = async (files) => {
      const f = files && files[0]; if (!f) return;
      try {
        state.expPhotoAttachment = await compressImageFile(f);
        $("expPhotoPreviewWrap").innerHTML = `<div class="att-item"><img class="att-thumb" style="width:90px;height:90px" src="${state.expPhotoAttachment.dataUrl}" alt="実験写真" /><div class="att-meta"><div style="font-size:12px;font-weight:700">撮影・圧縮完了</div><button type="button" id="expPhotoOcrBtn" class="mini-btn" style="align-self:flex-start">AI OCRで注釈へ読取</button></div></div>`;
        $("expPhotoOcrBtn").addEventListener("click", () => runPhotoOcr(state.expPhotoAttachment, "expPhotoCaption"));
      } catch (err) { showToast(err.message); }
    };
    $("expPhotoCameraInput").addEventListener("change", async (e) => { await handleExpPhotoSelect(e.target.files); e.target.value = ""; });
    $("expPhotoGalleryInput").addEventListener("change", async (e) => { await handleExpPhotoSelect(e.target.files); e.target.value = ""; });
    $("submitExpPhotoBtn").addEventListener("click", async () => {
      if (!state.expPhotoAttachment) { showToast("まず実験写真を撮影または選択してください"); return; }
      const targetNoteId = $("expPhotoNoteSelect").value;
      const targetNote = (state.cache.notes || []).find((n) => n.id === targetNoteId);
      const [targetBlockId = "", targetBlockType = "image", targetBlockLabel = ""] = ($("expPhotoBlockSelect").value || "").split("|");
      const caption = $("expPhotoCaption").value.trim();
      const item = {
        id: "mob-expimg-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        kind: "exp_block_image",
        createdAt: new Date().toISOString(),
        title: `実験写真${targetBlockLabel ? " (" + targetBlockLabel + ")" : ""}`,
        bodyMarkdown: caption,
        targetDatabaseId: targetNote ? targetNote.databaseId : state.compose.dbId,
        targetDatabaseName: getDbName(targetNote ? targetNote.databaseId : state.compose.dbId),
        targetNoteId,
        targetNoteTitle: targetNote ? targetNote.title : "",
        targetBlockId,
        targetBlockType,
        targetBlockLabel,
        tags: ["LAB.experiment"],
        attachments: [{ base64: state.expPhotoAttachment.base64, mimeType: state.expPhotoAttachment.mimeType, caption, source: "photo" }],
      };
      state.expPhotoAttachment = null; $("expPhotoPreviewWrap").innerHTML = ""; $("expPhotoCaption").value = "";
      $("noteActionOverlay").classList.remove("open");
      await enqueueAndTrySend(item);
    });

    $("closeSketchBtn").addEventListener("click", () => $("sketchOverlay").classList.remove("open"));
    bindSketchEvents();
    window.addEventListener("online", () => { updateNetworkBadge(); flushOutbox(false); });
    window.addEventListener("offline", updateNetworkBadge);
  }

  async function init() {
    if ("serviceWorker" in navigator) {
      let reloadedForSw = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (reloadedForSw) return;
        reloadedForSw = true;
        window.location.reload();
      });
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
    const [savedCfg, savedCache, savedOutbox] = await Promise.all([
      DB.kvGet("config", null),
      DB.kvGet("cache", null),
      DB.outboxGetAll(),
    ]);
    if (savedCfg) state.config = { ...state.config, ...savedCfg };
    if (savedCache) state.cache = { ...state.cache, ...savedCache };
    state.outbox = savedOutbox || [];
    applyTheme(state.config.theme);
    state.compose.dbId = state.config.defaultDbId || (state.cache.databases[0] ? state.cache.databases[0].id : "db-main");
    state.compose.tags = [...(state.config.defaultTags || [])];
    bindEvents();
    restoreComposeDraft();
    renderAll();

    const setupPayload = parseSetupHash(window.location.hash);
    if (setupPayload) {
      try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch (_e) {}
      if (window.confirm("PC から共有された SynapNote v3 の接続設定（GAS URL・トークン・テーマ）を取り込みますか？")) {
        await applySetupPayload(setupPayload);
        return;
      }
    }
    if (navigator.onLine && state.config.gasUrl && state.config.token) syncFromDrive(true);
  }

  init();
})();
