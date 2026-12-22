// Identities in the dashboard: the admin-only Identities tab (list, create, rotate, set password,
// reset session, revoke, delete a revoked one), the token dialog that shows a new token once, and the account's
// "Change password". The API is in docs/superpowers/specs/2026-12-22-passwords-identities-ui-design.md.
// app.js mounts this module through hooks marked "identities". Every broker value is text: the DOM
// is built with textContent only, and a token leaves the DOM when its dialog closes.

// ------------------------------------------------------------------ pure helpers (tested)

const ROLE_ORDER = { admin: 0, coordinator: 1, worker: 2 };
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 256;

/** The list as shown: admins, then coordinators, then workers; by ID within a role. A new array. */
export function identityRows(list) {
  const rank = row => ROLE_ORDER[row?.role] ?? 3;
  return (Array.isArray(list) ? [...list] : []).sort((a, b) =>
    rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * What a row offers, in this order: rotate (a new token), password (set or reset; never a worker),
 * reset (the reset-session endpoint: a live coordinator's or worker's session pin; admins have
 * none) and revoke. The --coordinator actor is never rotated or revoked, and the last live admin is
 * never revoked. A revoked row offers delete only (deleteAction: enabled or why not).
 */
export function actionsFor(identity, { defaultCoordinator, liveAdmins } = {}) {
  if (!identity) return [];
  if (identity.state === "revoked") return ["delete"];
  const master = identity.id === defaultCoordinator;
  const actions = [];
  if (!master) actions.push("rotate");
  if (identity.role !== "worker") actions.push("password");
  if (identity.role !== "admin") actions.push("reset");
  if (!master && !(identity.role === "admin" && !(liveAdmins > 1))) actions.push("revoke");
  return actions;
}

/**
 * The Delete… button of a revoked row, from the list's deletable and delete_blocker (the broker's
 * check): enabled, or disabled with the reason as its hint.
 */
export function deleteAction(identity) {
  if (identity?.deletable === true) return { disabled: false, hint: "" };
  const reason = String(identity?.delete_blocker || "not allowed");
  return { disabled: true, hint: `Cannot delete: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}` };
}

/** A new password and its repeat: 8 to 256 characters (code points, not trimmed), then equal. */
export function passwordError(pw, again) {
  const length = [...String(pw ?? "")].length;
  if (length < PASSWORD_MIN || length > PASSWORD_MAX) return "Use 8 to 256 characters";
  if (pw !== again) return "The two passwords differ";
  return null;
}

/** Live admins in a list (the last one cannot be revoked). */
export const liveAdminCount = list => (Array.isArray(list) ? list : []).filter(row => row?.role === "admin" && row.state !== "revoked").length;

const ROLE_LABELS = { admin: "Admin", coordinator: "Coordinator", worker: "Worker" };
const SOURCE_LABELS = { file: "Token file", db: "Issued", "oauth-config": "OAuth config" };
const ACTION_LABELS = { rotate: "Rotate token", password: "Set password", reset: "Reset session", revoke: "Revoke…", delete: "Delete…" };

/** The 429 text: when to try again, from retry_after (seconds). */
export function retryText(seconds) {
  const minutes = Math.max(1, Math.ceil((Number(seconds) || 60) / 60));
  return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

// ------------------------------------------------------------------ the UI

/**
 * api: app.js's request helper; h: its element builder. ctx: $, toast, confirmDialog, fail,
 * relative (a time as "3 min ago"), absolute, me() → {admin, coordinator}, resetSession(id) (app.js's
 * confirm-and-reset flow) and visible() (the Identities tab is shown).
 */
export function createIdentitiesUI(api, h, ctx) {
  const { $, toast, confirmDialog, fail, relative, absolute, me, resetSession, visible } = ctx;
  const view = { list: [], loaded: false, error: "", request: 0 };

  async function load() {
    const request = ++view.request;
    try {
      const data = await api("/api/identities");
      if (request !== view.request) return;
      view.list = Array.isArray(data?.identities) ? data.identities : [];
      view.loaded = true;
      view.error = "";
    } catch (error) {
      if (request !== view.request) return;
      if (error?.status === 401) return;
      view.error = error?.message ?? "Could not load identities";
    }
    render();
  }

  // ---------------------------------------------------------------- the list

  function stateCell(row) {
    if (row.state === "revoked") {
      return [h("span", { class: "pill", dataset: { status: "failed" }, text: "Revoked" }),
        row.revoked_at ? h("span", { class: "muted small identity-sub", title: absolute(row.revoked_at), text: relative(row.revoked_at) }) : null];
    }
    if (row.role === "admin") return [h("span", { class: "pill", dataset: { status: "done" }, text: "Live" })];
    const seen = row.online ? "Online" : row.last_seen_at ? `Seen ${relative(row.last_seen_at)}` : "Never seen";
    return [h("span", { class: "pill", dataset: { status: "done" }, text: "Live" }),
      h("span", { class: "muted small identity-sub", title: row.last_seen_at ? absolute(row.last_seen_at) : undefined },
        h("span", { class: row.online ? "dot on" : "dot", "aria-hidden": "true" }), seen)];
  }

  function passwordCell(row) {
    if (row.role === "worker") return [h("span", { class: "muted", text: "—", title: "Workers use tokens only" })];
    if (!row.has_password) return [h("span", { class: "muted", text: "Not set" })];
    return [h("span", { text: "Set" }), row.password_changed_at
      ? h("span", { class: "muted small identity-sub", title: absolute(row.password_changed_at), text: `changed ${relative(row.password_changed_at)}` }) : null];
  }

  function actionButtons(row, actions, self) {
    return actions.flatMap(action => {
      const label = action === "password" && self ? "Change password" : ACTION_LABELS[action];
      const danger = action === "revoke" || action === "delete";
      if (action === "delete") {
        const { disabled, hint } = deleteAction(row);
        const hintId = `identity-delete-hint-${row.id}`;
        return [h("button", { class: "button small danger", type: "button", text: label, disabled, title: hint || undefined,
          "aria-label": `${label.replace("…", "")}: ${row.id}`, "aria-describedby": disabled ? hintId : undefined,
          dataset: { action, id: row.id }, onClick: () => act(action, row) }),
        disabled ? h("span", { class: "muted small identity-delete-hint", id: hintId, text: hint }) : null];
      }
      return [h("button", { class: danger ? "button small danger" : "button small", type: "button", text: label,
        "aria-label": `${label.replace("…", "")}: ${row.id}`, dataset: { action, id: row.id },
        onClick: () => act(action, row) })];
    });
  }

  function render() {
    const root = $("identities-root");
    if (!root) return;
    const { admin, coordinator } = me();
    const rows = identityRows(view.list);
    const liveAdmins = liveAdminCount(view.list);
    const table = h("table", { class: "table identities-table" },
      h("caption", { class: "sr-only", text: "Identities: admins, coordinators, then workers" }),
      h("thead", {}, h("tr", {}, ["Identity", "Role", "Source", "State", "Password", "Open tickets", "Actions"].map((label, index) =>
        h("th", { scope: "col", class: index === 5 ? "num" : index === 6 ? "identity-actions-head" : undefined, text: label })))),
      h("tbody", {}, rows.map(row => {
        const self = row.id === admin;
        const actions = actionsFor(row, { defaultCoordinator: coordinator, liveAdmins });
        return h("tr", { dataset: { id: row.id, state: row.state } },
          h("td", { class: "identity-cell-id" },
            h("span", { class: "identity-id" }, h("strong", { class: "mono", text: row.id, title: row.id }),
              self ? h("span", { class: "identity-you", text: "you" }) : null,
              row.id === coordinator ? h("span", { class: "identity-you mono", text: "--coordinator", title: "The broker's --coordinator actor (its token is in the token file)" }) : null),
            row.label && row.label !== row.id ? h("span", { class: "muted small identity-sub", text: row.label, title: row.label }) : null),
          h("td", { class: "identity-cell-role" }, h("span", { class: "identity-role", dataset: { role: row.role }, text: ROLE_LABELS[row.role] ?? row.role })),
          h("td", { class: "identity-cell-source", dataset: { label: "Source" }, title: row.source, text: SOURCE_LABELS[row.source] ?? row.source }),
          h("td", { class: "identity-cell-state", dataset: { label: "State" } }, h("span", { class: "identity-stack" }, stateCell(row))),
          h("td", { class: "identity-cell-password", dataset: { label: "Password" } }, h("span", { class: "identity-stack" }, passwordCell(row))),
          h("td", { class: "identity-cell-tickets num", dataset: { label: "Open tickets" }, text: String(row.open_tickets ?? 0) }),
          h("td", { class: "identity-cell-actions" }, actions.length
            ? h("div", { class: "identity-actions" }, actionButtons(row, actions, self))
            : h("span", { class: "muted small", text: row.state === "revoked" ? "No actions" : "—" })));
      })));
    const counts = ["admin", "coordinator", "worker"].map(role => {
      const n = view.list.filter(row => row.role === role && row.state !== "revoked").length;
      return `${n} ${ROLE_LABELS[role].toLowerCase()}${n === 1 ? "" : "s"}`;
    });
    root.replaceChildren(
      h("section", { class: "card identities-card", "aria-labelledby": "h-identities-list" },
        h("div", { class: "section-head" },
          h("div", { class: "identities-title" },
            h("h3", { id: "h-identities-list", text: "Identities" }),
            h("p", { class: "muted small", role: "status", text: view.loaded ? `${counts.join(" · ")} live` : "" })),
          h("button", { class: "button primary", type: "button", text: "New identity", onClick: openCreate })),
        h("p", { class: "muted small identities-intro",
          text: "Admins sign in here with their ID and password. Coordinators connect with a token, or through OAuth with their ID and password. Workers use tokens only." }),
        view.error ? h("p", { class: "form-error", role: "alert", text: view.error }) : null,
        h("div", { class: "identities-list", tabindex: "0", "aria-label": "Identities list" },
          rows.length ? table : h("p", { class: "empty", text: view.loaded ? "No identities." : view.error ? "" : "Loading…" }))));
  }

  // ---------------------------------------------------------------- actions

  function act(action, row) {
    if (action === "rotate") return rotate(row);
    if (action === "password") return row.id === me().admin ? openPassword({ own: true }) : openPassword({ target: row });
    if (action === "reset") return Promise.resolve(resetSession(row.id)).then(() => (visible() ? load() : null));
    if (action === "revoke") return openRevoke(row);
    if (action === "delete" && !deleteAction(row).disabled) return openDelete(row);
  }

  async function rotate(row) {
    const ok = await confirmDialog(`Rotate ${row.id}'s token?`,
      `${row.id} gets a new token, shown once. The old token stops working now and connections that use it end. `
        + "Its ID, role, label, tickets and password stay.", "Rotate token");
    if (!ok) return;
    try {
      const result = await api(`/api/identities/${encodeURIComponent(row.id)}/rotate`, { method: "POST" });
      showToken(result.id ?? row.id, result.token, "rotated");
    } catch (error) { fail(error); }
    load();
  }

  // ---------------------------------------------------------------- token dialog

  function showToken(id, token, how) {
    const dialog = $("identity-token-dialog");
    $("identity-token-title").textContent = how === "rotated" ? `New token for ${id}` : `Token for ${id}`;
    $("identity-token-value").textContent = token ?? "";
    $("identity-token-copy").textContent = "Copy";
    dialog.showModal();
    $("identity-token-copy").focus();
  }

  async function copyToken() {
    const value = $("identity-token-value");
    const text = value.textContent;
    if (!text) return;
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; } catch { /* not allowed here */ }
    if (!copied) {
      // Fallback: select the token so the person can copy it by hand.
      const range = document.createRange();
      range.selectNodeContents(value);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      try { copied = document.execCommand("copy"); } catch { copied = false; }
    }
    $("identity-token-copy").textContent = copied ? "Copied" : "Select and copy";
  }

  function clearToken() {
    $("identity-token-value").textContent = "";
    window.getSelection()?.removeAllRanges();
  }

  // ---------------------------------------------------------------- create

  function syncCreateRole() {
    const worker = $("identity-role").value === "worker";
    $("identity-create-password").hidden = worker;
    if (worker) $("identity-new-password").value = $("identity-new-password-again").value = "";
  }

  function openCreate() {
    $("identity-create-form").reset();
    $("identity-create-error").textContent = "";
    syncCreateRole();
    $("identity-create-dialog").showModal();
    $("identity-id").focus();
  }

  async function submitCreate(event) {
    event.preventDefault();
    const error = $("identity-create-error");
    const id = $("identity-id").value.trim();
    const role = $("identity-role").value;
    const label = $("identity-label").value.trim();
    const password = role === "worker" ? "" : $("identity-new-password").value;
    const again = $("identity-new-password-again").value;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
      error.textContent = "Use 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.";
      $("identity-id").focus();
      return;
    }
    if (password || again) {
      const problem = passwordError(password, again);
      if (problem) { error.textContent = problem; $("identity-new-password").focus(); return; }
    }
    error.textContent = "";
    const submit = $("identity-create-submit");
    submit.disabled = true;
    try {
      const result = await api("/api/identities", { method: "POST",
        body: { id, role, ...(label ? { label } : {}), ...(password ? { password } : {}) } });
      $("identity-create-form").reset();
      $("identity-create-dialog").close();
      showToken(result.id ?? id, result.token, "issued");
      toast(`Created ${result.id ?? id}`);
      load();
    } catch (caught) {
      if (caught?.status === 401) return;
      error.textContent = caught.message;
    } finally {
      submit.disabled = false;
    }
  }

  // ---------------------------------------------------------------- set or change a password

  let passwordMode = null;

  /** {own: true}: the signed-in admin's own password (/api/me/password); {target}: an admin sets another's. */
  function openPassword(mode) {
    passwordMode = mode;
    const own = mode.own === true;
    const id = own ? me().admin ?? "" : mode.target.id;
    $("identity-password-form").reset();
    $("identity-password-error").textContent = "";
    $("identity-password-title").textContent = own ? `Change your password (${id})` : `Set a password for ${id}`;
    $("identity-password-user").value = id;
    $("identity-password-old-field").hidden = !own;
    $("identity-password-old").required = own;
    $("identity-password-note").textContent = own
      ? "You stay signed in here. Your other dashboard sessions and OAuth connections that used the old password end."
      : `${id}'s dashboard sessions and OAuth connections that used a password end. Its token keeps working.`;
    $("identity-password-submit").textContent = own ? "Change password" : "Set password";
    $("identity-password-dialog").showModal();
    (own ? $("identity-password-old") : $("identity-password-new")).focus();
  }

  async function submitPassword(event) {
    event.preventDefault();
    if (!passwordMode) return;
    const own = passwordMode.own === true;
    const error = $("identity-password-error");
    const old = $("identity-password-old").value;
    const next = $("identity-password-new").value;
    if (own && !old) { error.textContent = "Enter your current password"; $("identity-password-old").focus(); return; }
    const problem = passwordError(next, $("identity-password-again").value);
    if (problem) { error.textContent = problem; $("identity-password-new").focus(); return; }
    error.textContent = "";
    const submit = $("identity-password-submit");
    submit.disabled = true;
    try {
      if (own) await api("/api/me/password", { method: "POST", body: { old, new: next } });
      else await api(`/api/identities/${encodeURIComponent(passwordMode.target.id)}/password`, { method: "POST", body: { new: next } });
      const who = own ? "Your password" : `${passwordMode.target.id}'s password`;
      $("identity-password-form").reset();
      $("identity-password-dialog").close();
      toast(`${who} is set`);
      if (visible()) load();
    } catch (caught) {
      // /api/me/password answers 401 for a wrong current password: a form error, not a sign-out.
      if (!own && caught?.status === 401) return;
      error.textContent = caught?.status === 429 ? retryText(caught.data?.retry_after) : caught.message;
      if (own && caught?.status === 401) {
        $("identity-password-old").select();
        // The same 401 answers an ended session: a plain read signs out if so (and keeps this form otherwise).
        api("/api/me").catch(() => {});
      }
    } finally {
      submit.disabled = false;
    }
  }

  // ---------------------------------------------------------------- revoke

  let revoking = null;

  function syncRevoke() {
    $("identity-revoke-submit").disabled = !revoking || $("identity-revoke-confirm").value !== revoking.id;
  }

  function openRevoke(row) {
    revoking = row;
    $("identity-revoke-form").reset();
    $("identity-revoke-error").textContent = "";
    $("identity-revoke-title").textContent = `Revoke ${row.id}?`;
    $("identity-revoke-text").textContent = `${row.id}'s token and password stop working now, and its sessions and connections end. `
      + `Its tickets and history stay. ${row.role === "worker" ? "Any ticket it is running fails when its session ends." : ""}`.trim()
      + (row.id === me().admin ? " This is you: you are signed out of the dashboard at once." : "");
    $("identity-revoke-label").textContent = `Type ${row.id} to confirm`;
    syncRevoke();
    $("identity-revoke-dialog").showModal();
    $("identity-revoke-confirm").focus();
  }

  async function submitRevoke(event) {
    event.preventDefault();
    if (!revoking) return;
    const typed = $("identity-revoke-confirm").value;
    if (typed !== revoking.id) { syncRevoke(); return; }
    const id = revoking.id;
    const submit = $("identity-revoke-submit");
    submit.disabled = true;
    try {
      await api(`/api/identities/${encodeURIComponent(id)}/revoke`, { method: "POST", body: { confirm: typed } });
      $("identity-revoke-dialog").close();
      toast(`Revoked ${id}`);
      load();
    } catch (caught) {
      if (caught?.status === 401) return;
      $("identity-revoke-error").textContent = caught.message;
      syncRevoke();
    }
  }

  // ---------------------------------------------------------------- delete (a revoked identity without history)

  let deleting = null;

  function syncDelete() {
    $("identity-delete-submit").disabled = !deleting || $("identity-delete-confirm").value !== deleting.id;
  }

  function openDelete(row) {
    deleting = row;
    $("identity-delete-form").reset();
    $("identity-delete-error").textContent = "";
    $("identity-delete-title").textContent = `Delete ${row.id}?`;
    $("identity-delete-text").textContent = `${row.id} is removed for good, with its ended sessions and connections, `
      + "and its ID can be issued again. Its old tokens stay refused and the events about it stay. This cannot be undone.";
    $("identity-delete-label").textContent = `Type ${row.id} to confirm`;
    syncDelete();
    $("identity-delete-dialog").showModal();
    $("identity-delete-confirm").focus();
  }

  async function submitDelete(event) {
    event.preventDefault();
    if (!deleting) return;
    const typed = $("identity-delete-confirm").value;
    if (typed !== deleting.id) { syncDelete(); return; }
    const id = deleting.id;
    $("identity-delete-submit").disabled = true;
    try {
      await api(`/api/identities/${encodeURIComponent(id)}/delete`, { method: "POST", body: { confirm: typed } });
      $("identity-delete-dialog").close();
      view.list = view.list.filter(row => row.id !== id);
      render();
      toast(`Deleted ${id}`);
      load();
    } catch (caught) {
      if (caught?.status === 401) return;
      $("identity-delete-error").textContent = caught.message;
      syncDelete();
    }
  }

  // ---------------------------------------------------------------- wiring (the dialogs are in index.html)

  $("identity-token-copy").addEventListener("click", copyToken);
  $("identity-token-done").addEventListener("click", () => $("identity-token-dialog").close());
  // Closing the token dialog (Done, Escape) removes the token from the page.
  $("identity-token-dialog").addEventListener("close", clearToken);
  $("identity-role").addEventListener("change", syncCreateRole);
  $("identity-create-form").addEventListener("submit", submitCreate);
  $("identity-create-cancel").addEventListener("click", () => $("identity-create-dialog").close());
  $("identity-create-dialog").addEventListener("close", () => {
    $("identity-new-password").value = $("identity-new-password-again").value = "";
  });
  $("identity-password-form").addEventListener("submit", submitPassword);
  $("identity-password-cancel").addEventListener("click", () => $("identity-password-dialog").close());
  $("identity-password-dialog").addEventListener("close", () => {
    passwordMode = null;
    for (const id of ["identity-password-old", "identity-password-new", "identity-password-again"]) $(id).value = "";
  });
  $("identity-revoke-confirm").addEventListener("input", syncRevoke);
  $("identity-revoke-form").addEventListener("submit", submitRevoke);
  $("identity-revoke-cancel").addEventListener("click", () => $("identity-revoke-dialog").close());
  $("identity-revoke-dialog").addEventListener("close", () => { revoking = null; });
  $("identity-delete-confirm").addEventListener("input", syncDelete);
  $("identity-delete-form").addEventListener("submit", submitDelete);
  $("identity-delete-cancel").addEventListener("click", () => $("identity-delete-dialog").close());
  $("identity-delete-dialog").addEventListener("close", () => { deleting = null; });

  const RELOAD_KINDS = new Set(["identity_issued", "identity_rotated", "identity_revoked", "identity_deleted", "password_set", "password_changed",
    "presence", "session_reset", "session_released"]);
  let reloadTimer;

  return {
    /** Opens the tab: (re)loads the list. */
    show() { render(); return load(); },
    load,
    render,
    /** The account menu's "Change password". */
    changePassword() { openPassword({ own: true }); },
    /** A stream event: reload a shown list when identities or presence change. */
    onEvent(event) {
      if (!visible() || !RELOAD_KINDS.has(event?.kind)) return;
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(load, 400);
    },
    /** Sign-out: forget the list and close any dialog (a token never outlives the session). */
    reset() {
      view.list = []; view.loaded = false; view.error = ""; view.request++;
      for (const id of ["identity-token-dialog", "identity-create-dialog", "identity-password-dialog", "identity-revoke-dialog",
        "identity-delete-dialog"]) {
        if ($(id).open) $(id).close();
      }
      clearToken();
    },
  };
}
