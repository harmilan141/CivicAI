// CivicAI frontend: plain JavaScript, no build step.
// Sign-in talks directly to Amazon Cognito; everything else goes to our API Gateway + Lambda backend.

const CFG = window.CIVICAI_CONFIG || {};
const API = String(CFG.apiUrl || "").replace(/\/+$/, "");
const SESSION_KEY = "civicai-session";
const CATEGORIES = [
  "Pothole / Road Damage", "Garbage / Waste", "Water Leak / Flooding", "Streetlight / Electrical",
  "Fallen Tree / Vegetation", "Graffiti / Vandalism", "Stray Animals", "Other"
];
const DEPARTMENTS = [
  "Roads & Public Works", "Sanitation", "Water & Drainage", "Electrical", "Parks & Horticulture",
  "Public Property", "Animal Control", "General Administration"
];
const STATUSES = ["Submitted", "In Progress", "Resolved", "Rejected"];

// ---------------------------------------------------------------- helpers
const $ = id => document.getElementById(id);

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toast(message, kind = "info") {
  let box = $("toasts");
  if (!box) { box = document.createElement("div"); box.id = "toasts"; document.body.appendChild(box); }
  const t = document.createElement("div");
  t.className = `toast toast-${kind}`;
  t.textContent = message;
  box.appendChild(t);
  setTimeout(() => t.remove(), 4500);
}

function when(iso) {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
}

function statusBadge(status) {
  return `<span class="badge badge-${esc(status).toLowerCase().replace(/\s+/g, "-")}">${esc(status)}</span>`;
}

function options(list, selected) {
  return list.map(v => `<option${v === selected ? " selected" : ""}>${esc(v)}</option>`).join("");
}

// ---------------------------------------------------------------- session (this browser tab only)
function decodeJwt(token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(escape(atob(part))));
  } catch { return {}; }
}

function getSession() {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY));
    if (s && s.exp * 1000 > Date.now()) return s;
  } catch { /* ignore */ }
  sessionStorage.removeItem(SESSION_KEY);
  return null;
}

function saveSession(idToken) {
  const c = decodeJwt(idToken);
  const groups = c["cognito:groups"] || [];
  const s = { token: idToken, exp: c.exp, email: c.email, name: c.name || "", admin: groups.includes("admins") };
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
  return s;
}

function signOut() { sessionStorage.removeItem(SESSION_KEY); location.replace("index.html"); }

function requirePage(adminPage) {
  const s = getSession();
  if (!s) { location.replace("index.html"); return null; }
  if (adminPage && !s.admin) { location.replace("citizen.html"); return null; }
  $("who").textContent = s.name || s.email;
  $("sign-out").addEventListener("click", signOut);
  return s;
}

// ---------------------------------------------------------------- talking to AWS
async function cognito(action, body) {
  if (!CFG.region || !CFG.clientId) throw new Error("config.js is not filled in yet.");
  const res = await fetch(`https://cognito-idp.${CFG.region}.amazonaws.com/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-amz-json-1.1",
               "X-Amz-Target": `AWSCognitoIdentityProviderService.${action}` },
    body: JSON.stringify({ ClientId: CFG.clientId, ...body })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || "Request failed.");
    err.code = String(data.__type || "").split("#").pop();
    throw err;
  }
  return data;
}

async function api(path, options = {}) {
  const s = getSession();
  const headers = { ...(options.body ? { "Content-Type": "application/json" } : {}),
                    ...(s ? { Authorization: s.token } : {}) };
  const res = await fetch(API + path, { ...options, headers });
  if (res.status === 401) { signOut(); throw new Error("Session expired. Please sign in again."); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || `Request failed (${res.status}).`);
  return data;
}

async function siteIsOn() {
  if (!API) return true;
  const res = await fetch(`${API}/site`, { cache: "no-store" });
  return (await res.json().catch(() => ({}))).on !== false;
}

// ---------------------------------------------------------------- sign-in page
function initAuthPage() {
  const existing = getSession();
  if (existing) { location.replace(existing.admin ? "admin.html" : "citizen.html"); return; }

  let mode = "signin", portal = "citizen";
  const CLAIM_KEY = "civicai-admin-claim";   // admin access code kept until the first sign-in after sign-up
  const adminCode = $("auth-admin-code");
  const email = $("auth-email"), password = $("auth-password"), code = $("auth-code"), name = $("auth-name");
  const say = (msg, bad = false) => { $("auth-message").textContent = msg; $("auth-message").classList.toggle("bad", bad); };

  const MODES = {
    signin:  { title: "Sign in", button: "Sign in", name: false, code: false, password: "Password" },
    signup:  { title: "Create account", button: "Create account", name: true, code: false, password: "Choose a password" },
    verify:  { title: "Verify your email", button: "Verify", name: false, code: true, password: null },
    forgot:  { title: "Reset password", button: "Send reset code", name: false, code: false, password: null },
    reset:   { title: "Choose a new password", button: "Reset password", name: false, code: true, password: "New password" }
  };

  function setMode(next, message = "", bad = false) {
    mode = next;
    const m = MODES[next], admin = portal === "admin";
    const who = admin ? "Admin" : "Citizen";
    $("auth-title").textContent = ["signin", "signup"].includes(next) ? `${who} ${m.title.toLowerCase()}` : m.title;
    $("admin-code-row").hidden = !(admin && next === "signup");
    $("admin-code-hint").hidden = $("admin-code-row").hidden;
    $("link-signup").textContent = admin ? "Need an admin account? Create one" : "New here? Create an account";
    $("auth-submit").textContent = m.button;
    $("name-row").hidden = !m.name;
    $("code-row").hidden = !m.code;
    $("password-row").hidden = !m.password;
    $("password-label").textContent = m.password || "";
    $("password-hint").hidden = !["signup", "reset"].includes(next);
    password.autocomplete = next === "signin" ? "current-password" : "new-password";
    email.readOnly = next === "verify" || next === "reset";
    $("link-signup").hidden = next !== "signin";
    $("link-forgot").hidden = next !== "signin";
    $("link-resend").hidden = !["verify", "reset"].includes(next);
    $("link-signin").hidden = next === "signin";
    password.value = ""; code.value = "";
    say(message, bad);
  }

  async function sendVerifyCode() {
    const r = await cognito("ResendConfirmationCode", { Username: email.value.trim() });
    const to = r.CodeDeliveryDetails?.Destination;
    say(`We sent a 6-digit code${to ? " to " + to : ""}. Check spam/junk too.`);
  }

  function choosePortal(next) {
    portal = next;
    $("tab-citizen").setAttribute("aria-selected", String(next === "citizen"));
    $("tab-admin").setAttribute("aria-selected", String(next === "admin"));
    document.querySelector(".auth-card").classList.toggle("admin", next === "admin");
    email.readOnly = false;
    adminCode.value = "";
    setMode("signin");
  }
  $("tab-citizen").onclick = () => choosePortal("citizen");
  $("tab-admin").onclick = () => choosePortal("admin");

  async function signInWith(user, pass) {
    const r = await cognito("InitiateAuth", { AuthFlow: "USER_PASSWORD_AUTH",
      AuthParameters: { USERNAME: user, PASSWORD: pass } });
    if (r.ChallengeName) throw new Error("Please ask the administrator to finish setting up this account.");
    return saveSession(r.AuthenticationResult.IdToken);
  }

  $("link-signup").onclick = () => setMode("signup");
  $("link-forgot").onclick = () => setMode("forgot");
  $("link-signin").onclick = () => { email.readOnly = false; setMode("signin"); };
  $("link-resend").onclick = async () => {
    try {
      if (mode === "verify") await sendVerifyCode();
      else { await cognito("ForgotPassword", { Username: email.value.trim() }); say("A new reset code was sent. Use the newest one."); }
    } catch (e) { say(e.message, true); }
  };

  $("auth-form").addEventListener("submit", async ev => {
    ev.preventDefault();
    const btn = $("auth-submit");
    const user = email.value.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user)) { say("Enter a valid email address.", true); return; }
    btn.disabled = true;
    try {
      if (mode === "signin") {
        try {
          let s = await signInWith(user, password.value);
          if (portal === "admin" && !s.admin) {
            // First sign-in after admin sign-up: send the access code, then sign in again for a token with the admin group.
            let claim = JSON.parse(sessionStorage.getItem(CLAIM_KEY) || "null");
            if (!claim || claim.email !== user.toLowerCase()) {
              claim = adminCode.value.trim() ? { email: user.toLowerCase(), code: adminCode.value.trim() } : null;
            }
            if (!claim) {
              sessionStorage.removeItem(SESSION_KEY);
              const pass = password.value;
              $("admin-code-row").hidden = false;
              $("admin-code-hint").hidden = false;
              password.value = pass;
              say("This account is not an admin yet. Enter the admin access code and press Sign in again, or use the Citizen tab.", true);
              adminCode.focus();
              return;
            }
            try {
              await api("/admin/claim", { method: "POST", body: JSON.stringify({ code: claim.code }) });
            } catch (claimError) {
              sessionStorage.removeItem(SESSION_KEY);
              throw claimError;
            } finally {
              sessionStorage.removeItem(CLAIM_KEY);
            }
            s = await signInWith(user, password.value);
          }
          if (!s.admin && !(await siteIsOn())) {
            sessionStorage.removeItem(SESSION_KEY);
            throw new Error("CivicAI is switched OFF by the administrator right now.");
          }
          location.replace(s.admin ? "admin.html" : "citizen.html");
        } catch (e) {
          if (e.code === "UserNotConfirmedException") {
            setMode("verify");
            await sendVerifyCode().catch(() => say("Enter the code from your email, or press Resend code."));
            return;
          }
          if (e.code === "NotAuthorizedException") throw new Error("Wrong email or password.");
          throw e;
        }
      } else if (mode === "signup") {
        if (portal === "admin") {
          if (adminCode.value.trim().length < 8) throw new Error("Enter the admin access code (ask the project owner).");
          sessionStorage.setItem(CLAIM_KEY, JSON.stringify({ email: user.toLowerCase(), code: adminCode.value.trim() }));
        }
        const r = await cognito("SignUp", { Username: user, Password: password.value,
          UserAttributes: [{ Name: "email", Value: user }, { Name: "name", Value: name.value.trim() }] });
        const to = r.CodeDeliveryDetails?.Destination;
        setMode("verify", `We sent a 6-digit code${to ? " to " + to : ""}. Check spam/junk too.`);
      } else if (mode === "verify") {
        await cognito("ConfirmSignUp", { Username: user, ConfirmationCode: code.value.trim() });
        email.readOnly = false;
        setMode("signin", "Email verified! Now sign in.");
      } else if (mode === "forgot") {
        await cognito("ForgotPassword", { Username: user });
        setMode("reset", "If this email is registered, a reset code is on its way. Check spam/junk too.");
      } else if (mode === "reset") {
        await cognito("ConfirmForgotPassword", { Username: user, ConfirmationCode: code.value.trim(),
          Password: password.value });
        email.readOnly = false;
        setMode("signin", "Password changed. Sign in with your new password.");
      }
    } catch (e) {
      const friendly = {
        UsernameExistsException: "An account with this email already exists. Sign in instead.",
        InvalidPasswordException: "Password needs 8+ characters with uppercase, lowercase, a number and a symbol.",
        CodeMismatchException: "That code is wrong. Check the newest email.",
        ExpiredCodeException: "That code has expired. Press Resend code.",
        LimitExceededException: "Too many attempts. Wait a few minutes and try again."
      };
      say(friendly[e.code] || e.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  setMode("signin");
  siteIsOn().then(on => { if (!on) say("CivicAI is currently switched OFF by the administrator.", true); }).catch(() => {});
}

// ---------------------------------------------------------------- citizen page
function initCitizenPage() {
  if (!requirePage(false)) return;
  $("category").innerHTML = options(CATEGORIES, "Other");
  let photoKey = null, coords = {};

  $("photo").addEventListener("change", async () => {
    const file = $("photo").files[0];
    photoKey = null;
    $("submit-report").disabled = true;
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast("Photo is larger than 5 MB.", "error"); $("photo").value = ""; return; }
    $("photo-preview").src = URL.createObjectURL(file);
    $("photo-preview").hidden = false;
    $("photo-text").textContent = "Uploading…";
    $("ai-box").hidden = false;
    $("ai-result").textContent = "Analysing photo…";
    $("ai-labels").innerHTML = "";
    try {
      // 1) ask our API for a one-time upload form, 2) upload straight to S3, 3) ask the API to analyse it
      const up = await api("/uploads", { method: "POST", body: JSON.stringify({ contentType: file.type }) });
      const form = new FormData();
      Object.entries(up.fields).forEach(([k, v]) => form.append(k, v));
      form.append("file", file);
      let s3;
      try {
        s3 = await fetch(up.url, { method: "POST", body: form });
      } catch {
        throw new Error("Photo upload was blocked by the storage bucket (its CORS setting must allow this website).");
      }
      if (!s3.ok) throw new Error("Photo upload failed. Use a JPG/PNG photo under 5 MB.");
      photoKey = up.photoKey;
      $("photo-text").textContent = "Photo uploaded ✓ (tap to change)";
      $("submit-report").disabled = false;

      const ai = await api("/analyze", { method: "POST", body: JSON.stringify({ photoKey }) });
      if (!ai.available) {
        $("ai-result").textContent = "AI is not available right now. Please choose the category yourself.";
      } else if (ai.category === "Other") {
        $("ai-result").textContent = "AI could not match this to a category. Please choose one.";
      } else {
        $("ai-result").innerHTML = `Looks like <b>${esc(ai.category)}</b> (${ai.confidence}% sure) → <b>${esc(ai.department)}</b>`;
        $("category").value = ai.category;
      }
      $("ai-labels").innerHTML = ai.labels.map(l => `<span class="chip">${esc(l.name)} ${l.confidence}%</span>`).join("");
    } catch (e) {
      $("photo-text").textContent = "📷 Tap to choose or take a photo (max 5 MB)";
      $("ai-result").textContent = e.message;
      toast(e.message, "error");
    }
  });

  $("use-gps").addEventListener("click", () => {
    if (!navigator.geolocation) { $("gps-text").textContent = "Location is not supported on this device."; return; }
    $("gps-text").textContent = "Finding you…";
    navigator.geolocation.getCurrentPosition(
      p => { coords = { lat: p.coords.latitude, lng: p.coords.longitude };
             $("gps-text").textContent = `📍 ${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`; },
      () => { $("gps-text").textContent = "Could not get location (permission denied?)."; },
      { enableHighAccuracy: true, timeout: 10000 });
  });

  $("report-form").addEventListener("submit", async ev => {
    ev.preventDefault();
    if (!photoKey) { toast("Please upload a photo first.", "error"); return; }
    const btn = $("submit-report");
    btn.disabled = true;
    try {
      await api("/reports", { method: "POST", body: JSON.stringify({
        photoKey, category: $("category").value, description: $("description").value,
        location: $("location").value, ...coords }) });
      toast("Report submitted. Thank you!", "success");
      $("report-form").reset();
      $("photo-preview").hidden = true; $("ai-box").hidden = true; $("gps-text").textContent = "";
      $("photo-text").textContent = "📷 Tap to choose or take a photo (max 5 MB)";
      photoKey = null; coords = {};
      loadMyReports();
    } catch (e) {
      toast(e.message, "error");
      btn.disabled = false;
    }
  });

  $("refresh").addEventListener("click", loadMyReports);
  loadMyReports();
}

function mapLink(r) {
  return r.lat ? ` · <a href="https://www.google.com/maps?q=${esc(r.lat)},${esc(r.lng)}" target="_blank" rel="noopener">map</a>` : "";
}

async function loadMyReports() {
  const box = $("my-reports");
  try {
    const { reports } = await api("/reports");
    box.innerHTML = reports.length ? reports.map(r => `
      <article class="report">
        <img src="${esc(r.photoUrl)}" alt="Reported issue photo" loading="lazy">
        <div class="report-body">
          <div class="report-top">${statusBadge(r.status)} <span class="prio prio-${esc(r.priority).toLowerCase()}">${esc(r.priority)}</span></div>
          <h3>${esc(r.category)}</h3>
          <p>${esc(r.description)}</p>
          <p class="muted">📍 ${esc(r.location)}${mapLink(r)} · ${esc(r.department)}</p>
          <ol class="timeline">${r.history.map(h => `<li><b>${esc(h.status)}</b> · ${when(h.at)}${h.note ? ` — ${esc(h.note)}` : ""}</li>`).join("")}</ol>
        </div>
      </article>`).join("") : `<p class="muted">No reports yet. Your first report will appear here.</p>`;
  } catch (e) {
    box.innerHTML = `<p class="bad">${esc(e.message)}</p>`;
  }
}

// ---------------------------------------------------------------- admin console
let ALL = [];
const PALETTE = ["#0f766e", "#f59e0b", "#2563eb", "#dc2626", "#16a34a", "#9333ea", "#ea580c", "#64748b"];

function initAdminPage() {
  if (!requirePage(true)) return;
  $("filter-status").innerHTML += options(STATUSES);
  $("filter-category").innerHTML += options(CATEGORIES);
  $("filter-department").innerHTML += options(DEPARTMENTS);
  ["search", "filter-status", "filter-category", "filter-department", "filter-priority"]
    .forEach(id => $(id).addEventListener("input", renderComplaints));
  $("refresh").addEventListener("click", loadAdmin);
  $("export").addEventListener("click", exportCsv);
  window.addEventListener("hashchange", showView);
  showView();
  initPower();
  loadAdmin();
}

function showView() {
  const wanted = location.hash.slice(1);
  const view = ["dashboard", "complaints", "analytics"].includes(wanted) ? wanted : "dashboard";
  document.querySelectorAll(".view").forEach(v => { v.hidden = v.id !== `view-${view}`; });
  document.querySelectorAll(".side-nav a").forEach(a => a.classList.toggle("active", a.dataset.view === view));
  if (view === "analytics") renderAnalytics();
}

function initPower() {
  let on = true;
  const show = () => {
    $("power-state").textContent = on ? "ON" : "OFF";
    $("power-state").className = on ? "good" : "bad";
    $("power-btn").textContent = on ? "⏻ Turn OFF" : "⏻ Turn ON";
    $("power-btn").className = on ? "btn btn-danger" : "btn btn-success";
    $("site-pill").textContent = on ? "● Site ON" : "● Site OFF";
    $("site-pill").className = on ? "pill pill-on" : "pill pill-off";
  };
  siteIsOn().then(v => { on = v; show(); $("power-btn").disabled = false; });
  $("power-btn").addEventListener("click", async () => {
    if (on && !confirm("Switch CivicAI OFF? Citizens will not be able to use it until you switch it ON.")) return;
    $("power-btn").disabled = true;
    try {
      on = (await api("/site", { method: "PUT", body: JSON.stringify({ on: !on }) })).on;
      show();
      toast(on ? "CivicAI is ON." : "CivicAI is OFF.", "success");
      loadAdmin();
    } catch (e) { toast(e.message, "error"); }
    finally { $("power-btn").disabled = false; }
  });
}

async function loadAdmin() {
  try {
    ALL = (await api("/admin/reports")).reports;
  } catch (e) {
    ALL = [];
    $("admin-rows").innerHTML = `<tr><td colspan="8" class="bad">${esc(e.message)}</td></tr>`;
    $("recent-rows").innerHTML = `<tr><td colspan="6" class="bad">${esc(e.message)}</td></tr>`;
  }
  renderDashboard();
  renderComplaints();
  if (!$("view-analytics").hidden) renderAnalytics();
}

const statCard = (value, label, cls = "") =>
  `<div class="stat ${cls}"><div class="stat-v">${value}</div><div class="stat-k">${label}</div></div>`;
const isOpen = r => !["Resolved", "Rejected"].includes(r.status);
const shortId = id => esc(String(id).slice(0, 8));

function renderDashboard() {
  const aiUsed = ALL.filter(r => r.ai?.available && r.ai.category !== "Other");
  const aiAgreed = aiUsed.filter(r => r.ai.acceptedByCitizen).length;
  $("stats").innerHTML = [
    statCard(ALL.length, "Total reports"),
    statCard(ALL.filter(isOpen).length, "Open"),
    statCard(ALL.filter(r => r.priority === "High" && isOpen(r)).length, "Open high priority", "warn"),
    statCard(ALL.filter(r => r.status === "Resolved").length, "Resolved", "ok"),
    statCard(aiUsed.length ? `${Math.round(100 * aiAgreed / aiUsed.length)}%` : "–", "AI suggestion accepted")
  ].join("");
  const recent = ALL.slice(0, 5);
  $("recent-rows").innerHTML = recent.length ? recent.map(r => `
    <tr><td><img class="thumb sm" src="${esc(r.photoUrl)}" alt="photo"></td><td>${esc(r.category)}</td>
        <td>${esc(r.location)}</td><td><span class="prio prio-${esc(r.priority).toLowerCase()}">${esc(r.priority)}</span></td>
        <td>${when(r.createdAt)}</td><td>${statusBadge(r.status)}</td></tr>`).join("")
    : `<tr><td colspan="6" class="muted">No reports yet.</td></tr>`;
}

function filtered() {
  const q = $("search").value.toLowerCase(), st = $("filter-status").value, cat = $("filter-category").value,
        dep = $("filter-department").value, pr = $("filter-priority").value;
  return ALL.filter(r => (!st || r.status === st) && (!cat || r.category === cat) && (!dep || r.department === dep) &&
    (!pr || r.priority === pr) &&
    (!q || [r.description, r.location, r.ownerEmail, r.ownerName, r.reportId].join(" ").toLowerCase().includes(q)));
}

function renderComplaints() {
  $("status-cards").innerHTML = [statCard(ALL.length, "Total"),
    ...STATUSES.map(s => statCard(ALL.filter(r => r.status === s).length, s))].join("");
  const rows = filtered();
  $("shown-count").textContent = `${rows.length} shown`;
  $("admin-rows").innerHTML = rows.length ? rows.map(r => `
    <tr data-id="${esc(r.reportId)}">
      <td><code title="${esc(r.reportId)}">${shortId(r.reportId)}</code></td>
      <td><a href="${esc(r.photoUrl)}" target="_blank" rel="noopener"><img class="thumb" src="${esc(r.photoUrl)}" alt="photo"></a></td>
      <td><b>${esc(r.category)}</b><br>${esc(r.description)}<br>
          <span class="muted">📍 ${esc(r.location)}${mapLink(r)}<br>${esc(r.ownerName || "")} ${esc(r.ownerEmail)} · ${when(r.createdAt)}</span></td>
      <td>${r.ai?.available ? `${esc(r.ai.category)}<br><span class="muted">${r.ai.confidence}%${r.ai.acceptedByCitizen ? " ✓" : " (changed)"}</span>` : `<span class="muted">n/a</span>`}</td>
      <td><span class="prio prio-${esc(r.priority).toLowerCase()}">${esc(r.priority)}</span></td>
      <td><select class="dept">${options(DEPARTMENTS, r.department)}</select></td>
      <td>${statusBadge(r.status)}</td>
      <td class="update">
        <select class="status">${options(STATUSES, r.status)}</select>
        <input class="note" placeholder="Note (optional)" maxlength="500">
        <button class="btn btn-primary btn-sm save">Save</button>
      </td>
    </tr>`).join("") : `<tr><td colspan="8" class="muted">No reports match.</td></tr>`;

  $("admin-rows").querySelectorAll("button.save").forEach(btn => btn.addEventListener("click", async () => {
    const tr = btn.closest("tr");
    btn.disabled = true;
    try {
      const updated = await api(`/admin/reports/${encodeURIComponent(tr.dataset.id)}`, { method: "PATCH", body: JSON.stringify({
        status: tr.querySelector(".status").value, department: tr.querySelector(".dept").value,
        note: tr.querySelector(".note").value }) });
      ALL = ALL.map(r => r.reportId === updated.reportId ? updated : r);
      toast("Report updated.", "success");
      renderDashboard(); renderComplaints();
    } catch (e) { toast(e.message, "error"); btn.disabled = false; }
  }));
}

// ---------------------------------------------------------------- analytics (hand-drawn SVG, no libraries)
function resolvedAt(r) {
  const h = (r.history || []).filter(x => x.status === "Resolved");
  return h.length ? h[h.length - 1].at : null;
}

function renderAnalytics() {
  const resolved = ALL.filter(r => r.status === "Resolved");
  const hours = resolved.map(r => (Date.parse(resolvedAt(r)) - Date.parse(r.createdAt)) / 36e5).filter(h => h >= 0);
  const avg = hours.length ? hours.reduce((a, b) => a + b, 0) / hours.length : null;
  const avgText = avg === null ? "–" : avg < 48 ? `${avg.toFixed(1)} h` : `${(avg / 24).toFixed(1)} days`;
  $("kpis").innerHTML = [
    statCard(ALL.length ? `${Math.round(100 * resolved.length / ALL.length)}%` : "–", "Resolution rate", "ok"),
    statCard(avgText, "Avg. time to resolve"),
    statCard(ALL.filter(isOpen).length, "Open reports"),
    statCard(ALL.filter(r => r.status === "Submitted").length, "Awaiting review", "warn")
  ].join("");
  if (!ALL.length) {
    ["chart-category", "chart-trend", "chart-dept"].forEach(id => { $(id).innerHTML = `<p class="muted">No reports yet.</p>`; });
    return;
  }
  drawDonut(); drawTrend(); drawDepartments();
}

function drawDonut() {
  const parts = CATEGORIES.map((c, i) => ({ c, n: ALL.filter(r => r.category === c).length, color: PALETTE[i] }))
    .filter(p => p.n > 0);
  const total = parts.reduce((a, p) => a + p.n, 0), cx = 110, cy = 110, R = 90, r = 56;
  const pt = (rad, a) => `${(cx + rad * Math.cos(a)).toFixed(2)} ${(cy + rad * Math.sin(a)).toFixed(2)}`;
  let angle = -Math.PI / 2, arcs = "";
  for (const p of parts) {
    const sweep = (p.n / total) * Math.PI * 2, end = angle + sweep - (parts.length > 1 ? 0.02 : 0);
    const big = sweep > Math.PI ? 1 : 0;
    arcs += parts.length === 1
      ? `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${p.color}" stroke-width="${R - r}"/>`
      : `<path d="M${pt(R, angle)} A${R} ${R} 0 ${big} 1 ${pt(R, end)} L${pt(r, end)} A${r} ${r} 0 ${big} 0 ${pt(r, angle)}Z" fill="${p.color}"><title>${esc(p.c)}: ${p.n}</title></path>`;
    angle += sweep;
  }
  const legend = parts.map(p =>
    `<li><i style="background:${p.color}"></i>${esc(p.c)}<b>${p.n} · ${Math.round(100 * p.n / total)}%</b></li>`).join("");
  $("chart-category").innerHTML = `<div class="donut-wrap">
    <svg viewBox="0 0 220 220" class="donut" role="img" aria-label="Reports by category">${arcs}
      <text x="${cx}" y="${cy - 2}" text-anchor="middle" class="donut-n">${total}</text>
      <text x="${cx}" y="${cy + 18}" text-anchor="middle" class="donut-l">reports</text></svg>
    <ul class="legend">${legend}</ul></div>`;
}

function drawTrend() {
  const month = iso => iso.slice(0, 7);
  const months = [...new Set([...ALL.map(r => month(r.createdAt)),
                              ...ALL.map(resolvedAt).filter(Boolean).map(month)])].sort();
  const sub = months.map(m => ALL.filter(r => month(r.createdAt) === m).length);
  const res = months.map(m => ALL.filter(r => resolvedAt(r) && month(resolvedAt(r)) === m).length);
  const W = 460, H = 230, L = 36, B = 196, T = 16, R = 444;
  const step = Math.ceil(Math.max(2, ...sub, ...res) / 4), top = step * 4;
  const X = i => months.length === 1 ? (L + R) / 2 : L + i * (R - L) / (months.length - 1);
  const Y = v => B - (v / top) * (B - T);
  let grid = "";
  for (let v = 0; v <= top; v += step) {
    grid += `<line x1="${L}" x2="${R}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/>` +
            `<text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" class="tick">${v}</text>`;
  }
  const line = (vals, cls) => `<polyline points="${vals.map((v, i) => `${X(i)},${Y(v)}`).join(" ")}" class="${cls}"/>` +
    vals.map((v, i) => `<circle cx="${X(i)}" cy="${Y(v)}" r="4" class="${cls}-dot"><title>${v}</title></circle>`).join("");
  const anchor = i => months.length > 1 && i === 0 ? "start" : months.length > 1 && i === months.length - 1 ? "end" : "middle";
  const labels = months.map((m, i) => `<text x="${X(i)}" y="${B + 20}" text-anchor="${anchor(i)}" class="tick">${m}</text>`).join("");
  $("chart-trend").innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="trend" role="img" aria-label="Reports submitted and resolved per month">
    ${grid}<line x1="${L}" x2="${L}" y1="${T}" y2="${B}" class="axis"/>${line(sub, "l-sub")}${line(res, "l-res")}${labels}</svg>
    <div class="legend-row"><span><i class="k-sub"></i>Submitted</span><span><i class="k-res"></i>Resolved</span></div>`;
}

function drawDepartments() {
  const rows = DEPARTMENTS.map(d => ({ d, open: ALL.filter(r => r.department === d && isOpen(r)).length,
    done: ALL.filter(r => r.department === d && !isOpen(r)).length }))
    .filter(x => x.open + x.done > 0).sort((a, b) => (b.open + b.done) - (a.open + a.done));
  const max = Math.max(1, ...rows.map(x => x.open + x.done));
  $("chart-dept").innerHTML = rows.map(x => `
    <div class="hbar"><span>${esc(x.d)}</span>
      <div class="hbar-track"><i class="h-open" style="width:${100 * x.open / max}%"></i><i class="h-done" style="width:${100 * x.done / max}%"></i></div>
      <b>${x.open + x.done}</b></div>`).join("") +
    `<div class="legend-row"><span><i class="k-open"></i>Open</span><span><i class="k-done"></i>Resolved / rejected</span></div>`;
}

function exportCsv() {
  const cols = ["reportId", "createdAt", "status", "priority", "category", "department", "description", "location",
                "lat", "lng", "ownerName", "ownerEmail"];
  const cell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const csv = [cols.join(","), ...filtered().map(r => cols.map(c => cell(r[c])).join(","))].join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = `civicai-reports-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}
