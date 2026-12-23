// Test-only transport injected by Playwright. Never imported by the application.
// These hosts are fixtures, not real infrastructure or credentials.
(() => {
  // Scenarios read a pane's transcript out of `.xterm-rows`, which exists only
  // under xterm's DOM renderer — the GPU renderer draws to a canvas instead.
  // Reporting no WebGL2 puts every pane on the DOM renderer, which is the same
  // path a machine without WebGL2 takes. `terminal-gpu-renderer.mjs` sets
  // `window.__clavynAllowWebgl` first to exercise the GPU renderer instead.
  if (!window.__clavynAllowWebgl) {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
      return kind === "webgl2" ? null : getContext.call(this, kind, ...rest);
    };
  }
  const hosts = [
    { id: "atlas", label: "Atlas Production", hostname: "atlas.example.test", port: 22, username: "deploy", auth: "agent", tags: ["fixture"] },
    { id: "orion", label: "Orion Staging", hostname: "orion.example.test", port: 22, username: "deploy", auth: "agent", tags: ["fixture"] },
  ];
  let sequence = 0;
  const callbacks = new Map();
  const listeners = new Map();
  // Output sinks handed to the session-creating commands, keyed by session id.
  // Kept past disconnect so a test can drive a closed session and assert that
  // its bytes are rejected.
  const sinks = new Map();
  let vaultInitialized = true;
  let vaultUnlocked = true;
  const state = {
    calls: [], connects: [], closes: [], writes: [], live: {}, pending: [],
    holdNext: false, failNext: false, servedHosts: null,
    // The release `check_for_updates` reports. A scenario sets it before the
    // page boots so the startup check raises the update prompt.
    update: null,
    hostById(id) { return id ? (state.servedHosts ?? hosts).find(host => host.id === id) ?? null : null; },
    // Frames waiting on the asynchronous delivery route, and the switch that
    // puts them there.
    holdOutput: false, heldFrames: [],
    emit(event, payload) {
      for (const [id, entry] of listeners) if (entry.event === event)
        callbacks.get(entry.handler)?.({ event, id, payload });
    },
    output(id, text) {
      state.frame(id, new TextEncoder().encode(text).buffer);
    },
    frame(id, payload) {
      const sink = sinks.get(id);
      const deliver = sink && callbacks.get(sink.id);
      if (!deliver) return;
      // Matches the backend payload: raw bytes, carrying the ordering index the
      // channel uses to reassemble them.
      const frame = { message: payload, index: sink.index++ };
      // Tauri fetches a frame of 1024 bytes or more instead of evaluating it
      // inline, so it can still be in flight while a later, smaller frame is
      // already being evaluated. `releaseOutput` is that fetch completing.
      if (state.holdOutput && payload.byteLength >= 1024) state.heldFrames.push(() => deliver(frame));
      else deliver(frame);
    },
    releaseOutput() { state.heldFrames.splice(0).forEach(deliver => deliver()); },
    release() { state.pending.splice(0).forEach(resolve => resolve()); },
    disconnect(id) {
      delete state.live[id];
      // A batch is never empty, so the zero-length frame is the end of the
      // stream. It goes out on the sink, ahead of the event, the way the
      // backend sends it.
      state.frame(id, new ArrayBuffer(0));
      state.emit("session-closed", { session_id: id, reason: "Fixture disconnect" });
    },
  };
  window.__terminalTest = state;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_event, id) => listeners.delete(id) };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback(callback) { const id = ++sequence; callbacks.set(id, callback); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args = {}) {
      state.calls.push({ command, args });
      if (command === "plugin:event|listen") {
        const id = ++sequence; listeners.set(id, args); return id;
      }
      if (command === "plugin:event|unlisten") { listeners.delete(args.eventId); return; }
      if (command === "startup_failure") return null;
      // The dialog plugin registers no `confirm` command and no permission
      // allows it, so the ACL refuses it before anything runs.
      if (command === "plugin:dialog|confirm") {
        throw new Error("dialog.confirm not allowed. Permissions associated with this command: dialog:allow-confirm, dialog:default");
      }
      // The native message dialog, which the capability grants, answered by the
      // browser's own so a scenario accepts or dismisses it through
      // Playwright's dialog events.
      if (command === "plugin:dialog|message") {
        if (args.buttons === "OkCancel") return nativeConfirm(args.message) ? "Ok" : "Cancel";
        nativeAlert(args.message);
        return "Ok";
      }
      if (["delete_host", "delete_key"].includes(command)) return;
      // Keep the exact objects served, including any edits a scenario makes to
      // them, so connects can resolve a host by id the way the backend does.
      if (command === "list_hosts") return (state.servedHosts = structuredClone(hosts));
      if (["list_groups", "list_identities", "list_keys", "list_workspaces", "list_known_hosts", "list_removed_known_hosts", "list_host_key_changes"].includes(command)) return [];
      if (["vault_is_initialized"].includes(command)) return vaultInitialized;
      if (["is_vault_unlocked"].includes(command)) return vaultUnlocked;
      if (["biometric_available", "biometric_passphrase_stored"].includes(command)) return false;
      if (command === "get_app_info") return { name: "Clavyn", version: "0.1.1-ui-test", platform: "linux", arch: "x86_64" };
      if (command === "check_for_updates") return state.update ?? { available: false, version: "0.1.1-ui-test", current_version: "0.1.1-ui-test", date: null, body: null };
      if (command === "connect_ssh" || command === "create_local_terminal") {
        const id = args.sessionId;
        const host = args.host ?? state.hostById(args.hostId);
        // The backend and the unit-test mock both fail an SSH connect whose host
        // id resolves to nothing. Without this a pane that sent the wrong id
        // would connect as the mocked local transport, and a test that only
        // waits for data-connected would still pass.
        if (command === "connect_ssh" && !host) throw new Error("Host not found");
        // Register before any await so held connections can still be driven.
        if (args.onOutput) sinks.set(id, { id: args.onOutput.id, index: 0 });
        state.connects.push({ id, host: host?.id ?? "local" });
        if (state.holdNext) {
          state.holdNext = false;
          await new Promise(resolve => state.pending.push(resolve));
        }
        if (state.failNext) { state.failNext = false; throw new Error("Fixture: connection refused"); }
        state.live[id] = { host: host?.id ?? "local", input: "" };
        state.output(id, `\x1b[36mUI TEST FIXTURE — mocked ${host ? "SSH" : "local"} transport\x1b[0m\r\n${host?.username ?? "demo"}@${host?.hostname ?? "local"}\r\n$ `);
        return;
      }
      if (command === "close_session") {
        state.closes.push(args.sessionId);
        delete state.live[args.sessionId];
        return;
      }
      if (command === "session_resize") return;
      if (command === "session_output_ack") return;
      if (command === "session_write") {
        const text = new TextDecoder().decode(new Uint8Array(args.data));
        state.writes.push({ id: args.sessionId, text });
        const session = state.live[args.sessionId];
        if (!session) throw new Error("Write to a closed fixture session");
        for (const char of text) {
          if (char === "\r") {
            state.output(args.sessionId, `\r\n${session.input.startsWith("echo ") ? session.input.slice(5) : `/srv/${session.host}`}\r\n$ `);
            session.input = "";
          } else {
            session.input += char;
            state.output(args.sessionId, char);
          }
        }
        return;
      }
      if (["sftp_connect", "sftp_close"].includes(command)) return;
      if (command === "secure_lock_vault") { vaultUnlocked = false; return; }
      if (command === "secure_reset_vault") { vaultInitialized = false; vaultUnlocked = false; return; }
      if (command === "sftp_canonicalize") return "/srv/atlas";
      if (command === "sftp_list_dir") return [
        { name: "deployments", long_name: "deployments", is_dir: true, is_file: false, is_symlink: false, size: 4096, modified: 1788600000, permissions: 493 },
        { name: "logs", long_name: "logs", is_dir: true, is_file: false, is_symlink: false, size: 4096, modified: 1788600000, permissions: 493 },
        { name: "README.md", long_name: "README.md", is_dir: false, is_file: true, is_symlink: false, size: 2048, modified: 1788600000, permissions: 420 },
      ];
      throw new Error(`Unhandled test IPC: ${command}`);
    },
  };
  // What tauri-plugin-dialog's init script installs in every desktop webview:
  // `confirm` becomes async, so its result is a Promise and always truthy, and
  // `alert` returns before anything is shown. The browser's own dialogs are
  // kept for the `message` handler above, which would otherwise call itself.
  const nativeAlert = window.alert.bind(window);
  const nativeConfirm = window.confirm.bind(window);
  window.alert = function (message) {
    window.__TAURI_INTERNALS__.invoke("plugin:dialog|message", { message: String(message) });
  };
  window.confirm = async function (message) {
    return await window.__TAURI_INTERNALS__.invoke("plugin:dialog|confirm", { message: String(message) });
  };
})();
