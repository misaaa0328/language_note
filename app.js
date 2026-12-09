import { pinyin } from "https://cdn.jsdelivr.net/npm/pinyin-pro@3.29.5/+esm";

// Claude は「APIキーを持っている人向けのオプション」なので、選ばれたときだけ読み込む
let Anthropic = null;
async function loadAnthropic() {
  if (!Anthropic) {
    Anthropic = (await import("https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.13.0/+esm")).default;
  }
  return Anthropic;
}

// ---------- 言語設定 ----------
const LANGS = {
  zh: { name: "中国語", speech: "zh-CN", code: "zh", reading: "ピンイン（声調記号付き）", example: "例：駅はどこですか？" },
  ko: { name: "韓国語", speech: "ko-KR", code: "ko", reading: "カタカナ読み", example: "例：これはいくらですか？" },
  es: { name: "スペイン語", speech: "es-ES", code: "es", reading: "カタカナ読み", example: "例：おすすめの料理は何ですか？" },
};

// ---------- 読み方（AIなしで自動生成） ----------
// 韓国語：ハングルを1文字ずつローマ字にする（連音などの発音変化は反映しない目安）
const KO_INITIAL = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const KO_MEDIAL = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"];
const KO_FINAL = ["", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"];
function romanizeKorean(text) {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) - 0xac00;
    if (c < 0 || c > 11171) { out += ch; continue; }
    out += KO_INITIAL[Math.floor(c / 588)] + KO_MEDIAL[Math.floor((c % 588) / 28)] + KO_FINAL[c % 28];
  }
  return out;
}

function makeReading(text, langKey) {
  if (langKey === "zh") return pinyin(text, { nonZh: "consecutive" });
  if (langKey === "ko") return romanizeKorean(text);
  return ""; // スペイン語はほぼ綴りどおりに読むため省略
}

// ---------- 無料の自動翻訳（AI不使用） ----------
// 1) Chrome などに内蔵された翻訳機能（端末内で翻訳。キー不要・通信なし）
async function translateBuiltIn(text, langKey) {
  if (!("Translator" in self)) return null;
  const opts = { sourceLanguage: "ja", targetLanguage: LANGS[langKey].code };
  const availability = await Translator.availability(opts);
  if (availability === "unavailable") return null;
  const translator = await Translator.create(opts);
  return await translator.translate(text);
}

// 2) MyMemory 無料翻訳サービス（キー不要・1日あたりの文字数に上限あり）
async function translateMyMemory(text, langKey) {
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=ja|${LANGS[langKey].speech}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`翻訳サービスに接続できませんでした（${res.status}）`);
  const data = await res.json();
  if (data.quotaFinished || data.responseStatus === 429) {
    throw new Error("今日の無料翻訳の上限に達しました。明日もう一度お試しください。");
  }
  const t = data.responseData?.translatedText;
  if (data.responseStatus !== 200 || !t || t.startsWith("MYMEMORY WARNING")) {
    throw new Error("翻訳できませんでした。短い文にして試してください。");
  }
  return t;
}

async function translateFree(text, langKey) {
  try {
    const t = await translateBuiltIn(text, langKey);
    if (t) return { translation: t, engine: "ブラウザ内蔵の翻訳" };
  } catch {
    // 内蔵翻訳が使えない場合は下の翻訳サービスへ
  }
  return { translation: await translateMyMemory(text, langKey), engine: "MyMemory 無料翻訳" };
}

// ---------- 保存 ----------
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  },
};

let items = store.get("items", []);
let lang = store.get("lang", "zh");
const $ = (id) => document.getElementById(id);

// ---------- タブ ----------
function showTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === name));
}
document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));

// ---------- 言語切替 ----------
$("lang").value = lang;
function applyLang() {
  const L = LANGS[lang];
  $("ask-label").textContent = `日本語で入力すると、${L.name}で何と言うかを自動で翻訳します`;
  $("ask-input").placeholder = L.example;
  $("ask-btn").textContent = `${L.name}で何と言う？`;
  renderList();
}
$("lang").addEventListener("change", (e) => {
  lang = e.target.value;
  store.set("lang", lang);
  $("result").hidden = true;
  applyLang();
});

// ---------- AI ----------
const RESULT_SCHEMA = {
  type: "object",
  properties: {
    translation: { type: "string", description: "訳文（自然でよく使われる言い方）" },
    reading: { type: "string", description: "読み方" },
    notes: { type: "string", description: "日本語での短い解説" },
    alternatives: { type: "array", items: { type: "string" }, description: "別の言い方（0〜2個）" },
  },
  required: ["translation", "reading", "notes", "alternatives"],
  additionalProperties: false,
};

function systemPrompt(L) {
  return `あなたは日本語話者向けの${L.name}の先生です。
ユーザーが日本語で入力した文や単語を、${L.name}で自然に言う表現に訳してください。
- translation: ネイティブが日常でよく使う自然な${L.name}の表現を1つ。
- reading: ${L.reading}。
- notes: 学習者に役立つポイント（語順、ニュアンス、丁寧さなど）を日本語で2〜3文以内。
- alternatives: 場面によって使える別の言い方があれば最大2つ（「表現 — 日本語での補足」の形）。なければ空配列。
入力が「〜は${L.name}で何と言う？」のような質問形式でも、訳したい部分を判断して答えてください。`;
}

let engine = store.get("engine", "free");

async function translate(text, langKey) {
  if (engine === "claude") {
    const r = await askAI(text, langKey);
    return { ...r, engine: "Claude" };
  }
  const r = await translateFree(text, langKey);
  return { ...r, reading: makeReading(r.translation, langKey), notes: "", alternatives: [] };
}

async function askAI(text, langKey) {
  const apiKey = store.get("apiKey", "");
  if (!apiKey) throw new Error("NO_KEY");
  await loadAnthropic();
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const L = LANGS[langKey];

  const response = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: {
      effort: "low",
      format: { type: "json_schema", schema: RESULT_SCHEMA },
    },
    system: systemPrompt(L),
    messages: [{ role: "user", content: text }],
  });

  if (response.stop_reason === "refusal") {
    throw new Error("この内容には回答できませんでした。別の表現で試してください。");
  }
  const textBlock = response.content.find((b) => b.type === "text");
  if (!textBlock) throw new Error("AIから回答を取得できませんでした。");
  return JSON.parse(textBlock.text);
}

function errorMessage(err) {
  if (err.message === "NO_KEY") return "API キーが未設定です。「設定」タブで登録するか、翻訳方法を「無料の自動翻訳」にしてください。";
  if (err instanceof TypeError && err.message.includes("fetch")) return "通信エラーです。ネットワーク接続を確認してください。";
  if (!Anthropic) return err.message || String(err);
  if (err instanceof Anthropic.AuthenticationError) return "API キーが正しくありません。「設定」タブで確認してください。";
  if (err instanceof Anthropic.RateLimitError) return "リクエストが多すぎます。少し待ってから再度お試しください。";
  if (err instanceof Anthropic.APIConnectionError) return "通信エラーです。ネットワーク接続を確認してください。";
  if (err instanceof Anthropic.APIError) return `API エラー（${err.status ?? "?"}）：${err.message}`;
  if (err instanceof SyntaxError) return "AIの回答の読み取りに失敗しました。もう一度お試しください。";
  return err.message || String(err);
}

$("ask-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("ask-input").value.trim();
  if (!text) return;
  const btn = $("ask-btn");
  const askedLang = lang;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> 翻訳中…';
  $("ask-error").hidden = true;
  $("result").hidden = true;

  try {
    const r = await translate(text, askedLang);
    const item = {
      engine: r.engine,
      id: crypto.randomUUID(),
      lang: askedLang,
      source: text,
      target: r.translation,
      reading: r.reading,
      notes: r.notes,
      alternatives: r.alternatives || [],
      createdAt: Date.now(),
    };
    let added = false;
    if ($("auto-add").checked) {
      items.unshift(item);
      store.set("items", items);
      added = true;
      renderList();
    }
    renderResult(item, added);
    $("ask-input").value = "";
  } catch (err) {
    $("ask-error").textContent = errorMessage(err);
    $("ask-error").hidden = false;
  } finally {
    btn.disabled = false;
    applyLang();
  }
});

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderResult(item, added) {
  const box = $("result");
  box.replaceChildren();

  const main = el("div", "result-main");
  const play = el("button", "icon-btn", "🔊");
  play.title = "音声で聞く";
  play.addEventListener("click", () => speak(item.target, item.lang));
  const texts = el("div");
  texts.append(el("div", "target", item.target));
  if (item.reading) texts.append(el("div", "reading", item.reading));
  main.append(play, texts);

  box.append(el("div", "source", `「${item.source}」`), main);
  if (item.notes) box.append(el("div", "notes", item.notes));
  if (item.alternatives.length) {
    const ul = el("ul", "alts");
    item.alternatives.forEach((a) => ul.append(el("li", "", a)));
    box.append(el("div", "hint", "別の言い方"), ul);
  }
  if (item.engine) box.append(el("div", "hint", `翻訳：${item.engine}`));
  if (added) {
    box.append(el("div", "added", "✓ リストに追加しました"));
  } else {
    const addBtn = el("button", "small", "＋ リストに追加");
    addBtn.addEventListener("click", () => {
      items.unshift(item);
      store.set("items", items);
      renderList();
      addBtn.replaceWith(el("div", "added", "✓ リストに追加しました"));
    });
    box.append(addBtn);
  }
  box.hidden = false;
}

// ---------- リスト ----------
function currentItems() {
  return items.filter((i) => i.lang === lang);
}

function renderList() {
  const list = currentItems();
  const ul = $("items");
  ul.replaceChildren();
  list.forEach((item) => {
    const li = el("li");
    li.dataset.id = item.id;
    const play = el("button", "icon-btn", "🔊");
    play.title = "音声で聞く";
    play.addEventListener("click", () => speak(item.target, item.lang));
    const body = el("div", "body");
    body.append(el("div", "target", item.target));
    if (item.reading) body.append(el("div", "reading", item.reading));
    body.append(el("div", "source", item.source));
    if (item.notes) body.title = item.notes;
    const del = el("button", "link-btn", "削除");
    del.addEventListener("click", () => {
      items = items.filter((i) => i.id !== item.id);
      store.set("items", items);
      renderList();
    });
    li.append(play, body, del);
    ul.append(li);
  });
  $("list-empty").hidden = list.length > 0;
  $("list-badge").textContent = list.length || "";
}

// ---------- 音声 ----------
let rate = store.get("rate", 0.9);
$("rate").value = rate;
$("rate-val").textContent = rate;
$("rate").addEventListener("input", (e) => {
  rate = Number(e.target.value);
  $("rate-val").textContent = rate;
  store.set("rate", rate);
});

let voices = [];
function loadVoices() { voices = speechSynthesis.getVoices(); }
loadVoices();
speechSynthesis.addEventListener?.("voiceschanged", loadVoices);

function pickVoice(code) {
  const base = code.split("-")[0];
  return voices.find((v) => v.lang.replace("_", "-") === code) || voices.find((v) => v.lang.startsWith(base));
}

function speak(text, langKey) {
  return new Promise((resolve) => {
    if (!("speechSynthesis" in window)) {
      alert("このブラウザは音声読み上げに対応していません。");
      return resolve();
    }
    const code = LANGS[langKey].speech;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = code;
    u.rate = rate;
    const v = pickVoice(code);
    if (v) u.voice = v;
    u.onend = u.onerror = () => resolve();
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  });
}

let playingAll = false;
$("play-all").addEventListener("click", async () => {
  if (playingAll) return;
  playingAll = true;
  for (const item of currentItems()) {
    if (!playingAll) break;
    const li = document.querySelector(`li[data-id="${item.id}"]`);
    li?.classList.add("playing");
    li?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    await speak(item.target, item.lang);
    li?.classList.remove("playing");
    await new Promise((r) => setTimeout(r, 700));
  }
  playingAll = false;
});
$("stop-all").addEventListener("click", () => {
  playingAll = false;
  speechSynthesis.cancel();
  document.querySelectorAll("li.playing").forEach((l) => l.classList.remove("playing"));
});

// ---------- 設定：APIキー ----------
function updateKeyStatus() {
  const has = !!store.get("apiKey", "");
  $("key-status").textContent = has ? "✓ 保存済み" : "未設定";
  $("no-key").hidden = engine !== "claude" || has;
  $("claude-settings").hidden = engine !== "claude";
}

// 翻訳方法の切り替え
document.querySelectorAll('input[name="engine"]').forEach((r) => {
  r.checked = r.value === engine;
  r.addEventListener("change", () => {
    engine = r.value;
    store.set("engine", engine);
    updateKeyStatus();
  });
});
$("save-key").addEventListener("click", () => {
  store.set("apiKey", $("api-key").value.trim());
  $("api-key").value = "";
  updateKeyStatus();
});

// ---------- 復習リマインド ----------
const reminder = store.get("reminder", { on: false, time: "20:00", lastDate: "" });
$("remind-on").checked = reminder.on;
$("remind-time").value = reminder.time;

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function updateNotifyStatus() {
  if (!("Notification" in window)) {
    $("notify-status").textContent = "このブラウザは通知に対応していません（ページ内のお知らせのみ表示します）。";
  } else if (Notification.permission === "denied") {
    $("notify-status").textContent = "通知がブロックされています。ブラウザのサイト設定から許可してください。";
  } else if (reminder.on) {
    $("notify-status").textContent = `毎日 ${reminder.time} にリマインドします。`;
  } else {
    $("notify-status").textContent = "";
  }
}

async function ensurePermission() {
  if ("Notification" in window && Notification.permission === "default") {
    await Notification.requestPermission();
  }
  updateNotifyStatus();
}

function saveReminder() {
  reminder.on = $("remind-on").checked;
  reminder.time = $("remind-time").value || "20:00";
  // 時刻を変更したら、今日まだ来ていない時刻ならその日のうちに通知できるようにする
  reminder.lastDate = "";
  store.set("reminder", reminder);
  if (reminder.on) ensurePermission();
  updateNotifyStatus();
}
$("remind-on").addEventListener("change", saveReminder);
$("remind-time").addEventListener("change", saveReminder);

function notify() {
  const count = items.length;
  const body = count ? `リストに ${count} 件の表現があります。音声で聞いて復習しましょう！` : "今日も新しい表現を覚えましょう！";
  $("reminder-banner").hidden = false;
  if ("Notification" in window && Notification.permission === "granted") {
    const n = new Notification("📚 復習の時間です", { body, tag: "review-reminder" });
    n.onclick = () => { window.focus(); showTab("list"); n.close(); };
  }
}

function checkReminder() {
  if (!reminder.on) return;
  const now = new Date();
  const [h, m] = reminder.time.split(":").map(Number);
  const due = now.getHours() * 60 + now.getMinutes() >= h * 60 + m;
  if (due && reminder.lastDate !== todayStr()) {
    reminder.lastDate = todayStr();
    store.set("reminder", reminder);
    notify();
  }
}

$("test-notify").addEventListener("click", async () => {
  await ensurePermission();
  notify();
});
$("banner-review").addEventListener("click", () => {
  $("reminder-banner").hidden = true;
  showTab("list");
});
$("banner-close").addEventListener("click", () => { $("reminder-banner").hidden = true; });

// .ics（毎日繰り返しの予定 + アラーム）を作成
$("download-ics").addEventListener("click", () => {
  const [h, m] = ($("remind-time").value || "20:00").split(":");
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//kotoba-note//JA",
    "BEGIN:VEVENT",
    `UID:${crypto.randomUUID()}`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, "").split(".")[0]}Z`,
    `DTSTART:${ymd}T${h}${m}00`,
    "DURATION:PT15M",
    "RRULE:FREQ=DAILY",
    "SUMMARY:語学の復習（ことばノート）",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:語学の復習の時間です",
    "TRIGGER:PT0M",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
  a.download = "review-reminder.ics";
  a.click();
  URL.revokeObjectURL(a.href);
});

// ---------- 単語リストの書き出し・読み込み ----------
$("export-btn").addEventListener("click", () => {
  const data = { app: "kotoba-note", version: 1, exportedAt: new Date().toISOString(), items };
  const d = new Date();
  const name = `kotoba-note-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}.json`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  $("backup-status").textContent = `${items.length} 件を書き出しました（${name}）。`;
});

$("import-btn").addEventListener("click", () => $("import-file").click());

function isValidItem(i) {
  return i && typeof i === "object" && typeof i.target === "string" && i.target &&
    typeof i.source === "string" && Object.hasOwn(LANGS, i.lang);
}

$("import-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const incoming = Array.isArray(data) ? data : data.items;
    if (!Array.isArray(incoming)) throw new Error("format");

    // 同じ表現（同じ言語・同じ訳文）がすでにあれば追加しない
    const known = new Set(items.map((i) => `${i.lang}\n${i.target}`));
    let added = 0, skipped = 0;
    for (const raw of incoming) {
      if (!isValidItem(raw)) { skipped++; continue; }
      const key = `${raw.lang}\n${raw.target}`;
      if (known.has(key)) { skipped++; continue; }
      known.add(key);
      items.push({
        id: crypto.randomUUID(),
        lang: raw.lang,
        source: raw.source,
        target: raw.target,
        reading: typeof raw.reading === "string" ? raw.reading : "",
        notes: typeof raw.notes === "string" ? raw.notes : "",
        alternatives: Array.isArray(raw.alternatives) ? raw.alternatives.filter((a) => typeof a === "string") : [],
        engine: typeof raw.engine === "string" ? raw.engine : "",
        createdAt: Number(raw.createdAt) || Date.now(),
      });
      added++;
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    store.set("items", items);
    renderList();
    $("backup-status").textContent = `${added} 件を読み込みました` + (skipped ? `（重複・不正な ${skipped} 件はスキップ）` : "") + "。";
  } catch {
    $("backup-status").textContent = "読み込めませんでした。このアプリで書き出したファイルを選んでください。";
  }
});

// ---------- ホーム画面に追加（PWA） ----------
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

const isStandalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let installPrompt = null;

function updateInstallUI() {
  const hint = $("install-hint");
  if (isStandalone) {
    $("install-card").hidden = true;
  } else if (installPrompt) {
    $("install-btn").hidden = false;
    hint.textContent = "ボタンを押すと、ホーム画面からアプリのように起動できます。";
  } else if (isIOS) {
    hint.textContent = "Safari の共有ボタン（□↑）→「ホーム画面に追加」を選んでください。";
  } else {
    hint.textContent = "ブラウザのメニューから「ホーム画面に追加」または「アプリをインストール」を選んでください。";
  }
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
  updateInstallUI();
});
$("install-btn").addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $("install-btn").hidden = true;
  updateInstallUI();
});
window.addEventListener("appinstalled", () => { $("install-card").hidden = true; });

// ---------- 起動 ----------
updateInstallUI();
applyLang();
updateKeyStatus();
updateNotifyStatus();
checkReminder();
setInterval(checkReminder, 30 * 1000);
