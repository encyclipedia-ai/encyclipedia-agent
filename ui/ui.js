const $ = (id) => document.getElementById(id);

const loginEl = $("login");
const clipperEl = $("clipper");
const dot = $("dot");
const statusLabel = $("status-label");
const statusMessage = $("status-message");
const statusEmail = $("status-email");
const loginForm = $("login-form");
const clipForm = $("clip-form");
const signInBtn = $("sign-in");
const googleBtn = $("google-sign-in");
const signOutBtn = $("sign-out");
const clipBtn = $("clip");
const passwordInput = $("password");
const togglePassword = $("toggle-password");
const queueEl = $("queue");
const queueEmpty = $("queue-empty");
const updateCard = $("update-card");
const updateDot = $("update-dot");
const updateLabel = $("update-label");
const updateMessage = $("update-message");

const PHASE_LABEL = {
  queued: "In line",
  lookup: "Looking up",
  download: "Downloading",
  analyze: "Scanning",
  upload: "Uploading",
  render: "Rendering",
  done: "Shelved",
  error: "Could not shelve",
  cancelled: "Cancelled",
};

function shortUrl(url) {
  if (!url) return "";
  if (url.startsWith("local://")) {
    try {
      return decodeURIComponent(url.slice("local://".length));
    } catch {
      return url.slice("local://".length);
    }
  }
  try {
    const parsed = new URL(url);
    const id = parsed.searchParams.get("v");
    if (id) return `youtube.com/watch?v=${id}`;
    return `${parsed.hostname}${parsed.pathname}`.replace(/\/$/, "");
  } catch {
    return url;
  }
}

const ACTIVE_PHASES = new Set([
  "queued",
  "lookup",
  "download",
  "analyze",
  "upload",
  "render",
]);

const PHASE_RANK = {
  lookup: 0,
  download: 1,
  analyze: 2,
  upload: 3,
  queued: 4,
  render: 5,
};

function renderQueue(items) {
  const allItems = Array.isArray(items) ? items : [];
  const list = allItems
    .filter((item) => ACTIVE_PHASES.has(item.phase) || (item.phase === "error" && item.recoveryAvailable))
    .sort(
      (a, b) =>
        (PHASE_RANK[a.phase] ?? 9) - (PHASE_RANK[b.phase] ?? 9) ||
        a.addedAt - b.addedAt,
    );
  const item = list[0];
  queueEl.replaceChildren();
  queueEmpty.classList.toggle("hidden", Boolean(item));
  if (!item) return;

  const li = document.createElement("li");
  li.className = `queue-item phase-${item.phase}`;
  const title = document.createElement("div");
  title.className = "queue-title";
  title.textContent = item.title || shortUrl(item.url);
  const meta = document.createElement("div");
  meta.className = "queue-meta";
  const phase = document.createElement("span");
  phase.className = "queue-phase";
  phase.textContent = PHASE_LABEL[item.phase] ?? item.phase;
  meta.append(phase);
  if (item.source === "remote") {
    const src = document.createElement("span");
    src.className = "queue-source";
    const recut =
      item.kind === "recut" ||
      (Number.isFinite(Number(item.startSec)) &&
        Number.isFinite(Number(item.durationSec)) &&
        Number(item.durationSec) > 0);
    src.textContent = recut ? "Clip edit" : "From the web";
    meta.append(src);
  }
  if (item.editVersion > 1) {
    const ver = document.createElement("span");
    ver.className = "queue-version";
    ver.textContent = `v${item.editVersion}`;
    meta.append(ver);
  }
  const detail = document.createElement("p");
  detail.className = "queue-detail";
  detail.textContent =
    item.phase === "queued"
      ? list.length > 1
        ? `Waiting · ${list.length} in line`
        : "Waiting"
      : item.detail || "";
  li.append(title, meta, detail);
  if (item.phase === "error" && item.recoveryAvailable) {
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "queue-cancel queue-resume";
    resume.dataset.resumeId = item.id;
    resume.textContent = "Resume upload";
    li.append(resume);
  } else {
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "queue-cancel";
    cancel.dataset.cancelId = item.id;
    cancel.textContent = "Cancel";
    li.append(cancel);
  }
  if (item.percent != null && (item.phase === "download" || item.phase === "upload")) {
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    bar.setAttribute("aria-valuenow", String(Math.round(item.percent)));
    const fill = document.createElement("span");
    fill.style.width = `${Math.max(0, Math.min(100, item.percent))}%`;
    bar.append(fill);
    li.append(bar);
  }
  queueEl.append(li);
}

function apply(snap) {
  const signedIn = snap.status !== "signed_out";
  loginEl.classList.toggle("hidden", signedIn);
  clipperEl.classList.toggle("hidden", !signedIn);

  const labels = {
    signed_out: "Away from the stacks",
    starting: "Opening the stacks",
    running: "On duty",
    working: "At work",
    error: "Needs attention",
  };
  statusLabel.textContent = labels[snap.status] ?? snap.status;
  statusMessage.textContent = snap.message || "";
  statusEmail.textContent = snap.email ? `Signed in as ${snap.email}` : "";

  dot.className =
    "dot " +
    (snap.status === "running"
      ? "on"
      : snap.status === "working" || snap.status === "starting"
        ? "work"
        : snap.status === "error"
          ? "bad"
          : "off");

  const busy = Boolean(snap.busy);
  signInBtn.disabled = busy;
  googleBtn.disabled = busy;
  clipBtn.disabled = !signedIn;
  renderQueue(snap.queue);
}

function applyUpdate(snap) {
  if (!snap || snap.phase === "disabled") {
    updateCard.classList.add("hidden");
    return;
  }

  updateCard.classList.remove("hidden");
  const labels = {
    checking: "Checking for updates",
    current: "Up to date",
    downloading: `Downloading update${Number.isFinite(snap.percent) ? ` · ${snap.percent}%` : ""}`,
    waiting: "Update ready",
    installing: "Installing update",
    failed: "Update unavailable",
  };
  updateLabel.textContent = labels[snap.phase] ?? "Librarian update";
  updateMessage.textContent = snap.message || "";
  updateDot.className = `update-dot update-${snap.phase}`;
}

togglePassword.addEventListener("click", () => {
  const show = passwordInput.type === "password";
  passwordInput.type = show ? "text" : "password";
  togglePassword.textContent = show ? "Hide" : "Show";
  togglePassword.setAttribute("aria-pressed", show ? "true" : "false");
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = $("email").value.trim();
  const password = passwordInput.value;
  if (!email || !password) return;
  signInBtn.disabled = true;
  googleBtn.disabled = true;
  try {
    await window.helper.signIn(email, password);
    passwordInput.value = "";
  } catch (err) {
    statusMessage.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    signInBtn.disabled = false;
    googleBtn.disabled = false;
  }
});

googleBtn.addEventListener("click", async () => {
  signInBtn.disabled = true;
  googleBtn.disabled = true;
  try {
    await window.helper.signInGoogle();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message !== "Google sign-in was cancelled.") {
      statusMessage.textContent = message;
    }
  } finally {
    signInBtn.disabled = false;
    googleBtn.disabled = false;
  }
});

signOutBtn.addEventListener("click", () => {
  void window.helper.signOut();
});

queueEl.addEventListener("click", (event) => {
  const resume = event.target.closest("[data-resume-id]");
  if (resume) {
    resume.disabled = true;
    void window.helper.resumeStoryUpload(resume.dataset.resumeId).catch((err) => {
      resume.disabled = false;
      statusMessage.textContent = err instanceof Error ? err.message : String(err);
    });
    return;
  }
  const button = event.target.closest("[data-cancel-id]");
  if (!button) return;
  button.disabled = true;
  void window.helper.cancelJob(button.dataset.cancelId).catch((err) => {
    statusMessage.textContent = err instanceof Error ? err.message : String(err);
  });
});

clipForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clipBtn.disabled = true;
  try {
    const picked = await window.helper.pickClip();
    if (!picked || picked.cancelled || !picked.path) return;
    // Length is chosen server-side; keep the short default for the API.
    await window.helper.clipFile(picked.path, "short");
  } catch (err) {
    statusMessage.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    clipBtn.disabled = false;
  }
});

window.helper.onState(apply);
void window.helper.getState().then(apply);
window.helper.onUpdateState(applyUpdate);
void window.helper.getUpdateState().then(applyUpdate);
