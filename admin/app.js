import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore, collection, doc, getDoc, setDoc, getDocs, addDoc, updateDoc, deleteDoc,
  query, where, orderBy, limit, startAfter, writeBatch, serverTimestamp, Timestamp, getCountFromServer, onSnapshot, deleteField
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { CFG } from "./config.js";

const app = initializeApp(CFG.firebase);
const auth = getAuth(app);
const db = getFirestore(app);

/* ---------- helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = ts => (ts && ts.toDate ? ts.toDate().toLocaleString() : "—");
const show = name => document.querySelectorAll("[data-screen]").forEach(s => (s.hidden = s.dataset.screen !== name));
let toastT;
function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg; t.className = err ? "err" : ""; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 3500);
}
const fail = e => { console.error(e); toast(e.message || String(e), true); };

let cats = [];
let notices = [];
let unsubAcks = null;
let notifyTargetUid = "";
let aiInboxUnsub = null;
let aiMessagesUnsub = null;
let aiCurrentUid = "";
let paintAiInbox = () => {};
let aiUsersById = new Map();
let aiThreads = [];
let aiLatestMessages = [];
let aiOlderMessages = [];
let aiOldestCursor = null;
let aiHasMore = false;
let aiMessagesTimer = null;

/* ---------- auth ---------- */
$("#loginBtn").onclick = () => signInWithPopup(auth, new GoogleAuthProvider()).catch(fail);

onAuthStateChanged(auth, async user => {
  if (!user) return show("login");
  const snap = await getDoc(doc(db, "admins", user.uid)).catch(() => null);
  if (!snap || !snap.exists()) {
    $("#deniedUid").textContent = user.uid;
    return show("denied");
  }
  $("#who").textContent = user.email;
  show("app");
  go(pageFromUrl(), false);
});

document.addEventListener("click", e => {
  const tab = e.target.closest("[data-tab]");
  if (tab) { e.preventDefault(); return go(tab.dataset.tab); }
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const { act, id } = b.dataset;
  const run = {
    logout: () => signOut(auth),
    "video-new": () => videoForm(),
    "video-edit": () => videoForm(id),
    "video-del": () => delDoc("videos", id, "Delete this video?", viewVideos),
    "video-pub": () => togglePub(id, b.dataset.val === "1"),
    "cat-new": () => catForm(),
    "cat-edit": () => catForm(id),
    "cat-del": () => delDoc("categories", id, "Delete this category?", viewCategories),
    "notice-new": () => noticeForm(),
    "notice-edit": () => noticeForm(id),
    "notice-toggle": () => toggleNotice(id, b.dataset.val === "1"),
    "notice-del": () => delNotice(id),
    "notice-acks": () => showAcks(id),
    "notif-det": () => notifDetails(id),
    "notif-del": () => delDoc("notification_log", id, "Delete this sent notification record?", viewNotify),
    "user-detail": () => showUserDetail(id),
    "user-chat": () => toggleUserChat(id, b.dataset.val === "1"),
    "user-notify": () => { notifyTargetUid = id; $("#dlg").close(); go("notification"); },
    "ai-open": () => openAiConversation(id),
    "ai-older": () => loadOlderAiMessages(),
    "ai-clear": () => clearAiHistory(),
    "ai-retry": () => openAiConversation(id || aiCurrentUid)
  }[act];
  if (run) Promise.resolve(run()).catch(fail);
});

/* ---------- Router: ?dashboard  ?videos  ?categories  ?notice  ?notification  ?activity ---------- */
const PAGES = {
  dashboard: viewDashboard, users: viewUsers, ai: viewAiChats, videos: viewVideos, categories: viewCategories,
  notice: viewNotices, notification: viewNotify, live: viewLive, chat: viewChat, activity: viewActivity, update: viewUpdate, about: viewAbout
};
const ALIAS = { online: "live", updates: "update", notices: "notice", notify: "notification", notifications: "notification", home: "dashboard", category: "categories", video: "videos" };
let runId = 0;
const cache = {};

/* ---------- Realtime: যে পেজে আছেন তার ডেটা বদলালেই নিজে নিজে আপডেট (refresh লাগবে না) ---------- */
const WATCH = {
  dashboard: () => [collection(db, "videos"), collection(db, "users"), query(collection(db, "presence"), orderBy("lastSeen", "desc"), limit(1)), query(collection(db, "play_logs"), orderBy("startedAt", "desc"), limit(1))],
  users: () => [collection(db, "users"), collection(db, "chat_access")],
  videos: () => [collection(db, "videos"), collection(db, "categories")],
  categories: () => [collection(db, "categories"), collection(db, "videos")],
  notice: () => [collection(db, "notices")],
  notification: () => [query(collection(db, "notification_log"), orderBy("createdAt", "desc"), limit(30))],
  activity: () => [query(collection(db, "sessions"), orderBy("startedAt", "desc"), limit(5)), query(collection(db, "play_logs"), orderBy("startedAt", "desc"), limit(5))],
  update: () => [query(collection(db, "presence"), orderBy("lastSeen", "desc"), limit(50))]
};
let watchUnsubs = [], watchTimer = null;
function stopWatch() { watchUnsubs.forEach(u => u()); watchUnsubs = []; clearTimeout(watchTimer); }
function startWatch(tab) {
  stopWatch();
  const mk = WATCH[tab]; if (!mk) return;
  mk().forEach(src => {
    let first = true;
    watchUnsubs.push(onSnapshot(src, () => {
      if (first) { first = false; return; }           // শুরুর snapshot বাদ
      clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        const a = document.activeElement;
        // কেউ ফর্মে টাইপ করছে বা dialog খোলা থাকলে ডিস্টার্ব করব না
        if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && $("#view").contains(a)) return;
        if (document.querySelector("dialog[open]")) return;
        const my = runId;
        PAGES[tab]().then(() => { if (my === runId) cache[tab] = $("#view").innerHTML; }).catch(() => {});
      }, 500);
    }, () => {}));
  });
}

function pageFromUrl() {
  const q = location.search.replace(/^\?=?/, "");
  const p = new URLSearchParams(q);
  let t = p.get("page") || p.get("p") || q.split("&")[0].split("=")[0];
  t = (ALIAS[t] || t || "").toLowerCase();
  return PAGES[t] ? t : "dashboard";
}

const SKELETON = `<div class="skel"><div class="sk h"></div><div class="sk"></div><div class="sk"></div><div class="sk"></div></div>`;

function go(tab, push = true) {
  tab = ALIAS[tab] || tab;
  if (!PAGES[tab]) tab = "dashboard";
  document.querySelector(".side")?.classList.remove("open");
  unsubAcks?.(); unsubAcks = null;
  if (push && pageFromUrl() !== tab) history.pushState(null, "", "?" + tab);
  document.querySelectorAll("#nav [data-tab]").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  document.title = tab[0].toUpperCase() + tab.slice(1) + " · CSM Music Admin";
  const view = $("#view");
  const my = ++runId;
  // আগে দেখা পেজ হলে সাথে সাথে দেখাও (lag নেই), পেছনে নতুন ডেটা এনে বদলে দাও
  if (cache[tab] && tab !== "about") { view.innerHTML = cache[tab]; view.classList.add("stale"); }
  else { view.innerHTML = SKELETON; view.classList.add("stale"); }
  window.scrollTo(0, 0);
  stopWatch();
  PAGES[tab]().then(() => {
    if (my !== runId) return;
    view.classList.remove("stale");
    cache[tab] = view.innerHTML;
    startWatch(tab);
  }).catch(e => { if (my === runId) { view.classList.remove("stale"); fail(e); } });
}
window.addEventListener("popstate", () => { if (!$('[data-screen="app"]').hidden) go(pageFromUrl(), false); });

function openForm(title, html, onSubmit) {
  const d = $("#dlg");
  d.innerHTML = `<form id="f"><h3>${esc(title)}</h3>${html}
    <div class="row end"><button type="button" class="ghost" id="cancel">Cancel</button><button class="primary">Save</button></div></form>`;
  $("#cancel", d).onclick = () => d.close();
  $("#f", d).onsubmit = async e => {
    e.preventDefault();
    const btn = $(".primary", d); btn.disabled = true;
    try { await onSubmit(new FormData(e.target)); d.close(); toast("Saved"); }
    catch (err) { fail(err); }
    btn.disabled = false;
  };
  d.showModal();
  return d;
}
async function delDoc(col, id, msg, refresh) {
  if (!confirm(msg)) return;
  await deleteDoc(doc(db, col, id)); toast("Deleted"); refresh();
}

/* ---------- App / Developer information ---------- */
const ABOUT_DEFAULT = {
  app: "- App Name: CSM Music Library\n- Version: {version}\n- Development Date: 05 September 2024\n- Price: Free\n- Developer: CSM Mohasin Alam",
  developer: "CSM Mohasin Alam is an {age}-year-old Bangladeshi frontend web developer, UI/UX designer, and student based in Arpara, Magura District, Bangladesh. Born on February 3, 2008, he has shipped over 20 projects since beginning his self-taught programming journey in 2022.\n\n# Personal & Educational Background\n- Full Name: CSM Mohasin Alam\n- Date of Birth: February 3, 2008 (age {age})\n- Location & Nationality: Arpara, Magura District, Khulna Division, Bangladesh\n- Education: Student at Arpara Sadar Alim Madrasah (Alim 2nd Year, 2020–present)\n- Languages: Bangla and English\n- Leadership & Activities: Held a leadership role with Bangladesh Islami Chhatra Shibir (Arpara Union, 2020–2022) and creates technology and programming content online.\n\n# Technical Skills\n- Frontend Development: HTML, CSS, JavaScript, and React.js\n- Backend & Databases: Python, PHP, Firebase, and MySQL\n- Programming & Cloud Tools: C, C++, and Cloudflare Workers\n- UI/UX & Graphic Design: UI/UX design, Figma, Sketch, and Adobe Photoshop\n\n# Experience & Key Projects\n- Student Developer: Active at Arpara Sadar Alim Madrasah (2022–present), starting his coding journey on a basic feature phone (Symphony D54+).\n- Freelance Developer: Worked as a self-employed web developer in Bangladesh (2023–2024).\n- Notable Projects: CSM Mohasin Alam Portfolio, Firebase Chatbot v2, Firebase Real-Time Tracker, AI-Powered Chatbot, Magic Portfolio Template, and Mohasin's AI Assistant.\n\n# Online Profiles & Contact\n- Portfolio Website: csm.mohasin.bro.bd (also mohasin.bro.bd) | https://csm.mohasin.bro.bd\n- GitHub: csmxdev (42 public repositories) | https://github.com/csmxdev\n- LinkedIn: CSM Mohasin Alam\n- CodePen: CSM Mohasin Alam\n- Social Media: Facebook, YouTube, TikTok, and About.me: CSM Mohasin Alam\n- Phone: +880 1625891245 | tel:+8801625891245"
};
async function viewAbout() {
  const my = runId;
  const snap = await getDoc(doc(db, "settings", "aboutInfo"));
  if (my !== runId) return;
  const data = snap.exists() ? snap.data() : {};
  const box = (key, label) => `<p><b>${label}</b></p><textarea id="about-${key}" rows="${key === "app" ? 8 : 22}" style="width:100%;max-width:none">${esc(data[key] || ABOUT_DEFAULT[key])}</textarea>`;
  $("#view").innerHTML = `<div class="bar"><h2>About Info</h2></div>
    <p class="muted"># শিরোনাম &nbsp;·&nbsp; - Label: value | https://link &nbsp;·&nbsp; {age} ও {version} নিজে বসবে</p>
    ${box("app", "App Information")}${box("developer", "Developer Information")}
    <p><button class="primary" id="aboutSave">Save</button> <button class="ghost" id="aboutReset">Default ফিরিয়ে আনুন</button></p>`;
  $("#aboutSave").onclick = () => setDoc(doc(db, "settings", "aboutInfo"), {
    app: $("#about-app").value, developer: $("#about-developer").value, updatedAt: serverTimestamp()
  }).then(() => { delete cache.about; toast("Saved"); }).catch(fail);
  $("#aboutReset").onclick = () => {
    $("#about-app").value = ABOUT_DEFAULT.app;
    $("#about-developer").value = ABOUT_DEFAULT.developer;
    toast("Default বসেছে, এবার Save চাপুন");
  };
}

/* ---------- dashboard ---------- */
async function viewDashboard() {
  const my = runId;
  const c = q => getCountFromServer(q).then(x => x.data().count).catch(() => 0);
  const V = collection(db, "videos");
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  const since = Timestamp.fromDate(day0);
  const [tv, pv, tr, tc, tu, playsToday, sessToday, pres, plays, sess] = await Promise.all([
    c(V), c(query(V, where("isPublished", "==", true))), c(query(V, where("isTrending", "==", true))),
    c(collection(db, "categories")), c(collection(db, "users")),
    c(query(collection(db, "play_logs"), where("startedAt", ">=", since))),
    c(query(collection(db, "sessions"), where("startedAt", ">=", since))),
    getDocs(query(collection(db, "presence"), orderBy("lastSeen", "desc"), limit(100))).catch(() => null),
    getDocs(query(collection(db, "play_logs"), orderBy("startedAt", "desc"), limit(300))).catch(() => null),
    getDocs(query(collection(db, "sessions"), orderBy("startedAt", "desc"), limit(6))).catch(() => null)
  ]);
  const now = Date.now();
  const online = pres ? pres.docs.map(d => d.data()).filter(p => p.online && p.lastSeen?.toMillis && now - p.lastSeen.toMillis() < 120000) : [];
  const pl = plays ? plays.docs.map(d => d.data()) : [];
  const top = {};
  pl.forEach(p => { const k = p.title || p.videoId; top[k] = (top[k] || { n: 0, ms: 0 }); top[k].n++; top[k].ms += p.listenedMs || 0; });
  const topList = Object.entries(top).sort((a, b) => b[1].n - a[1].n).slice(0, 6);
  const maxN = topList[0]?.[1].n || 1;
  const hr = new Date().getHours();
  const greet = hr < 12 ? "Good morning" : hr < 17 ? "Good afternoon" : "Good evening";
  const who = (auth.currentUser?.displayName || "Admin").split(" ")[0];
  const cards = [
    ["🟢", "Online now", online.length, "live"], ["▶", "Plays today", playsToday, ""],
    ["📱", "App opens today", sessToday, ""], ["👥", "Total users", tu, ""],
    ["🎬", "Videos", tv, `${pv} published`], ["🔥", "Trending", tr, ""], ["☰", "Categories", tc, ""]
  ];
  if (my !== runId) return;
  $("#view").innerHTML = `
    <section class="hero"><div><small>${esc(new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" }))}</small>
      <h2>${greet}, ${esc(who)} 👋</h2><p class="muted">আপনার CSM Music Library এর আজকের অবস্থা</p></div>
      <div class="qa"><a href="?videos" data-tab="videos">+ Video</a><a href="?notice" data-tab="notice">Notice</a><a href="?notification" data-tab="notification">Notify</a><a href="?chat" data-tab="chat">Chat</a></div></section>
    <div class="stats">${cards.map(([i, k, v, sub]) => `<div class="stat"><em>${i}</em><b>${v}</b><span>${k}</span>${sub ? `<small class="${sub === "live" ? "livepulse" : ""}">${sub === "live" ? "● live" : esc(sub)}</small>` : ""}</div>`).join("")}</div>
    <div class="grid2">
      <div class="panel"><h3>🏆 Top songs <small class="muted">(সর্বশেষ ${pl.length} play)</small></h3>
        ${topList.map(([k, v], i) => `<div class="brow"><span class="rk">${i + 1}</span><div class="bn"><div class="bt">${esc(k)}</div>
          <div class="bb"><i style="width:${Math.max(6, v.n / maxN * 100)}%"></i></div></div><b>${v.n}</b></div>`).join("") || '<p class="muted">এখনো কোনো play নেই</p>'}
      </div>
      <div class="panel"><h3>🟢 Online এখন</h3>
        ${online.slice(0, 8).map(p => `<div class="prow"><span class="dot"></span><div><b>${esc(p.name || p.email || "—")}</b><br><span class="muted">${p.nowPlaying ? "🎵 " + esc(p.nowPlaying) : "app এ আছে"}</span></div></div>`).join("") || '<p class="muted">এখন কেউ online নেই</p>'}
      </div>
      <div class="panel"><h3>🎧 সর্বশেষ play</h3>
        ${pl.slice(0, 7).map(p => `<div class="prow"><div><b>${esc(p.title || p.videoId)}</b><br><span class="muted">${esc(p.name || p.email || "")} • ${esc(fmt(p.startedAt))} • ${dur(p.listenedMs)}</span></div></div>`).join("") || '<p class="muted">—</p>'}
      </div>
      <div class="panel"><h3>📱 সর্বশেষ app open</h3>
        ${sess ? sess.docs.map(d => d.data()).map(x => `<div class="prow"><div><b>${esc(x.name || x.email || "—")}</b><br><span class="muted">${esc(fmt(x.startedAt))} • ${dur(x.activeMs)} • ${esc(x.versionName || "")}</span></div></div>`).join("") || '<p class="muted">—</p>' : '<p class="muted">—</p>'}
      </div>
    </div>`;
}

/* ---------- Users: profile and app-managed likes, saved songs and playlists ---------- */
async function viewUsers() {
  const my = runId;
  const [us, vs, access] = await Promise.all([
    getDocs(collection(db, "users")),
    getDocs(collection(db, "videos")),
    getDocs(collection(db, "chat_access"))
  ]);
  const users = us.docs.map(d => ({ uid: d.id, ...d.data() }))
    .sort((a, b) => String(a.name || a.email || a.uid).localeCompare(String(b.name || b.email || b.uid)));
  const videos = Object.fromEntries(vs.docs.map(d => [d.id, d.data().title || d.id]));
  const enabled = new Set(access.docs.filter(d => d.data().enabled === true).map(d => d.id));
  window.__users = users;
  window.__userVideos = videos;
  window.__userChatAccess = enabled;
  if (my !== runId) return;

  const list = value => Array.isArray(value) ? value.filter(x => typeof x === "string") : [];
  const playlists = u => u.playlists && typeof u.playlists === "object" && !Array.isArray(u.playlists)
    ? Object.entries(u.playlists).filter(([name]) => typeof name === "string")
    : [];
  const totalLikes = users.reduce((n, u) => n + list(u.likedVideos).length, 0);
  const totalSaved = users.reduce((n, u) => n + list(u.savedVideos).length, 0);
  const totalPlaylists = users.reduce((n, u) => n + playlists(u).length, 0);
  const name = u => u.name || u.email || u.uid;

  $("#view").innerHTML = `
    <div class="bar"><div><h2>Users</h2><span class="muted">App users, profile ও তাদের music-library তালিকা</span></div>
      <input id="userQ" placeholder="নাম, email বা UID খুঁজুন" aria-label="Search users"></div>
    <div class="stats user-stats">
      <div class="stat"><em>👥</em><b>${users.length}</b><span>Users</span></div>
      <div class="stat"><em>❤️</em><b>${totalLikes}</b><span>Liked songs</span></div>
      <div class="stat"><em>🔖</em><b>${totalSaved}</b><span>Saved songs</span></div>
      <div class="stat"><em>♫</em><b>${totalPlaylists}</b><span>Playlists</span></div>
    </div>
    <div class="tablewrap user-table"><table><thead><tr><th>User</th><th>Music library</th><th>Last login</th><th>Private chat</th><th>Actions</th></tr></thead>
      <tbody id="userRows"></tbody></table></div>`;

  const draw = () => {
    const q = $("#userQ").value.trim().toLowerCase();
    const hit = u => !q || [u.name, u.email, u.uid].some(v => String(v || "").toLowerCase().includes(q));
    $("#userRows").innerHTML = users.filter(hit).map(u => {
      const liked = list(u.likedVideos).length, saved = list(u.savedVideos).length;
      const count = playlists(u).length, hasChat = enabled.has(u.uid);
      return `<tr><td>${u.photoUrl ? `<img class="ava" src="${esc(u.photoUrl)}" alt="" referrerpolicy="no-referrer">` : ""}
        <b>${esc(name(u))}</b><br><span class="muted">${esc(u.email || u.uid)}</span></td>
        <td><span class="tag">❤️ ${liked}</span> <span class="tag">🔖 ${saved}</span> <span class="tag">♫ ${count}</span></td>
        <td class="muted">${esc(fmt(u.lastLoginAt))}</td>
        <td><span class="tag ${hasChat ? "on" : "off"}">${hasChat ? "Enabled" : "Off"}</span></td>
        <td class="actions"><button class="sm" data-act="user-detail" data-id="${esc(u.uid)}">Details</button>
          <button class="sm" data-act="user-chat" data-id="${esc(u.uid)}" data-val="${hasChat ? 0 : 1}">${hasChat ? "Disable chat" : "Enable chat"}</button>
          <button class="sm" data-act="user-notify" data-id="${esc(u.uid)}">Notify</button></td></tr>`;
    }).join("") || `<tr><td colspan="5" class="muted">${q ? "কোনো user মেলেনি" : "কোনো user নেই"}</td></tr>`;
  };
  $("#userQ").oninput = draw;
  draw();
}

function showUserDetail(uid) {
  const user = (window.__users || []).find(u => u.uid === uid);
  if (!user) return;
  const videos = window.__userVideos || {};
  const ids = value => Array.isArray(value) ? value.filter(x => typeof x === "string") : [];
  const trackList = values => values.length
    ? `<ul>${values.map(id => `<li>${esc(videos[id] || "গানটি আর নেই")} <span class="muted">${esc(id)}</span></li>`).join("")}</ul>`
    : `<p class="muted">কোনো গান নেই</p>`;
  const playlists = user.playlists && typeof user.playlists === "object" && !Array.isArray(user.playlists)
    ? Object.entries(user.playlists).filter(([name]) => typeof name === "string")
    : [];
  const chatEnabled = window.__userChatAccess?.has(uid) === true;
  const d = $("#dlg");
  d.innerHTML = `
    <div class="user-detail">
      <div class="user-heading">${user.photoUrl ? `<img class="user-photo" src="${esc(user.photoUrl)}" alt="" referrerpolicy="no-referrer">` : ""}
        <div><h3>${esc(user.name || user.email || uid)}</h3><span class="muted">${esc(user.email || "Email unavailable")}</span></div></div>
      <div class="user-meta"><div><small>UID</small><code>${esc(uid)}</code></div>
        <div><small>Joined</small><span>${esc(fmt(user.createdAt))}</span></div>
        <div><small>Last login</small><span>${esc(fmt(user.lastLoginAt))}</span></div></div>
      <div class="user-list-section"><h4>❤️ Liked songs (${ids(user.likedVideos).length})</h4>${trackList(ids(user.likedVideos))}</div>
      <div class="user-list-section"><h4>🔖 Saved songs (${ids(user.savedVideos).length})</h4>${trackList(ids(user.savedVideos))}</div>
      <div class="user-list-section"><h4>♫ Playlists (${playlists.length})</h4>
        ${playlists.map(([title, tracks]) => `<details><summary>${esc(title)} <span class="muted">(${ids(tracks).length})</span></summary>${trackList(ids(tracks))}</details>`).join("") || '<p class="muted">কোনো playlist নেই</p>'}</div>
      <p class="muted user-readonly">এগুলো user-এর personal library; এখানে শুধু দেখা যাবে। গান/playlist user app থেকেই পরিবর্তন করবে।</p>
      <div class="row end"><button class="ghost" data-act="user-chat" data-id="${esc(uid)}" data-val="${chatEnabled ? 0 : 1}">${chatEnabled ? "Private chat বন্ধ করুন" : "Private chat চালু করুন"}</button>
        <button class="ghost" data-act="user-notify" data-id="${esc(uid)}">Notification পাঠান</button>
        <button class="primary" id="userClose">Close</button></div>
    </div>`;
  $("#userClose", d).onclick = () => d.close();
  d.showModal();
}

async function toggleUserChat(uid, enabled) {
  if (!enabled && !confirm("এই user-এর private chat access বন্ধ করবেন?")) return;
  await setDoc(doc(db, "chat_access", uid), { enabled, updatedAt: serverTimestamp() });
  $("#dlg").close();
  toast(enabled ? "Private chat চালু হয়েছে" : "Private chat বন্ধ হয়েছে");
  await viewUsers();
}

/* ---------- Cat AI conversations: admin-only user inbox ---------- */
async function viewAiChats() {
  const my = runId;
  aiCurrentUid = "";
  const us = await getDocs(collection(db, "users"));
  if (my !== runId) return;
  aiUsersById = new Map(us.docs.map(d => [d.id, { uid: d.id, ...d.data() }]));
  $("#view").innerHTML = `
    <div class="bar"><div><h2>Cat AI Chats</h2><span class="muted">User অনুযায়ী conversation · realtime · admin মুছা পর্যন্ত history থাকবে</span></div></div>
    <div class="ai-messenger">
      <aside class="ai-inbox"><div class="ai-inbox-head"><b>Conversations</b><input id="aiSearch" placeholder="User খুঁজুন" aria-label="Search AI conversations"></div>
        <div id="aiInbox" class="ai-inbox-list"><p class="muted">Loading…</p></div></aside>
      <section class="ai-thread">
        <header class="ai-thread-head"><div><b id="aiThreadTitle">কথোপকথন বাছুন</b><div id="aiThreadSub" class="muted">User-এর AI chat এখানে দেখা যাবে</div></div>
          <button id="aiClear" class="sm danger" data-act="ai-clear" hidden>Clear chat</button></header>
        <div id="aiMessages" class="ai-messages"><p class="muted">বাম পাশ থেকে user বাছুন</p></div>
      </section>
    </div>`;

  const paintInbox = () => {
    const box = $("#aiInbox");
    if (!box) return;
    const q = ($("#aiSearch")?.value || "").trim().toLowerCase();
    const rows = aiThreads.filter(t => {
      const u = aiUsersById.get(t.uid) || {};
      return !q || [u.name, u.email, t.uid].some(v => String(v || "").toLowerCase().includes(q));
    });
    box.innerHTML = rows.map(t => {
      const u = aiUsersById.get(t.uid) || {};
      const person = u.name || u.email || t.uid;
      return `<button class="ai-thread-item ${t.uid === aiCurrentUid ? "active" : ""}" data-act="ai-open" data-id="${esc(t.uid)}">
        ${u.photoUrl ? `<img src="${esc(u.photoUrl)}" alt="" referrerpolicy="no-referrer">` : '<span class="ai-avatar">🐱</span>'}
        <span class="ai-thread-copy"><b>${esc(person)}</b><small>${esc(u.email || t.uid)}</small>
          <span>${esc(t.lastRole === "user" ? "User: " : "Cat AI: ")}${esc(t.lastMessage || "")}</span></span>
        <time>${esc(fmt(t.lastMessageAt))}</time></button>`;
    }).join("") || `<p class="muted ai-empty">${q ? "কোনো user মেলেনি" : "এখনো কোনো AI conversation নেই"}</p>`;
  };
  $("#aiSearch").oninput = paintInbox;
  paintAiInbox = paintInbox;

  aiInboxUnsub = onSnapshot(
    query(collection(db, "cat_ai_chats"), orderBy("lastMessageAt", "desc"), limit(100)),
    snap => {
      aiThreads = snap.docs.map(d => ({ uid: d.id, ...d.data() }));
      paintInbox();
      if (aiCurrentUid && !aiThreads.some(t => t.uid === aiCurrentUid)) {
        aiMessagesUnsub?.(); aiMessagesUnsub = null;
        aiCurrentUid = "";
        $("#aiClear").hidden = true;
        $("#aiThreadTitle").textContent = "কথোপকথন বাছুন";
        $("#aiThreadSub").textContent = "User-এর AI chat এখানে দেখা যাবে";
        $("#aiMessages").innerHTML = '<p class="muted">বাম পাশ থেকে user বাছুন</p>';
      } else if (!aiCurrentUid && aiThreads.length) {
        openAiConversation(aiThreads[0].uid);
      }
    },
    error => {
      fail(error);
      const box = $("#aiInbox");
      if (box) box.innerHTML = `<p class="ai-load-error">Conversation list load হয়নি (${esc(error.code || "error")})। Firebase Rules ও admin access পরীক্ষা করে refresh করুন।</p>`;
    }
  );
  unsubAcks = () => {
    aiInboxUnsub?.(); aiInboxUnsub = null;
    aiMessagesUnsub?.(); aiMessagesUnsub = null;
    clearTimeout(aiMessagesTimer);
  };
}

function openAiConversation(uid) {
  const thread = aiThreads.find(t => t.uid === uid);
  if (!thread) return;
  aiMessagesUnsub?.(); aiMessagesUnsub = null;
  clearTimeout(aiMessagesTimer);
  aiCurrentUid = uid;
  aiLatestMessages = [];
  aiOlderMessages = [];
  aiOldestCursor = null;
  aiHasMore = false;
  const user = aiUsersById.get(uid) || {};
  $("#aiThreadTitle").textContent = user.name || user.email || uid;
  $("#aiThreadSub").textContent = user.email || uid;
  $("#aiClear").hidden = false;
  $("#aiMessages").innerHTML = '<p class="muted">Loading messages…</p>';
  paintAiInbox();

  aiMessagesUnsub = onSnapshot(
    query(collection(db, "cat_ai_chats", uid, "messages"), orderBy("createdAt", "desc"), limit(100)),
    snap => {
      const box = $("#aiMessages");
      if (!box || aiCurrentUid !== uid) return;
      clearTimeout(aiMessagesTimer);
      const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
      aiLatestMessages = snap.docs;
      aiOldestCursor = snap.docs.at(-1) || null;
      aiHasMore = snap.size === 100;
      renderAiMessages(stick);
    },
    error => {
      clearTimeout(aiMessagesTimer);
      if (aiCurrentUid !== uid || !$("#aiMessages")) return;
      console.error("Cat AI message listener failed", error);
      const code = error.code || "unknown";
      const hint = code === "permission-denied"
        ? "Firestore Rules-এ cat_ai_chats/{uid}/messages read permission আছে কি না এবং এই admin UID admins collection-এ আছে কি না দেখুন।"
        : "Internet connection পরীক্ষা করে আবার চেষ্টা করুন।";
      $("#aiMessages").innerHTML = `<div class="ai-load-error"><b>Message load হয়নি (${esc(code)})</b><br>${esc(hint)}
        <button class="ghost sm" data-act="ai-retry" data-id="${esc(uid)}">আবার চেষ্টা</button></div>`;
      toast(`Cat AI chat load failed: ${error.message || code}`, true);
    }
  );
  aiMessagesTimer = setTimeout(() => {
    if (aiCurrentUid === uid && $("#aiMessages")?.textContent.includes("Loading messages")) {
      $("#aiMessages").innerHTML = `<div class="ai-load-error">১০ সেকেন্ডেও Firestore response আসেনি। Network বা Rules পরীক্ষা করে আবার চেষ্টা করুন।
        <button class="ghost sm" data-act="ai-retry" data-id="${esc(uid)}">আবার চেষ্টা</button></div>`;
    }
  }, 10_000);
}

function renderAiMessages(stickToBottom = false) {
  const box = $("#aiMessages");
  if (!box) return;
  const docs = new Map([...aiOlderMessages, ...aiLatestMessages].map(d => [d.id, d]));
  const rows = [...docs.values()].sort((a, b) => {
    const at = a.data().createdAt?.toMillis?.() || 0;
    const bt = b.data().createdAt?.toMillis?.() || 0;
    return at - bt || a.id.localeCompare(b.id);
  });
  box.innerHTML = `${aiHasMore ? '<button class="ghost sm ai-load-older" data-act="ai-older">আগের message দেখুন</button>' : ""}
    ${rows.map(d => {
      const m = d.data(), mine = m.role === "user";
      return `<article class="ai-message ${mine ? "from-user" : "from-cat"}">
        <div class="ai-message-role">${mine ? "User" : "Cat AI"}</div>
        <div class="ai-message-text">${esc(m.text)}</div><time>${esc(fmt(m.createdAt))}</time></article>`;
    }).join("") || '<p class="muted">এই conversation-এ এখনো কোনো message নেই</p>'}`;
  if (stickToBottom) box.scrollTop = box.scrollHeight;
}

async function loadOlderAiMessages() {
  if (!aiCurrentUid || !aiOldestCursor || !aiHasMore) return;
  const uid = aiCurrentUid;
  const box = $("#aiMessages");
  if (!box) return;
  const oldHeight = box.scrollHeight, oldTop = box.scrollTop;
  const older = await getDocs(query(
    collection(db, "cat_ai_chats", uid, "messages"),
    orderBy("createdAt", "desc"), startAfter(aiOldestCursor), limit(100)
  ));
  if (aiCurrentUid !== uid) return;
  aiOlderMessages = [...aiOlderMessages, ...older.docs];
  aiOldestCursor = older.docs.at(-1) || aiOldestCursor;
  aiHasMore = older.size === 100;
  renderAiMessages();
  box.scrollTop = oldTop + box.scrollHeight - oldHeight;
}

async function clearAiHistory() {
  const uid = aiCurrentUid;
  if (!uid || !confirm("এই user-এর সম্পূর্ণ Cat AI chat history মুছে ফেলবেন?")) return;
  aiMessagesUnsub?.(); aiMessagesUnsub = null;
  const messages = collection(db, "cat_ai_chats", uid, "messages");
  while (true) {
    const snap = await getDocs(query(messages, limit(400)));
    if (snap.empty) break;
    const batch = writeBatch(db);
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
  }
  await deleteDoc(doc(db, "cat_ai_chats", uid));
  aiCurrentUid = "";
  clearTimeout(aiMessagesTimer);
  aiLatestMessages = [];
  aiOlderMessages = [];
  aiOldestCursor = null;
  aiHasMore = false;
  if ($("#aiThreadTitle")) $("#aiThreadTitle").textContent = "কথোপকথন মুছে ফেলা হয়েছে";
  if ($("#aiThreadSub")) $("#aiThreadSub").textContent = "নতুন message এলে এখানে দেখা যাবে";
  if ($("#aiClear")) $("#aiClear").hidden = true;
  if ($("#aiMessages")) $("#aiMessages").innerHTML = '<p class="muted">এই chat history মুছে ফেলা হয়েছে</p>';
  toast("Cat AI chat history মুছে ফেলা হয়েছে");
}

/* ---------- categories ---------- */
async function loadCats() {
  const s = await getDocs(collection(db, "categories"));
  cats = s.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
}
async function viewCategories() {
  const my = runId;
  await loadCats();
  if (my !== runId) return;
  $("#view").innerHTML = `<div class="bar"><h2>Categories</h2><button class="primary" data-act="cat-new">+ New Category</button></div>
  <div class="tablewrap"><table><tr><th>Order</th><th>Name</th><th>Subcategories</th><th></th></tr>
  ${cats.map(c => `<tr><td>${esc(c.sortOrder ?? 0)}</td><td>${esc(c.name)}</td>
    <td>${(c.subcategories || []).map(s => `<span class="tag">${esc(s)}</span>`).join(" ")}</td>
    <td class="actions"><button class="sm" data-act="cat-edit" data-id="${esc(c.id)}">Edit</button>
    <button class="sm danger" data-act="cat-del" data-id="${esc(c.id)}">Delete</button></td></tr>`).join("") || `<tr><td colspan="4" class="muted">No categories</td></tr>`}
  </table></div>`;
}
function catForm(id) {
  const c = cats.find(x => x.id === id) || {};
  openForm(id ? "Edit Category" : "New Category", `
    <label>Name</label><input name="name" required value="${esc(c.name)}">
    <label>Subcategories (comma separated — add / rename / remove here)</label>
    <textarea name="subs" rows="3">${esc((c.subcategories || []).join(", "))}</textarea>
    <div class="row"><div><label>Thumbnail URL (optional)</label><input name="thumbnail" value="${esc(c.thumbnail)}"></div>
    <div><label>Sort order</label><input name="sortOrder" type="number" value="${esc(c.sortOrder ?? 0)}"></div></div>`,
    async f => {
      const data = {
        name: f.get("name").trim(),
        subcategories: [...new Set(f.get("subs").split(",").map(s => s.trim()).filter(Boolean))],
        thumbnail: f.get("thumbnail").trim(),
        sortOrder: Number(f.get("sortOrder")) || 0,
        updatedAt: serverTimestamp()
      };
      if (id) await updateDoc(doc(db, "categories", id), data);
      else await addDoc(collection(db, "categories"), { ...data, createdAt: serverTimestamp() });
      viewCategories();
    });
}

/* ---------- videos ---------- */
async function viewVideos() {
  const my = runId;
  const [, s] = await Promise.all([loadCats(), getDocs(collection(db, "videos"))]);
  const vids = s.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.rating || 0) - (a.rating || 0) || (a.sortOrder || 0) - (b.sortOrder || 0));
  if (my !== runId) return;
  $("#view").innerHTML = `<div class="bar"><h2>Videos (${vids.length})</h2><button class="primary" data-act="video-new">+ Add Video</button></div>
  <div class="tablewrap"><table><tr><th></th><th>Title</th><th>Category</th><th>★</th><th>Status</th><th></th></tr>
  ${vids.map(v => `<tr><td><img class="thumb" src="${esc(v.thumbnailUrl)}" alt="" referrerpolicy="no-referrer"></td>
    <td>${esc(v.title)}<br><span class="muted">${esc(v.duration)}</span></td>
    <td>${esc(v.category)} • ${esc(v.subcategory)}</td><td>${esc(v.rating)}</td>
    <td><span class="tag ${v.isPublished ? "on" : "off"}">${v.isPublished ? "Published" : "Hidden"}</span>
        ${v.isTrending ? '<span class="tag on">Trending</span>' : ""}</td>
    <td class="actions"><button class="sm" data-act="video-edit" data-id="${esc(v.id)}">Edit</button>
    <button class="sm" data-act="video-pub" data-id="${esc(v.id)}" data-val="${v.isPublished ? 0 : 1}">${v.isPublished ? "Unpublish" : "Publish"}</button>
    <button class="sm danger" data-act="video-del" data-id="${esc(v.id)}">Delete</button></td></tr>`).join("") || `<tr><td colspan="6" class="muted">No videos</td></tr>`}
  </table></div>`;
  window.__vids = vids;
}
const togglePub = async (id, val) => {
  await updateDoc(doc(db, "videos", id), { isPublished: val, updatedAt: serverTimestamp() });
  if (val) {
    const v = (window.__vids || []).find(x => x.id === id);
    if (v) await notifyNewVideo(v);
  }
  viewVideos();
};

/**
 * push-notify-worker (Cloudflare Worker) কে কল করে real FCM push পাঠায় — app বন্ধ থাকলেও পৌঁছায়।
 * target: "all" অথবা নির্দিষ্ট user-এর uid। সফল হলে শুধু history-র জন্য notification_log-এ একটা রেকর্ড রাখে।
 */
async function sendPush(target, title, body, auto = false, extra = {}) {
  if (!CFG.notifyWorkerUrl) {
    throw new Error("notifyWorkerUrl config.js তে সেট নেই — push-notify-worker/README.md অনুযায়ী Worker deploy করে GitHub Secret NOTIFY_WORKER_URL বসান");
  }
  const idToken = await auth.currentUser.getIdToken();
  const { chat, ...ex } = extra;                              // chat=true: chat এর আড়ালের alert (লগে যায় না)
  extra = ex;
  const logRef = doc(collection(db, "notification_log"));   // id আগেই — app এই id দিয়ে delivered/opened লেখে
  const r = await fetch(CFG.notifyWorkerUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken, target, title, body, nid: (chat ? "chat_" : "") + logRef.id, ...extra })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || "Notification পাঠানো যায়নি");
  if (chat) return;
  await setDoc(logRef, {
    title, body, target, auto, videoId: extra.videoId || null, createdAt: serverTimestamp(), createdBy: auth.currentUser.uid
  }).catch(() => {});
}

/* ---------- Auto notification template (admin edit করতে পারে) ----------
   placeholder: %d-song-name% = গানের নাম, %d-upload time% = আপলোডের সময় */
const DEFAULT_TPL = {
  title: "CSM Mohasin Alam uploaded a new Song 🎵",
  body: "%d-song-name%\nUpload time : %d-upload time%",
  button: "Open"
};
async function loadTemplate() {
  try {
    const s = await getDoc(doc(db, "settings", "notifyTemplate"));
    return { ...DEFAULT_TPL, ...(s.exists() ? s.data() : {}) };
  } catch { return { ...DEFAULT_TPL }; }
}
const fillTpl = (t, vars) => String(t || "")
  .replaceAll("%d-song-name%", vars.name).replaceAll("%d-upload time%", vars.time);
const nowText = () => new Date().toLocaleString("en-GB", {
  timeZone: "Asia/Dhaka", day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", hour12: true
});

/** Cloudinary হলে notification এর জন্য হালকা ৮০০×৪০০ jpg বানায়; অন্য host হলে যেমন আছে তেমন */
function notifyImage(url) {
  if (!url || !/^https:\/\//.test(url)) return "";
  try {
    const u = new URL(url);
    if (u.hostname === "res.cloudinary.com" && url.includes("/upload/") && !/\/upload\/[a-z]_/.test(url)) {
      return url.replace("/upload/", "/upload/w_800,h_400,c_fill,g_auto,f_jpg,q_auto/").replace(/\.(mp4|mov|webm|m3u8)(\?.*)?$/i, ".jpg");
    }
  } catch { /* ignore */ }
  return url;
}

/** নতুন ভিডিও publish হলে "all"-কে অটো push (template অনুযায়ী) — Open চাপলে ঐ গানটাই খুলবে */
async function notifyNewVideo(v) {
  try {
    const t = await loadTemplate();
    const vars = { name: v.title, time: nowText() };
    await sendPush("all", fillTpl(t.title, vars), fillTpl(t.body, vars), true,
      { videoId: v.id, button: t.button || "Open", image: notifyImage(v.thumbnailUrl) });
  } catch (e) { console.error("auto-notify failed", e); }
}

async function cloudUpload(file, type, onProgress) {
  if (!CFG.cloudinaryCloudName || !CFG.cloudinaryUploadPreset) throw new Error("Cloudinary cloud name / unsigned upload preset সেট করা নেই");
  // API Secret ব্যবহার হয় না — unsigned preset
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append("file", file); fd.append("upload_preset", CFG.cloudinaryUploadPreset);
    const x = new XMLHttpRequest();
    x.open("POST", `https://api.cloudinary.com/v1_1/${CFG.cloudinaryCloudName}/${type}/upload`);
    x.upload.onprogress = e => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    x.onload = () => { const j = JSON.parse(x.responseText || "{}"); x.status < 300 ? resolve(j) : reject(new Error(j.error?.message || "Upload failed")); };
    x.onerror = () => reject(new Error("Network error"));
    x.send(fd);
  });
}
const mmss = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const autoThumb = url => url.replace("/video/upload/", "/video/upload/so_3,w_700,h_424,c_fill/").replace(/\.[a-z0-9]+$/i, ".jpg");

function videoForm(id) {
  const v = (window.__vids || []).find(x => x.id === id) || { rating: 3, isPublished: true, sortOrder: 0 };
  const catOpts = sel => cats.map(c => `<option ${c.name === sel ? "selected" : ""}>${esc(c.name)}</option>`).join("");
  const subOpts = (cat, sel) => ((cats.find(c => c.name === cat) || {}).subcategories || []).map(s => `<option ${s === sel ? "selected" : ""}>${esc(s)}</option>`).join("");
  const firstCat = v.category || cats[0]?.name || "";
  const d = openForm(id ? "Edit Video" : "Add Video", `
    <label>Title</label><input name="title" required value="${esc(v.title)}">
    <label>Description</label><textarea name="description" rows="3">${esc(v.description)}</textarea>
    <label>Video URL (Cloudinary) — paste করুন অথবা upload করুন</label>
    <input name="videoUrl" required value="${esc(v.videoUrl)}">
    <div class="up"><input type="file" id="vfile" accept="video/*"><span class="progress" id="vprog"></span></div>
    <label>Thumbnail URL</label><input name="thumbnailUrl" required value="${esc(v.thumbnailUrl)}">
    <div class="up"><input type="file" id="tfile" accept="image/*"><span class="progress" id="tprog"></span></div>
    <div class="row"><div><label>Duration</label><input name="duration" placeholder="4:23" value="${esc(v.duration)}"></div>
      <div><label>Star rating</label><select name="rating">${[3, 2, 1].map(n => `<option value="${n}" ${n === v.rating ? "selected" : ""}>${n} Star</option>`).join("")}</select></div>
      <div><label>Sort order</label><input name="sortOrder" type="number" value="${esc(v.sortOrder ?? 0)}"></div></div>
    <div class="row"><div><label>Main category</label><select name="category" id="catSel" required>${catOpts(firstCat)}</select></div>
      <div><label>Subcategory</label><select name="subcategory" id="subSel">${subOpts(firstCat, v.subcategory)}</select></div></div>
    <label><input type="checkbox" name="isTrending" ${v.isTrending ? "checked" : ""}>Trending</label>
    <label><input type="checkbox" name="isPublished" ${v.isPublished ? "checked" : ""}>Published</label>`,
    async f => {
      const data = {
        title: f.get("title").trim(), description: f.get("description").trim(),
        videoUrl: f.get("videoUrl").trim(), thumbnailUrl: f.get("thumbnailUrl").trim(),
        duration: f.get("duration").trim(), rating: Number(f.get("rating")),
        category: f.get("category"), subcategory: f.get("subcategory") || "",
        isTrending: f.get("isTrending") === "on", isPublished: f.get("isPublished") === "on",
        sortOrder: Number(f.get("sortOrder")) || 0, updatedAt: serverTimestamp()
      };
      if (id) {
        await updateDoc(doc(db, "videos", id), data);
      } else {
        const ref = await addDoc(collection(db, "videos"), { ...data, createdAt: serverTimestamp() });
        if (data.isPublished) await notifyNewVideo({ id: ref.id, title: data.title, thumbnailUrl: data.thumbnailUrl });
      }
      viewVideos();
    });
  $("#catSel", d).onchange = e => ($("#subSel", d).innerHTML = subOpts(e.target.value, ""));
  $("#vfile", d).onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const r = await cloudUpload(file, "video", p => ($("#vprog", d).textContent = p + "%"));
      $("[name=videoUrl]", d).value = r.secure_url;
      if (!$("[name=thumbnailUrl]", d).value) $("[name=thumbnailUrl]", d).value = autoThumb(r.secure_url);
      if (r.duration) $("[name=duration]", d).value = mmss(r.duration);
      $("#vprog", d).textContent = "Uploaded ✓";
    } catch (err) { fail(err); }
  };
  $("#tfile", d).onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const r = await cloudUpload(file, "image", p => ($("#tprog", d).textContent = p + "%"));
      $("[name=thumbnailUrl]", d).value = r.secure_url; $("#tprog", d).textContent = "Uploaded ✓";
    } catch (err) { fail(err); }
  };
}

/* ---------- notices ---------- */
async function viewNotices() {
  const my = runId;
  const s = await getDocs(collection(db, "notices"));
  notices = s.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
  if (my !== runId) return;
  $("#view").innerHTML = `<div class="bar"><h2>Notices</h2><button class="primary" data-act="notice-new">+ New Notice</button></div>
  <div class="tablewrap"><table><tr><th>Title / Message</th><th>Status</th><th>Created</th><th></th></tr>
  ${notices.map(n => `<tr><td><b>${esc(n.title)}</b><br><span class="muted">${esc(n.message)}</span></td>
    <td><span class="tag ${n.isActive ? "on" : "off"}">${n.isActive ? "Active" : "Disabled"}</span></td>
    <td class="muted">${esc(fmt(n.createdAt))}</td>
    <td class="actions"><button class="sm" data-act="notice-acks" data-id="${esc(n.id)}">Who pressed OK</button>
    <button class="sm" data-act="notice-edit" data-id="${esc(n.id)}">Edit</button>
    <button class="sm" data-act="notice-toggle" data-id="${esc(n.id)}" data-val="${n.isActive ? 0 : 1}">${n.isActive ? "Disable" : "Publish again"}</button>
    <button class="sm danger" data-act="notice-del" data-id="${esc(n.id)}">Delete</button></td></tr>`).join("") || `<tr><td colspan="4" class="muted">No notices</td></tr>`}
  </table></div><div id="acks" class="panel"></div>`;
}

// একই সময়ে শুধু একটি Notice active থাকে
async function deactivateAll(batch) {
  const s = await getDocs(query(collection(db, "notices"), where("isActive", "==", true)));
  s.forEach(d => batch.update(d.ref, { isActive: false }));
}
// নতুন doc = নতুন ID → সব user কে আবার দেখানো হবে
async function publishNew(title, message) {
  const batch = writeBatch(db);
  await deactivateAll(batch);
  batch.set(doc(collection(db, "notices")), {
    title, message, isActive: true, createdAt: serverTimestamp(), publishedAt: serverTimestamp(), updatedAt: serverTimestamp()
  });
  await batch.commit();
}
function noticeForm(id) {
  const n = notices.find(x => x.id === id) || { title: "Notice" };
  const d = openForm(id ? "Edit Notice" : "New Notice", `
    <label>Title</label><input name="title" required value="${esc(n.title)}">
    <label>Message</label><textarea name="message" rows="5" required>${esc(n.message)}</textarea>
    <p class="muted" style="font-size:13px">• <b>Save</b> = শুধু লেখা পরিবর্তন (যারা আগে OK চেপেছে তাদের আবার দেখাবে না)।<br>
    • <b>Publish as new</b> = নতুন Notice হিসেবে প্রকাশ; সব user কে আবার দেখাবে।</p>`,
    async f => {
      const title = f.get("title").trim(), message = f.get("message").trim();
      if (id) await updateDoc(doc(db, "notices", id), { title, message, updatedAt: serverTimestamp() });
      else await addDoc(collection(db, "notices"), { title, message, isActive: false, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      viewNotices();
    });
  const pub = document.createElement("button");
  pub.type = "button"; pub.className = "primary"; pub.textContent = "Publish as new";
  pub.onclick = async () => {
    const f = $("#f", d);
    if (!f.reportValidity()) return;
    try { await publishNew(f.elements["title"].value.trim(), f.elements["message"].value.trim()); d.close(); toast("Published"); viewNotices(); }
    catch (err) { fail(err); }
  };
  $(".row.end", d).prepend(pub);
}
async function toggleNotice(id, on) {
  if (on) {
    // আবার Publish = নতুন ID দিয়ে copy, যাতে সবাই আবার দেখে
    const n = notices.find(x => x.id === id);
    await publishNew(n.title, n.message);
  } else {
    await updateDoc(doc(db, "notices", id), { isActive: false, updatedAt: serverTimestamp() });
  }
  viewNotices();
}
async function delNotice(id) {
  if (!confirm("Delete this notice and all its OK records?")) return;
  const acks = await getDocs(collection(db, "notices", id, "acks"));
  const batch = writeBatch(db);
  acks.forEach(a => batch.delete(a.ref));
  batch.delete(doc(db, "notices", id));
  await batch.commit();
  toast("Deleted"); viewNotices();
}

/* ---------- Activity (কে কোন গান শুনল / কে কখন app খুলল) ---------- */
const dur = ms => {
  const s = Math.round((ms || 0) / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}h ${m}m ${x}s` : m ? `${m}m ${x}s` : `${x}s`;
};
async function viewActivity() {
  const my = runId;
  const [ss, ps] = await Promise.all([
    getDocs(query(collection(db, "sessions"), orderBy("startedAt", "desc"), limit(300))),
    getDocs(query(collection(db, "play_logs"), orderBy("startedAt", "desc"), limit(300)))
  ]);
  const sessions = ss.docs.map(d => ({ id: d.id, ...d.data() }));
  const plays = ps.docs.map(d => ({ id: d.id, ...d.data() }));
  const who = x => `${esc(x.name || "—")}<br><span class="muted">${esc(x.email || x.uid)}</span>`;

  if (my !== runId) return;
  $("#view").innerHTML = `
    <div class="bar"><h2>Activity</h2>
      <input id="actQ" placeholder="User নাম / email / গান খুঁজুন" style="max-width:280px"></div>
    <h3>App Sessions (কখন খুলল, কতক্ষণ ছিল)</h3>
    <div class="card" style="overflow:auto"><table id="tSess">
      <thead><tr><th>User</th><th>Opened</th><th>Last active</th><th>Time in app</th><th>Device</th></tr></thead>
      <tbody></tbody></table></div>
    <h3 style="margin-top:28px">Songs Played (কে কোন গান কখন শুনল)</h3>
    <div class="card" style="overflow:auto"><table id="tPlay">
      <thead><tr><th>User</th><th>Song</th><th>Started</th><th>Listened</th></tr></thead>
      <tbody></tbody></table></div>`;

  const draw = () => {
    const q = $("#actQ").value.trim().toLowerCase();
    const hit = (...f) => !q || f.some(v => String(v || "").toLowerCase().includes(q));
    $("#tSess tbody").innerHTML = sessions.filter(x => hit(x.name, x.email, x.device)).map(x => `
      <tr><td>${who(x)}</td><td>${fmt(x.startedAt)}</td><td>${fmt(x.endedAt)}</td>
      <td>${dur(x.activeMs)}</td><td class="muted">${esc(x.device || "")}</td></tr>`).join("")
      || `<tr><td colspan="5" class="muted">কোনো ডেটা নেই</td></tr>`;
    $("#tPlay tbody").innerHTML = plays.filter(x => hit(x.name, x.email, x.title)).map(x => `
      <tr><td>${who(x)}</td><td>${esc(x.title || x.videoId)}</td><td>${fmt(x.startedAt)}</td>
      <td>${dur(x.listenedMs)}</td></tr>`).join("")
      || `<tr><td colspan="4" class="muted">কোনো ডেটা নেই</td></tr>`;
  };
  $("#actQ").oninput = draw;
  draw();
}

/* ---------- Notify (push notification — all users / নির্দিষ্ট user) ---------- */
async function viewNotify() {
  const my = runId;
  const initialTarget = notifyTargetUid;
  notifyTargetUid = "";
  const [us, rs, tpl] = await Promise.all([
    getDocs(collection(db, "users")),
    getDocs(query(collection(db, "notification_log"), orderBy("createdAt", "desc"), limit(30))),
    loadTemplate()
  ]);
  const users = us.docs.map(d => ({ uid: d.id, ...d.data() }))
    .sort((a, b) => (a.name || a.email || "").localeCompare(b.name || b.email || ""));
  const recent = rs.docs.map(d => ({ id: d.id, ...d.data() }));
  const evSnaps = await Promise.all(recent.map(n => getDocs(collection(db, "notification_log", n.id, "events")).catch(() => null)));
  recent.forEach((n, i) => { n.ev = evSnaps[i] ? evSnaps[i].docs.map(d => ({ uid: d.id, ...d.data() })) : []; });
  window.__notifs = recent;
  const nameOf = uid => { const u = users.find(x => x.uid === uid); return u ? (u.name || u.email || uid) : uid; };

  if (my !== runId) return;
  $("#view").innerHTML = `
    <div class="bar"><h2>New Song Auto Notification</h2></div>
    <div class="card" style="max-width:560px">
      <p class="muted">নতুন গান Publish হলে সবাইকে এই লেখা অটো যাবে। Open চাপলে ঐ গানটা খুলবে।<br>
      ব্যবহার করা যাবে: <code>%d-song-name%</code> (গানের নাম), <code>%d-upload time%</code> (আপলোডের সময়)</p>
      <form id="tplForm">
        <label>Title</label><input name="title" required maxlength="100" value="${esc(tpl.title)}">
        <label>Message</label><textarea name="body" rows="3" required maxlength="400">${esc(tpl.body)}</textarea>
        <label>Button text</label><input name="button" required maxlength="20" value="${esc(tpl.button)}">
        <div class="row end"><button class="primary" type="submit">Save template</button></div>
      </form>
    </div>
    <div class="bar" style="margin-top:28px"><h2>Send Notification</h2></div>
    <div class="card" style="max-width:560px">
      <form id="notifyForm">
        <label>Title</label><input name="title" required maxlength="80" placeholder="যেমনঃ নতুন আপডেট!">
        <label>Message</label><textarea name="body" rows="3" required maxlength="500"></textarea>
        <label>Send to</label>
        <select name="target">
          <option value="all">সবাইকে (All users)</option>
          ${users.map(u => `<option value="${esc(u.uid)}" ${u.uid === initialTarget ? "selected" : ""}>${esc(u.name || u.email || u.uid)}</option>`).join("")}
        </select>
        <div class="row end"><button class="primary" type="submit">Send</button></div>
      </form>
    </div>
    <div class="bar" style="margin-top:28px"><h2>Recently sent</h2></div>
    <div class="tablewrap"><table><tr><th>Title / Message</th><th>Sent to</th><th>Sent at</th><th>Delivered</th><th>Opened</th><th></th></tr>
    ${recent.map(n => `<tr><td><b>${esc(n.title)}</b><br><span class="muted">${esc(n.body)}</span>${n.auto ? ' <span class="tag">Auto</span>' : ""}</td>
      <td>${n.target === "all" ? "All users" : esc(nameOf(n.target))}</td>
      <td class="muted">${esc(fmt(n.createdAt))}</td>
      <td><span class="tag on">${n.ev.filter(e => e.deliveredAt).length}</span></td>
      <td><span class="tag on">${n.ev.filter(e => e.openedAt).length}</span></td>
      <td class="actions"><button class="sm" data-act="notif-det" data-id="${esc(n.id)}">Details</button> <button class="sm danger" data-act="notif-del" data-id="${esc(n.id)}">Delete</button></td></tr>`).join("")
      || `<tr><td colspan="6" class="muted">No notifications sent yet</td></tr>`}
    </table></div>`;

  $("#tplForm").onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await setDoc(doc(db, "settings", "notifyTemplate"), {
        title: f.get("title").trim(), body: f.get("body").trim(), button: f.get("button").trim(),
        updatedAt: serverTimestamp()
      });
      toast("Template saved");
    } catch (err) { fail(err); }
  };

  $("#notifyForm").onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    const btn = $("button[type=submit]", e.target); btn.disabled = true;
    try {
      await sendPush(f.get("target"), f.get("title").trim(), f.get("body").trim());
      toast("Notification sent"); viewNotify();
    } catch (err) { fail(err); btn.disabled = false; }
  };
}

/* Notice এ কে কে OK চেপেছে (live) + কে এখনো চাপেনি */
async function showAcks(id) {
  unsubAcks?.();
  const n = notices.find(x => x.id === id);
  const users = (await getDocs(collection(db, "users"))).docs.map(d => ({ uid: d.id, ...d.data() }));
  const panel = $("#acks");
  unsubAcks = onSnapshot(query(collection(db, "notices", id, "acks"), orderBy("ackedAt", "desc")), snap => {
    const acks = snap.docs.map(d => ({ uid: d.id, ...d.data() }));
    const done = new Set(acks.map(a => a.uid));
    const pending = users.filter(u => !done.has(u.uid));
    const person = u => `<td>${u.photoUrl ? `<img class="ava" src="${esc(u.photoUrl)}" alt="" referrerpolicy="no-referrer">` : ""}${esc(u.name || "—")}</td><td>${esc(u.email)}</td>`;
    panel.innerHTML = `<h2>“${esc(n.title)}” — acknowledgements</h2>
      <div class="counts"><span class="tag on">OK pressed: ${acks.length}</span><span class="tag off">Not yet: ${pending.length}</span><span class="tag">Total users: ${users.length}</span></div>
      <div class="tablewrap"><table><tr><th>Name</th><th>Email</th><th>Pressed OK at</th></tr>
      ${acks.map(a => `<tr>${person(a)}<td>${esc(fmt(a.ackedAt))}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">কেউ এখনো OK চাপেনি</td></tr>`}</table></div>
      <h3 style="margin-top:20px" class="muted">এখনো OK চাপেনি</h3>
      <div class="tablewrap"><table><tr><th>Name</th><th>Email</th></tr>
      ${pending.map(u => `<tr>${person(u)}</tr>`).join("") || `<tr><td colspan="2" class="muted">সবাই OK চেপেছে ✓</td></tr>`}</table></div>`;
    panel.scrollIntoView({ behavior: "smooth" });
  }, fail);
}

/* কোন notification কে পেল (delivered) আর কে খুলল (opened) */
function notifDetails(id) {
  const n = (window.__notifs || []).find(x => x.id === id);
  if (!n) return;
  const ev = [...n.ev].sort((a, b) => (b.deliveredAt?.seconds || 0) - (a.deliveredAt?.seconds || 0));
  const d = $("#dlg");
  d.innerHTML = `<h3>${esc(n.title)}</h3>
    <p class="muted">Sent: ${esc(fmt(n.createdAt))} • Delivered: ${ev.filter(e => e.deliveredAt).length} • Opened: ${ev.filter(e => e.openedAt).length}</p>
    <div class="tablewrap"><table><tr><th>User</th><th>Delivered</th><th>Opened</th></tr>
    ${ev.map(e => `<tr><td>${esc(e.name || "—")}<br><span class="muted">${esc(e.email || e.uid)}</span></td>
      <td>${esc(fmt(e.deliveredAt))}</td><td>${esc(fmt(e.openedAt))}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">এখনো কারো থেকে রেকর্ড আসেনি</td></tr>`}
    </table></div><div class="row end"><button class="ghost" id="cl">Close</button></div>`;
  $("#cl", d).onclick = () => d.close();
  d.showModal();
}

/* ---------- Updates: নতুন version সেট + কে পুরোনো version এ আছে ---------- */
async function viewUpdate() {
  const my = runId;
  const [ps, us] = await Promise.all([
    getDocs(query(collection(db, "presence"), orderBy("lastSeen", "desc"), limit(500))),
    getDoc(doc(db, "settings", "appUpdate"))
  ]);
  const u = us.exists() ? us.data() : {};
  const latest = Number(u.latestVersionCode) || 0;
  const rows = ps.docs.map(d => ({ id: d.id, ...d.data() }));
  const old = rows.filter(r => (r.versionCode || 0) < latest);
  if (my !== runId) return;
  $("#view").innerHTML = `
    <div class="bar"><h2>App Update</h2></div>
    <div class="card" style="max-width:600px">
      <p class="muted">GitHub Actions এর run number-ই version code (প্রতি build এ নিজে বাড়ে)। নতুন APK build হলে এখানে সেই code + APK এর সরাসরি download link দিন — user এর app খুললে "Update" পপআপ আসবে।</p>
      <form id="updForm">
        <div class="row"><div><label>Latest version code</label><input name="code" type="number" required value="${esc(u.latestVersionCode ?? "")}"></div>
        <div><label>Latest version name</label><input name="vname" value="${esc(u.latestVersionName ?? "")}" placeholder="1.0.25"></div></div>
        <label>APK download link (direct URL)</label><input name="url" type="url" required value="${esc(u.apkUrl ?? "")}">
        <label>Update notes</label><textarea name="notes" rows="3">${esc(u.notes ?? "")}</textarea>
        <label>Minimum version code (এর নিচের version এ জোর করে update — 0 হলে optional)</label>
        <input name="min" type="number" value="${esc(u.minVersionCode ?? 0)}">
        <div class="row end"><button class="primary">Save update info</button></div>
      </form>
    </div>
    <div class="counts" style="margin-top:22px"><span class="tag">Total users: ${rows.length}</span>
      <span class="tag off">পুরোনো version: ${old.length}</span><span class="tag on">Latest: ${rows.length - old.length}</span></div>
    <div class="tablewrap"><table><tr><th>User</th><th>Version</th><th>Device</th><th>Last seen</th><th></th></tr>
    ${rows.map(r => `<tr><td>${esc(r.name || "—")}<br><span class="muted">${esc(r.email || r.id)}</span></td>
      <td>${esc(r.versionName || "—")} <span class="muted">(${esc(r.versionCode ?? "?")})</span></td>
      <td class="muted">${esc(r.device || "")}</td><td class="muted">${esc(fmt(r.lastSeen))}</td>
      <td>${(r.versionCode || 0) < latest ? '<span class="tag off">Old</span>' : '<span class="tag on">OK</span>'}</td></tr>`).join("")
      || `<tr><td colspan="5" class="muted">এখনো কোনো ডেটা নেই (user রা নতুন app খুললে আসবে)</td></tr>`}</table></div>`;
  $("#updForm").onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await setDoc(doc(db, "settings", "appUpdate"), {
        latestVersionCode: Number(f.get("code")), latestVersionName: f.get("vname").trim(),
        apkUrl: f.get("url").trim(), notes: f.get("notes").trim(),
        minVersionCode: Number(f.get("min")) || 0, updatedAt: serverTimestamp()
      });
      toast("Update info saved"); viewUpdate();
    } catch (err) { fail(err); }
  };
}

/* ---------- Live: এখন কে online আর কী শুনছে (realtime) ---------- */
async function viewLive() {
  const my = runId;
  if (my !== runId) return;
  $("#view").innerHTML = `<div class="bar"><h2>Live now <span id="liveN" class="tag on">0</span></h2>
    <span class="muted">realtime • ২ মিনিটের মধ্যে active থাকলে online</span></div>
    <div class="tablewrap"><table><tr><th>User</th><th>এখন শুনছে</th><th>Version</th><th>Device</th><th>Last seen</th></tr><tbody id="liveBody"></tbody></table></div>`;
  let rows = [];
  const draw = () => {
    const now = Date.now();
    const on = rows.filter(r => r.online && r.lastSeen?.toMillis && now - r.lastSeen.toMillis() < 120000);
    const b = $("#liveBody"); if (!b) return;
    $("#liveN").textContent = on.length;
    b.innerHTML = on.map(r => `<tr><td>${r.photo ? `<img class="ava" src="${esc(r.photo)}" alt="" referrerpolicy="no-referrer">` : ""}${esc(r.name || "—")}<br><span class="muted">${esc(r.email || r.id)}</span></td>
      <td>${r.nowPlaying ? "🎵 " + esc(r.nowPlaying) : '<span class="muted">—</span>'}</td>
      <td>${esc(r.versionName || "—")} <span class="muted">(${esc(r.versionCode ?? "?")})</span></td>
      <td class="muted">${esc(r.device || "")}</td><td class="muted">${esc(fmt(r.lastSeen))}</td></tr>`).join("")
      || `<tr><td colspan="5" class="muted">এখন কেউ online নেই</td></tr>`;
  };
  const unsub = onSnapshot(query(collection(db, "presence"), orderBy("lastSeen", "desc"), limit(200)), snap => {
    rows = snap.docs.map(d => ({ id: d.id, ...d.data() })); draw();
  }, fail);
  const t = setInterval(draw, 15000);
  unsubAcks = () => { unsub(); clearInterval(t); };
}

/* ---------- Chat (প্রাইভেট): access + realtime কথোপকথন ---------- */
const REACTS = ["❤️", "😂", "😮", "😢", "👍", "🙏"];
async function viewChat() {
  const my = runId;
  const [us, acc, vs] = await Promise.all([
    getDocs(collection(db, "users")), getDocs(collection(db, "chat_access")),
    getDocs(query(collection(db, "videos"), orderBy("createdAt", "desc"), limit(200)))
  ]);
  const users = us.docs.map(d => ({ uid: d.id, ...d.data() }))
    .sort((a, b) => (a.name || a.email || "").localeCompare(b.name || b.email || ""));
  const vids = vs.docs.map(d => ({ id: d.id, ...d.data() }));
  const allowed = new Set(acc.docs.filter(d => d.data().enabled).map(d => d.id));
  const nm = u => u.name || u.email || u.uid;
  if (my !== runId) return;
  $("#view").innerHTML = `
    <div class="bar"><h2>Private Chat</h2></div>
    <div class="card" style="max-width:640px">
      <p class="muted">যাকে access দেবেন শুধু তার app এ Notice এর পাশে ✉ বাটন আসবে। নতুন message এ তার ফোনে "নতুন গান" এর মতো দেখতে নোটিফিকেশন যায় (পাখির ডাক সহ), চাপলে শুধু app খোলে।</p>
      <div class="row"><select id="chatAcc" style="flex:1">${users.map(u => `<option value="${esc(u.uid)}">${esc(nm(u))}${allowed.has(u.uid) ? " ✓" : ""}</option>`).join("")}</select>
        <button class="primary" id="chatOn">Access দিন</button><button class="ghost" id="chatOff">বন্ধ করুন</button></div>
    </div>
    <div class="bar" style="margin-top:22px"><h2>Conversation <small id="chatStatus" class="muted" style="font-size:13px"></small></h2>
      <select id="chatUser" style="max-width:280px">${users.filter(u => allowed.has(u.uid)).map(u => `<option value="${esc(u.uid)}">${esc(nm(u))}</option>`).join("") || '<option value="">— কাউকে access দেওয়া হয়নি —</option>'}</select></div>
    <div class="card" style="padding:0">
      <div id="chatBox" style="height:50vh;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:8px"></div>
      <div id="replyBar" style="display:none;padding:6px 12px;border-top:1px solid var(--line);font-size:12px" class="muted"></div>
      <form id="chatForm" class="row" style="padding:10px;border-top:1px solid var(--line)">
        <input name="t" autocomplete="off" placeholder="Message লিখুন…" style="flex:1"><button class="primary">Send</button></form>
      <div class="row" style="padding:0 10px 10px;align-items:center;gap:8px">
        <select id="songPick" style="flex:1;max-width:360px"><option value="">🎵 গান শেয়ার করুন…</option>${vids.map(v => `<option value="${esc(v.id)}">${esc(v.title)}</option>`).join("")}</select>
        <button class="ghost sm" id="songSend" type="button">Share</button>
        <label class="muted" style="white-space:nowrap"><input type="checkbox" id="chatNotif" checked> 🔔 Notification</label>
      </div>
    </div>`;

  const setAcc = async on => {
    const uid = $("#chatAcc").value; if (!uid) return;
    try { await setDoc(doc(db, "chat_access", uid), { enabled: on, updatedAt: serverTimestamp() }); toast(on ? "Access দেওয়া হয়েছে" : "Access বন্ধ"); viewChat(); }
    catch (e) { fail(e); }
  };
  $("#chatOn").onclick = () => setAcc(true);
  $("#chatOff").onclick = () => setAcc(false);

  let unsub = null, unState = null, unPres = null, hb = null, curUid = "", replyTo = null, msgs = {};
  let typingAt = 0;
  const stopAll = () => { unsub?.(); unState?.(); unPres?.(); clearInterval(hb); };
  const fmtT = ts => ts?.toDate ? ts.toDate().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const msgRef = id => doc(db, "chats", curUid, "messages", id);

  const bubble = (id, m) => {
    const mine = m.from === "admin";
    const tick = !mine ? "" : m.readAt ? '<span style="color:#4fc3f7">✓✓</span>' : m.deliveredAt ? "✓✓" : "✓";
    const info = mine ? `${tick}${m.readAt ? " Read " + esc(fmt(m.readAt)) : m.deliveredAt ? " Delivered " + esc(fmt(m.deliveredAt)) : " Sent"}` : "";
    let body;
    if (m.deleted) body = '<i style="opacity:.7">🚫 এই message মুছে ফেলা হয়েছে</i>';
    else if (m.song) body = `<div style="display:flex;gap:10px;align-items:center"><img src="${esc(m.song.thumb || "")}" style="width:96px;border-radius:8px;aspect-ratio:16/9;object-fit:cover" alt=""><b>${esc(m.song.title)}</b></div>`;
    else body = `<div style="white-space:pre-wrap;word-break:break-word">${esc(m.text)}</div>`;
    const quote = m.replyTo ? `<div style="background:#0004;border-radius:8px;padding:6px 8px;margin-bottom:6px;font-size:12px"><b>${m.replyTo.from === "admin" ? "আপনি" : "সে"}</b><br>${esc(m.replyTo.text || "")}</div>` : "";
    const rx = m.reactions && Object.values(m.reactions).length ? `<div style="margin-top:3px;font-size:14px">${Object.values(m.reactions).map(esc).join(" ")}</div>` : "";
    const acts = m.deleted ? "" : `<div class="cacts" style="font-size:11px;opacity:.7;margin-top:3px;display:flex;gap:10px;flex-wrap:wrap">
      <a href="#" data-ca="reply" data-id="${id}">↩ Reply</a>
      ${REACTS.map(e => `<a href="#" data-ca="react" data-e="${e}" data-id="${id}">${e}</a>`).join("")}
      ${mine && !m.song ? `<a href="#" data-ca="edit" data-id="${id}">✎ Edit</a>` : ""}
      ${mine ? `<a href="#" data-ca="del" data-id="${id}">🗑 Delete</a>` : ""}</div>`;
    return `<div style="align-self:${mine ? "flex-end" : "flex-start"};max-width:80%;background:${mine ? "#ff003ccc" : "#1e1e26"};padding:8px 12px;border-radius:14px">
      ${quote}${body}${rx}<div style="font-size:10px;opacity:.75;text-align:right">${esc(fmtT(m.createdAt))}${m.edited && !m.deleted ? " • edited" : ""} ${info}</div>${acts}</div>`;
  };

  const open = uid => {
    stopAll(); curUid = uid; replyTo = null; $("#replyBar").style.display = "none"; msgs = {};
    const box = $("#chatBox"); $("#chatStatus").textContent = "";
    if (!uid) { box.innerHTML = ""; return; }
    unsub = onSnapshot(query(collection(db, "chats", uid, "messages"), orderBy("createdAt", "asc"), limit(300)), snap => {
      const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 100;
      msgs = {}; snap.docs.forEach(d => { msgs[d.id] = d.data(); });
      box.innerHTML = snap.docs.map(d => bubble(d.id, d.data())).join("") || '<div class="muted">এখনো কোনো message নেই</div>';
      if (stick) box.scrollTop = box.scrollHeight;
      snap.docs.forEach(d => { const m = d.data();
        if (m.from === "user" && !m.readAt) updateDoc(d.ref, { readAt: serverTimestamp(), ...(m.deliveredAt ? {} : { deliveredAt: serverTimestamp() }) }).catch(() => {});
      });
    }, fail);
    // typing + online/last seen
    let userTyping = 0, pres = null;
    const paint = () => {
      const t = Date.now() - userTyping < 4500;
      const on = pres && pres.online && pres.lastSeen?.toMillis && Date.now() - pres.lastSeen.toMillis() < 120000;
      $("#chatStatus").textContent = t ? "• লিখছে…" : on ? "• online" : pres?.lastSeen ? "• last seen " + fmt(pres.lastSeen) : "";
    };
    unState = onSnapshot(doc(db, "chats", uid), d => { userTyping = d.data()?.userTyping?.toMillis?.() || 0; paint(); });
    unPres = onSnapshot(doc(db, "presence", uid), d => { pres = d.data(); paint(); });
    const beat = () => { setDoc(doc(db, "chats", uid), { adminSeen: serverTimestamp() }, { merge: true }).catch(() => {}); paint(); };
    beat(); hb = setInterval(beat, 20000);
  };

  $("#chatUser").onchange = e => open(e.target.value);
  $("#chatForm").t.oninput = () => {
    if (!curUid || Date.now() - typingAt < 2000) return;
    typingAt = Date.now();
    setDoc(doc(db, "chats", curUid), { adminTyping: serverTimestamp() }, { merge: true }).catch(() => {});
  };

  const setReply = id => {
    const m = msgs[id]; if (!m) return;
    replyTo = { id, text: m.deleted ? "মুছে ফেলা message" : m.song ? "🎵 " + m.song.title : String(m.text || "").slice(0, 80), from: m.from };
    const rb = $("#replyBar"); rb.style.display = "block";
    rb.innerHTML = `↩ ${m.from === "admin" ? "নিজের" : "তার"} message: ${esc(replyTo.text)} <a href="#" data-ca="cancel">✕</a>`;
    $("#chatForm").t.focus();
  };

  // গোপন নোটিফিকেশন: দেখতে সাধারণ "নতুন গান" এর মতো (template + সর্বশেষ গান), শব্দ পাখির ডাক, চাপলে শুধু app খোলে
  const pingUser = async () => {
    if (!$("#chatNotif").checked || !curUid) return;
    try {
      const t = await loadTemplate();
      const latest = vids[0];
      const vars = { name: latest?.title || "New Song", time: nowText() };
      await sendPush(curUid, fillTpl(t.title, vars), fillTpl(t.body, vars), true,
        { chat: true, button: t.button || "Open", ...(latest ? { image: notifyImage(latest.thumbnailUrl) } : {}) });
    } catch (e) { console.warn("chat ping failed", e); }
  };

  const post = async data => {
    await addDoc(collection(db, "chats", curUid, "messages"), {
      from: "admin", createdAt: serverTimestamp(), ...data, ...(replyTo ? { replyTo } : {})
    });
    replyTo = null; $("#replyBar").style.display = "none";
    pingUser();
  };

  $("#chatForm").onsubmit = async e => {
    e.preventDefault();
    const t = new FormData(e.target).get("t").trim();
    if (!curUid || !t) return;
    e.target.reset();
    try { await post({ text: t }); } catch (err) { fail(err); }
  };
  $("#songSend").onclick = async () => {
    const id = $("#songPick").value, v = vids.find(x => x.id === id);
    if (!curUid || !v) return;
    try { await post({ text: "🎵 " + v.title, song: { id: v.id, title: v.title, thumb: v.thumbnailUrl || "" } }); $("#songPick").value = ""; }
    catch (err) { fail(err); }
  };

  $("#view").onclick = async e => {
    const a = e.target.closest("[data-ca]"); if (!a) return;
    e.preventDefault();
    const id = a.dataset.id, act = a.dataset.ca;
    try {
      if (act === "cancel") { replyTo = null; $("#replyBar").style.display = "none"; }
      else if (act === "reply") setReply(id);
      else if (act === "react") {
        const cur = msgs[id]?.reactions?.admin;
        await updateDoc(msgRef(id), { "reactions.admin": cur === a.dataset.e ? deleteField() : a.dataset.e });
      }
      else if (act === "edit") {
        const nt = prompt("Message edit করুন", msgs[id]?.text || ""); if (nt && nt.trim()) await updateDoc(msgRef(id), { text: nt.trim(), edited: true });
      }
      else if (act === "del") { if (confirm("সবার জন্য মুছে ফেলবেন?")) await updateDoc(msgRef(id), { text: "", deleted: true }); }
    } catch (err) { fail(err); }
  };

  open($("#chatUser").value);
  unsubAcks = () => { stopAll(); $("#view").onclick = null; };
}

document.addEventListener("click", e => {
  const m = e.target.closest("[data-menu]");
  if (m) document.querySelector(".side")?.classList.toggle("open");
  else if (e.target.classList.contains("scrim")) document.querySelector(".side")?.classList.remove("open");
});
