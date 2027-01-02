<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from "vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { useTabsStore, isPane, type Pane, type DropPosition } from "../stores/tabs";
import { setDragImageChip } from "../lib/dragChip";
import { useHostsStore } from "../stores/hosts";
import { useIdentitiesStore } from "../stores/identities";
import { useVaultStore } from "../stores/vault";
import { useUiStore } from "../stores/ui";
import { useSettingsStore } from "../stores/settings";
import ActionMenu, { type MenuAction } from "./ui/ActionMenu.vue";
import SshPasswordPrompt from "./SshPasswordPrompt.vue";
import { useFocusIntent } from "../composables/useFocusIntent";
import { acquireWebglRenderer, releaseWebglRenderer } from "../lib/terminalRenderer";
import { sanitizePaste } from "../lib/terminalPaste";
import { createSerialSender } from "../lib/serialSender";
import { configuredSshEndpoint, effectiveSshIdentity, formatSshEndpoint, passwordAuth, sshConfigurationKey, sshIdentityReady } from "../lib/sshIdentity";
import { useMaskedAddress } from "../composables/useMaskedAddress";
import * as api from "../api";
import { SplitSquareHorizontal, SplitSquareVertical, X, GripVertical, Maximize2, Minimize2,
  RotateCw, Search, ChevronUp, ChevronDown, CaseSensitive, Regex, WholeWord, Loader2, ArrowUpRight } from "lucide-vue-next";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { isTerminalShortcut, terminalShortcutLabel } from "../lib/shortcuts";

const props = withDefaults(defineProps<{ pane: Pane; tabId: string; visible?: boolean }>(), { visible: true });
const emit = defineEmits<{ "split-h": []; "split-v": []; close: [] }>();
const tabs = useTabsStore();
const hosts = useHostsStore();
const identities = useIdentitiesStore();
const vault = useVaultStore();
const ui = useUiStore();
const settings = useSettingsStore();
const { maskAddress, maskHostsIn } = useMaskedAddress();
const { capture: captureFocusIntent, blocked: terminalFocusBlocked } = useFocusIntent();
const containerRef = ref<HTMLElement | null>(null);
const paneRef = ref<HTMLElement | null>(null);
const passwordPrompt = ref<InstanceType<typeof SshPasswordPrompt> | null>(null);
const connecting = ref(false);
const error = ref("");
const showSearch = ref(false);
const searchQuery = ref("");
const searchCaseSensitive = ref(false);
const searchRegex = ref(false);
const searchWholeWord = ref(false);
const searchInputRef = ref<HTMLInputElement | null>(null);
const searchResultIndex = ref(-1);
const searchResultCount = ref(0);
const connectedEndpoint = ref<string | null>(props.pane.terminalType === "local" ? "Local shell" : null);
let term: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let searchAddon: SearchAddon | null = null;
let searchAddonPending: Promise<SearchAddon | null> | null = null;
let observer: ResizeObserver | null = null;
const listeners: UnlistenFn[] = [];
let listenerSetup: Promise<boolean> | null = null;
let currentSessionId: string | null = null;
let disposed = false;
let sessionEnded = false;
// The close notification and the session's output travel on different
// transports, so "the session ended" and "its output has all arrived" are two
// facts and the second can land last. Writes stop on the first; the transcript
// is only finished by the second.
let streamEnded = false;
let closeReason: string | null = null;
// A frame of 1024 bytes or more is fetched rather than evaluated inline, and a
// fetch that rejects is dropped. Ordering parks every later frame behind the
// dropped one, so the zero-length frame that ends the stream can be lost with
// it, and a pane that waited only for that frame would stop with no reason
// written to it. A close not followed by the end of the stream within this
// grace period finishes the transcript anyway. The window is far longer than a
// healthy fetch, so only a dropped frame reaches it.
const STREAM_END_GRACE_MS = 5000;
let streamEndTimer: ReturnType<typeof setTimeout> | null = null;
let outputTruncated = false;
// Buffer remote output, never user input, until this attempt can answer queries.
// Each chunk keeps its share of the session's output window until it has been
// written, so the buffer is bounded by that window too.
let pendingOutput: HeldOutput[] | null = null;
// Output still arriving after the close notification, held so the trailing
// bytes are written before the closed banner rather than after it.
let tailOutput: Uint8Array[] | null = null;
const listenersReady = ref(false);
const listenerSetupPending = ref(false);
const isActive = computed(() => props.visible && tabs.activeTabId === props.tabId && tabs.activePaneId === props.pane.id);
const isFullscreen = computed(() => ui.fullscreenPaneId === props.pane.id);
// Keep obscured terminal owners alive, but out of keyboard/pointer navigation.
const inputObscured = computed(() => !props.visible || (!!ui.fullscreenPaneId && !isFullscreen.value));
const isDragging = computed(() => tabs.draggedPaneId === props.pane.id);
const isDragOver = computed(() => tabs.dragOverPaneId === props.pane.id);
const busy = computed(() => connecting.value || listenerSetupPending.value);
const status = computed(() => busy.value ? "Connecting" : props.pane.connected ? "Connected" : "Disconnected");
const otherTabs = computed(() => tabs.tabs.filter(t => t.id !== props.tabId));
const searchSummary = computed(() => {
  if (!searchQuery.value) return "";
  if (searchResultCount.value === 0) return "No results";
  const index = searchResultIndex.value < 0 ? 0 : searchResultIndex.value;
  return `${index + 1} of ${searchResultCount.value}`;
});

const configuredEndpoint = computed(() => {
  if (props.pane.terminalType === "local") return "Local shell";
  const host = hosts.hosts.find(item => item.id === props.pane.hostId);
  if (!host) return props.pane.title;
  if (!sshIdentityReady(host, identities.loaded)) return `Resolving SSH identity · ${host.hostname}:${host.port}`;
  return configuredSshEndpoint(host, identities.identities);
});
const hostAddress = computed(() => connectedEndpoint.value ?? configuredEndpoint.value);
const displayAddress = computed(() => maskAddress(hostAddress.value));

function focusInput() {
  if (disposed || !isActive.value || inputObscured.value || terminalFocusBlocked()) return;
  if (passwordPrompt.value?.pending) passwordPrompt.value.focus();
  else if (showSearch.value) searchInputRef.value?.focus();
  else term?.focus();
}
// Geometry updates are never permission to change the user's input destination.
function fit() {
  if (disposed || !props.visible || !term || !fitAddon) return;
  try {
    if (containerRef.value?.clientWidth && containerRef.value.clientHeight) {
      fitAddon.fit();
      if (currentSessionId && props.pane.connected) sendSize(currentSessionId, { cols: term.cols, rows: term.rows });
    }
  } catch { /* ResizeObserver can run during teardown. */ }
}
function sessionLive(sessionId: string | null): sessionId is string {
  return !disposed && !props.pane.closing && !sessionEnded && !!sessionId && currentSessionId === sessionId
    && props.pane.connected && !connecting.value;
}
// Every resize reaches the remote as a window-change and the shell redraws, so
// only a size the session is not known to have is sent. The known size is the
// one the session was created with, then each size the backend accepted. The
// backend takes a size without waiting on the peer, and an SSH session's
// resizer task delivers the newest one when the connection allows, so an
// accepted size is the backend's to deliver. Resizes go out one at a time,
// because two in flight could be handled in either order and leave the remote
// at the older size, and while one is in flight only the newest size is kept.
// A failed resize forgets the known size and is retried a few times with
// backoff, since nothing else refits a pane whose geometry has stopped
// changing.
type TerminalSize = { cols: number; rows: number };
const RESIZE_RETRY_MS = 250;
const RESIZE_RETRY_LIMIT = 3;
let knownSize: ({ sessionId: string } & TerminalSize) | null = null;
let resizeRetries = 0;
let resizeRetryTimer: ReturnType<typeof setTimeout> | null = null;
function sessionHasSize(sessionId: string, size: TerminalSize) {
  return knownSize?.sessionId === sessionId && knownSize.cols === size.cols && knownSize.rows === size.rows;
}
function sessionCreatedAt(sessionId: string, size: TerminalSize) {
  knownSize = { sessionId, ...size };
  resizeRetries = 0;
}
function retryResize() {
  if (resizeRetryTimer !== null || resizeRetries >= RESIZE_RETRY_LIMIT) return;
  resizeRetries += 1;
  resizeRetryTimer = setTimeout(() => {
    resizeRetryTimer = null;
    fit();
  }, RESIZE_RETRY_MS * 2 ** (resizeRetries - 1));
}
const resizes = createSerialSender<TerminalSize>({
  send: (sessionId, size) => api.sessionResize(sessionId, size.cols, size.rows).then(() => {
    if (currentSessionId === sessionId) knownSize = { sessionId, ...size };
  }, cause => {
    if (knownSize?.sessionId === sessionId) knownSize = null;
    throw cause;
  }),
  merge: (_held, size) => size,
  settled: (sessionId, held, failure) => {
    if (!sessionLive(sessionId)) return null;
    if (!failure) resizeRetries = 0;
    // After a failure the known size is gone, so a held size is always sent.
    if (held) return sessionHasSize(sessionId, held) ? null : held;
    if (failure) retryResize();
    return null;
  },
});
function sendSize(sessionId: string, size: TerminalSize) {
  if (!resizes.busy(sessionId) && sessionHasSize(sessionId, size)) return;
  resizes.push(sessionId, size);
}
// One write per pane is in flight at a time; input arriving meanwhile is held
// and sent as a single write once it settles.
const writes = createSerialSender<number[]>({
  send: (sessionId, bytes) => api.sessionWrite(sessionId, bytes),
  merge: (held, bytes) => {
    for (const byte of bytes) held.push(byte);
    return held;
  },
  settled: (sessionId, held, failure) => {
    if (!failure) return held && sessionLive(sessionId) ? held : null;
    // An old write may settle after EOF or after xterm has a new session.
    // Preserve that owner's transcript/status; only report a live owner's error.
    if (sessionLive(sessionId)) writeError(`Write failed: ${String(failure.cause)}`);
    // Input held behind the failed write was typed before the failure could
    // be seen. Sending it would hand the remote the rest of a line with a gap
    // in it, which can turn a command into a different one.
    return null;
  },
});
function sendInput(bytes: number[]) {
  const sessionId = currentSessionId;
  if (sessionLive(sessionId)) writes.push(sessionId, bytes);
}
// OSC 8 hyperlinks come from the remote, and the text a link is drawn on need
// not resemble where it points, so hovering one shows its real target and
// Cmd/Ctrl-click copies it. Nothing opens it: without a handler xterm confirms
// and then calls window.open(), which opens an in-app window the shell does
// not manage, and the shell-open permission only covers the project's own
// URLs. The target is shown and copied in the URL parser's serialization,
// which punycodes the host and percent-encodes invisible or direction-changing
// characters, so it reads as what it resolves to.
const linkTarget = ref<string | null>(null);
const linkNotice = ref<string | null>(null);
const LINK_NOTICE_MS = 1500;
let linkNoticeTimer: ReturnType<typeof setTimeout> | null = null;
function linkHref(uri: string): string | null {
  try {
    return new URL(uri).href;
  } catch {
    return null;
  }
}
function showLinkNotice(message: string) {
  if (linkNoticeTimer !== null) clearTimeout(linkNoticeTimer);
  linkNotice.value = message;
  linkNoticeTimer = setTimeout(() => {
    linkNoticeTimer = null;
    linkNotice.value = null;
  }, LINK_NOTICE_MS);
}
async function copyLink(uri: string) {
  const href = linkHref(uri);
  if (!href) return;
  try {
    await navigator.clipboard.writeText(href);
    if (!disposed) showLinkNotice("Link copied");
  } catch {
    if (!disposed) showLinkNotice("Could not copy the link");
  }
}
function controlHasFocus() {
  const focused = document.activeElement;
  return focused instanceof Element && !!paneRef.value?.contains(focused) && !focused.closest(".xterm");
}
function queueFocus(preserveControls = false, stillCurrent: () => boolean = () => true) {
  const current = captureFocusIntent();
  void nextTick(() => {
    fit();
    if (current() && stillCurrent() && (!preserveControls || !controlHasFocus())) focusInput();
  });
}
watch(isActive, active => {
  if (!active && isFullscreen.value) ui.exitFullscreen();
}, { flush: "sync" });
watch([isActive, () => props.visible], () => queueFocus(true), { flush: "post" });
// A successful move can preserve activePaneId while the DOM move loses focus.
watch(() => tabs.paneFocusRequest, request => {
  if (request?.paneId === props.pane.id) queueFocus(false, () => request === tabs.paneFocusRequest);
}, { flush: "post" });
// Teleporting the pane to <body> on fullscreen changes its DOM location; refit
// the terminal immediately after the post-flush DOM update so xterm fills the
// new viewport-sized container without a blank frame.
watch(isFullscreen, () => { fit(); queueFocus(); }, { flush: "post" });
watch(() => ui.showVaultUnlockModal, (open, wasOpen) => {
  // Closing the shared prompt returns input to the active waiter, not whichever
  // network connection happens to complete last. Respect any newer overlay.
  if (!open && wasOpen) queueFocus(false, () => document.activeElement === document.body);
}, { flush: "post" });
function activatePane(focusTerminal = false) {
  tabs.setActivePane(props.pane.id);
  if (focusTerminal) focusInput();
}
function focusPane() { activatePane(true); }
function reconnect() {
  activatePane(true);
  void connectWhenReady();
}
interface HeldOutput {
  data: Uint8Array;
  release: () => void;
}
// Writes session output and settles once xterm has parsed it. The output's
// acknowledgement waits for that, so a session never has more than its window
// queued in xterm, whose write buffer throws past its own limit.
function writeOutput(data: Uint8Array): Promise<void> {
  return new Promise(resolve => {
    if (term) term.write(data, resolve);
    else resolve();
  });
}
// Hand buffered output back to the session's window without writing it, for
// output that will never reach the emulator; returns the bytes.
function releaseOutput(held: HeldOutput[] | null): Uint8Array[] {
  for (const chunk of held ?? []) chunk.release();
  return (held ?? []).map(chunk => chunk.data);
}
function writeError(message: string) {
  error.value = message;
  term?.write(`\r\n\x1b[31m${message}\x1b[0m\r\n`);
}
// Closes out the transcript once both halves of the ending are known: why the
// session ended, and that its output has stopped arriving. Whichever lands
// second does the writing, so the trailing bytes are never dropped and never
// appear after the banner.
function finishClose() {
  if (closeReason === null) return;
  if (!streamEnded) {
    armStreamEndFallback();
    return;
  }
  clearStreamEndFallback();
  const output = tailOutput;
  tailOutput = null;
  for (const chunk of output ?? []) term?.write(chunk);
  const reason = closeReason;
  closeReason = null;
  const truncated = outputTruncated;
  outputTruncated = false;
  writeError(
    truncated
      ? `Session closed: ${reason} (some output was lost in transit)`
      : `Session closed: ${reason}`,
  );
}
function armStreamEndFallback() {
  if (streamEndTimer !== null) return;
  streamEndTimer = setTimeout(() => {
    streamEndTimer = null;
    if (disposed || streamEnded || closeReason === null) return;
    // Treat the stream as over so nothing the channel may still deliver can
    // land after the banner, and say the transcript is short.
    streamEnded = true;
    outputTruncated = true;
    finishClose();
  }, STREAM_END_GRACE_MS);
}
function clearStreamEndFallback() {
  if (streamEndTimer === null) return;
  clearTimeout(streamEndTimer);
  streamEndTimer = null;
}
async function ensureListeners(): Promise<boolean> {
  if (disposed) return false;
  if (listenersReady.value) return true;
  if (listenerSetup) return listenerSetup;
  listenerSetupPending.value = true;
  listenerSetup = (async () => {
    const staged: UnlistenFn[] = [];
    try {
      const closeListener = await api.onSessionClosed(event => {
        if (!disposed && !props.pane.closing && !sessionEnded && event.session_id === currentSessionId) {
          sessionEnded = true;
          tabs.setPaneDisconnected(props.pane.id);
          // EOF does not invalidate diagnostics already received from this owner.
          // Disable writes before parsing them: queries must not reply to a dead
          // session. Take ownership of anything this attempt has buffered so a
          // connection still settling cannot discard it.
          tailOutput = releaseOutput(pendingOutput);
          pendingOutput = null;
          closeReason = event.reason;
          finishClose();
        }
      });
      staged.push(closeListener);
      if (disposed) { staged.forEach(unlisten => unlisten()); return false; }
      listeners.push(...staged);
      listenersReady.value = true;
      return true;
    } catch (cause) {
      staged.forEach(unlisten => unlisten());
      if (!disposed) writeError(`Could not initialize terminal: ${String(cause)}`);
      return false;
    } finally {
      listenerSetupPending.value = false;
      listenerSetup = null;
    }
  })();
  return listenerSetup;
}
async function connectWhenReady() {
  if (disposed || connecting.value) return;
  if (await ensureListeners()) await connectSession();
}
async function connectSession() {
  if (disposed || connecting.value || !term || !listenersReady.value) return;
  const mayAutofocusPassword = captureFocusIntent();
  connecting.value = true;
  error.value = "";
  tabs.setPaneDisconnected(props.pane.id);
  // The hostname this attempt connects to. Recorded now so that an error from
  // this attempt is masked even if the saved host is renamed before it fails.
  const attemptHostname = hosts.hosts.find(h => h.id === props.pane.hostId)?.hostname;
  const previous = currentSessionId;
  const sessionId = crypto.randomUUID();
  currentSessionId = sessionId;
  sessionEnded = false;
  streamEnded = false;
  closeReason = null;
  tailOutput = null;
  outputTruncated = false;
  clearStreamEndFallback();
  releaseOutput(pendingOutput);
  pendingOutput = [];
  // The sink belongs to this attempt, so a superseded attempt's output can
  // never reach the emulator even before its session is torn down. Bytes keep
  // being accepted until the sink itself reports the end of the stream: the
  // close notification does not travel with them and can arrive first.
  // Output the pane writes is acknowledged once xterm has parsed it, output
  // it buffers once that buffer is written, and output it drops at once.
  const outputSink = api.sessionOutput(sessionId, data => {
    if (disposed || props.pane.closing || streamEnded || currentSessionId !== sessionId) return;
    if (sessionEnded) tailOutput?.push(data);
    else if (pendingOutput) {
      const buffer = pendingOutput;
      return new Promise<void>(release => {
        buffer.push({ data, release });
      });
    } else if (props.pane.connected) return writeOutput(data);
  }, () => {
    if (disposed || props.pane.closing || streamEnded || currentSessionId !== sessionId) return;
    streamEnded = true;
    finishClose();
  });
  let endpointForAttempt = "Local shell";
  try {
    if (previous) await api.closeSession(previous).catch(() => {});
    if (disposed) return;
    const terminal = term;
    if (!terminal) return;
    if (previous) {
      // Old-session events are filtered before draining/resetting the emulator.
      await new Promise<void>(resolve => terminal.write("", resolve));
      if (disposed) return;
      searchAddon?.clearDecorations();
      linkTarget.value = null;
      terminal.reset();
    }
    fit();
    if (props.pane.terminalType === "local") {
      sessionCreatedAt(sessionId, { cols: terminal.cols, rows: terminal.rows });
      await api.createLocalTerminal(sessionId, terminal.cols, terminal.rows, outputSink);
    } else {
      // Direct hosts do not depend on the identity list. Linked hosts still fail
      // closed, and every async boundary re-reads configuration before dispatch.
      const resolveHost = async () => {
        while (!disposed && !props.pane.closing) {
          const host = hosts.hosts.find(h => h.id === props.pane.hostId);
          if (!host) throw new Error("Host not found. Check the saved host configuration.");
          if (sshIdentityReady(host, identities.loaded)) {
            const effective = effectiveSshIdentity(host, identities.identities);
            if (effective.missing) {
              throw new Error("Linked SSH identity not found. Repair the host configuration before reconnecting.");
            }
            return host;
          }
          await identities.ensureLoaded();
        }
      };
      const host = await resolveHost();
      if (!host || disposed || props.pane.closing) return;
      const auth = effectiveSshIdentity(host, identities.identities).auth;
      if (auth === "publickey" && !vault.unlocked) {
        if (!await ui.requestVaultUnlock()) throw new Error("Connection cancelled: vault remains locked.");
        if (disposed) return;
      }
      const openSsh = async () => {
        // Re-read after unlock: an edited direct host may now link an identity.
        const host = await resolveHost();
        if (!host || disposed || props.pane.closing) return;
        const effective = effectiveSshIdentity(host, identities.identities);
        const key = sshConfigurationKey(host, identities.identities);
        endpointForAttempt = configuredSshEndpoint(host, identities.identities);
        let password: string | null = null;
        try {
          if (passwordAuth(effective.auth)) {
            if (!passwordPrompt.value) throw new Error("Password prompt is not ready. Reconnect to retry.");
            password = await passwordPrompt.value.request(endpointForAttempt, mayAutofocusPassword);
            if (disposed || props.pane.closing) return;
            if (password === null) throw new Error("Connection cancelled.");
            const latest = hosts.hosts.find(h => h.id === props.pane.hostId);
            if (!latest || !sshIdentityReady(latest, identities.loaded) || sshConfigurationKey(latest, identities.identities) !== key)
              throw new Error("Connection settings changed. Reconnect to review the updated account.");
          }
          sessionCreatedAt(sessionId, { cols: terminal.cols, rows: terminal.rows });
          const request = api.connectSsh(sessionId, host.id, password, terminal.cols, terminal.rows, outputSink, effective.username);
          // The IPC request owns its serialized argument; retain no reusable credential.
          password = null;
          const connected = await request;
          // Rust returns metadata from the same immutable transport snapshot used
          // to authenticate; later identity edits cannot change this attempt.
          if (connected) endpointForAttempt = formatSshEndpoint(connected);
        } finally {
          password = null;
        }
      };
      try {
        await openSsh();
      } catch (cause) {
        const message = String(cause);
        if (!message.includes("vault passphrase required") && !message.includes("vault required")) throw cause;
        if (!await ui.requestVaultUnlock()) throw new Error("Connection cancelled: vault remains locked.");
        if (disposed) return;
        await openSsh();
      }
    }
    if (disposed || props.pane.closing) {
      await api.closeSession(sessionId).catch(() => {});
      return;
    }
    if (!sessionEnded) {
      connectedEndpoint.value = endpointForAttempt;
      tabs.setPaneConnected(props.pane.id, sessionId);
      // Enable writes before xterm parses queued queries (including synchronous
      // parser callbacks). Keep chunk order and the same session owner.
      connecting.value = false;
      const output = pendingOutput;
      pendingOutput = null;
      for (const chunk of output ?? []) terminal.write(chunk.data, chunk.release);
    }
    fit();
  } catch (cause) {
    // Backend errors can name the host; keep it masked like the header.
    if (!disposed) writeError(maskHostsIn(`Connection failed: ${String(cause)}`, [attemptHostname, hosts.hosts.find(h => h.id === props.pane.hostId)?.hostname]));
  } finally {
    releaseOutput(pendingOutput);
    pendingOutput = null;
    connecting.value = false;
  }
}

onMounted(async () => {
  if (!containerRef.value) return;
  term = new Terminal({ fontSize: 13,
    fontFamily: "'SFMono-Regular', 'SF Mono', 'Cascadia Code', 'Roboto Mono', ui-monospace, monospace",
    lineHeight: 1.2,
    theme: { background: getComputedStyle(document.documentElement).getPropertyValue("--terminal-background").trim() || "#161513",
      foreground: "#ebe7de", cursor: "#e2c88e", cursorAccent: "#161513", selectionBackground: "#4b473f",
      // Sixteen colours tuned to the warm surface: every one meant for text
      // clears 4.5:1 against the background (black is a fill, as in any
      // terminal), and none is a full-saturation primary.
      black: "#3a3733", red: "#e0786b", green: "#9cc58a", yellow: "#dcc07a",
      blue: "#86a9d4", magenta: "#c79ad4", cyan: "#7fc2bd", white: "#d9d4c8",
      brightBlack: "#857f74", brightRed: "#f0968c", brightGreen: "#b7d9a5", brightYellow: "#ecd59a",
      brightBlue: "#a7c2e4", brightMagenta: "#dab5e3", brightCyan: "#a2d7d2", brightWhite: "#f5f2eb" },
    cursorBlink: true, scrollback: 10000, allowProposedApi: true,
    // Builds xterm's accessibility layer: its own row elements and a live
    // region, read from the buffer rather than from whatever is drawing, so it
    // works the same on the GPU renderer as on the DOM one.
    screenReaderMode: settings.screenReaderMode,
    linkHandler: {
      hover: (_event, uri) => { linkTarget.value = linkHref(uri); },
      leave: () => { linkTarget.value = null; },
      activate: (event, uri) => {
        if (event.metaKey || event.ctrlKey) void copyLink(uri);
      },
    } });
  fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.attachCustomKeyEventHandler(event => {
    // xterm calls stopPropagation() for Escape by default, which prevents the
    // window-level Escape handler in App.vue from firing. Return false while
    // fullscreen so the event bubbles up and exits fullscreen without being
    // sent to the remote shell.
    if (event.key === "Escape" && isFullscreen.value) return false;
    // Only the terminal-safe modifier is taken; plain Ctrl+F, Ctrl+K and
    // Ctrl+arrows stay with the shell on Linux and Windows.
    const command = isTerminalShortcut(event);
    const key = event.key.toLowerCase();
    if (command && key === "f") {
      if (event.type === "keydown") { event.preventDefault(); openSearch(); }
      return false;
    }
    // Not sent to the shell, so it reaches the window and opens the palette.
    if (command && key === "k") return false;
    const directions = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" } as const;
    const direction = directions[event.key as keyof typeof directions];
    if (command && direction) {
      if (event.type === "keydown") { event.preventDefault(); tabs.navigatePane(direction); }
      return false;
    }
    return true;
  });
  // xterm's own paste listeners sit on its textarea and root element, both
  // inside the container, so a capture listener here sees the event first and
  // hands xterm the sanitized text to bracket and send.
  containerRef.value.addEventListener("paste", event => {
    if (!term) return;
    event.preventDefault();
    event.stopPropagation();
    const text = event.clipboardData?.getData("text/plain");
    if (text) term.paste(sanitizePaste(text));
  }, { capture: true });
  term.open(containerRef.value);
  term.onData(data => sendInput(Array.from(new TextEncoder().encode(data))));
  // Binary strings carry one byte per character. X10-encoded mouse reports
  // arrive this way because a coordinate byte above 127 has to reach the
  // remote as that byte, not as its UTF-8 encoding.
  term.onBinary(data => sendInput(Array.from(data, char => char.charCodeAt(0) & 0xff)));
  observer = new ResizeObserver(() => fit());
  observer.observe(containerRef.value);
  fit();
  if (props.visible) void acquireWebglRenderer(props.pane.id, term);
  // Wait for ancestor v-show updates; the mount hook can run while still hidden.
  // This ticket belongs to creation, not to later network completion.
  queueFocus();
  // Directly created panes auto-connect. Workspace restore can explicitly opt an
  // SSH pane out; Reconnect then initializes listeners and starts it on demand.
  if (props.pane.autoConnect !== false) await connectWhenReady();
});
// Claim the GPU renderer whenever this pane comes to the front, so the budget
// tracks the terminals in use. Panes that lose the claim keep working on
// xterm's DOM renderer.
watch([() => props.visible, isActive], ([visible, active], [wasVisible, wasActive]) => {
  if (term && ((visible && !wasVisible) || (active && !wasActive))) void acquireWebglRenderer(props.pane.id, term);
});
// Turning screen reader support on has to reach terminals that are already
// open, or it would only apply to panes created afterwards.
watch(() => settings.screenReaderMode, enabled => {
  if (term) term.options.screenReaderMode = enabled;
});
onBeforeUnmount(() => {
  disposed = true;
  releaseOutput(pendingOutput);
  pendingOutput = null;
  tailOutput = null;
  clearStreamEndFallback();
  if (resizeRetryTimer !== null) clearTimeout(resizeRetryTimer);
  resizeRetryTimer = null;
  if (linkNoticeTimer !== null) clearTimeout(linkNoticeTimer);
  linkNoticeTimer = null;
  passwordPrompt.value?.cancel();
  listeners.forEach(unlisten => unlisten());
  observer?.disconnect();
  // Hand back the slot while the terminal can still be reverted to its DOM renderer.
  releaseWebglRenderer(props.pane.id);
  term?.dispose();
  term = null;
  if (currentSessionId && (!props.pane.closing || props.pane.sessionId !== currentSessionId))
    void api.closeSession(currentSessionId).catch(() => {});
});
// Search is reachable only through Ctrl/Cmd+F or the toolbar button, so the
// addon is fetched on first use. The result is cached per pane; a failed fetch
// clears the cache so the next attempt retries.
function ensureSearchAddon(): Promise<SearchAddon | null> {
  if (searchAddon) return Promise.resolve(searchAddon);
  if (!searchAddonPending) {
    searchAddonPending = import("@xterm/addon-search")
      .then(({ SearchAddon }) => {
        const terminal = term;
        if (!terminal) return null;
        const addon = new SearchAddon();
        terminal.loadAddon(addon);
        addon.onDidChangeResults(event => {
          searchResultIndex.value = event.resultIndex;
          searchResultCount.value = event.resultCount;
        });
        searchAddon = addon;
        return addon;
      })
      .catch(() => {
        searchAddonPending = null;
        return null;
      });
  }
  return searchAddonPending;
}
function openSearch() {
  activatePane();
  showSearch.value = true;
  void ensureSearchAddon();
  const current = captureFocusIntent();
  nextTick(() => {
    if (!current()) return;
    focusInput();
    if (document.activeElement === searchInputRef.value) searchInputRef.value?.select();
  });
}
function closeSearch() {
  activatePane();
  showSearch.value = false;
  searchAddon?.clearDecorations();
  searchResultIndex.value = -1;
  searchResultCount.value = 0;
  focusInput();
}
function toggleFullscreen() {
  activatePane();
  ui.toggleFullscreen(props.pane.id);
}
async function doSearch(previous = false) {
  if (!searchQuery.value) {
    searchAddon?.clearDecorations();
    searchResultIndex.value = -1;
    searchResultCount.value = 0;
    return;
  }
  const addon = await ensureSearchAddon();
  if (!addon) return;
  const options = { caseSensitive: searchCaseSensitive.value, regex: searchRegex.value, wholeWord: searchWholeWord.value,
    decorations: { matchOverviewRuler: "#948f84", activeMatchColorOverviewRuler: "#e2c88e", matchBackground: "#4b473f", activeMatchBackground: "#e2c88e80" } };
  try {
    if (previous) addon.findPrevious(searchQuery.value, options);
    else addon.findNext(searchQuery.value, options);
  } catch { /* An incomplete regular expression should not break the terminal. */ }
}
function searchKey(event: KeyboardEvent) {
  if (event.key === "Escape") { event.preventDefault(); closeSearch(); }
  else if (event.key === "Enter" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "g")) {
    event.preventDefault(); doSearch(event.shiftKey);
  }
}
function startDrag(event: DragEvent) {
  tabs.startDrag(props.pane.id);
  setDragImageChip(event, props.pane.title);
  if (event.dataTransfer) { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", props.pane.id); }
}
function dropPosition(event: DragEvent): DropPosition {
  const bounds = paneRef.value!.getBoundingClientRect();
  const x = (event.clientX - bounds.left) / bounds.width;
  const y = (event.clientY - bounds.top) / bounds.height;
  if (x > 0.3 && x < 0.7 && y > 0.3 && y < 0.7) return "center";
  const edges: [DropPosition, number][] = [["left", x], ["right", 1 - x], ["top", y], ["bottom", 1 - y]];
  return edges.sort((a, b) => a[1] - b[1])[0][0];
}
// A dragged tab merges its tree into the hovered pane; a single-pane tab can
// also swap with it. The center label reflects which will happen.
const centerDropLabel = computed(() => {
  const tab = tabs.tabs.find(t => t.id === tabs.draggedTabId);
  return tab && !isPane(tab.tree) ? "Merge" : "Swap";
});
function dragOver(event: DragEvent) {
  if ((!tabs.draggedPaneId && !tabs.draggedTabId) || isDragging.value || !paneRef.value) return;
  // A tab cannot be dropped onto one of its own panes.
  if (tabs.draggedTabId && tabs.owningTab(props.pane.id)?.id === tabs.draggedTabId) return;
  event.preventDefault();
  tabs.setDragOver(props.pane.id, dropPosition(event));
}
function drop(event: DragEvent) {
  if ((!tabs.draggedPaneId && !tabs.draggedTabId) || !paneRef.value) return;
  event.preventDefault();
  // Reveal the resulting split instead of keeping the old pane fullscreened.
  ui.exitFullscreen();
  if (tabs.draggedTabId) tabs.dropTabOnPane(tabs.draggedTabId, props.pane.id, dropPosition(event));
  else tabs.dropPane(props.pane.id, dropPosition(event));
}
const actions = computed<MenuAction[]>(() => [
  { id: "split-h", label: "Split right…", icon: SplitSquareHorizontal },
  { id: "split-v", label: "Split below…", icon: SplitSquareVertical },
  { id: "search", label: "Find in terminal", icon: Search, shortcut: terminalShortcutLabel("F"), separator: true },
  { id: "fullscreen", label: isFullscreen.value ? "Restore pane" : "Maximize pane", icon: isFullscreen.value ? Minimize2 : Maximize2 },
  ...otherTabs.value.map((tab, index) => ({ id: `move:${tab.id}`, label: `Move to ${tab.title}`, icon: ArrowUpRight, separator: index === 0 })),
  ...(!props.pane.connected ? [{ id: "reconnect", label: "Reconnect", icon: RotateCw, disabled: busy.value, separator: true }] : []),
  { id: "close", label: "Close session", icon: X, danger: true, separator: true },
]);
function selectAction(id: string) {
  activatePane();
  if (id === "split-h") emit("split-h");
  else if (id === "split-v") emit("split-v");
  else if (id === "search") openSearch();
  else if (id === "fullscreen") toggleFullscreen();
  else if (id === "reconnect") { queueFocus(); void nextTick(() => connectWhenReady()); }
  else if (id === "close") emit("close");
  else if (id.startsWith("move:")) tabs.movePaneToTab(props.pane.id, id.slice(5));
}
</script>

<template>
  <Teleport to="body" :disabled="!isFullscreen">
  <div ref="paneRef" class="terminal-pane flex h-full w-full min-w-0 flex-col" :inert="inputObscured"
    :class="[isFullscreen ? 'fixed inset-0 z-[90]' : 'relative', isActive ? '' : 'pane-inactive', isDragging ? 'pane-dragging' : '', isDragOver ? 'pane-drop-target' : '']"
    :data-session-id="pane.sessionId" :data-connected="pane.connected" :data-host-id="pane.hostId" :data-active="isActive"
    @click="focusPane" @dragover="dragOver" @drop="drop"
    @dragleave="!paneRef?.contains($event.relatedTarget as Node) && tabs.clearDragOver()">
    <header class="pane-header" :class="{ 'pane-header-active': isActive }" data-testid="pane-header">
      <div class="flex min-w-0 flex-1 cursor-grab items-center gap-2 active:cursor-grabbing" draggable="true"
        :aria-label="`Drag pane ${pane.title}`" @dragstart="startDrag" @dragend="tabs.endDrag()">
        <GripVertical class="size-3 shrink-0 opacity-60" />
        <Loader2 v-if="busy" class="size-3 shrink-0 animate-spin" aria-label="Connecting" />
        <span v-else class="pane-status-dot" :class="{ 'pane-status-dot-live': pane.connected }" :title="status" />
        <span class="truncate text-[12px]" :title="`${pane.title} · ${displayAddress} · ${status}`">{{ displayAddress }}</span>
        <span class="sr-only" role="status">{{ status }}</span>
      </div>
      <div class="flex shrink-0 items-center gap-0.5" @click.stop
        @pointerdown.capture="activatePane()" @focusin="activatePane()">
        <button class="pane-button" aria-label="Search in terminal" :title="`Search (${terminalShortcutLabel('F')})`" @click="openSearch"><Search class="size-3.5" /></button>
        <button class="pane-button" :aria-label="isFullscreen ? 'Exit fullscreen' : 'Fullscreen'" :title="isFullscreen ? 'Restore pane (Escape)' : 'Maximize pane'" @click="toggleFullscreen"><Minimize2 v-if="isFullscreen" class="size-3.5" /><Maximize2 v-else class="size-3.5" /></button>
        <ActionMenu :label="`Actions for ${pane.title}`" :items="actions" :enabled="!inputObscured" @select="selectAction" />
      </div>
    </header>
    <div v-if="error" class="pane-notice select-text" role="alert">
      <span class="min-w-0 flex-1">{{ error }}</span>
      <button v-if="!pane.connected" class="pane-notice-action" :disabled="busy" @click.stop="reconnect">Reconnect</button>
    </div>
    <!-- Tab/Shift+Tab can enter xterm without a click. Publish ownership before
         any subsequent key is routed; do not gate background protocol replies. -->
    <div ref="containerRef" class="min-h-0 flex-1 overflow-hidden" @focusin="activatePane()" />
    <div v-if="linkNotice || linkTarget" class="pointer-events-none absolute bottom-2 left-2 z-30 max-w-[calc(100%-16px)] truncate rounded-md border border-border bg-background px-2 py-1 text-[11px] text-muted-foreground shadow-lg"
      role="status" data-testid="terminal-link-target">{{ linkNotice ?? `${linkTarget} · ⌘/Ctrl-click to copy` }}</div>
    <SshPasswordPrompt ref="passwordPrompt" :active="isActive" @activate="activatePane()" @finished="queueFocus()" />
    <div v-if="showSearch" class="pane-search" @click.stop @keydown.stop="searchKey" @focusin="activatePane()">
      <input ref="searchInputRef" v-model="searchQuery" aria-label="Search terminal output" placeholder="Search..." class="pane-search-input" @input="doSearch()" />
      <span v-if="searchSummary" class="px-1 text-[11px] tabular-nums whitespace-nowrap select-none" :class="searchResultCount === 0 ? 'text-red-300' : 'opacity-70'" aria-live="polite">{{ searchSummary }}</span>
      <button class="pane-button" :aria-pressed="searchCaseSensitive" aria-label="Case sensitive" @click="searchCaseSensitive = !searchCaseSensitive; doSearch()"><CaseSensitive class="size-3.5" /></button>
      <button class="pane-button" :aria-pressed="searchWholeWord" aria-label="Whole word" @click="searchWholeWord = !searchWholeWord; doSearch()"><WholeWord class="size-3.5" /></button>
      <button class="pane-button" :aria-pressed="searchRegex" aria-label="Regular expression" @click="searchRegex = !searchRegex; doSearch()"><Regex class="size-3.5" /></button>
      <button class="pane-button" aria-label="Previous match" @click="doSearch(true)"><ChevronUp class="size-3.5" /></button>
      <button class="pane-button" aria-label="Next match" @click="doSearch()"><ChevronDown class="size-3.5" /></button>
      <button class="pane-button" aria-label="Close search" @click="closeSearch"><X class="size-3.5" /></button>
    </div>
    <div v-if="isDragOver && (tabs.draggedPaneId || tabs.draggedTabId) && !isDragging" class="drop-overlay" aria-hidden="true">
      <div class="drop-zone drop-zone-top" :class="{ 'drop-zone-active': tabs.dragOverPosition === 'top' }"><span>Split above</span></div>
      <div class="drop-zone drop-zone-bottom" :class="{ 'drop-zone-active': tabs.dragOverPosition === 'bottom' }"><span>Split below</span></div>
      <div class="drop-zone drop-zone-left" :class="{ 'drop-zone-active': tabs.dragOverPosition === 'left' }"><span>Split left</span></div>
      <div class="drop-zone drop-zone-right" :class="{ 'drop-zone-active': tabs.dragOverPosition === 'right' }"><span>Split right</span></div>
      <div class="drop-zone drop-zone-center" :class="{ 'drop-zone-active': tabs.dragOverPosition === 'center' }"><span>{{ centerDropLabel }}</span></div>
    </div>
  </div>
  </Teleport>
</template>

<style scoped>
@reference "../styles.css";
.terminal-pane { background: var(--terminal-background); transition: box-shadow 180ms ease-out, opacity 160ms ease-out; }
.pane-dragging { opacity: 0.5; }
/* Drop previews sit on the terminal surface, which is dark in both themes, so
   they use the terminal's ink rather than the app's theme-dependent accent. */
.pane-drop-target { box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--terminal-ink) 70%, transparent); }
/* The header sits on the terminal's own surface; the active pane is told
   apart by tone (a lifted header, full-strength ink) and the others by dimming
   their output, not by a coloured rule. */
.pane-header { @apply flex h-9 shrink-0 items-center gap-2 px-2; background: var(--terminal-chrome); color: var(--terminal-ink-muted); box-shadow: inset 0 -1px var(--terminal-seam); transition: background-color 140ms ease-out, color 140ms ease-out; }
.pane-header-active { background: var(--terminal-chrome-active); color: var(--terminal-ink); }
.pane-inactive :deep(.xterm-screen) { opacity: 0.66; transition: opacity 160ms ease-out; }
/* Output is inset from the pane's edges; FitAddon subtracts this padding when
   it sizes the grid. */
.terminal-pane :deep(.xterm) { padding: 8px 8px 6px 14px; }
.pane-status-dot { @apply size-1.5 shrink-0 rounded-full; background: var(--terminal-ink-muted); opacity: 0.6; }
.pane-status-dot-live { background: #8fbf8f; opacity: 1; }
.pane-button { @apply flex size-8 items-center justify-center rounded-md text-current disabled:opacity-40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[#948f84]; transition: background-color 120ms ease-out, color 120ms ease-out; }
.pane-button:hover { background: color-mix(in srgb, var(--terminal-ink) 9%, transparent); color: var(--terminal-ink); }
.pane-button[aria-pressed="true"] { background: color-mix(in srgb, var(--terminal-ink) 16%, transparent); color: var(--terminal-ink); }
.pane-notice { @apply flex shrink-0 items-center gap-2 px-3.5 py-2 text-xs; background: var(--terminal-chrome); color: var(--terminal-ink); box-shadow: inset 0 -1px var(--terminal-seam); }
.pane-notice-action { @apply shrink-0 rounded px-1.5 py-0.5 font-medium underline-offset-2 hover:underline disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[#948f84]; color: #e2c88e; }
.pane-search { @apply absolute right-2 top-11 z-40 flex max-w-[calc(100%-16px)] flex-wrap items-center gap-1 rounded-md p-1; background: var(--terminal-chrome-active); color: var(--terminal-ink); box-shadow: inset 0 0 0 1px var(--terminal-seam), 0 6px 14px -8px rgb(0 0 0 / 0.7); }
.pane-search-input { @apply h-7 w-36 min-w-0 bg-transparent px-2 text-xs outline-hidden; color: var(--terminal-ink); }
.pane-search-input::placeholder { color: var(--terminal-ink-muted); }
/* Directional drop zones: four edges split the pane, the center swaps it.
   The overlay never captures pointer events so dragover/drop reach the pane.
   Each zone's tint wipes in from the edge the pane will land on and its label
   slides in from the same direction, previewing the split rather than naming
   it. Transitions retarget mid-flight as the pointer crosses zones. */
.drop-overlay { @apply pointer-events-none absolute inset-0 z-30; animation: drop-overlay-in 140ms ease-out; }
@keyframes drop-overlay-in { from { opacity: 0; } }
.drop-zone { @apply absolute flex items-center justify-center opacity-0; transition: opacity 140ms ease-out; }
.drop-zone::before { content: ""; @apply absolute inset-0; transition: clip-path 160ms cubic-bezier(0.23, 1, 0.32, 1); }
.drop-zone span { @apply rounded-full px-2.5 py-1 text-[11px] font-medium opacity-0; background: var(--terminal-ink); color: var(--terminal-background); transition: transform 160ms cubic-bezier(0.23, 1, 0.32, 1), opacity 140ms ease-out; }
.drop-zone-active { @apply opacity-100; }
.drop-zone-top { @apply left-0 right-0 top-0 h-1/3; }
.drop-zone-bottom { @apply left-0 right-0 bottom-0 h-1/3; }
.drop-zone-left { @apply left-0 top-0 bottom-0 w-1/3; }
.drop-zone-right { @apply right-0 top-0 bottom-0 w-1/3; }
.drop-zone-center { @apply inset-1/3; }
/* Zone previews and their labels use the terminal's ink, the one tone that
   reads on the pane's surface in either app theme. */
.drop-zone-top::before, .drop-zone-bottom::before, .drop-zone-left::before, .drop-zone-right::before { background: color-mix(in srgb, var(--terminal-ink) 16%, transparent); }
.drop-zone-center::before { background: color-mix(in srgb, var(--terminal-ink) 22%, transparent); border-radius: 8px; }
.drop-zone-top::before { clip-path: inset(0 0 100% 0); }
.drop-zone-bottom::before { clip-path: inset(100% 0 0 0); }
.drop-zone-left::before { clip-path: inset(0 100% 0 0); }
.drop-zone-right::before { clip-path: inset(0 0 0 100%); }
.drop-zone-center::before { clip-path: inset(40% round 8px); }
.drop-zone-top.drop-zone-active::before, .drop-zone-bottom.drop-zone-active::before,
.drop-zone-left.drop-zone-active::before, .drop-zone-right.drop-zone-active::before { clip-path: inset(0); }
.drop-zone-center.drop-zone-active::before { clip-path: inset(0 round 8px); }
.drop-zone-top span { transform: translateY(-8px) scale(0.92); }
.drop-zone-bottom span { transform: translateY(8px) scale(0.92); }
.drop-zone-left span { transform: translateX(-8px) scale(0.92); }
.drop-zone-right span { transform: translateX(8px) scale(0.92); }
.drop-zone-center span { transform: scale(0.9); }
.drop-zone-active span { opacity: 1; transform: none; }
</style>