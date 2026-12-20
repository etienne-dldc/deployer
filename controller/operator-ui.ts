/**
 * Self-contained operator UI served at GET /. It contains no data or secrets:
 * the browser asks for a bearer token, stores it in sessionStorage, and uses
 * authenticated fetch calls to the controller's JSON API.
 */
export const OPERATOR_UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Deployer operator</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f5f6f8;
  --surface: #ffffff;
  --surface-2: #e9ecf1;
  --text: #18202a;
  --muted: #55606e;
  --border: #c3cad4;
  --accent: #0b57d0;
  --accent-text: #ffffff;
  --danger: #b3261e;
  --danger-surface: #fce8e6;
  --ok: #146c43;
  --warn: #8a5300;
  --radius: 10px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #11151b;
    --surface: #1a212b;
    --surface-2: #232c38;
    --text: #e8edf4;
    --muted: #aab5c4;
    --border: #3d4958;
    --accent: #7ab3ff;
    --accent-text: #08182e;
    --danger: #ff9b94;
    --danger-surface: #43201e;
    --ok: #7ee2a8;
    --warn: #ffd18a;
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { font-size: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  line-height: 1.45;
}
h1, h2, h3, h4, p { margin-block-start: 0; }
h1 { font-size: 1.55rem; margin-block-end: 0.25rem; }
h2 { font-size: 1.25rem; }
h3 { font-size: 1.1rem; }
h4 { font-size: 1rem; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
.page-header { padding: 1.25rem 1rem 0.25rem; max-inline-size: 70rem; margin-inline: auto; }
main { max-inline-size: 70rem; margin-inline: auto; padding: 0.75rem 1rem 3rem; display: grid; gap: 1rem; }
.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 1rem;
}
.section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem; margin-block-end: 0.5rem; }
.section-head h2 { margin: 0; }
.muted { color: var(--muted); }
.hint { color: var(--muted); font-size: 0.9rem; margin: 0.35rem 0 0; }
.field { display: flex; flex-direction: column; align-items: stretch; gap: 0.3rem; margin-block-end: 0.8rem; }
.field label { font-weight: 600; }
input, button {
  font: inherit;
  font-size: max(1rem, 1em);
}
input[type="text"], input[type="password"] {
  inline-size: 100%;
  min-block-size: 48px;
  padding: 0.6rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
}
button {
  min-block-size: 48px;
  padding: 0.55rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  text-align: center;
}
button:hover { filter: brightness(0.96); }
button:disabled { opacity: 0.55; cursor: not-allowed; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); font-weight: 600; }
button.danger { background: var(--danger-surface); border-color: var(--danger); color: var(--danger); font-weight: 600; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.alert { margin: 0; padding: 0.75rem 0.9rem; border-radius: 8px; border: 1px solid var(--border); }
.alert.error { background: var(--danger-surface); border-color: var(--danger); color: var(--danger); }
.alert.status { background: var(--surface-2); }
.summary { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-block-end: 0.75rem; }
.badge {
  display: inline-block;
  padding: 0.12rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-2);
  font-size: 0.78rem;
  font-weight: 600;
  line-height: 1.4;
}
.badge.status-set { color: var(--ok); }
.badge.status-missing { color: var(--danger); }
.badge.status-default { color: var(--warn); }
.secret-group { border-block-start: 1px solid var(--border); padding-block-start: 0.9rem; margin-block-start: 0.9rem; }
.secret-list { display: grid; gap: 0.85rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); }
.secret-card {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.85rem;
  background: var(--surface);
  min-inline-size: 0;
}
.secret-header { display: flex; flex-wrap: wrap; align-items: center; gap: 0.45rem; margin-block-end: 0.35rem; }
.secret-header h4 { margin: 0; overflow-wrap: anywhere; }
.description { margin-block: 0.2rem 0.5rem; }
.badges { display: flex; flex-wrap: wrap; gap: 0.3rem; }
.current-value { margin-block: 0.5rem; }
.current-value code { background: var(--surface-2); padding: 0.1rem 0.3rem; border-radius: 4px; }
.secret-form .actions { margin-block-start: 0.25rem; }
.undeclared-list { display: flex; flex-wrap: wrap; gap: 0.4rem; list-style: none; padding: 0; margin: 0.5rem 0 0; }
.undeclared-list code { background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; padding: 0.2rem 0.4rem; }
.table-wrapper {
  overflow: auto;
  max-inline-size: 100%;
  max-block-size: min(70vh, 40rem);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  container-type: inline-size;
}
table { inline-size: 100%; border-collapse: separate; border-spacing: 0; }
caption { text-align: start; padding: 0.7rem 0.8rem; font-weight: 600; }
thead { position: sticky; inset-block-start: 0; z-index: 1; background: var(--surface-2); }
th, td { padding: 0.65rem 0.8rem; text-align: start; border-block-end: 1px solid var(--border); vertical-align: top; }
tbody th { position: sticky; inset-inline-start: 0; background: var(--surface); overflow-wrap: anywhere; }
tbody tr:last-child th, tbody tr:last-child td { border-block-end: 0; }
td { overflow-wrap: anywhere; }
@container (width < 640px) {
  table, thead, tbody, tr, th, td { display: block; }
  thead { display: none; }
  tr { margin-block-end: 0.9rem; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
  tbody th { position: sticky; inset-block-start: 0; z-index: 2; background: var(--surface-2); border-block-end: 1px solid var(--border); }
  td { border-block-end: 1px solid var(--border); }
  td::before { content: var(--label) ": "; font-weight: 600; }
  td:nth-child(2)::before { content: var(--image-label) ": "; }
  td:nth-child(3)::before { content: var(--replicas-label) ": "; }
  td:nth-child(4)::before { content: var(--to-delete-label) ": "; }
  tbody tr:last-child td:last-child { border-block-end: 0; }
}
#services-table { --image-label: "Image"; --replicas-label: "Replicas"; --to-delete-label: "To delete"; }
dialog {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  padding: 1rem;
  max-inline-size: min(32rem, calc(100vw - 2rem));
  inline-size: 100%;
}
dialog::backdrop { background: rgb(0 0 0 / 0.45); }
dialog h2 { margin-block-end: 0.5rem; }
.dialog-actions { justify-content: flex-end; }
[aria-busy="true"] { cursor: progress; }
@media (max-width: 480px) {
  main { padding-inline: 0.65rem; }
  .page-header { padding-inline: 0.65rem; }
  .panel { padding: 0.8rem; }
  .actions button { flex: 1 1 auto; }
}
</style>
</head>
<body>
<header class="page-header">
  <h1>Deployer operator</h1>
  <p class="muted">Local controller console. Reach it through an SSH tunnel to 127.0.0.1:8787; the bearer token stays in this tab's sessionStorage.</p>
</header>
<main>
  <section class="panel" aria-labelledby="auth-heading">
    <h2 id="auth-heading">Authentication</h2>
    <form id="token-form" method="post" aria-labelledby="auth-heading">
      <div class="field">
        <label for="token-input">Bearer token</label>
        <input id="token-input" name="token" type="password" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required>
        <p class="hint">Never placed in the URL. Use "Forget token" to clear it from this tab.</p>
      </div>
      <div class="actions">
        <button type="submit" class="primary">Unlock</button>
        <button type="button" id="clear-token">Forget token</button>
        <button type="button" id="refresh-button" disabled>Refresh</button>
      </div>
    </form>
  </section>

  <p id="error-region" class="alert error" role="alert" hidden></p>
  <p id="status-region" class="alert status" role="status" aria-live="polite" hidden></p>

  <section id="secrets-section" class="panel" aria-labelledby="secrets-heading" hidden>
    <div class="section-head">
      <h2 id="secrets-heading">Secrets</h2>
      <div class="actions">
        <button type="button" id="download-backup">Download backup</button>
        <button type="button" id="restore-button">Restore backup…</button>
        <input id="backup-file" type="file" accept="application/json,.json" hidden>
      </div>
    </div>
    <p class="muted">GET /api/secrets hides secret values. Backups contain plaintext secret values—treat backup files as sensitive.</p>
    <div id="secrets-summary" class="summary"></div>
    <div id="secrets-groups"></div>
    <div id="undeclared-section" class="secret-group" hidden>
      <h3>Undeclared stored values</h3>
      <p class="muted">These values are preserved on the host but are not injected into services until a package declares them again.</p>
      <ul id="undeclared-list" class="undeclared-list"></ul>
    </div>
  </section>

  <section id="services-section" class="panel" aria-labelledby="services-heading" hidden>
    <h2 id="services-heading">Services</h2>
    <div id="services-table-wrapper" class="table-wrapper" tabindex="0" role="region" aria-labelledby="services-caption">
      <table id="services-table">
        <caption id="services-caption">Swarm services</caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Image</th>
            <th scope="col">Replicas</th>
            <th scope="col">To delete</th>
          </tr>
        </thead>
        <tbody id="services-body"></tbody>
      </table>
    </div>
    <p id="services-empty" class="muted" hidden>No services are currently reported.</p>
  </section>
</main>

<dialog id="confirm-dialog" aria-labelledby="confirm-title">
  <form method="dialog">
    <h2 id="confirm-title">Confirm</h2>
    <p id="confirm-message"></p>
    <div class="actions dialog-actions">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" value="confirm" class="danger" id="confirm-accept">Confirm</button>
    </div>
  </form>
</dialog>

<script>
(function () {
  "use strict";

  const TOKEN_KEY = "deployer.operator.token";

  const tokenForm = document.getElementById("token-form");
  const tokenInput = document.getElementById("token-input");
  const clearTokenButton = document.getElementById("clear-token");
  const refreshButton = document.getElementById("refresh-button");
  const errorRegion = document.getElementById("error-region");
  const statusRegion = document.getElementById("status-region");
  const secretsSection = document.getElementById("secrets-section");
  const servicesSection = document.getElementById("services-section");
  const downloadBackupButton = document.getElementById("download-backup");
  const restoreButton = document.getElementById("restore-button");
  const backupFileInput = document.getElementById("backup-file");
  const secretsSummary = document.getElementById("secrets-summary");
  const secretsGroups = document.getElementById("secrets-groups");
  const undeclaredSection = document.getElementById("undeclared-section");
  const undeclaredList = document.getElementById("undeclared-list");
  const servicesTableWrapper = document.getElementById("services-table-wrapper");
  const servicesCaption = document.getElementById("services-caption");
  const servicesBody = document.getElementById("services-body");
  const servicesEmpty = document.getElementById("services-empty");
  const confirmDialog = document.getElementById("confirm-dialog");
  const confirmTitle = document.getElementById("confirm-title");
  const confirmMessage = document.getElementById("confirm-message");
  const confirmAccept = document.getElementById("confirm-accept");

  let token = "";
  let refreshInFlight = false;
  let actionInFlight = false;
  let inputCounter = 0;

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function errorMessage(error) {
    if (error && typeof error.message === "string" && error.message !== "") return error.message;
    return "Unexpected error.";
  }

  function showError(message) {
    errorRegion.textContent = message;
    errorRegion.hidden = false;
    statusRegion.textContent = "";
    statusRegion.hidden = true;
  }

  function showStatus(message) {
    statusRegion.textContent = message;
    statusRegion.hidden = false;
    errorRegion.textContent = "";
    errorRegion.hidden = true;
  }

  function clearError() {
    errorRegion.textContent = "";
    errorRegion.hidden = true;
  }

  function clearStatus() {
    statusRegion.textContent = "";
    statusRegion.hidden = true;
  }

  function setSectionsVisible(visible) {
    secretsSection.hidden = !visible;
    servicesSection.hidden = !visible;
    refreshButton.disabled = !visible || refreshInFlight;
  }

  function clearRenderedData() {
    clear(secretsSummary);
    clear(secretsGroups);
    clear(undeclaredList);
    undeclaredSection.hidden = true;
    clear(servicesBody);
    servicesEmpty.hidden = true;
    servicesTableWrapper.hidden = false;
    servicesCaption.textContent = "Swarm services";
  }

  function handleUnauthorized(message) {
    token = "";
    tokenInput.value = "";
    try {
      sessionStorage.removeItem(TOKEN_KEY);
    } catch (error) {
      // sessionStorage can be unavailable in some privacy modes.
    }
    setSectionsVisible(false);
    clearRenderedData();
    showError(
      "Unauthorized (401): " +
        (message || "invalid bearer token") +
        ". Enter the controller bearer token and unlock again.",
    );
  }

  function isUnauthorized(error) {
    return Boolean(error && error.unauthorized);
  }

  function reportError(error) {
    if (isUnauthorized(error)) {
      handleUnauthorized(errorMessage(error));
      return;
    }
    showError(errorMessage(error));
  }

  async function api(path, options) {
    const opts = options || {};
    const headers = new Headers(opts.headers || undefined);
    if (token) headers.set("authorization", "Bearer " + token);
    const fetchOptions = {
      method: opts.method || "GET",
      headers: headers,
      cache: "no-store",
    };
    if (opts.body !== undefined) {
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      fetchOptions.body = opts.body;
    }

    let response;
    try {
      response = await fetch(path, fetchOptions);
    } catch (error) {
      throw new Error("Network error: could not reach the controller.");
    }

    const raw = await response.text();
    let data = null;
    if (raw !== "") {
      try {
        data = JSON.parse(raw);
      } catch (error) {
        data = null;
      }
    }

    if (!response.ok) {
      let message = "Request failed (HTTP " + response.status + ").";
      if (data && typeof data === "object" && typeof data.error === "string" && data.error !== "") {
        message = data.error;
      }
      const requestError = new Error(message);
      if (response.status === 401) requestError.unauthorized = true;
      throw requestError;
    }
    return data;
  }

  function renderSecretCard(groupName, variable) {
    const name = String(variable.name);
    const status =
      typeof variable.status === "string" ? variable.status : "unknown";
    const card = make("article", "secret-card");

    const header = make("div", "secret-header");
    header.append(make("h4", "", name));
    const badges = make("div", "badges");
    const statusClass =
      status === "set" || status === "default" || status === "missing"
        ? "badge status-" + status
        : "badge";
    badges.append(make("span", statusClass, status));
    if (variable.required) badges.append(make("span", "badge", "required"));
    if (variable.secret) badges.append(make("span", "badge", "secret"));
    if (variable.generate) badges.append(make("span", "badge", "generate"));
    if (typeof variable.type === "string" && variable.type !== "string") {
      badges.append(make("span", "badge", variable.type));
    }
    if (variable.length !== undefined) {
      badges.append(make("span", "badge", "length " + String(variable.length)));
    }
    header.append(badges);
    card.append(header);

    if (typeof variable.description === "string" && variable.description !== "") {
      card.append(make("p", "description", variable.description));
    }

    const current = make("p", "current-value muted");
    let hasCurrent = false;
    if (!variable.secret && variable.value !== undefined && status !== "missing") {
      current.append(document.createTextNode("Current: "));
      current.append(make("code", "", String(variable.value)));
      hasCurrent = true;
    } else if (variable.secret && status === "set") {
      current.textContent = "Stored value is hidden.";
      hasCurrent = true;
    } else if (status === "default") {
      current.textContent = "Using the declared default.";
      hasCurrent = true;
    } else if (status === "missing") {
      current.textContent = "No value set.";
      hasCurrent = true;
    }
    if (hasCurrent) card.append(current);

    const form = make("form", "secret-form");
    form.method = "post";
    form.setAttribute("aria-label", "Set value for " + groupName + "/" + name);
    const field = make("div", "field");
    const fieldId = "secret-input-" + String(++inputCounter);
    const label = make("label", "", variable.secret ? "New secret value" : "Value");
    label.htmlFor = fieldId;
    const input = document.createElement("input");
    input.id = fieldId;
    input.name = "value";
    input.type = variable.secret ? "password" : "text";
    input.autocomplete = "off";
    input.autocapitalize = "none";
    input.autocorrect = "off";
    input.spellcheck = false;
    input.required = true;
    field.append(label, input);
    form.append(field);

    const actions = make("div", "actions");
    const saveButton = make("button", "primary", "Save");
    saveButton.type = "submit";
    actions.append(saveButton);
    if (variable.generate) {
      const generateButton = make("button", "", "Generate");
      generateButton.type = "button";
      generateButton.addEventListener("click", function () {
        void generateSecret(groupName, name, status === "set");
      });
      actions.append(generateButton);
    }
    if (status === "set") {
      const clearButton = make("button", "danger", "Clear value");
      clearButton.type = "button";
      clearButton.addEventListener("click", function () {
        void clearSecret(groupName, name);
      });
      actions.append(clearButton);
    }
    form.append(actions);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      void saveSecret(groupName, name, input);
    });
    card.append(form);
    return card;
  }

  function renderSecrets(view) {
    if (
      !view ||
      !Array.isArray(view.groups) ||
      !Array.isArray(view.missing) ||
      !Array.isArray(view.undeclared)
    ) {
      throw new Error("Unexpected secrets response from controller.");
    }

    clear(secretsSummary);
    let variableCount = 0;
    view.groups.forEach(function (group) {
      if (group && Array.isArray(group.variables)) variableCount += group.variables.length;
    });
    secretsSummary.append(
      make(
        "span",
        "badge",
        String(view.groups.length) + " group" + (view.groups.length === 1 ? "" : "s"),
      ),
    );
    secretsSummary.append(
      make(
        "span",
        "badge",
        String(variableCount) + " variable" + (variableCount === 1 ? "" : "s"),
      ),
    );
    if (view.missing.length > 0) {
      secretsSummary.append(
        make(
          "span",
          "badge status-missing",
          String(view.missing.length) + " missing required",
        ),
      );
    }
    if (view.undeclared.length > 0) {
      secretsSummary.append(
        make("span", "badge", String(view.undeclared.length) + " undeclared stored"),
      );
    }

    clear(secretsGroups);
    if (view.groups.length === 0) {
      secretsGroups.append(
        make(
          "p",
          "muted",
          "No secret declarations yet. Deploy a package that declares secrets first.",
        ),
      );
    }
    view.groups.forEach(function (group) {
      if (!group || typeof group.name !== "string" || !Array.isArray(group.variables)) return;
      const section = make("section", "secret-group");
      section.append(make("h3", "", group.name));
      const list = make("div", "secret-list");
      if (group.variables.length === 0) {
        list.append(make("p", "muted", "No variables in this group."));
      } else {
        group.variables.forEach(function (variable) {
          list.append(renderSecretCard(group.name, variable));
        });
      }
      section.append(list);
      secretsGroups.append(section);
    });

    clear(undeclaredList);
    undeclaredSection.hidden = view.undeclared.length === 0;
    view.undeclared.forEach(function (key) {
      const item = document.createElement("li");
      item.append(make("code", "", String(key)));
      undeclaredList.append(item);
    });
  }

  function renderServices(data) {
    if (!data || !Array.isArray(data.services)) {
      throw new Error("Unexpected services response from controller.");
    }
    clear(servicesBody);
    data.services.forEach(function (service) {
      const row = document.createElement("tr");
      const nameCell = make("th", "", String(service.name));
      nameCell.scope = "row";
      row.append(nameCell);
      row.append(make("td", "", String(service.image)));
      row.append(make("td", "", String(service.replicas)));
      row.append(make("td", "", service.toDelete ? "yes" : "no"));
      servicesBody.append(row);
    });
    servicesCaption.textContent = "Swarm services (" + String(data.services.length) + ")";
    servicesEmpty.hidden = data.services.length !== 0;
    servicesTableWrapper.hidden = data.services.length === 0;
  }

  async function refreshAll(statusMessage) {
    if (refreshInFlight) return;
    refreshInFlight = true;
    refreshButton.disabled = true;
    try {
      const results = await Promise.allSettled([api("/api/secrets"), api("/api/services")]);
      const secretsResult = results[0];
      const servicesResult = results[1];
      let secretsOk = false;
      let servicesOk = false;
      let failure = null;

      if (secretsResult.status === "fulfilled") {
        renderSecrets(secretsResult.value);
        secretsOk = true;
      } else if (isUnauthorized(secretsResult.reason)) {
        handleUnauthorized(errorMessage(secretsResult.reason));
        return;
      } else {
        failure = secretsResult.reason;
      }

      if (servicesResult.status === "fulfilled") {
        renderServices(servicesResult.value);
        servicesOk = true;
      } else if (isUnauthorized(servicesResult.reason)) {
        handleUnauthorized(errorMessage(servicesResult.reason));
        return;
      } else if (!failure) {
        failure = servicesResult.reason;
      }

      if (secretsOk || servicesOk) setSectionsVisible(true);
      if (failure) {
        showError(errorMessage(failure));
        return;
      }
      if (statusMessage !== undefined) showStatus(statusMessage);
      else clearStatus();
    } catch (error) {
      reportError(error);
    } finally {
      refreshInFlight = false;
      refreshButton.disabled = token === "" || secretsSection.hidden;
    }
  }

  async function runAction(task) {
    if (actionInFlight) {
      showStatus("Another action is still running. Please wait.");
      return;
    }
    actionInFlight = true;
    clearError();
    clearStatus();
    document.body.setAttribute("aria-busy", "true");
    try {
      await task();
    } catch (error) {
      reportError(error);
    } finally {
      actionInFlight = false;
      document.body.removeAttribute("aria-busy");
    }
  }

  async function saveSecret(groupName, name, input) {
    const value = input.value;
    if (value === "") {
      showError("Enter a value for " + groupName + "/" + name + ".");
      input.focus();
      return;
    }
    await runAction(async function () {
      await api(
        "/api/secrets/" + encodeURIComponent(groupName) + "/" + encodeURIComponent(name),
        { method: "PUT", body: JSON.stringify({ value: value }) },
      );
      await refreshAll("Saved " + groupName + "/" + name + ".");
    });
  }

  function confirmAction(title, message, acceptLabel) {
    confirmTitle.textContent = title;
    confirmMessage.textContent = message;
    confirmAccept.textContent = acceptLabel;
    confirmDialog.returnValue = "";
    return new Promise(function (resolve) {
      confirmDialog.addEventListener(
        "close",
        function () {
          resolve(confirmDialog.returnValue === "confirm");
        },
        { once: true },
      );
      confirmDialog.showModal();
    });
  }

  async function generateSecret(groupName, name, overwrite) {
    if (overwrite) {
      const confirmed = await confirmAction(
        "Generate new value",
        "Replace the stored value for " +
          groupName +
          "/" +
          name +
          " with a freshly generated one?",
        "Generate",
      );
      if (!confirmed) return;
    }
    await runAction(async function () {
      await api(
        "/api/secrets/" +
          encodeURIComponent(groupName) +
          "/" +
          encodeURIComponent(name) +
          "/generate",
        { method: "POST" },
      );
      await refreshAll("Generated a new value for " + groupName + "/" + name + ".");
    });
  }

  async function clearSecret(groupName, name) {
    const confirmed = await confirmAction(
      "Clear stored value",
      "Clear the stored value for " +
        groupName +
        "/" +
        name +
        "? The declaration stays and any default will be used.",
      "Clear value",
    );
    if (!confirmed) return;
    await runAction(async function () {
      await api("/api/secrets/" + encodeURIComponent(groupName) + "/" + encodeURIComponent(name), {
        method: "DELETE",
      });
      await refreshAll("Cleared " + groupName + "/" + name + ".");
    });
  }

  async function downloadBackup() {
    await runAction(async function () {
      const backup = await api("/api/secrets/backup");
      const json = JSON.stringify(backup, null, 2) + "\\n";
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      link.href = url;
      link.download = "deployer-secrets-backup-" + stamp + ".json";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(function () {
        URL.revokeObjectURL(url);
      }, 1000);
      showStatus(
        "Backup downloaded. Treat it as sensitive: it contains plaintext secret values.",
      );
    });
  }

  async function restoreBackupFile(file) {
    let backup;
    try {
      const text = await file.text();
      backup = JSON.parse(text);
    } catch (error) {
      showError("Could not read the selected backup as JSON.");
      return;
    }

    let groupCount = 0;
    let variableCount = 0;
    if (
      backup &&
      typeof backup === "object" &&
      !Array.isArray(backup) &&
      backup.groups &&
      typeof backup.groups === "object" &&
      !Array.isArray(backup.groups)
    ) {
      const groupNames = Object.keys(backup.groups);
      groupCount = groupNames.length;
      groupNames.forEach(function (groupName) {
        const variables = backup.groups[groupName];
        if (variables && typeof variables === "object" && !Array.isArray(variables)) {
          variableCount += Object.keys(variables).length;
        }
      });
    }

    const confirmed = await confirmAction(
      "Restore secrets backup",
      "Backup version " +
        String(backup && backup.version) +
        " with " +
        String(groupCount) +
        " group(s) and " +
        String(variableCount) +
        " value(s). Restoring overwrites matching stored values, preserves values not in the backup, and stores undeclared values without injecting them. Continue?",
      "Restore backup",
    );
    if (!confirmed) return;

    await runAction(async function () {
      const result = await api("/api/secrets/restore", {
        method: "POST",
        body: JSON.stringify(backup),
      });
      let message = "Backup restored.";
      if (
        result &&
        result.restored &&
        typeof result.restored.variables === "number" &&
        typeof result.restored.groups === "number"
      ) {
        message =
          "Restored " +
          String(result.restored.variables) +
          " value(s) across " +
          String(result.restored.groups) +
          " group(s).";
      }
      await refreshAll(message);
    });
  }

  function forgetToken() {
    token = "";
    tokenInput.value = "";
    try {
      sessionStorage.removeItem(TOKEN_KEY);
    } catch (error) {
      // sessionStorage can be unavailable in some privacy modes.
    }
    setSectionsVisible(false);
    clearRenderedData();
    clearError();
    showStatus("Token forgotten from this tab.");
    tokenInput.focus();
  }

  async function unlock() {
    if (refreshInFlight || actionInFlight) {
      showStatus("Please wait for the current request to finish.");
      return;
    }
    const nextToken = tokenInput.value;
    if (nextToken === "") {
      showError("Enter the controller bearer token.");
      tokenInput.focus();
      return;
    }
    token = nextToken;
    try {
      sessionStorage.setItem(TOKEN_KEY, token);
    } catch (error) {
      // The token still works for this page load when storage is unavailable.
    }
    clearRenderedData();
    setSectionsVisible(false);
    await refreshAll("Unlocked.");
  }

  tokenForm.addEventListener("submit", function (event) {
    event.preventDefault();
    void unlock();
  });
  clearTokenButton.addEventListener("click", forgetToken);
  refreshButton.addEventListener("click", function () {
    void refreshAll("Refreshed.");
  });
  downloadBackupButton.addEventListener("click", function () {
    void downloadBackup();
  });
  restoreButton.addEventListener("click", function () {
    backupFileInput.click();
  });
  backupFileInput.addEventListener("change", function () {
    const file = backupFileInput.files && backupFileInput.files[0];
    if (!file) return;
    void restoreBackupFile(file).finally(function () {
      backupFileInput.value = "";
    });
  });

  let savedToken = "";
  try {
    savedToken = sessionStorage.getItem(TOKEN_KEY) || "";
  } catch (error) {
    savedToken = "";
  }
  if (savedToken !== "") {
    token = savedToken;
    tokenInput.value = savedToken;
    void refreshAll();
  }
})();
</script>
</body>
</html>
`;
