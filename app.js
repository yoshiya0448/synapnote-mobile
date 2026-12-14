/**
 * SynapNote Mobile PWA Application
 * - Offline-first IndexedDB storage (instant <0.2s startup)
 * - GAS Bridge API communication (POST text/plain to bypass CORS preflight)
 * - Memo Composer (Text, Voice SpeechRecognition, Camera/Photo compression, Sketch Canvas, Gemini OCR)
 * - Experiment Templates (Induction OD600 Matrix & Gel/Blot Photo Attachment)
 * - Read-only Public DB Viewer (Card List, Keyword Search, Gemini AI Search, Note Comment Sheet)
 */

(function () {
  const DB = window.SynapMobileDB;

  const state = {
    config: {
      gasUrl: "",
      token: "",
      geminiApiKey: "",
      defaultDbId: "",
      defaultTags: [],
      promptWhenUnset: false,
    },
    cache: {
      databases: [],
      masterTags: [],
      tagColors: {},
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
      attachments: [], // { id, base64, mimeType, dataUrl, caption, source }
    },
    browse: {
      dbFilter: "ALL",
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
    sketchTarget: "compose", // "compose" | "comment"
    activeVoiceTarget: null,
    speechRecognition: null,
    syncing: false,
  };

  // =========================================================================
  // Utilities
  // =========================================================================

  function $(id) {
    return document.getElementById(id);
  }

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

  function formatShortDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 10);
    const m = d.getMonth() + 1;
    const day = d.getDate();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${m}/${day} ${hh}:${mm}`;
  }

  function getDbName(dbId) {
    const found = state.cache.databases.find((d) => d.id === dbId);
    return found ? `${found.icon || "🗂️"} ${found.name}` : dbId || "メインDB";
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

  function filterTagsWithSelected(allTags, selectedTags, query) {
    const q = String(query || "").trim().toLowerCase().replace(/^#/, "");
    const selectedSet = new Set(selectedTags || []);
    const merged = Array.from(new Set([...(selectedTags || []), ...allTags]));
    if (!q) return merged;
    const pinned = merged.filter((t) => selectedSet.has(t));
    const matched = merged.filter((t) => !selectedSet.has(t) && t.toLowerCase().includes(q));
    return [...pinned, ...matched];
  }

  // =========================================================================
  // GAS API Client (text/plain POST avoids CORS OPTIONS preflight)
  // =========================================================================

  async function callGas(action, payload = {}) {
    const gasUrl = (state.config.gasUrl || "").trim();
    const token = (state.config.token || "").trim();
    if (!gasUrl || !token) {
      throw new Error("設定画面で GAS URL と秘密トークンを設定してください。");
    }
    const res = await fetch(gasUrl, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=utf-8",
      },
      body: JSON.stringify({ token, action, payload }),
      redirect: "follow",
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (_e) {
      throw new Error("GAS からの応答を解析できませんでした（デプロイ設定を確認してください）。");
    }
    if (!json.ok) {
      throw new Error(json.error || "GAS 通信エラー");
    }
    return json;
  }

  // =========================================================================
  // Image Compression (Max 1600px JPEG)
  // =========================================================================

  function compressImageFile(file, maxDim = 1600, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("画像の読み込みに失敗しました"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("画像デコードに失敗しました"));
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL("image/jpeg", quality);
          const base64 = dataUrl.split(",")[1];
          resolve({
            id: "att-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
            mimeType: "image/jpeg",
            dataUrl,
            base64,
            caption: "",
            source: "photo",
          });
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // =========================================================================
  // Gemini API (AI Search & Simple Photo OCR)
  // =========================================================================

  async function callGemini(parts) {
    const apiKey = (state.config.geminiApiKey || "").trim();
    if (!apiKey) {
      throw new Error("設定画面で Gemini API キーを登録してください。");
    }
    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" +
      encodeURIComponent(apiKey);
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || "Gemini API エラー (" + res.status + ")");
    }
    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("\n")
        .trim() || "";
    return text;
  }

  async function runPhotoOcr(att, targetTextareaId) {
    if (!state.config.geminiApiKey) {
      showToast("⚙️ 設定で Gemini API キーを登録すると OCR が使えます");
      return;
    }
    showToast("🔎 画像から文字を読み取り中...", 4000);
    try {
      const text = await callGemini([
        {
          text: "この画像に写っている文字・数値・試薬名・手書きメモを正確に読み取り、簡潔な日本語テキスト（必要なら箇条書き）で出力してください。余計な前置きは不要です。",
        },
        {
          inlineData: {
            mimeType: att.mimeType || "image/jpeg",
            data: att.base64,
          },
        },
      ]);
      if (!text) {
        showToast("文字を検出できませんでした");
        return;
      }
      const ta = $(targetTextareaId);
      if (ta) {
        ta.value = ta.value ? `${ta.value}\n\n【OCR読み取り】\n${text}` : text;
      }
      if (!att.caption) {
        att.caption = text.split("\n")[0].slice(0, 60);
      }
      renderComposeAttachments();
      renderCommentAttachments();
      showToast("✅ OCRテキストを本文へ挿入しました");
    } catch (err) {
      showToast("OCR失敗: " + err.message, 3500);
    }
  }

  // =========================================================================
  // Network & Sync Engine
  // =========================================================================

  function updateNetworkBadge() {
    const badge = $("netBadge");
    if (navigator.onLine) {
      badge.textContent = "オンライン";
      badge.className = "pill-badge online";
    } else {
      badge.textContent = "オフライン";
      badge.className = "pill-badge offline";
    }

    const qBtn = $("queueBadgeBtn");
    const qCount = $("queueCount");
    if (state.outbox.length > 0) {
      qBtn.style.display = "inline-flex";
      qCount.textContent = String(state.outbox.length);
    } else {
      qBtn.style.display = "none";
    }
  }

  async function flushOutbox(silent = false) {
    if (!navigator.onLine) {
      if (!silent) showToast("オフラインのため端末内に保存中です");
      return;
    }
    if (!state.config.gasUrl || !state.config.token) {
      if (!silent) showToast("⚙️ 設定から GAS 接続情報を入力すると自動送信されます");
      return;
    }
    if (state.outbox.length === 0) {
      if (!silent) showToast("未送信のメモはありません");
      return;
    }

    let sentCount = 0;
    const queueSnapshot = [...state.outbox].reverse(); // 古い順に送信
    for (const item of queueSnapshot) {
      try {
        const res = await callGas("submit_item", item);
        await DB.outboxDelete(item.id);
        state.outbox = state.outbox.filter((x) => x.id !== item.id);
        if (res.item) {
          state.cache.inboxItems = [
            res.item,
            ...(state.cache.inboxItems || []).filter((x) => x.id !== res.item.id),
          ];
        }
        sentCount += 1;
      } catch (err) {
        console.warn("Outbox send failed:", err);
        if (!silent) showToast("送信失敗（端末に保護済）: " + err.message, 3200);
        break;
      }
    }

    await DB.kvSet("cache", state.cache);
    updateNetworkBadge();
    renderQueueAndInbox();

    if (sentCount > 0 && !silent) {
      showToast(`✅ ${sentCount}件を Google Drive (mobile-inbox) へ送信しました`);
    }
  }

  async function syncFromDrive(silent = false) {
    if (state.syncing) return;
    if (!navigator.onLine) {
      if (!silent) showToast("オフラインです（キャッシュを表示中）");
      return;
    }
    if (!state.config.gasUrl || !state.config.token) {
      if (!silent) openSettings();
      return;
    }

    state.syncing = true;
    $("syncBtn").textContent = "…";
    try {
      // まず未送信があれば先に送る
      if (state.outbox.length > 0) {
        await flushOutbox(true);
      }

      const data = await callGas("sync_read");
      state.cache = {
        databases: Array.isArray(data.databases) ? data.databases : [],
        masterTags: Array.isArray(data.masterTags) ? data.masterTags : [],
        tagColors: data.tagColors || {},
        notes: Array.isArray(data.notes) ? data.notes : [],
        inboxItems: Array.isArray(data.inboxItems) ? data.inboxItems : [],
        syncedAt: data.syncedAt || new Date().toISOString(),
      };
      await DB.kvSet("cache", state.cache);

      // デフォルトDB未設定なら先頭DBをセット
      if (!state.compose.dbId && state.cache.databases.length > 0) {
        state.compose.dbId =
          state.config.defaultDbId || state.cache.databases[0].id;
      }

      renderAll();
      if (!silent) {
        showToast(`✅ 同期完了（公開ノート ${state.cache.notes.length}件）`);
      }
    } catch (err) {
      console.warn("Sync failed:", err);
      if (!silent) showToast("同期エラー: " + err.message, 3500);
    } finally {
      state.syncing = false;
      $("syncBtn").textContent = "↻";
    }
  }

  async function enqueueAndTrySend(item) {
    await DB.outboxPut(item);
    state.outbox = [item, ...state.outbox.filter((x) => x.id !== item.id)];
    updateNetworkBadge();
    renderQueueAndInbox();

    if (navigator.onLine && state.config.gasUrl && state.config.token) {
      showToast("📤 送信中...", 1500);
      await flushOutbox(false);
    } else {
      showToast("💾 オフライン保存しました（電波復帰後に自動送信）", 2800);
    }
  }

  // =========================================================================
  // Voice Recognition (Android Chrome Web Speech API)
  // =========================================================================

  function toggleVoiceInput(textareaId, buttonId) {
    const SpeechRec =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      showToast("このブラウザは音声認識非対応です（キーボードのマイクをご利用ください）", 3500);
      return;
    }

    if (state.speechRecognition) {
      state.speechRecognition.stop();
      state.speechRecognition = null;
      if (state.activeVoiceTarget) {
        $(state.activeVoiceTarget.buttonId).classList.remove("active");
        $(state.activeVoiceTarget.buttonId).textContent =
          state.activeVoiceTarget.defaultLabel;
      }
      state.activeVoiceTarget = null;
      return;
    }

    const btn = $(buttonId);
    const defaultLabel = btn.textContent;
    const rec = new SpeechRec();
    rec.lang = "ja-JP";
    rec.continuous = true;
    rec.interimResults = false;

    rec.onstart = () => {
      btn.classList.add("active");
      btn.textContent = "⏹️ 停止";
      showToast("🎙️ 音声入力中... 話してください");
    };

    rec.onresult = (event) => {
      let transcript = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          transcript += event.results[i][0].transcript;
        }
      }
      if (transcript.trim()) {
        const ta = $(textareaId);
        ta.value = ta.value ? `${ta.value}\n${transcript.trim()}` : transcript.trim();
      }
    };

    rec.onerror = (e) => {
      showToast("音声入力エラー: " + (e.error || "不明"));
    };

    rec.onend = () => {
      btn.classList.remove("active");
      btn.textContent = defaultLabel;
      state.speechRecognition = null;
      state.activeVoiceTarget = null;
    };

    state.speechRecognition = rec;
    state.activeVoiceTarget = { textareaId, buttonId, defaultLabel };
    try {
      rec.start();
    } catch (_e) {
      state.speechRecognition = null;
    }
  }

  // =========================================================================
  // Rendering: Compose Tab
  // =========================================================================

  function renderDbSelect(selectEl, selectedId) {
    const dbs =
      state.cache.databases.length > 0
        ? state.cache.databases
        : [{ id: "db-main", name: "メインデータベース（未同期）", icon: "🗂️" }];
    selectEl.innerHTML = dbs
      .map(
        (db) =>
          `<option value="${escapeHtml(db.id)}" ${
            db.id === selectedId ? "selected" : ""
          }>${escapeHtml((db.icon || "🗂️") + " " + db.name)}</option>`
      )
      .join("");
  }

  function renderComposeMeta() {
    const defaultDb =
      state.compose.dbId ||
      state.config.defaultDbId ||
      (state.cache.databases[0] ? state.cache.databases[0].id : "db-main");
    state.compose.dbId = defaultDb;
    renderDbSelect($("composeDbSelect"), defaultDb);

    const chipsWrap = $("composeTagChips");
    const quickAddWrap = $("composeTagQuickAdd");
    const tags = allAvailableTags();
    const visibleTags = filterTagsWithSelected(tags, state.compose.tags, state.compose.tagQuery);
    const qRaw = String(state.compose.tagQuery || "").trim().replace(/^#/, "");
    if (tags.length === 0) {
      chipsWrap.innerHTML = `<span style="font-size:12px;color:var(--text-muted)">同期するとタグが表示されます</span>`;
    } else if (visibleTags.length === 0) {
      chipsWrap.innerHTML = `<span style="font-size:12px;color:var(--text-muted)">一致するタグがありません</span>`;
    } else {
      chipsWrap.innerHTML = visibleTags
        .map((t) => {
          const active = state.compose.tags.includes(t);
          return `<button type="button" class="chip ${active ? "selected" : ""}" data-compose-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`;
        })
        .join("");
    }
    if (quickAddWrap) {
      const exactExists = qRaw && tags.some((t) => t.toLowerCase() === qRaw.toLowerCase());
      if (qRaw && !exactExists) {
        quickAddWrap.style.display = "block";
        quickAddWrap.innerHTML = `<button type="button" class="mini-btn" id="quickAddSearchedTagBtn">＋ #${escapeHtml(qRaw)} を新規追加して選択</button>`;
        $("quickAddSearchedTagBtn").addEventListener("click", () => {
          if (!state.compose.tags.includes(qRaw)) state.compose.tags.push(qRaw);
          state.compose.tagQuery = "";
          if ($("composeTagSearch")) $("composeTagSearch").value = "";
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
    if (!list || list.length === 0) {
      containerEl.innerHTML = "";
      return;
    }
    containerEl.innerHTML = list
      .map(
        (att, idx) => `
      <div class="att-item">
        <img class="att-thumb" src="${att.dataUrl}" alt="添付" />
        <div class="att-meta">
          <input class="input" style="padding:6px 8px;font-size:13px" type="text"
            placeholder="写真の注釈（任意）" value="${escapeHtml(att.caption)}"
            data-att-caption-idx="${idx}" />
          <div class="att-actions">
            <button type="button" class="mini-btn" data-att-ocr-idx="${idx}">🔎 AI OCR</button>
            <button type="button" class="mini-btn" style="color:var(--danger)" data-att-del-idx="${idx}">削除</button>
          </div>
        </div>
      </div>`
      )
      .join("");

    containerEl.querySelectorAll("[data-att-caption-idx]").forEach((inp) => {
      inp.addEventListener("input", (e) => {
        const idx = Number(e.target.dataset.attCaptionIdx);
        if (list[idx]) list[idx].caption = e.target.value;
      });
    });
    containerEl.querySelectorAll("[data-att-ocr-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.attOcrIdx);
        if (list[idx]) runPhotoOcr(list[idx], targetTextareaId);
      });
    });
    containerEl.querySelectorAll("[data-att-del-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.attDelIdx);
        list.splice(idx, 1);
        renderAttachmentList(containerEl, list, targetTextareaId);
      });
    });
  }

  function renderComposeAttachments() {
    renderAttachmentList($("composeAttList"), state.compose.attachments, "composeBody");
  }

  function renderCommentAttachments() {
    renderAttachmentList($("commentAttList"), state.commentAttachments, "commentBody");
  }

  function kindLabel(kind) {
    const map = {
      new_note: "新規メモ",
      note_comment: "ノート追記",
      exp_induction_od: "過剰発現 OD600",
      exp_block_image: "実験写真",
    };
    return map[kind] || "メモ";
  }

  function renderQueueAndInbox() {
    const outboxEl = $("outboxList");
    if (state.outbox.length === 0) {
      outboxEl.innerHTML = `<div class="muted-box" style="padding:10px">未送信メモはありません</div>`;
    } else {
      outboxEl.innerHTML = state.outbox
        .map(
          (item) => `
        <div class="queue-item">
          <div class="row" style="justify-content:space-between;margin-bottom:4px">
            <span class="badge-kind" style="background:var(--warn-soft);color:var(--warn)">未送信・${kindLabel(item.kind)}</span>
            <span style="font-size:11px;color:var(--text-muted)">${formatShortDate(item.createdAt)}</span>
          </div>
          <div style="font-weight:700;font-size:13.5px;margin-bottom:3px">${escapeHtml(item.title || item.targetNoteTitle || "(無題)")}</div>
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:6px">${escapeHtml((item.bodyMarkdown || "").slice(0, 80))}${
            item.attachments && item.attachments.length ? ` [画像 ${item.attachments.length}枚]` : ""
          }</div>
          <div class="row" style="justify-content:flex-end;gap:6px">
            <button type="button" class="mini-btn" data-edit-outbox="${escapeHtml(item.id)}">編集</button>
            <button type="button" class="btn-danger-outline" data-del-outbox="${escapeHtml(item.id)}">削除</button>
          </div>
        </div>`
        )
        .join("");

      outboxEl.querySelectorAll("[data-edit-outbox]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.dataset.editOutbox;
          const found = state.outbox.find((x) => x.id === id);
          if (found) openEditInboxSheet("outbox", found);
        });
      });

      outboxEl.querySelectorAll("[data-del-outbox]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.dataset.delOutbox;
          const found = state.outbox.find((x) => x.id === id);
          const label = (found && (found.title || found.targetNoteTitle)) || "このメモ";
          if (!window.confirm(`未送信メモ「${label}」を本当に削除しますか？\nこの操作は取り消せません。`)) {
            return;
          }
          await DB.outboxDelete(id);
          state.outbox = state.outbox.filter((x) => x.id !== id);
          updateNetworkBadge();
          renderQueueAndInbox();
          showToast("未送信メモを削除しました");
        });
      });
    }

    const remoteEl = $("remoteInboxSection");
    const remoteItems = state.cache.inboxItems || [];
    if (remoteItems.length === 0) {
      remoteEl.innerHTML = "";
    } else {
      remoteEl.innerHTML = `
        <div style="font-size:12px;font-weight:700;color:var(--text-muted);margin-bottom:6px">
          ☁️ Drive に送信済み（PC取り込み待ち: ${remoteItems.length}件）
        </div>
        ${remoteItems
          .map(
            (item) => `
          <div class="queue-item" style="background:var(--bg)">
            <div class="row" style="justify-content:space-between;margin-bottom:4px">
              <span class="badge-kind">${kindLabel(item.kind)}</span>
              <span style="font-size:11px;color:var(--text-muted)">${formatShortDate(item.createdAt)}</span>
            </div>
            <div style="font-weight:700;font-size:13px">${escapeHtml(
              item.title || item.targetNoteTitle || "(無題)"
            )}</div>
            <div style="font-size:11.5px;color:var(--text-muted);margin:3px 0 6px">${escapeHtml(
              (item.bodyMarkdown || "").slice(0, 80)
            )}${item.attachments && item.attachments.length ? ` [画像 ${item.attachments.length}枚]` : ""}</div>
            <div class="row" style="justify-content:flex-end;gap:6px">
              <button type="button" class="mini-btn" data-edit-remote="${escapeHtml(
                item.fileName || item.id
              )}">編集</button>
              <button type="button" class="mini-btn" style="color:var(--danger)" data-del-remote="${escapeHtml(
                item.fileName || item.id
              )}">取り消し</button>
            </div>
          </div>`
          )
          .join("")}
      `;

      remoteEl.querySelectorAll("[data-edit-remote]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = btn.dataset.editRemote;
          const found = (state.cache.inboxItems || []).find(
            (x) => x.fileName === target || x.id === target
          );
          if (found) openEditInboxSheet("remote", found);
        });
      });

      remoteEl.querySelectorAll("[data-del-remote]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          if (!navigator.onLine) {
            showToast("オフラインのため取り消しできません");
            return;
          }
          const target = btn.dataset.delRemote;
          const found = (state.cache.inboxItems || []).find(
            (x) => x.fileName === target || x.id === target
          );
          const label = (found && (found.title || found.targetNoteTitle)) || "このメモ";
          if (!window.confirm(`Drive に送信済みのメモ「${label}」を本当に削除しますか？\nこの操作は取り消せません。`)) {
            return;
          }
          try {
            await callGas("delete_inbox_item", { fileName: target, id: target });
            state.cache.inboxItems = (state.cache.inboxItems || []).filter(
              (x) => x.fileName !== target && x.id !== target
            );
            await DB.kvSet("cache", state.cache);
            renderQueueAndInbox();
            showToast("送信済みメモを取り消しました");
          } catch (err) {
            showToast("取り消し失敗: " + err.message);
          }
        });
      });
    }
  }

  // =========================================================================
  // Save Regular Memo
  // =========================================================================

  function shouldAskConfirmPopup() {
    if (!state.config.promptWhenUnset) return false;
    return !state.compose.userTouchedMeta;
  }

  async function executeSaveRegularMemo(overrideDbId, overrideTags) {
    const titleInput = $("composeTitle").value.trim();
    const bodyInput = $("composeBody").value.trim();
    const atts = state.compose.attachments;

    if (!titleInput && !bodyInput && atts.length === 0) {
      showToast("メモ内容または画像を入力してください");
      return;
    }

    const dbId = overrideDbId || state.compose.dbId || "db-main";
    const tags = Array.isArray(overrideTags) ? overrideTags : [...state.compose.tags];
    const autoTitle =
      titleInput ||
      (bodyInput ? bodyInput.split("\n")[0].replace(/^#+\s*/, "").slice(0, 40) : "") ||
      `モバイルメモ (${formatShortDate(new Date().toISOString())})`;

    const item = {
      id: "mob-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
      kind: "new_note",
      createdAt: new Date().toISOString(),
      title: autoTitle,
      bodyMarkdown: bodyInput,
      targetDatabaseId: dbId,
      targetDatabaseName: getDbName(dbId),
      tags,
      attachments: atts.map((a) => ({
        base64: a.base64,
        mimeType: a.mimeType,
        caption: a.caption || "",
        source: a.source || "photo",
      })),
    };

    // Reset composer immediately for fast next note
    $("composeTitle").value = "";
    $("composeBody").value = "";
    state.compose.attachments = [];
    state.compose.userTouchedMeta = false;
    renderComposeAttachments();

    await enqueueAndTrySend(item);
  }

  function renderConfirmTags(selectedList) {
    const wrap = $("confirmTagChips");
    const sel = selectedList || state.compose.tags;
    const tags = filterTagsWithSelected(allAvailableTags(), sel, state.confirmTagQuery);
    wrap.innerHTML = tags
      .map((t) => {
        const active = sel.includes(t);
        return `<button type="button" class="chip ${active ? "selected" : ""}" data-confirm-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`;
      })
      .join("");
  }

  function renderEditInboxTags() {
    if (!state.editInbox) return;
    const wrap = $("editInboxTagChips");
    const sel = state.editInbox.tags || [];
    const tags = filterTagsWithSelected(allAvailableTags(), sel, state.editInbox.tagQuery);
    wrap.innerHTML =
      tags.length === 0
        ? `<span style="font-size:12px;color:var(--text-muted)">一致するタグがありません</span>`
        : tags
            .map((t) => {
              const active = sel.includes(t);
              return `<button type="button" class="chip ${active ? "selected" : ""}" data-edit-inbox-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`;
            })
            .join("");
  }

  function openEditInboxSheet(source, item) {
    const defaultDb = item.targetDatabaseId || (state.cache.databases[0] ? state.cache.databases[0].id : "db-main");
    state.editInbox = {
      source,
      original: item,
      dbId: defaultDb,
      tags: Array.isArray(item.tags) ? [...item.tags] : [],
      tagQuery: "",
    };
    renderDbSelect($("editInboxDbSelect"), defaultDb);
    if ($("editInboxTagSearch")) $("editInboxTagSearch").value = "";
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
    const dbName = getDbName(dbId).replace(/^\S+\s+/, "");
    const tags = [...state.editInbox.tags];

    if (source === "outbox") {
      const updated = {
        ...original,
        title: title || (bodyMarkdown ? bodyMarkdown.split("\n")[0].slice(0, 40) : "(無題)"),
        bodyMarkdown,
        targetDatabaseId: dbId,
        targetDatabaseName: dbName,
        tags,
      };
      await DB.outboxPut(updated);
      state.outbox = state.outbox.map((x) => (x.id === original.id ? updated : x));
      $("editInboxOverlay").classList.remove("open");
      state.editInbox = null;
      renderQueueAndInbox();
      showToast("未送信メモを更新しました");
      return;
    }

    if (!navigator.onLine) {
      showToast("オフラインのため送信済みメモを編集できません");
      return;
    }

    const saveBtn = $("saveEditInboxBtn");
    saveBtn.disabled = true;
    try {
      const payload = {
        fileName: original.fileName,
        id: original.id,
        title: title || original.title || "",
        bodyMarkdown,
        targetDatabaseId: dbId,
        targetDatabaseName: dbName,
        tags,
      };
      let updatedItem;
      try {
        const res = await callGas("update_inbox_item", payload);
        updatedItem = res.item || { ...original, ...payload };
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        const unsupported = /未対応のアクション|unknown_action/i.test(msg);
        if (!unsupported || (original.attachments && original.attachments.length > 0)) {
          throw new Error(
            unsupported
              ? "画像付き送信済みメモの編集には GAS (Code.gs) の再デプロイが必要です。"
              : msg
          );
        }
        const replacement = {
          ...original,
          title: payload.title,
          bodyMarkdown,
          targetDatabaseId: dbId,
          targetDatabaseName: dbName,
          tags,
        };
        const submitRes = await callGas("submit_item", replacement);
        if (original.fileName) {
          await callGas("delete_inbox_item", { fileName: original.fileName, id: original.id });
        }
        updatedItem = submitRes.item || { ...replacement, fileName: submitRes.fileName };
      }
      state.cache.inboxItems = (state.cache.inboxItems || []).map((x) =>
        x.fileName === original.fileName || x.id === original.id
          ? { ...x, ...updatedItem, fileName: updatedItem.fileName || x.fileName }
          : x
      );
      await DB.kvSet("cache", state.cache);
      $("editInboxOverlay").classList.remove("open");
      state.editInbox = null;
      renderQueueAndInbox();
      showToast("送信済みメモを更新しました");
    } catch (err) {
      showToast("更新失敗: " + err.message, 3200);
    } finally {
      saveBtn.disabled = false;
    }
  }

  function handleSaveMemoClick() {
    const titleInput = $("composeTitle").value.trim();
    const bodyInput = $("composeBody").value.trim();
    if (!titleInput && !bodyInput && state.compose.attachments.length === 0) {
      showToast("メモ内容または画像を入力してください");
      return;
    }

    if (shouldAskConfirmPopup()) {
      renderDbSelect($("confirmDbSelect"), state.compose.dbId);
      state.confirmTagQuery = "";
      if ($("confirmTagSearch")) $("confirmTagSearch").value = "";
      renderConfirmTags([...state.compose.tags]);
      $("confirmDestOverlay").classList.add("open");
      return;
    }

    executeSaveRegularMemo();
  }

  // =========================================================================
  // Rendering: DB Viewer & AI Search
  // =========================================================================

  function renderBrowseTab() {
    // DB chips
    const dbChips = $("browseDbChips");
    const dbs = state.cache.databases || [];
    dbChips.innerHTML =
      `<button type="button" class="chip ${state.browse.dbFilter === "ALL" ? "selected" : ""}" data-browse-db="ALL">すべて</button>` +
      dbs
        .map(
          (db) =>
            `<button type="button" class="chip ${
              state.browse.dbFilter === db.id ? "selected" : ""
            }" data-browse-db="${escapeHtml(db.id)}">${escapeHtml((db.icon || "🗂️") + " " + db.name)}</button>`
        )
        .join("");

    // Tag chips
    const tagChips = $("browseTagChips");
    const allTags = allAvailableTags();
    const selectedTag = state.browse.tagFilter !== "ALL" ? [state.browse.tagFilter] : [];
    const filteredBrowseTags = filterTagsWithSelected(allTags, selectedTag, state.browse.tagQuery);
    const browseList = state.browse.tagQuery.trim()
      ? filteredBrowseTags
      : filteredBrowseTags.slice(0, 25);
    tagChips.innerHTML =
      allTags.length === 0
        ? ""
        : `<button type="button" class="chip ${state.browse.tagFilter === "ALL" ? "selected" : ""}" data-browse-tag="ALL">全タグ</button>` +
          browseList
            .map(
              (t) =>
                `<button type="button" class="chip ${
                  state.browse.tagFilter === t ? "selected" : ""
                }" data-browse-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`
            )
            .join("");

    // Filter notes
    const q = state.browse.query.trim().toLowerCase();
    let filtered = (state.cache.notes || []).filter((n) => {
      if (state.browse.dbFilter !== "ALL" && n.databaseId !== state.browse.dbFilter) {
        return false;
      }
      if (state.browse.tagFilter !== "ALL" && !(n.tags || []).includes(state.browse.tagFilter)) {
        return false;
      }
      if (state.browse.aiMode && Array.isArray(state.browse.aiMatchedIds)) {
        return state.browse.aiMatchedIds.includes(n.id);
      }
      if (!q) return true;
      const hay = `${n.title || ""}\n${(n.tags || []).join(" ")}\n${n.contentMarkdown || ""}`.toLowerCase();
      return hay.includes(q);
    });

    $("browseCountLabel").textContent = `${filtered.length}件の公開ノート`;
    $("lastSyncedLabel").textContent = state.cache.syncedAt
      ? `同期: ${formatShortDate(state.cache.syncedAt)}`
      : "未同期";

    const listEl = $("notesCardList");
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="muted-box">${
        state.cache.notes.length === 0
          ? "まだ公開ノートが同期されていません。右上の ↻ で同期してください。"
          : "条件に一致するノートが見つかりませんでした。"
      }</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((n) => {
        const excerpt = String(n.contentMarkdown || "")
          .replace(/[#>*`]/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 110);
        const expBadge =
          n.experimentBlocks && n.experimentBlocks.length > 0
            ? `<span class="tag-mini" style="background:var(--accent-soft);color:var(--accent)">🧪 実験ブロック ${n.experimentBlocks.length}</span>`
            : "";
        return `
        <article class="note-card" data-open-note="${escapeHtml(n.id)}">
          <div class="note-card-head">
            <div class="note-card-title">${escapeHtml(n.icon || "📄")} ${escapeHtml(n.title)}</div>
            ${n.isFavorite ? `<span>⭐</span>` : ""}
          </div>
          ${excerpt ? `<div class="note-card-excerpt">${escapeHtml(excerpt)}</div>` : ""}
          <div class="note-card-foot">
            <div class="row-wrap">
              <span class="tag-mini">${escapeHtml(getDbName(n.databaseId))}</span>
              ${expBadge}
              ${(n.tags || [])
                .slice(0, 3)
                .map((t) => `<span class="tag-mini">#${escapeHtml(t)}</span>`)
                .join("")}
            </div>
            <span>${formatShortDate(n.updatedAt)}</span>
          </div>
        </article>`;
      })
      .join("");
  }

  async function executeAiSearch() {
    const query = $("searchInput").value.trim();
    if (!query) {
      showToast("AI検索したい質問やキーワードを入力してください");
      return;
    }
    if (!state.config.geminiApiKey) {
      showToast("⚙️ 設定で Gemini API キーを登録してください");
      return;
    }
    if (!navigator.onLine) {
      showToast("AI検索にはインターネット接続が必要です");
      return;
    }

    const box = $("aiAnswerBox");
    box.style.display = "block";
    box.textContent = "✨ Gemini が公開データベースを検索中...";

    try {
      const compactIndex = (state.cache.notes || []).slice(0, 80).map((n) => ({
        id: n.id,
        title: n.title,
        db: getDbName(n.databaseId),
        tags: n.tags || [],
        updatedAt: String(n.updatedAt || "").slice(0, 10),
        excerpt: String(n.contentMarkdown || "").slice(0, 260),
      }));

      const prompt = `あなたは研究ノート検索アシスタントです。以下の公開ノート一覧からユーザーの質問に関連するノートを特定し、簡潔な回答と該当ノートIDを JSON で返してください。
必ず以下のJSON形式のみで返答してください（コードブロック不要）:
{"answer": "簡潔な日本語回答", "matchedIds": ["note-id-1", "note-id-2"]}

ユーザーの質問: ${query}

公開ノート一覧:
${JSON.stringify(compactIndex)}`;

      const raw = await callGemini([{ text: prompt }]);
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        box.textContent = "✨ AI回答:\n" + (parsed.answer || raw);
        state.browse.aiMatchedIds = Array.isArray(parsed.matchedIds)
          ? parsed.matchedIds
          : null;
      } else {
        box.textContent = "✨ AI回答:\n" + raw;
        state.browse.aiMatchedIds = null;
      }
      renderBrowseTab();
    } catch (err) {
      box.textContent = "AI検索エラー: " + err.message;
    }
  }

  // =========================================================================
  // Note Detail & Floating Comment / Experiment Action Sheet
  // =========================================================================

  function openNoteDetail(noteId) {
    const note = (state.cache.notes || []).find((n) => n.id === noteId);
    if (!note) return;
    state.activeNote = note;

    $("detailTitle").textContent = `${note.icon || "📄"} ${note.title}`;
    $("detailMeta").innerHTML = `
      <span class="tag-mini">${escapeHtml(getDbName(note.databaseId))}</span>
      ${(note.tags || []).map((t) => `<span class="tag-mini">#${escapeHtml(t)}</span>`).join("")}
      <span>更新: ${formatShortDate(note.updatedAt)}</span>
    `;

    // 実験ブロック要約表示
    const expEl = $("detailExpBlocks");
    if (note.experimentBlocks && note.experimentBlocks.length > 0) {
      expEl.innerHTML = note.experimentBlocks
        .map((blk) => {
          if (blk.type === "exp_induction") {
            const sampleSummary = (blk.samples || [])
              .map((s) => escapeHtml(s.plasmidName))
              .join(", ");
            return `<div class="queue-item" style="background:var(--accent-soft);border-color:#c7d2fe">
              <div style="font-weight:700;font-size:12.5px;color:var(--accent)">📊 ${escapeHtml(blk.label)}</div>
              <div style="font-size:11.5px;color:var(--text-muted);margin-top:3px">サンプル: ${sampleSummary || "未登録"}</div>
            </div>`;
          }
          return `<div class="queue-item" style="background:var(--bg)">
            <div style="font-weight:700;font-size:12.5px">🧪 ${escapeHtml(blk.label)}</div>
          </div>`;
        })
        .join("");
    } else {
      expEl.innerHTML = "";
    }

    $("detailBody").textContent = note.contentMarkdown || "(本文なし)";
    $("noteDetailOverlay").classList.add("open");
  }

  function switchNoteActionMode(mode) {
    document.querySelectorAll("[data-action-mode]").forEach((btn) => {
      btn.classList.toggle("selected", btn.dataset.actionMode === mode);
    });
    $("modeCommentPane").style.display = mode === "comment" ? "block" : "none";
    $("modeExpOdPane").style.display = mode === "exp_od" ? "block" : "none";
    $("modeExpPhotoPane").style.display = mode === "exp_photo" ? "block" : "none";
  }

  function populateTargetNoteSelect(selectEl, selectedNoteId) {
    const notes = state.cache.notes || [];
    selectEl.innerHTML =
      `<option value="">（指定なし：PCで後から転記先を選択）</option>` +
      notes
        .slice(0, 100)
        .map(
          (n) =>
            `<option value="${escapeHtml(n.id)}" ${
              n.id === selectedNoteId ? "selected" : ""
            }>${escapeHtml((n.icon || "📄") + " " + n.title)}</option>`
        )
        .join("");
  }

  function populateOdBlocksAndSamples(noteId) {
    const note = (state.cache.notes || []).find((n) => n.id === noteId);
    const indBlocks =
      note && Array.isArray(note.experimentBlocks)
        ? note.experimentBlocks.filter((b) => b.type === "exp_induction")
        : [];

    const wrap = $("odTargetBlockWrap");
    const sel = $("odTargetBlockSelect");
    if (indBlocks.length > 0) {
      wrap.style.display = "block";
      sel.innerHTML = indBlocks
        .map((b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.label)}</option>`)
        .join("");
      fillOdSampleRows(indBlocks[0].samples || []);
    } else {
      wrap.style.display = "none";
      sel.innerHTML = "";
      fillOdSampleRows([{ plasmidName: "Sample #1" }, { plasmidName: "Sample #2" }]);
    }
  }

  function fillOdSampleRows(samples) {
    const tbody = $("odRowsBody");
    const rows =
      samples && samples.length > 0
        ? samples
        : [{ plasmidName: "Sample #1" }];
    tbody.innerHTML = rows
      .map(
        (s) => `
      <tr>
        <td><input type="text" class="od-sample-name" value="${escapeHtml(s.plasmidName || "")}" placeholder="サンプル名" /></td>
        <td><input type="number" step="0.001" inputmode="decimal" class="od-sample-val" placeholder="0.60" /></td>
        <td style="text-align:center"><button type="button" class="mini-btn od-del-row">✕</button></td>
      </tr>`
      )
      .join("");
    tbody.querySelectorAll(".od-del-row").forEach((btn) => {
      btn.addEventListener("click", () => btn.closest("tr").remove());
    });
  }

  function populateExpPhotoBlocks(noteId) {
    const note = (state.cache.notes || []).find((n) => n.id === noteId);
    const blocks =
      note && Array.isArray(note.experimentBlocks)
        ? note.experimentBlocks.filter((b) =>
            ["exp_pcr", "exp_cpcr", "exp_wb", "exp_cbb", "exp_sds_page"].includes(b.type)
          )
        : [];
    const sel = $("expPhotoBlockSelect");
    sel.innerHTML =
      `<option value="">ノート末尾に通常画像ブロックとして追加</option>` +
      blocks
        .map(
          (b) =>
            `<option value="${escapeHtml(b.id)}|${escapeHtml(b.type)}|${escapeHtml(b.label)}">🧪 ${escapeHtml(b.label)}</option>`
        )
        .join("");
  }

  function openNoteActionSheet(initialMode, targetNote) {
    const note = targetNote || null;
    state.activeNote = note;

    const banner = $("noteActionTargetBanner");
    if (note) {
      banner.style.display = "block";
      banner.textContent = `📌 対象ノート: ${note.icon || "📄"} ${note.title}`;
      $("noteActionTitle").textContent = "ノートへ追記・実験記録";
    } else {
      banner.style.display = "none";
      $("noteActionTitle").textContent = "🧪 実験記録テンプレ";
    }

    // Prepare OD & Photo target selectors
    const noteId = note ? note.id : "";
    populateTargetNoteSelect($("odTargetNoteSelect"), noteId);
    populateOdBlocksAndSamples(noteId);
    populateTargetNoteSelect($("expPhotoNoteSelect"), noteId);
    populateExpPhotoBlocks(noteId);

    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    if (!$("odTimeLabel").value) {
      $("odTimeLabel").value = `${hhmm}`;
    }

    switchNoteActionMode(initialMode);
    $("noteActionOverlay").classList.add("open");
  }

  // =========================================================================
  // Sketch Canvas
  // =========================================================================

  let sketchCtx = null;
  let sketchDrawing = false;
  let sketchColor = "#22211e";
  let sketchSize = 3;

  function initSketchCanvas() {
    const canvas = $("sketchCanvas");
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(300, Math.floor(rect.width * dpr));
    canvas.height = Math.max(240, Math.floor(rect.height * dpr));
    sketchCtx = canvas.getContext("2d");
    sketchCtx.scale(dpr, dpr);
    sketchCtx.fillStyle = "#ffffff";
    sketchCtx.fillRect(0, 0, rect.width, rect.height);
    sketchCtx.lineCap = "round";
    sketchCtx.lineJoin = "round";
  }

  function openSketchModal(target) {
    state.sketchTarget = target;
    $("sketchCaption").value = "";
    $("sketchOverlay").classList.add("open");
    requestAnimationFrame(initSketchCanvas);
  }

  function bindSketchEvents() {
    const canvas = $("sketchCanvas");
    const getPos = (e) => {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };
    canvas.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (!sketchCtx) return;
      sketchDrawing = true;
      const p = getPos(e);
      sketchCtx.beginPath();
      sketchCtx.moveTo(p.x, p.y);
      sketchCtx.strokeStyle = sketchColor;
      sketchCtx.lineWidth = sketchColor === "#ffffff" ? 16 : sketchSize;
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!sketchDrawing || !sketchCtx) return;
      e.preventDefault();
      const p = getPos(e);
      sketchCtx.lineTo(p.x, p.y);
      sketchCtx.stroke();
    });
    const endDraw = () => {
      sketchDrawing = false;
    };
    canvas.addEventListener("pointerup", endDraw);
    canvas.addEventListener("pointercancel", endDraw);

    document.querySelectorAll(".sketch-color").forEach((btn) => {
      btn.addEventListener("click", () => {
        sketchColor = btn.dataset.color;
        showToast(sketchColor === "#ffffff" ? "消しゴムモード" : "ペン色を変更しました", 1000);
      });
    });

    $("clearSketchBtn").addEventListener("click", initSketchCanvas);

    $("saveSketchBtn").addEventListener("click", () => {
      const dataUrl = canvas.toDataURL("image/png");
      const att = {
        id: "sk-" + Date.now(),
        mimeType: "image/png",
        dataUrl,
        base64: dataUrl.split(",")[1],
        caption: $("sketchCaption").value.trim() || "手書きメモ",
        source: "sketch",
      };
      if (state.sketchTarget === "comment") {
        state.commentAttachments.push(att);
        renderCommentAttachments();
      } else {
        state.compose.attachments.push(att);
        renderComposeAttachments();
      }
      $("sketchOverlay").classList.remove("open");
      showToast("✏️ 手書き画像を添付しました");
    });
  }

  // =========================================================================
  // Settings Modal
  // =========================================================================

  function openSettings() {
    $("cfgGasUrl").value = state.config.gasUrl || "";
    $("cfgToken").value = state.config.token || "";
    $("cfgGeminiKey").value = state.config.geminiApiKey || "";
    renderDbSelect($("cfgDefaultDb"), state.config.defaultDbId || state.compose.dbId);
    $("cfgDefaultTags").value = (state.config.defaultTags || []).join(", ");
    $("cfgPromptUnset").checked = Boolean(state.config.promptWhenUnset);
    $("settingsStatusText").textContent = state.cache.syncedAt
      ? `最終同期: ${formatShortDate(state.cache.syncedAt)} / 公開ノート ${state.cache.notes.length}件キャッシュ済み`
      : "まだ Google Drive と接続されていません。";
    $("settingsOverlay").classList.add("open");
  }

  async function saveSettingsAndTest() {
    state.config = {
      gasUrl: $("cfgGasUrl").value.trim(),
      token: $("cfgToken").value.trim(),
      geminiApiKey: $("cfgGeminiKey").value.trim(),
      defaultDbId: $("cfgDefaultDb").value,
      defaultTags: $("cfgDefaultTags")
        .value.split(/[,、]/)
        .map((s) => s.trim())
        .filter(Boolean),
      promptWhenUnset: $("cfgPromptUnset").checked,
    };

    await DB.kvSet("config", state.config);

    if (state.config.defaultDbId) {
      state.compose.dbId = state.config.defaultDbId;
    }
    state.compose.tags = [...state.config.defaultTags];
    renderComposeMeta();

    if (!state.config.gasUrl || !state.config.token) {
      $("settingsStatusText").textContent =
        "設定を保存しました（GAS URL と秘密トークンを入力すると Drive 同期できます）。";
      showToast("設定を保存しました");
      return;
    }

    $("settingsStatusText").textContent = "🔄 GAS へ接続テスト中...";
    try {
      const ping = await callGas("ping");
      $("settingsStatusText").textContent = `✅ 接続成功！ (${ping.folderPath}) データを同期中...`;
      await syncFromDrive(true);
      $("settingsStatusText").textContent = `✅ 同期完了！ 公開ノート ${state.cache.notes.length}件・DB ${state.cache.databases.length}個を取得しました。`;
      showToast("✅ 接続＆同期に成功しました");
      renderDbSelect($("cfgDefaultDb"), state.config.defaultDbId || state.compose.dbId);
    } catch (err) {
      $("settingsStatusText").textContent = "❌ 接続エラー: " + err.message;
      showToast("接続テスト失敗", 3000);
    }
  }

  // =========================================================================
  // Master Render & Event Bindings
  // =========================================================================

  function renderAll() {
    updateNetworkBadge();
    renderComposeMeta();
    renderComposeAttachments();
    renderQueueAndInbox();
    renderBrowseTab();
  }

  function bindEvents() {
    // Tabs
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.tab;
        document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
        $("tabCompose").classList.toggle("active", tab === "compose");
        $("tabBrowse").classList.toggle("active", tab === "browse");
      });
    });

    // Topbar
    $("syncBtn").addEventListener("click", () => syncFromDrive(false));
    $("queueBadgeBtn").addEventListener("click", () => flushOutbox(false));
    $("flushQueueBtn").addEventListener("click", () => flushOutbox(false));
    $("settingsBtn").addEventListener("click", openSettings);
    $("closeSettingsBtn").addEventListener("click", () => $("settingsOverlay").classList.remove("open"));
    $("saveSettingsBtn").addEventListener("click", saveSettingsAndTest);

    // Compose DB & Tags
    $("composeDbSelect").addEventListener("change", (e) => {
      state.compose.dbId = e.target.value;
      state.compose.userTouchedMeta = true;
    });
    $("composeTagSearch").addEventListener("input", (e) => {
      state.compose.tagQuery = e.target.value;
      renderComposeMeta();
    });
    $("composeTagChips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-compose-tag]");
      if (!btn) return;
      const t = btn.dataset.composeTag;
      if (state.compose.tags.includes(t)) {
        state.compose.tags = state.compose.tags.filter((x) => x !== t);
      } else {
        state.compose.tags.push(t);
      }
      state.compose.userTouchedMeta = true;
      renderComposeMeta();
    });
    $("addCustomTagBtn").addEventListener("click", () => {
      const tag = window.prompt("追加するタグ名を入力してください");
      if (tag && tag.trim()) {
        const clean = tag.trim().replace(/^#/, "");
        if (!state.compose.tags.includes(clean)) {
          state.compose.tags.push(clean);
        }
        state.compose.userTouchedMeta = true;
        renderComposeMeta();
      }
    });

    // Compose Tools
    $("voiceBtn").addEventListener("click", () => toggleVoiceInput("composeBody", "voiceBtn"));
    $("cameraBtn").addEventListener("click", () => $("cameraFileInput").click());
    $("galleryBtn").addEventListener("click", () => $("galleryFileInput").click());
    $("sketchBtn").addEventListener("click", () => openSketchModal("compose"));
    $("openExpOdBtn").addEventListener("click", () => openNoteActionSheet("exp_od", null));
    $("openExpPhotoBtn").addEventListener("click", () => openNoteActionSheet("exp_photo", null));

    const handlePhotoInputs = async (files, targetArr, renderFn) => {
      for (const file of Array.from(files || [])) {
        try {
          const compressed = await compressImageFile(file);
          targetArr.push(compressed);
        } catch (err) {
          showToast(err.message);
        }
      }
      renderFn();
    };

    $("cameraFileInput").addEventListener("change", async (e) => {
      await handlePhotoInputs(e.target.files, state.compose.attachments, renderComposeAttachments);
      e.target.value = "";
    });
    $("galleryFileInput").addEventListener("change", async (e) => {
      await handlePhotoInputs(e.target.files, state.compose.attachments, renderComposeAttachments);
      e.target.value = "";
    });

    $("saveMemoBtn").addEventListener("click", handleSaveMemoClick);

    // Confirm Destination Popup
    $("closeConfirmDestBtn").addEventListener("click", () => $("confirmDestOverlay").classList.remove("open"));
    $("cancelConfirmDestBtn").addEventListener("click", () => $("confirmDestOverlay").classList.remove("open"));
    $("confirmTagSearch").addEventListener("input", (e) => {
      const selected = Array.from(
        $("confirmTagChips").querySelectorAll(".chip.selected")
      ).map((el) => el.dataset.confirmTag);
      state.confirmTagQuery = e.target.value;
      renderConfirmTags(selected);
    });
    $("confirmTagChips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-confirm-tag]");
      if (btn) btn.classList.toggle("selected");
    });
    $("proceedConfirmDestBtn").addEventListener("click", async () => {
      const pickedDb = $("confirmDbSelect").value;
      const pickedTags = Array.from(
        $("confirmTagChips").querySelectorAll(".chip.selected")
      ).map((el) => el.dataset.confirmTag);
      $("confirmDestOverlay").classList.remove("open");
      await executeSaveRegularMemo(pickedDb, pickedTags);
    });

    // Edit Inbox Sheet
    $("closeEditInboxBtn").addEventListener("click", () => {
      state.editInbox = null;
      $("editInboxOverlay").classList.remove("open");
    });
    $("cancelEditInboxBtn").addEventListener("click", () => {
      state.editInbox = null;
      $("editInboxOverlay").classList.remove("open");
    });
    $("editInboxTagSearch").addEventListener("input", (e) => {
      if (!state.editInbox) return;
      state.editInbox.tagQuery = e.target.value;
      renderEditInboxTags();
    });
    $("editInboxTagChips").addEventListener("click", (e) => {
      if (!state.editInbox) return;
      const btn = e.target.closest("[data-edit-inbox-tag]");
      if (!btn) return;
      const t = btn.dataset.editInboxTag;
      if (state.editInbox.tags.includes(t)) {
        state.editInbox.tags = state.editInbox.tags.filter((x) => x !== t);
      } else {
        state.editInbox.tags.push(t);
      }
      renderEditInboxTags();
    });
    $("saveEditInboxBtn").addEventListener("click", saveEditedInboxItem);

    // Browse & Search
    $("browseTagSearch").addEventListener("input", (e) => {
      state.browse.tagQuery = e.target.value;
      renderBrowseTab();
    });
    $("searchInput").addEventListener("input", (e) => {
      state.browse.query = e.target.value;
      if (!state.browse.aiMode) {
        renderBrowseTab();
      }
    });
    $("searchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && state.browse.aiMode) {
        executeAiSearch();
      }
    });
    $("aiSearchToggleBtn").addEventListener("click", () => {
      state.browse.aiMode = !state.browse.aiMode;
      $("aiSearchToggleBtn").classList.toggle("active", state.browse.aiMode);
      $("aiSearchRunRow").style.display = state.browse.aiMode ? "block" : "none";
      if (!state.browse.aiMode) {
        state.browse.aiMatchedIds = null;
        $("aiAnswerBox").style.display = "none";
        renderBrowseTab();
      }
    });
    $("runAiSearchBtn").addEventListener("click", executeAiSearch);

    $("browseDbChips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-browse-db]");
      if (!btn) return;
      state.browse.dbFilter = btn.dataset.browseDb;
      renderBrowseTab();
    });
    $("browseTagChips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-browse-tag]");
      if (!btn) return;
      state.browse.tagFilter = btn.dataset.browseTag;
      renderBrowseTab();
    });
    $("notesCardList").addEventListener("click", (e) => {
      const card = e.target.closest("[data-open-note]");
      if (!card) return;
      openNoteDetail(card.dataset.openNote);
    });

    // Note Detail & Comment/Experiment Sheet
    $("closeDetailBtn").addEventListener("click", () => $("noteDetailOverlay").classList.remove("open"));
    $("openNoteCommentFab").addEventListener("click", () => {
      openNoteActionSheet("comment", state.activeNote);
    });
    $("closeNoteActionBtn").addEventListener("click", () => $("noteActionOverlay").classList.remove("open"));

    document.querySelectorAll("[data-action-mode]").forEach((btn) => {
      btn.addEventListener("click", () => switchNoteActionMode(btn.dataset.actionMode));
    });

    // Comment mode tools
    $("commentVoiceBtn").addEventListener("click", () => toggleVoiceInput("commentBody", "commentVoiceBtn"));
    $("commentCameraBtn").addEventListener("click", () => $("commentCameraInput").click());
    $("commentGalleryBtn").addEventListener("click", () => $("commentGalleryInput").click());
    $("commentSketchBtn").addEventListener("click", () => openSketchModal("comment"));
    $("commentCameraInput").addEventListener("change", async (e) => {
      await handlePhotoInputs(e.target.files, state.commentAttachments, renderCommentAttachments);
      e.target.value = "";
    });
    $("commentGalleryInput").addEventListener("change", async (e) => {
      await handlePhotoInputs(e.target.files, state.commentAttachments, renderCommentAttachments);
      e.target.value = "";
    });

    $("submitCommentBtn").addEventListener("click", async () => {
      const text = $("commentBody").value.trim();
      if (!text && state.commentAttachments.length === 0) {
        showToast("コメントまたは画像を入力してください");
        return;
      }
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
        attachments: state.commentAttachments.map((a) => ({
          base64: a.base64,
          mimeType: a.mimeType,
          caption: a.caption || "",
          source: a.source || "photo",
        })),
      };
      $("commentBody").value = "";
      state.commentAttachments = [];
      renderCommentAttachments();
      $("noteActionOverlay").classList.remove("open");
      await enqueueAndTrySend(item);
    });

    // Experiment OD mode
    $("odTargetNoteSelect").addEventListener("change", (e) => {
      populateOdBlocksAndSamples(e.target.value);
    });
    $("odTargetBlockSelect").addEventListener("change", (e) => {
      const note = (state.cache.notes || []).find((n) => n.id === $("odTargetNoteSelect").value);
      const blk = note?.experimentBlocks?.find((b) => b.id === e.target.value);
      if (blk && blk.samples) fillOdSampleRows(blk.samples);
    });
    $("odNowBtn").addEventListener("click", () => {
      const now = new Date();
      $("odTimeLabel").value = `${String(now.getHours()).padStart(2, "0")}:${String(
        now.getMinutes()
      ).padStart(2, "0")}`;
    });
    $("odAddRowBtn").addEventListener("click", () => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><input type="text" class="od-sample-name" placeholder="サンプル名" /></td>
        <td><input type="number" step="0.001" inputmode="decimal" class="od-sample-val" placeholder="0.60" /></td>
        <td style="text-align:center"><button type="button" class="mini-btn od-del-row">✕</button></td>`;
      tr.querySelector(".od-del-row").addEventListener("click", () => tr.remove());
      $("odRowsBody").appendChild(tr);
    });
    $("submitExpOdBtn").addEventListener("click", async () => {
      const timeLabel = $("odTimeLabel").value.trim();
      const temperature = $("odTempInput").value.trim() || "37℃";
      const entries = [];
      $("odRowsBody")
        .querySelectorAll("tr")
        .forEach((tr) => {
          const sampleName = tr.querySelector(".od-sample-name").value.trim();
          const od600 = tr.querySelector(".od-sample-val").value.trim();
          if (sampleName && od600 !== "") {
            entries.push({ sampleName, od600 });
          }
        });

      if (!timeLabel || entries.length === 0) {
        showToast("時刻ラベルと1件以上の OD600 数値を入力してください");
        return;
      }

      const targetNoteId = $("odTargetNoteSelect").value;
      const targetNote = (state.cache.notes || []).find((n) => n.id === targetNoteId);
      const targetBlockId = $("odTargetBlockSelect").value || "";
      const noteMemo = $("odMemoInput").value.trim();

      const mdLines = [
        `### 過剰発現 OD600 記録 (${timeLabel} / ${temperature})`,
        ...entries.map((e) => `- **${e.sampleName}**: OD600 = \`${e.od600}\``),
      ];
      if (noteMemo) mdLines.push(`\n備考: ${noteMemo}`);

      const item = {
        id: "mob-od-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        kind: "exp_induction_od",
        createdAt: new Date().toISOString(),
        title: `OD600 (${timeLabel})${targetNote ? " - " + targetNote.title : ""}`,
        bodyMarkdown: mdLines.join("\n"),
        targetDatabaseId: targetNote ? targetNote.databaseId : state.compose.dbId,
        targetDatabaseName: getDbName(targetNote ? targetNote.databaseId : state.compose.dbId),
        targetNoteId: targetNoteId,
        targetNoteTitle: targetNote ? targetNote.title : "",
        targetBlockId: targetBlockId,
        targetBlockType: "exp_induction",
        inductionPayload: {
          timeLabel,
          temperature,
          entries,
          note: noteMemo,
        },
        tags: ["過剰発現", "OD600"],
        attachments: [],
      };

      $("odMemoInput").value = "";
      $("noteActionOverlay").classList.remove("open");
      await enqueueAndTrySend(item);
    });

    // Experiment Photo mode
    $("expPhotoNoteSelect").addEventListener("change", (e) => {
      populateExpPhotoBlocks(e.target.value);
    });
    $("expPhotoCameraBtn").addEventListener("click", () => $("expPhotoCameraInput").click());
    $("expPhotoGalleryBtn").addEventListener("click", () => $("expPhotoGalleryInput").click());

    const handleExpPhotoSelect = async (files) => {
      const f = files && files[0];
      if (!f) return;
      try {
        state.expPhotoAttachment = await compressImageFile(f);
        $("expPhotoPreviewWrap").innerHTML = `
          <div class="att-item">
            <img class="att-thumb" style="width:96px;height:96px" src="${state.expPhotoAttachment.dataUrl}" alt="実験写真" />
            <div class="att-meta">
              <div style="font-size:12px;font-weight:700">撮影・圧縮完了</div>
              <button type="button" id="expPhotoOcrBtn" class="mini-btn" style="align-self:flex-start">🔎 AI OCRで注釈へ読取</button>
            </div>
          </div>`;
        $("expPhotoOcrBtn").addEventListener("click", () =>
          runPhotoOcr(state.expPhotoAttachment, "expPhotoCaption")
        );
      } catch (err) {
        showToast(err.message);
      }
    };
    $("expPhotoCameraInput").addEventListener("change", async (e) => {
      await handleExpPhotoSelect(e.target.files);
      e.target.value = "";
    });
    $("expPhotoGalleryInput").addEventListener("change", async (e) => {
      await handleExpPhotoSelect(e.target.files);
      e.target.value = "";
    });

    $("submitExpPhotoBtn").addEventListener("click", async () => {
      if (!state.expPhotoAttachment) {
        showToast("まず実験写真を撮影または選択してください");
        return;
      }
      const targetNoteId = $("expPhotoNoteSelect").value;
      const targetNote = (state.cache.notes || []).find((n) => n.id === targetNoteId);
      const rawBlockVal = $("expPhotoBlockSelect").value || "";
      const [targetBlockId = "", targetBlockType = "image", targetBlockLabel = ""] =
        rawBlockVal.split("|");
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
        tags: ["実験写真"],
        attachments: [
          {
            base64: state.expPhotoAttachment.base64,
            mimeType: state.expPhotoAttachment.mimeType,
            caption,
            source: "photo",
          },
        ],
      };

      state.expPhotoAttachment = null;
      $("expPhotoPreviewWrap").innerHTML = "";
      $("expPhotoCaption").value = "";
      $("noteActionOverlay").classList.remove("open");
      await enqueueAndTrySend(item);
    });

    // Sketch
    $("closeSketchBtn").addEventListener("click", () => $("sketchOverlay").classList.remove("open"));
    bindSketchEvents();

    // Online/Offline listeners
    window.addEventListener("online", () => {
      updateNetworkBadge();
      flushOutbox(false);
    });
    window.addEventListener("offline", updateNetworkBadge);
  }

  // =========================================================================
  // Bootstrap (<0.2s offline-first boot)
  // =========================================================================

  async function init() {
    if ("serviceWorker" in navigator) {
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

    state.compose.dbId =
      state.config.defaultDbId ||
      (state.cache.databases[0] ? state.cache.databases[0].id : "db-main");
    state.compose.tags = [...(state.config.defaultTags || [])];

    bindEvents();
    renderAll();

    // バックグラウンド同期（初期表示を一切ブロックしない）
    if (navigator.onLine && state.config.gasUrl && state.config.token) {
      syncFromDrive(true);
    }
  }

  init();
})();
