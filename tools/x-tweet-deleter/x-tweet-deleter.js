// X ポスト選択削除ツール（iPhone / Scriptable 用）
// 公式 X API v2 + OAuth 2.0 PKCE。認証情報は iOS キーチェーンにのみ保存する。
// 使い方は同じフォルダの README.md を参照。

const REDIRECT_URI = "http://127.0.0.1/callback"; // Developer Console の Callback URI と完全一致させる
const SCOPES = "tweet.read tweet.write users.read offline.access";
const API = "https://api.x.com/2";
const COST_PER_DELETE = 0.01; // USD。料金改定時はここを直す
const DELETE_INTERVAL_MS = 1000;
const MAX_WAIT_MS = 30 * 60 * 1000; // これより長い制限待ちは中断して次回に回す
const KEY = "x-tweet-deleter.auth";

const fm = FileManager.local();
const CACHE_PATH = fm.joinPath(fm.documentsDirectory(), "x-tweet-deleter-cache.json");
const PROGRESS_PATH = fm.joinPath(fm.documentsDirectory(), "x-tweet-deleter-progress.json");

// ---------- 小物 ----------

const sleep = (ms) => new Promise((resolve) => Timer.schedule(ms, false, () => resolve(null)));
const query = (params) =>
  Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");

function readJSON(path, fallback) {
  try {
    return fm.fileExists(path) ? JSON.parse(fm.readString(path)) : fallback;
  } catch (e) {
    return fallback;
  }
}
const writeJSON = (path, value) => fm.writeString(path, JSON.stringify(value));

async function ask(title, message, actions, cancel = "キャンセル") {
  const alert = new Alert();
  alert.title = title;
  alert.message = message;
  actions.forEach((a) => alert.addAction(a));
  alert.addCancelAction(cancel);
  return alert.presentAlert(); // キャンセルは -1
}

async function askText(title, message, placeholder) {
  const alert = new Alert();
  alert.title = title;
  alert.message = message;
  alert.addTextField(placeholder, "");
  alert.addAction("OK");
  alert.addCancelAction("キャンセル");
  return (await alert.presentAlert()) === 0 ? alert.textFieldValue(0).trim() : null;
}

// Scriptable には crypto が無いので、PKCE(S256) 用に SHA-256 を自前で持つ。入力は ASCII のみ。
function sha256Base64Url(ascii) {
  const primes = [];
  for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n);
  const frac = (x) => ((x - Math.floor(x)) * 2 ** 32) | 0;
  const K = primes.map((p) => frac(Math.cbrt(p)));
  const H = primes.slice(0, 8).map((p) => frac(Math.sqrt(p)));
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  const bytes = [...ascii].map((c) => c.charCodeAt(0));
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  bytes.push(0, 0, 0, 0, bitLength >>> 24, (bitLength >>> 16) & 255, (bitLength >>> 8) & 255, bitLength & 255);

  for (let i = 0; i < bytes.length; i += 64) {
    const w = [];
    for (let t = 0; t < 64; t++) {
      if (t < 16) {
        const j = i + t * 4;
        w[t] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
      } else {
        const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
        const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[t] + w[t]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) | 0, c, b, a, (t1 + t2) | 0];
    }
    [a, b, c, d, e, f, g, h].forEach((v, n) => (H[n] = (H[n] + v) | 0));
  }

  const out = H.flatMap((v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
  return Data.fromBytes(out).toBase64String().replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---------- 認証 ----------

const loadAuth = () => (Keychain.contains(KEY) ? JSON.parse(Keychain.get(KEY)) : null);
const saveAuth = (auth) => Keychain.set(KEY, JSON.stringify(auth));

class StopError extends Error {} // 続行しても無駄なエラー（認証切れ・残高不足など）

async function send(method, url, headers, body) {
  const req = new Request(url);
  req.method = method;
  req.headers = headers;
  req.timeoutInterval = 30;
  if (body) req.body = body;
  const text = await req.loadString();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {}
  const lower = {};
  Object.entries(req.response.headers || {}).forEach(([k, v]) => (lower[k.toLowerCase()] = v));
  return { status: req.response.statusCode, headers: lower, json };
}

const errorText = (res) => {
  const j = res.json || {};
  const first = (j.errors && j.errors[0]) || {};
  const detail = j.detail || j.error_description || first.detail || first.message || j.title || "";
  return `HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
};

async function requestToken(clientId, params) {
  const res = await send(
    "POST",
    `${API}/oauth2/token`,
    { "Content-Type": "application/x-www-form-urlencoded" },
    query({ ...params, client_id: clientId })
  );
  if (res.status !== 200 || !res.json || !res.json.access_token) throw new StopError(errorText(res));
  return {
    access: res.json.access_token,
    refresh: res.json.refresh_token,
    expires: Date.now() + res.json.expires_in * 1000,
  };
}

async function refreshAuth() {
  const auth = loadAuth();
  let token;
  try {
    token = await requestToken(auth.clientId, { grant_type: "refresh_token", refresh_token: auth.refresh });
  } catch (e) {
    if (e instanceof StopError) throw new StopError(`認証の更新に失敗しました。メニューの「連携を解除」から連携し直してください。(${e.message})`);
    throw e;
  }
  // リフレッシュトークンは使い捨てなので、使う前に必ず保存する
  saveAuth({ ...auth, ...token });
}

async function api(method, path) {
  if (loadAuth().expires - Date.now() < 60 * 1000) await refreshAuth();
  const call = () => send(method, API + path, { Authorization: `Bearer ${loadAuth().access}` });
  let res = await call();
  if (res.status === 401) {
    await refreshAuth();
    res = await call();
  }
  if (res.status === 401) throw new StopError(`認証エラー (${errorText(res)})`);
  if (res.status === 402) throw new StopError(`APIクレジットが不足しています。Developer Console で追加してください。(${errorText(res)})`);
  return res;
}

async function login() {
  const clientId = await askText(
    "Xと連携",
    "Developer Console の OAuth 2.0 Client ID を貼り付けてください。",
    "Client ID"
  );
  if (!clientId) return false;

  const random = () => UUID.string().replace(/-/g, "").toLowerCase();
  const verifier = random() + random();
  const state = random();
  const url = `https://x.com/i/oauth2/authorize?${query({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    state,
    code_challenge: sha256Base64Url(verifier),
    code_challenge_method: "S256",
  })}`;

  // 認可コードの有効期限は30秒なので、受け取ったら画面を閉じる前に交換する
  const exchange = async (redirected) => {
    const params = {};
    (redirected.split("?")[1] || "").split("#")[0].split("&").forEach((pair) => {
      const [k, v] = pair.split("=");
      params[k] = decodeURIComponent(v || "");
    });
    if (params.error) throw new StopError(`認可されませんでした (${params.error})`);
    if (!params.code || params.state !== state) throw new StopError("リダイレクト先のURLが正しくありません");
    const token = await requestToken(clientId, {
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    });
    const me = await send("GET", `${API}/users/me`, { Authorization: `Bearer ${token.access}` });
    if (me.status !== 200) throw new StopError(`アカウント情報を取得できません (${errorText(me)})`);
    // 前回と別のアカウントなら、古い一覧を持ち越さない
    const cache = readJSON(CACHE_PATH, null);
    if (cache && cache.userId !== me.json.data.id) clearFiles();
    saveAuth({ clientId, ...token, userId: me.json.data.id, username: me.json.data.username });
  };

  const view = new WebView();
  const redirected = new Promise((resolve) => {
    view.shouldAllowRequest = (req) => {
      if (!req.url.startsWith(REDIRECT_URI)) return true;
      resolve(req.url);
      return false;
    };
  });
  view.loadURL(url).catch(() => {});
  const closed = view.present(true).then(() => null);
  const result = await Promise.race([redirected, closed]);

  if (result) {
    let message = "連携しました。この画面を閉じてください。";
    let error = null;
    try {
      await exchange(result);
    } catch (e) {
      error = e;
      message = "連携に失敗しました。この画面を閉じてください。";
    }
    await view
      .loadHTML(`<meta name="viewport" content="width=device-width"><body style="font:600 18px -apple-system;padding:48px 24px">${message}`)
      .catch(() => {});
    await closed;
    if (error) throw error;
    return true;
  }

  const choice = await ask(
    "認可を受け取れませんでした",
    "アプリ内画面でログインできない場合は、Safariで認可できます。\n\n" +
      "1. 下のボタンで認可URLをコピー\n2. Safariのアドレス欄に貼り付けて開く（リンクを直接開くとXアプリが起動するため）\n" +
      "3. 許可すると「接続できません」になるので、そのURLをコピー\n4. 30秒以内にここへ戻って貼り付け",
    ["認可URLをコピー"]
  );
  if (choice !== 0) return false;
  Pasteboard.copyString(url);
  const pasted = await askText("URLを貼り付け", "許可した後に表示された 127.0.0.1 のURLを貼り付けてください。", REDIRECT_URI);
  if (!pasted) return false;
  await exchange(pasted);
  return true;
}

async function logout() {
  const auth = loadAuth();
  try {
    await send(
      "POST",
      `${API}/oauth2/revoke`,
      { "Content-Type": "application/x-www-form-urlencoded" },
      query({ token: auth.refresh, token_type_hint: "refresh_token", client_id: auth.clientId })
    );
  } catch (e) {} // 失効できなくても端末側の情報は消す
  Keychain.remove(KEY);
  clearFiles();
}

function clearFiles() {
  [CACHE_PATH, PROGRESS_PATH].forEach((p) => fm.fileExists(p) && fm.remove(p));
}

// ---------- ポストの読み込み ----------
// 共通形式: { id, text, at(ms), likes, type: "post"|"reply"|"rt", src(RT元ID) }

const unescapeText = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function fromApi(t) {
  const refs = t.referenced_tweets || [];
  const rt = refs.find((r) => r.type === "retweeted");
  return {
    id: t.id,
    text: unescapeText(t.text),
    at: Date.parse(t.created_at),
    likes: rt ? 0 : t.public_metrics.like_count, // RTのいいね数は元ポストのものなので使わない
    type: rt ? "rt" : refs.some((r) => r.type === "replied_to") ? "reply" : "post",
    src: rt ? rt.id : undefined,
  };
}

async function fetchPage(nextToken) {
  const params = { max_results: 100, "tweet.fields": "created_at,public_metrics,referenced_tweets" };
  if (nextToken) params.pagination_token = nextToken;
  const res = await api("GET", `/users/${loadAuth().userId}/tweets?${query(params)}`);
  if (res.status !== 200) throw new StopError(`読み込みに失敗しました (${errorText(res)})`);
  return {
    tweets: (res.json.data || []).map(fromApi),
    nextToken: (res.json.meta && res.json.meta.next_token) || null,
  };
}

const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";
function parseArchiveDate(s) {
  // 例: "Wed Oct 10 20:19:24 +0000 2018"
  const m = s.match(/^\w+ (\w{3}) (\d+) (\d+):(\d+):(\d+) \+0000 (\d{4})$/);
  return m ? Date.UTC(+m[6], MONTHS.indexOf(m[1]) / 3, +m[2], +m[3], +m[4], +m[5]) : Date.parse(s);
}

function parseArchive(content) {
  const kind = content.slice(0, 200).match(/window\.YTD\.(\w+)\.part\d+\s*=/);
  if (!kind || !/^tweets?$/.test(kind[1])) {
    throw new StopError("tweets.js ではないファイルです。アーカイブの data フォルダ内の tweets.js を選んでください。");
  }
  return JSON.parse(content.slice(content.indexOf("[")).replace(/;\s*$/, "")).map(({ tweet: t }) => ({
    id: t.id_str,
    text: unescapeText(t.full_text),
    at: parseArchiveDate(t.created_at),
    likes: Number(t.favorite_count) || 0,
    type: t.full_text.startsWith("RT @") ? "rt" : t.in_reply_to_user_id_str ? "reply" : "post",
  }));
}

async function loadArchive() {
  const paths = await DocumentPicker.open();
  if (!paths || !paths.length) return null;
  const tweets = paths.flatMap((p) => parseArchive(fm.readString(p)));
  return { tweets: tweets.sort((a, b) => b.at - a.at), nextToken: null };
}

// ---------- 一覧画面と削除 ----------

async function openList(list) {
  const auth = loadAuth();
  const progress = readJSON(PROGRESS_PATH, { deleted: [], pending: [] });
  const deleted = new Set(progress.deleted);
  list.tweets = list.tweets.filter((t) => !deleted.has(t.id));
  const byId = new Map(list.tweets.map((t) => [t.id, t]));
  const saveList = () => writeJSON(CACHE_PATH, { userId: auth.userId, ...list });
  const saveProgress = (pending) => writeJSON(PROGRESS_PATH, { deleted: [...deleted], pending });
  saveList();

  const view = new WebView();
  await view.loadHTML(PAGE);
  let isClosed = false;
  const closed = view.present(true).then(() => ((isClosed = true), null));
  const ui = (fn, ...args) =>
    isClosed ? null : view.evaluateJavaScript(`UI.${fn}(${args.map((a) => JSON.stringify(a)).join(",")});0`);
  const isStopped = async () => isClosed || (await view.evaluateJavaScript("UI.stopRequested ? 1 : 0")) === 1;

  // 制限解除まで待つ。中断されたら false
  async function waitUntil(time, counts) {
    if (time - Date.now() > MAX_WAIT_MS) {
      throw new StopError(`APIの利用制限中です。${new Date(time).toLocaleString("ja-JP")} 以降に再開してください。`);
    }
    const note = new Notification();
    note.title = "ポスト削除を再開できます";
    note.body = "Scriptableに戻ると続きを削除します。";
    note.setTriggerDate(new Date(time));
    await note.schedule().catch(() => {}); // 通知が不許可でも待機は続ける
    while (Date.now() < time) {
      if (await isStopped()) {
        await Notification.removePending([note.identifier]).catch(() => {});
        return false;
      }
      await ui("progress", { ...counts, waitSec: Math.ceil((time - Date.now()) / 1000) });
      await sleep(1000);
    }
    return true;
  }

  // 通信断と429を吸収して1リクエストを完了させる。中断されたら null
  async function callUntilDone(method, path, counts) {
    for (let failures = 0; ; ) {
      if (await isStopped()) return null;
      let res;
      try {
        res = await api(method, path);
      } catch (e) {
        if (e instanceof StopError) throw e;
        if (++failures >= 4) throw new StopError(`通信できませんでした (${e.message || e})`);
        await sleep(3000 * failures);
        continue;
      }
      if (res.status !== 429) return res;
      const reset = Number(res.headers["x-rate-limit-reset"]) * 1000;
      if (!(await waitUntil(reset > Date.now() ? reset + 2000 : Date.now() + 15 * 60 * 1000, counts))) return null;
    }
  }

  async function runDelete(ids) {
    const targets = ids.map((id) => byId.get(id)).filter(Boolean);
    const pending = new Set(targets.map((t) => t.id));
    const removed = [];
    const failed = [];
    let gone = 0;
    const counts = () => ({ done: removed.length, failed: failed.length, total: targets.length });
    let message = null;
    saveProgress([...pending]);
    await ui("progress", counts());

    try {
      // アーカイブのRTには元ポストのIDが無いので、解除に必要なIDをまとめて引く
      const unknown = targets.filter((t) => t.type === "rt" && !t.src);
      for (let i = 0; i < unknown.length; i += 100) {
        const chunk = unknown.slice(i, i + 100);
        const res = await callUntilDone(
          "GET",
          `/tweets?${query({ ids: chunk.map((t) => t.id).join(","), "tweet.fields": "referenced_tweets" })}`,
          counts()
        );
        if (!res) break;
        if (res.status !== 200) throw new StopError(`RT元の確認に失敗しました (${errorText(res)})`);
        (res.json.data || []).forEach((t) => {
          const ref = (t.referenced_tweets || []).find((r) => r.type === "retweeted");
          if (ref) byId.get(t.id).src = ref.id;
        });
      }

      let streak = 0;
      for (const t of targets) {
        if (await isStopped()) break;
        if (t.type === "rt" && !t.src) {
          failed.push({ id: t.id, message: "RT元のポストが見つかりません（削除済みの可能性）" });
          continue;
        }
        const path = t.type === "rt" ? `/users/${auth.userId}/retweets/${t.src}` : `/tweets/${t.id}`;
        const res = await callUntilDone("DELETE", path, counts());
        if (!res) break;
        const data = (res.json && res.json.data) || {};
        const ok = t.type === "rt" ? data.retweeted === false : data.deleted === true;
        if ((res.status === 200 && ok) || res.status === 404) {
          if (res.status === 404) gone++; // 既に存在しないので一覧からは外す
          removed.push(t.id);
          deleted.add(t.id);
          pending.delete(t.id);
          byId.delete(t.id);
          saveProgress([...pending]);
          streak = 0;
        } else {
          failed.push({ id: t.id, message: errorText(res) });
          if (++streak >= 3) throw new StopError(`3件続けて失敗したため停止しました (${errorText(res)})`);
        }
        await ui("progress", counts());
        await sleep(DELETE_INTERVAL_MS);
      }
    } catch (e) {
      message = e.message || String(e);
    }

    list.tweets = list.tweets.filter((t) => !deleted.has(t.id));
    saveList();
    await ui("finish", { removed, gone, failed, remaining: pending.size - failed.length, message });
  }

  await ui("init", {
    tweets: list.tweets,
    username: auth.username,
    hasMore: Boolean(list.nextToken),
    selected: progress.pending.filter((id) => byId.has(id)),
    costPerDelete: COST_PER_DELETE,
  });

  while (!isClosed) {
    const event = await Promise.race([
      view.evaluateJavaScript("UI.next((e) => completion(e));0", true),
      closed,
    ]);
    if (!event) break;
    const { action, ids, id } = JSON.parse(event);
    if (action === "open") Safari.open(`https://x.com/i/status/${id}`);
    if (action === "delete") await runDelete(ids);
    if (action === "more") {
      try {
        const page = await fetchPage(list.nextToken);
        const fresh = page.tweets.filter((t) => !deleted.has(t.id) && !byId.has(t.id));
        fresh.forEach((t) => byId.set(t.id, t));
        list.tweets.push(...fresh);
        list.nextToken = page.nextToken;
        saveList();
        await ui("append", fresh, Boolean(list.nextToken));
      } catch (e) {
        await ui("append", [], true, e.message || String(e));
      }
    }
  }
}

// ---------- 画面（HTML） ----------

const PAGE = String.raw`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>
:root {
  color-scheme: light dark;
  --bg: #fff; --sub: #f2f3f5; --line: #dfe2e6; --text: #14171a; --muted: #5f6872;
  --del: #c8202f; --del-soft: #fdeeef;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #101214; --sub: #1d2023; --line: #2e3338; --text: #eceef0; --muted: #9aa3ac;
    --del: #e5484d; --del-soft: #2c1618; }
}
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.5 -apple-system, "Hiragino Sans", sans-serif; }
button, input { font: inherit; color: inherit; }
button { border: 0; background: none; padding: 0; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
header { position: sticky; top: 0; z-index: 1; background: var(--bg); border-bottom: 1px solid var(--line);
  padding: 12px 16px; display: grid; gap: 10px; }
.row { display: flex; gap: 8px; align-items: center; }
.row > * { min-width: 0; }
.between { justify-content: space-between; }
.muted { color: var(--muted); font-size: 14px; }
.field { width: 100%; min-height: 44px; padding: 8px 12px; border: 1px solid transparent; border-radius: 10px;
  background: var(--sub); -webkit-appearance: none; appearance: none; }
.types { display: grid; grid-template-columns: repeat(4, 1fr); background: var(--sub); border-radius: 10px; padding: 3px; }
.types button { min-height: 38px; border-radius: 8px; font-size: 14px; color: var(--muted); }
.types button[aria-pressed="true"] { background: var(--bg); color: var(--text); font-weight: 600; }
.link { min-height: 44px; font-size: 15px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
#more-filters { display: grid; gap: 10px; }
#more-filters[hidden] { display: none; }
#more-filters label { flex: 1; font-size: 13px; color: var(--muted); }
#more-filters .field { color: var(--text); font-size: 16px; }
ul { list-style: none; margin: 0; padding: 0; }
li { display: flex; border-bottom: 1px solid var(--line); }
li.on { background: var(--del-soft); }
li label { flex: 1; min-width: 0; display: flex; gap: 12px; padding: 14px 0 14px 16px; }
li input { -webkit-appearance: none; appearance: none; flex: none; width: 24px; height: 24px; margin: 1px 0 0;
  border: 2px solid var(--muted); border-radius: 50%; }
li input:checked { border-color: var(--del); background: var(--del) center / 14px no-repeat
  url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 14 14' fill='none' stroke='white' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2 7.5 5.5 11 12 3.5'/%3E%3C/svg%3E"); }
.body { min-width: 0; }
.text { overflow-wrap: anywhere; white-space: pre-line; display: -webkit-box; -webkit-box-orient: vertical;
  -webkit-line-clamp: 5; overflow: hidden; }
.meta { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
.open { flex: none; width: 60px; font-size: 13px; color: var(--muted); }
.empty { padding: 48px 24px; text-align: center; color: var(--muted); }
#load { display: block; width: calc(100% - 32px); margin: 16px; }
main { padding-bottom: calc(96px + env(safe-area-inset-bottom)); }
footer { position: fixed; inset: auto 0 0; background: var(--bg); border-top: 1px solid var(--line);
  padding: 10px 16px calc(10px + env(safe-area-inset-bottom)); }
.btn { min-height: 48px; padding: 0 20px; border-radius: 12px; font-weight: 600; background: var(--sub); }
.btn.del { background: var(--del); color: #fff; }
.btn:disabled { opacity: .4; }
dialog { width: min(calc(100vw - 32px), 420px); border: 0; border-radius: 16px; padding: 20px; background: var(--bg); color: var(--text); }
dialog::backdrop { background: rgb(0 0 0 / .5); }
dialog h2 { margin: 0 0 8px; font-size: 19px; line-height: 1.4; }
dialog p { margin: 0 0 8px; }
dialog .row { margin-top: 16px; }
dialog .row .btn { flex: 1; padding: 0 8px; }
progress { width: 100%; height: 10px; accent-color: var(--del); }
#failures { max-height: 30vh; overflow: auto; font-size: 13px; color: var(--muted); }
#failures li { display: block; padding: 8px 0; }
</style>
</head>
<body>
<header>
  <div class="row between"><strong id="user"></strong><span class="muted" id="count"></span></div>
  <input class="field" id="q" type="search" placeholder="本文を検索" aria-label="本文を検索" autocapitalize="off" autocorrect="off">
  <div class="types" id="types">
    <button data-type="all" aria-pressed="true">すべて</button>
    <button data-type="post" aria-pressed="false">ポスト</button>
    <button data-type="reply" aria-pressed="false">返信</button>
    <button data-type="rt" aria-pressed="false">RT</button>
  </div>
  <div id="more-filters" hidden>
    <div class="row">
      <label>開始日<input class="field" id="from" type="date"></label>
      <label>終了日<input class="field" id="to" type="date"></label>
    </div>
    <label>いいね数の上限<input class="field" id="likes" type="number" inputmode="numeric" min="0" placeholder="指定なし"></label>
  </div>
  <div class="row between">
    <button class="link" id="select-all"></button>
    <button class="link" id="toggle-filters" aria-expanded="false" aria-controls="more-filters">期間・いいね数</button>
  </div>
</header>
<main>
  <ul id="list"></ul>
  <div class="empty" id="empty" hidden></div>
  <button class="btn" id="load" hidden>さらに100件読み込む</button>
  <p class="muted" id="load-error" style="padding:0 16px" role="alert"></p>
</main>
<footer class="row between">
  <div><strong id="selected"></strong><br><button class="muted" id="clear" style="min-height:28px;text-decoration:underline">選択を解除</button></div>
  <button class="btn del" id="delete">削除する</button>
</footer>

<dialog id="confirm">
  <h2 id="c-title"></h2>
  <p>削除したポストは元に戻せません。</p>
  <p id="c-hidden"></p>
  <p class="muted" id="c-note"></p>
  <div class="row"><button class="btn" id="c-no">やめる</button><button class="btn del" id="c-yes"></button></div>
</dialog>
<dialog id="running">
  <h2 id="r-title"></h2>
  <progress id="r-bar" value="0" max="1"></progress>
  <p id="r-detail" class="muted"></p>
  <p class="muted">この画面を開いたままにしてください。画面がロックされると止まり、戻ると続きから再開します。</p>
  <div class="row"><button class="btn" id="stop">中断する</button></div>
</dialog>
<dialog id="result">
  <h2 id="f-title"></h2>
  <p id="f-message"></p>
  <ul id="failures"></ul>
  <div class="row"><button class="btn" id="f-close">一覧に戻る</button></div>
</dialog>

<script>
const $ = (id) => document.getElementById(id);
const TYPE = { post: "ポスト", reply: "返信", rt: "RT" };
const PAGE_SIZE = 100;
let tweets = [], shown = [], rendered = 0, type = "all", hasMore = false, cost = 0;
const selected = new Set();
const queue = [];
let waiter = null;

const emit = (event) => {
  const json = JSON.stringify(event);
  if (waiter) { const w = waiter; waiter = null; w(json); } else queue.push(json);
};
const pad = (n) => String(n).padStart(2, "0");
const day = (value, offset) => {
  const p = value.split("-").map(Number);
  return new Date(p[0], p[1] - 1, p[2] + offset).getTime();
};
const formatDate = (ms) => {
  const d = new Date(ms);
  return d.getFullYear() + "/" + pad(d.getMonth() + 1) + "/" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
};

function applyFilter() {
  const words = $("q").value.toLowerCase().split(/\s+/).filter(Boolean);
  const from = $("from").value ? day($("from").value, 0) : -Infinity;
  const to = $("to").value ? day($("to").value, 1) : Infinity;
  const likes = $("likes").value === "" ? Infinity : Number($("likes").value);
  shown = tweets.filter((t) =>
    (type === "all" || t.type === type) && t.at >= from && t.at < to && t.likes <= likes &&
    words.every((w) => t.text.toLowerCase().includes(w)));
  $("list").textContent = "";
  rendered = 0;
  renderMore();
  $("empty").hidden = shown.length > 0;
  $("empty").textContent = tweets.length ? "条件に合うポストはありません" : "ポストはありません";
  update();
}

function renderMore() {
  const fragment = document.createDocumentFragment();
  for (const t of shown.slice(rendered, rendered + PAGE_SIZE)) {
    const li = document.createElement("li");
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = selected.has(t.id);
    li.className = box.checked ? "on" : "";
    li.dataset.id = t.id;
    const body = document.createElement("div");
    body.className = "body";
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = t.text;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = formatDate(t.at) + "　" + TYPE[t.type] + (t.type === "rt" ? "" : "　いいね " + t.likes);
    body.append(text, meta);
    label.append(box, body);
    const open = document.createElement("button");
    open.className = "open";
    open.textContent = "開く";
    open.setAttribute("aria-label", "Xで開く");
    li.append(label, open);
    fragment.append(li);
  }
  rendered = Math.min(rendered + PAGE_SIZE, shown.length);
  $("list").append(fragment);
}

const allShownSelected = () => shown.length > 0 && shown.every((t) => selected.has(t.id));

function update() {
  $("count").textContent = shown.length === tweets.length ? tweets.length + "件" : tweets.length + "件中 " + shown.length + "件を表示";
  $("selected").textContent = selected.size + "件を選択中";
  $("delete").disabled = $("clear").disabled = selected.size === 0;
  $("select-all").disabled = shown.length === 0;
  $("select-all").textContent = allShownSelected() ? "表示中の選択を解除" : "表示中の" + shown.length + "件を選択";
  $("load").hidden = !hasMore;
}

function syncBoxes() {
  for (const li of $("list").children) {
    const on = selected.has(li.dataset.id);
    li.className = on ? "on" : "";
    li.querySelector("input").checked = on;
  }
  update();
}

$("list").addEventListener("change", (e) => {
  const li = e.target.closest("li");
  if (e.target.checked) selected.add(li.dataset.id); else selected.delete(li.dataset.id);
  li.className = e.target.checked ? "on" : "";
  update();
});
$("list").addEventListener("click", (e) => {
  if (e.target.className === "open") emit({ action: "open", id: e.target.closest("li").dataset.id });
});
["q", "from", "to", "likes"].forEach((id) => $(id).addEventListener("input", applyFilter));
$("types").addEventListener("click", (e) => {
  if (!e.target.dataset.type) return;
  type = e.target.dataset.type;
  for (const b of $("types").children) b.setAttribute("aria-pressed", b === e.target);
  applyFilter();
});
$("toggle-filters").addEventListener("click", () => {
  const hidden = ($("more-filters").hidden = !$("more-filters").hidden);
  $("toggle-filters").setAttribute("aria-expanded", !hidden);
});
$("select-all").addEventListener("click", () => {
  const off = allShownSelected();
  shown.forEach((t) => (off ? selected.delete(t.id) : selected.add(t.id)));
  syncBoxes();
});
$("clear").addEventListener("click", () => { selected.clear(); syncBoxes(); });
$("load").addEventListener("click", () => {
  $("load").disabled = true;
  $("load").textContent = "読み込み中";
  $("load-error").textContent = "";
  emit({ action: "more" });
});
addEventListener("scroll", () => {
  if (rendered < shown.length && innerHeight + scrollY > document.body.scrollHeight - 1200) renderMore();
}, { passive: true });

$("delete").addEventListener("click", () => {
  const n = selected.size;
  const hidden = n - shown.filter((t) => selected.has(t.id)).length;
  const waits = Math.ceil(n / 50) - 1;
  $("c-title").textContent = n + "件のポストを削除しますか？";
  $("c-hidden").textContent = hidden ? "このうち" + hidden + "件は、現在の絞り込みで表示されていません。" : "";
  $("c-note").textContent = "API利用料の目安: $" + (n * cost).toFixed(2) + "。" +
    (waits ? "15分あたり50件の制限があるため、約" + (waits * 15 >= 120 ? Math.round(waits / 4) + "時間" : waits * 15 + "分") + "かかります。" : "");
  $("c-yes").textContent = n + "件を削除";
  $("confirm").showModal();
});
$("c-no").addEventListener("click", () => $("confirm").close());
$("c-yes").addEventListener("click", () => {
  $("confirm").close();
  UI.stopRequested = false;
  $("stop").disabled = false;
  $("stop").textContent = "中断する";
  UI.progress({ done: 0, failed: 0, total: selected.size });
  $("running").showModal();
  // 新しい順に処理する
  emit({ action: "delete", ids: tweets.filter((t) => selected.has(t.id)).map((t) => t.id) });
});
$("running").addEventListener("cancel", (e) => e.preventDefault());
$("stop").addEventListener("click", () => {
  UI.stopRequested = true;
  $("stop").disabled = true;
  $("stop").textContent = "中断しています";
});
$("f-close").addEventListener("click", () => $("result").close());

window.UI = {
  stopRequested: false,
  next(callback) { if (queue.length) callback(queue.shift()); else waiter = callback; },
  init(data) {
    tweets = data.tweets;
    hasMore = data.hasMore;
    cost = data.costPerDelete;
    data.selected.forEach((id) => selected.add(id));
    $("user").textContent = "@" + data.username;
    applyFilter();
  },
  append(items, more, error) {
    tweets = tweets.concat(items);
    hasMore = more;
    $("load").disabled = false;
    $("load").textContent = "さらに100件読み込む";
    $("load-error").textContent = error || "";
    const y = scrollY, keep = rendered;
    applyFilter();
    while (rendered < Math.min(keep, shown.length)) renderMore();
    scrollTo(0, y);
  },
  progress(p) {
    $("r-title").textContent = p.waitSec ? "利用制限の解除を待っています" : "削除しています";
    $("r-bar").max = p.total || 1;
    $("r-bar").value = p.done + p.failed;
    $("r-detail").textContent = p.total + "件中 " + p.done + "件を削除" + (p.failed ? "、" + p.failed + "件が失敗" : "") +
      (p.waitSec ? "。あと " + Math.floor(p.waitSec / 60) + ":" + pad(p.waitSec % 60) : "");
  },
  finish(r) {
    const removed = new Set(r.removed);
    tweets = tweets.filter((t) => !removed.has(t.id));
    removed.forEach((id) => selected.delete(id));
    $("running").close();
    applyFilter();
    $("f-title").textContent = r.removed.length - r.gone + "件を削除しました";
    $("f-message").textContent = [
      r.message,
      r.gone ? r.gone + "件は既に存在しないため、一覧から外しました。" : "",
      r.failed.length ? r.failed.length + "件は削除できませんでした。" : "",
      r.remaining > 0 ? "未処理の" + r.remaining + "件は選択したまま残しています。" : "",
    ].filter(Boolean).join(" ");
    $("failures").textContent = "";
    r.failed.slice(0, 50).forEach((f) => {
      const li = document.createElement("li");
      const t = tweets.find((x) => x.id === f.id);
      li.textContent = (t ? t.text.slice(0, 40) + " — " : "") + f.message;
      $("failures").append(li);
    });
    $("result").showModal();
  },
};
</script>
</body>
</html>`;

// ---------- 起動 ----------

async function main() {
  if (!loadAuth() && !(await login())) return;
  const auth = loadAuth();
  const cache = readJSON(CACHE_PATH, null);
  const { pending } = readJSON(PROGRESS_PATH, { pending: [] });
  const items = [];
  if (cache && cache.userId === auth.userId) {
    items.push([`前回の一覧を開く${pending.length ? `（未処理 ${pending.length}件）` : ""}`, async () => cache]);
  }
  items.push(["最新のポストを読み込む", () => fetchPage(null)]);
  items.push(["Xのアーカイブから読み込む", loadArchive]);
  items.push(["連携を解除", async () => (await logout(), null)]);

  const choice = await ask(`@${auth.username}`, "削除するポストの一覧を開きます。", items.map((i) => i[0]), "閉じる");
  if (choice < 0) return;
  const list = await items[choice][1]();
  if (list) await openList({ tweets: list.tweets, nextToken: list.nextToken });
}

try {
  await main();
} catch (e) {
  await ask("エラー", e.message || String(e), [], "閉じる");
}
Script.complete();
