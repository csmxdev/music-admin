// Firebase Service Account দিয়ে সব auto-setup (কোনো secret এ google-services.json লাগে না)
//   android --sha1 <SHA1> --package <pkg> --out <path>   → Android app তৈরি, SHA-1 যোগ, google-services.json লেখা
//   web --out <path> [--domain <host>]                    → Web app তৈরি, admin/config.js লেখা, authorized domain যোগ
import fs from "node:fs";
import crypto from "node:crypto";

const [cmd, ...rest] = process.argv.slice(2);
const arg = n => { const i = rest.indexOf("--" + n); return i >= 0 ? rest[i + 1] : undefined; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FB = "https://firebase.googleapis.com/v1beta1";
const IDT = "https://identitytoolkit.googleapis.com/admin/v2";

let sa, P, T;
try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || ""); P = sa.project_id; }
catch { die("FIREBASE_SERVICE_ACCOUNT secret ফাঁকা বা ভুল JSON। Firebase → Project settings → Service accounts → Generate new private key এর পুরো লেখা paste করুন।"); }

function die(msg) { console.error("::error::" + msg); process.exit(1); }
const b64u = b => Buffer.from(b).toString("base64url");

async function getToken() {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const c = b64u(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600
  }));
  const sig = crypto.createSign("RSA-SHA256").update(`${h}.${c}`).sign(sa.private_key).toString("base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${h}.${c}.${sig}` })
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Token পাওয়া যায়নি: " + JSON.stringify(j));
  return j.access_token;
}

async function api(method, url, body) {
  const r = await fetch(url, {
    method, headers: { authorization: `Bearer ${T}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) {
    const e = new Error(`${method} ${url.replace(/\?.*/, "")} → ${r.status}: ${j.error?.message || t}`);
    e.status = r.status; throw e;
  }
  return j;
}

async function waitOp(op) {
  let o = op;
  for (let i = 0; i < 40 && !o.done; i++) { await sleep(2000); o = await api("GET", `https://firebase.googleapis.com/v1/${o.name}`); }
  if (!o.done) throw new Error("Operation timeout");
  if (o.error) throw new Error(o.error.message);
  return o.response;
}

async function androidCmd() {
  const pkg = arg("package"), out = arg("out"), sha = (arg("sha1") || "").replace(/:/g, "").toLowerCase();
  if (!pkg || !out || !sha) die("android: --package, --sha1, --out লাগবে");

  const list = await api("GET", `${FB}/projects/${P}/androidApps?pageSize=100`);
  let app = (list.apps || []).find(a => a.packageName === pkg);
  if (!app) {
    console.log("Android app নেই, তৈরি হচ্ছে…");
    app = await waitOp(await api("POST", `${FB}/projects/${P}/androidApps`, { packageName: pkg, displayName: "CSM Music Library" }));
  }
  const id = app.appId;

  const certs = await api("GET", `${FB}/projects/${P}/androidApps/${id}/sha`);
  if (!(certs.certificates || []).some(c => (c.shaHash || "").toLowerCase() === sha)) {
    console.log("SHA-1 যোগ হচ্ছে…");
    await api("POST", `${FB}/projects/${P}/androidApps/${id}/sha`, { shaHash: sha, certType: "SHA_1" });
  } else console.log("SHA-1 আগে থেকেই যোগ করা আছে");

  // OAuth client তৈরি হতে একটু সময় লাগে → retry
  for (let i = 0; i < 10; i++) {
    const cfg = await api("GET", `${FB}/projects/${P}/androidApps/${id}/config`);
    const txt = Buffer.from(cfg.configFileContents, "base64").toString("utf8");
    const j = JSON.parse(txt);
    if ((j.client || []).some(c => (c.oauth_client || []).some(o => o.client_type === 3))) {
      fs.writeFileSync(out, txt);
      console.log("google-services.json লেখা হয়েছে ✓");
      return;
    }
    console.log(`OAuth client এখনো তৈরি হয়নি, অপেক্ষা (${i + 1}/10)…`);
    await sleep(10000);
  }
  die("google-services.json এ Google Sign-In (OAuth client) নেই। Firebase → Authentication → Sign-in method → Google **Enable** করেছেন কিনা দেখুন, তারপর Re-run করুন।");
}

async function webCmd() {
  const out = arg("out"), domain = arg("domain");
  if (!out) die("web: --out লাগবে");
  const list = await api("GET", `${FB}/projects/${P}/webApps?pageSize=100`);
  let app = (list.apps || [])[0];
  if (!app) {
    console.log("Web app নেই, তৈরি হচ্ছে…");
    app = await waitOp(await api("POST", `${FB}/projects/${P}/webApps`, { displayName: "CSM Admin Panel" }));
  }
  const cfg = await api("GET", `${FB}/projects/${P}/webApps/${app.appId}/config`);
  const firebase = {};
  for (const k of ["apiKey", "authDomain", "projectId", "appId", "storageBucket", "messagingSenderId"]) if (cfg[k]) firebase[k] = cfg[k];
  const js = `export const CFG = ${JSON.stringify({
    firebase,
    cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME || "",
    cloudinaryUploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET || "",
    notifyWorkerUrl: process.env.NOTIFY_WORKER_URL || "https://csm-music-notify.csm-mohasin.workers.dev",
    notifyWorkerBackupUrl: process.env.NOTIFY_WORKER_BACKUP_URL || ""
  }, null, 2)};\n`;
  fs.writeFileSync(out, js);
  console.log("admin config.js লেখা হয়েছে ✓");

  if (domain) {
    try {
      const c = await api("GET", `${IDT}/projects/${P}/config`);
      const doms = new Set(c.authorizedDomains || []);
      if (!doms.has(domain)) {
        doms.add(domain);
        await api("PATCH", `${IDT}/projects/${P}/config?updateMask=authorizedDomains`, { authorizedDomains: [...doms] });
        console.log(`Authorized domain যোগ হয়েছে: ${domain} ✓`);
      }
    } catch (e) {
      console.log(`::warning::Authorized domain নিজে যোগ করা যায়নি (${e.message}). Firebase → Authentication → Settings → Authorized domains এ ${domain} হাতে যোগ করুন।`);
    }
  }
}

try {
  T = await getToken();
  if (cmd === "android") await androidCmd();
  else if (cmd === "web") await webCmd();
  else die("Unknown command: " + cmd);
} catch (e) {
  let hint = "";
  if (e.status === 403) hint = "\n→ Google Cloud Console → IAM → এই service account এ **Firebase Admin** role যোগ করুন (এবং Firebase Management API enable আছে কিনা দেখুন), তারপর Re-run করুন।";
  die(e.message + hint);
}
