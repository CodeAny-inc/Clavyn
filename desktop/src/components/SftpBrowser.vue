<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import {
  AlertCircle,
  ArrowUp,
  ChevronRight,
  Download,
  File as FileIcon,
  FileText,
  Folder,
  FolderPlus,
  HardDrive,
  Home,
  Loader2,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-vue-next";
import { sftpCanonicalize, sftpPickUploadFile, type SftpEntry } from "../api";
import { useHostsStore } from "../stores/hosts";
import { useIdentitiesStore } from "../stores/identities";
import { joinPath, useSftpStore, type SftpEntryRef } from "../stores/sftp";
import {
  configuredSshEndpoint,
  effectiveSshIdentity,
  passwordAuth,
  sshConfigurationKey,
  sshIdentityReady,
} from "../lib/sshIdentity";
import { readableName } from "../lib/readableName";
import { useMaskedAddress } from "../composables/useMaskedAddress";
import { confirmAction } from "../composables/useConfirm";
import Button from "./ui/Button.vue";
import Input from "./ui/Input.vue";

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });
const sftp = useSftpStore();
const hosts = useHostsStore();
const identities = useIdentitiesStore();
const { maskAddress, maskHostsIn } = useMaskedAddress();

const selectedHostId = ref("");
const password = ref("");
// The hostname the latest connect attempt was started with.
const connectAttemptHostname = ref<string | null>(null);
const showConnectForm = ref(true);
const showNewDirDialog = ref(false);
const showRenameDialog = ref(false);
const newDirName = ref("");
const renameValue = ref("");
const renamingTarget = ref<SftpEntryRef | null>(null);
const contextMenuTarget = ref<SftpEntryRef | null>(null);
const showContextMenu = ref(false);
const contextMenuX = ref(0);
const contextMenuY = ref(0);

const selectedHost = computed(() =>
  hosts.hosts.find((host) => host.id === selectedHostId.value) ?? null,
);
const selectedIdentityMissing = computed(() => {
  const host = selectedHost.value;
  if (!host || !sshIdentityReady(host, identities.loaded)) return false;
  return effectiveSshIdentity(host, identities.identities).missing;
});
const selectedIdentityReady = computed(() => {
  const host = selectedHost.value;
  return !host || (sshIdentityReady(host, identities.loaded) && !selectedIdentityMissing.value);
});
const selectedEffectiveIdentity = computed(() => {
  const host = selectedHost.value;
  if (!host || !selectedIdentityReady.value) return null;
  return effectiveSshIdentity(host, identities.identities);
});
const selectedConfigurationKey = computed(() => {
  const host = selectedHost.value;
  if (!host || !selectedIdentityReady.value) return null;
  return sshConfigurationKey(host, identities.identities);
});
const selectedEndpoint = computed(() => {
  const host = selectedHost.value;
  if (!host || !selectedIdentityReady.value) return null;
  return configuredSshEndpoint(host, identities.identities);
});
// Backend errors can name the host (`host key for {host} changed`), so mask the
// hosts this browser knows about the same way their addresses are masked.
const displayedError = computed(() =>
  maskHostsIn(sftp.error ?? "", [selectedHost.value?.hostname, sftp.connectedHost?.hostname, connectAttemptHostname.value]),
);
const passwordRequired = computed(() => {
  const effective = selectedEffectiveIdentity.value;
  return !!effective && passwordAuth(effective.auth);
});

// The session can also end outside this view (vault reset closes every SFTP
// session), so return to the connect form whenever it is gone.
watch(() => sftp.sessionId, (id) => {
  if (!id) showConnectForm.value = true;
});

const pathSegments = computed(() =>
  sftp.currentPath.split("/").filter(Boolean),
);

async function loadIdentities() {
  try {
    await identities.ensureLoaded();
  } catch {
    // Store exposes the retryable error in the UI.
  }
}

// A password belongs to one exact host/effective identity configuration. Never
// carry it into another host, through a hidden auth field, or across identity edits.
watch(selectedHostId, () => {
  password.value = "";
  sftp.error = null;
}, { flush: "sync" });
watch(selectedConfigurationKey, (next, previous) => {
  if (next !== previous) password.value = "";
}, { flush: "sync" });

// The Files view stays mounted so active SFTP sessions/transfers survive view
// switches. Pending credentials are different: never retain an unsubmitted
// password while this view is hidden.
watch(() => props.visible, visible => {
  if (!visible) password.value = "";
}, { flush: "sync" });

onMounted(async () => {
  await Promise.all([hosts.load(), identities.load()]);
  window.addEventListener("click", onGlobalClick);
});

onUnmounted(() => {
  password.value = "";
  window.removeEventListener("click", onGlobalClick);
  void sftp.disconnect().catch(() => {});
});

async function connect() {
  let host = selectedHost.value;
  if (!host) return;

  if (host.identity_id && !identities.loaded) {
    try {
      await identities.ensureLoaded();
    } catch {
      return;
    }
    host = hosts.hosts.find((candidate) => candidate.id === selectedHostId.value) ?? null;
    if (!host) return;
  }
  if (!sshIdentityReady(host, identities.loaded)) return;

  const effective = effectiveSshIdentity(host, identities.identities);
  if (effective.missing) {
    password.value = "";
    sftp.error = "Linked SSH identity not found. Repair the host configuration before connecting.";
    return;
  }
  const configurationKey = sshConfigurationKey(host, identities.identities);
  let credential: string | null = passwordAuth(effective.auth) ? password.value : null;
  // Submission consumes the credential immediately, just like the terminal prompt.
  password.value = "";

  try {
    const latest = hosts.hosts.find((candidate) => candidate.id === host!.id);
    if (!latest || !sshIdentityReady(latest, identities.loaded) ||
        effectiveSshIdentity(latest, identities.identities).missing ||
        sshConfigurationKey(latest, identities.identities) !== configurationKey) {
      sftp.error = "Connection settings changed. Re-enter credentials for the updated account.";
      return;
    }
    // The backend resolves the saved host and its identity itself; passing the
    // reviewed username makes it refuse an account that changed since preflight.
    connectAttemptHostname.value = latest.hostname;
    const request = sftp.connect(latest, credential, effective.username);
    credential = null;
    await request;
    // A disconnect or a vault reset invalidates a pending attempt, which then
    // resolves normally without publishing a session. Only a published session
    // replaces the connect form; `sessionId` never changes in that case, so the
    // watcher above cannot bring the form back.
    if (sftp.sessionId) showConnectForm.value = false;
  } catch {
    // Store exposes the actionable error in the UI.
  } finally {
    credential = null;
    password.value = "";
  }
}

async function disconnect() {
  try {
    await sftp.disconnect();
  } finally {
    showConnectForm.value = true;
    password.value = "";
  }
}

function selectEntry(entry: SftpEntry) {
  sftp.selectedEntry = entry;
}

// The listed entries always belong to the published directory, so an entry is
// pinned to that directory and session the moment the user picks it.
function entryRef(entry: SftpEntry): SftpEntryRef | null {
  if (!sftp.sessionId) return null;
  return { sessionId: sftp.sessionId, dir: sftp.currentPath, entry };
}

async function openEntry(target: SftpEntryRef | null) {
  if (target?.entry.is_dir) {
    await sftp.navigateToDir(target);
  }
}

function onEntryContextmenu(event: MouseEvent, entry: SftpEntry) {
  event.preventDefault();
  const target = entryRef(entry);
  if (!target) return;
  contextMenuTarget.value = target;
  sftp.selectedEntry = entry;
  showContextMenu.value = true;
  contextMenuX.value = event.clientX;
  contextMenuY.value = event.clientY;
}

function closeContextMenu() {
  showContextMenu.value = false;
  contextMenuTarget.value = null;
}

function closeRenameDialog() {
  showRenameDialog.value = false;
  renamingTarget.value = null;
  renameValue.value = "";
}

// A menu or dialog opened on one listing must not stay usable once another
// directory or session is shown underneath it.
watch([() => sftp.currentPath, () => sftp.sessionId], () => {
  closeContextMenu();
  closeRenameDialog();
}, { flush: "sync" });

function onGlobalClick() {
  if (showContextMenu.value) closeContextMenu();
}

async function navigateToSegment(index: number) {
  const path = `/${pathSegments.value.slice(0, index + 1).join("/")}`;
  await sftp.listDir(path);
}

async function navigateHome() {
  if (!sftp.sessionId) return;
  const home = await sftpCanonicalize(sftp.sessionId, "~");
  await sftp.listDir(home);
}

function formatSize(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  let value = bytes;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatDate(timestamp: number | null): string {
  if (!timestamp) return "—";
  return new Date(timestamp * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getEntryIcon(entry: SftpEntry) {
  if (entry.is_dir) return Folder;
  if (entry.is_symlink) return FileText;
  return FileIcon;
}

async function createDir() {
  const name = newDirName.value.trim();
  if (!name) return;
  try {
    await sftp.createDir(name);
    newDirName.value = "";
    showNewDirDialog.value = false;
  } catch {
    // Store exposes the error.
  }
}

function startRename(target: SftpEntryRef) {
  closeContextMenu();
  renamingTarget.value = target;
  renameValue.value = target.entry.name;
  showRenameDialog.value = true;
}

async function confirmRename() {
  const target = renamingTarget.value;
  const nextName = renameValue.value.trim();
  if (!target || !nextName || nextName === target.entry.name) return;

  try {
    await sftp.renameEntry(target, nextName);
    closeRenameDialog();
  } catch {
    // Store exposes the error.
  }
}

// A confirmation can stay open while the browser moves to another folder or
// session, so an answer only applies to the location it was asked about.
function location() {
  return { sessionId: sftp.sessionId, path: sftp.currentPath };
}
function stillAt(asked: ReturnType<typeof location>, action: string) {
  if (sftp.sessionId === asked.sessionId && sftp.currentPath === asked.path) return true;
  sftp.error = `The folder changed while the question was open, so nothing was ${action}`;
  return false;
}

async function deleteEntry(target: SftpEntryRef) {
  closeContextMenu();
  const asked = location();
  const path = readableName(joinPath(target.dir, target.entry.name));
  const confirmed = await confirmAction({
    title: target.entry.is_dir ? "Delete folder" : "Delete file",
    message: `Delete "${path}"?`,
    confirmLabel: "Delete",
    destructive: true,
  });
  if (!confirmed || !stillAt(asked, "deleted")) return;
  try {
    await sftp.deleteEntry(target);
  } catch {
    // Store exposes the error.
  }
}

async function downloadEntry(target: SftpEntryRef) {
  closeContextMenu();
  if (target.entry.is_dir) return;

  try {
    await sftp.downloadFile(target);
  } catch {
    // Store exposes the error.
  }
}

async function upload() {
  // The native dialog runs in the backend, which hands back a token for the
  // picked file and its name, never the local path. Picking can fail on its own
  // — an unsupported file name, a dialog that could not be shown — and the
  // store never sees those, so they are surfaced here instead of leaving the
  // Upload button looking like it did nothing.
  let picked;
  try {
    picked = await sftpPickUploadFile();
  } catch (e) {
    sftp.error = String(e);
    return;
  }
  if (!picked) return;

  try {
    const fileName = picked.name;
    const asked = location();
    const existing = sftp.entries.find((entry) => entry.name === fileName);
    let overwrite = false;

    if (existing) {
      if (existing.is_dir) {
        sftp.error = `A directory named "${fileName}" already exists`;
        return;
      }
      overwrite = await confirmAction({
        title: "Replace remote file",
        message: `"${fileName}" already exists on the remote host. Overwrite it?`,
        confirmLabel: "Overwrite",
        destructive: true,
      });
      if (!overwrite || !stillAt(asked, "uploaded")) return;
    }

    await sftp.uploadFile(fileName, picked.token, overwrite);
  } catch {
    // Store exposes transfer errors.
  }
}
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden">
    <div class="flex h-11 items-center gap-2 border-b border-border px-4">
      <HardDrive class="size-4 text-muted-foreground" :stroke-width="1.75" />
      <h2 class="text-[14px] font-semibold">Files</h2>
      <span
        v-if="sftp.connectedHost"
        class="ml-2 text-[12px] text-muted-foreground"
      >
        {{ maskAddress(`${sftp.connectedHost.hostname}:${sftp.connectedHost.port}`) }}
      </span>
      <div class="flex-1" />
      <Button
        v-if="!showConnectForm"
        variant="outline"
        size="sm"
        @click="disconnect"
      >
        Disconnect
      </Button>
    </div>

    <div
      v-if="showConnectForm"
      class="flex flex-1 items-center justify-center p-6"
    >
      <div class="flex w-full max-w-[400px] flex-col gap-4">
        <div class="text-center">
          <HardDrive
            class="mx-auto mb-3 size-10 text-muted-foreground"
            :stroke-width="1.5"
          />
          <h3 class="text-[16px] font-semibold">Connect to SFTP</h3>
          <p class="mt-1 text-[12px] text-muted-foreground">
            Select a host to browse its remote filesystem
          </p>
        </div>

        <div class="flex flex-col gap-3">
          <label class="text-[12px] font-medium text-muted-foreground">Host</label>
          <select
            v-model="selectedHostId"
            class="h-9 cursor-pointer rounded-md border border-border bg-background px-3 text-[13px] text-foreground outline-hidden transition-colors duration-100 hover:border-muted-foreground/50"
          >
            <option value="" disabled>Select a host...</option>
            <option v-for="host in hosts.hosts" :key="host.id" :value="host.id">
              {{ host.label || host.hostname }} ({{ maskAddress(`${host.hostname}:${host.port}`) }})
            </option>
          </select>

          <p v-if="selectedHost?.identity_id && identities.loading" class="text-[12px] text-muted-foreground" role="status">
            Loading linked SSH identity… Direct hosts remain available.
          </p>
          <div v-else-if="selectedHost?.identity_id && identities.loadError" class="text-[12px] text-destructive select-text" role="alert">
            {{ identities.loadError }}
            <button class="ml-2 underline" @click="loadIdentities">Retry identities</button>
          </div>
          <div v-else-if="selectedIdentityMissing" class="text-[12px] text-destructive select-text" role="alert">
            Missing SSH identity. Repair this host before connecting.
          </div>
          <p v-else-if="selectedEndpoint" class="text-[11px] font-mono text-muted-foreground">
            {{ maskAddress(selectedEndpoint) }}
          </p>

          <template v-if="passwordRequired">
            <label class="text-[12px] font-medium text-muted-foreground">
              Password
            </label>
            <Input
              v-model="password"
              type="password"
              placeholder="Enter SSH password"
              autocomplete="off"
              @keydown.enter="connect"
            />
          </template>

          <p
            v-if="sftp.error"
            class="flex items-center gap-1.5 text-[12px] text-destructive"
          >
            <AlertCircle class="size-3.5" :stroke-width="1.75" />
            {{ displayedError }}
          </p>

          <Button :disabled="!selectedHostId || sftp.loading || !selectedIdentityReady" @click="connect">
            <Loader2
              v-if="sftp.loading"
              class="mr-1 size-3.5 animate-spin"
              :stroke-width="1.75"
            />
            Connect
          </Button>
        </div>
      </div>
    </div>

    <div v-else class="flex flex-1 flex-col overflow-hidden">
      <div class="flex items-center gap-1 border-b border-border px-3 py-2">
        <button
          class="flex size-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          title="Go up"
          @click="sftp.goUp()"
        >
          <ArrowUp class="size-3.5" :stroke-width="1.75" />
        </button>
        <button
          class="flex size-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          title="Home"
          @click="navigateHome"
        >
          <Home class="size-3.5" :stroke-width="1.75" />
        </button>
        <button
          class="flex size-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          title="Refresh"
          @click="sftp.refresh()"
        >
          <RefreshCw
            class="size-3.5"
            :class="{ 'animate-spin': sftp.loading }"
            :stroke-width="1.75"
          />
        </button>

        <div class="ml-2 flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          <button
            class="flex h-6 items-center rounded px-1.5 text-[12px] text-muted-foreground hover:bg-muted"
            @click="sftp.listDir('/')"
          >
            /
          </button>
          <template v-for="(segment, index) in pathSegments" :key="index">
            <ChevronRight
              class="size-3 shrink-0 text-muted-foreground"
              :stroke-width="1.75"
            />
            <button
              class="flex h-6 shrink-0 items-center rounded px-1.5 text-[12px] hover:bg-muted"
              :class="
                index === pathSegments.length - 1
                  ? 'font-medium text-foreground'
                  : 'text-muted-foreground'
              "
              @click="navigateToSegment(index)"
            >
              {{ readableName(segment) }}
            </button>
          </template>
        </div>

        <button
          class="flex h-7 items-center gap-1 rounded px-2 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
          title="New folder"
          @click="showNewDirDialog = true"
        >
          <FolderPlus class="size-3.5" :stroke-width="1.75" />
        </button>
        <button
          class="flex h-7 items-center gap-1 rounded px-2 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
          title="Upload"
          @click="upload"
        >
          <Upload class="size-3.5" :stroke-width="1.75" />
        </button>
      </div>

      <div
        v-if="sftp.error"
        class="flex items-center gap-2 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
      >
        <AlertCircle class="size-3.5 shrink-0" :stroke-width="1.75" />
        <span class="flex-1 truncate">{{ displayedError }}</span>
        <button class="hover:underline" @click="sftp.error = null">Dismiss</button>
      </div>

      <div class="flex-1 overflow-y-auto" @click="sftp.selectedEntry = null">
        <table class="w-full text-[13px]">
          <thead class="sticky top-0 border-b border-border bg-background">
            <tr class="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
              <th class="px-3 py-2 font-medium">Name</th>
              <th class="w-[100px] px-3 py-2 text-right font-medium">Size</th>
              <th class="w-[180px] px-3 py-2 font-medium">Modified</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="entry in sftp.entries"
              :key="entry.name"
              class="cursor-pointer border-b border-border/50 transition-colors"
              :class="
                sftp.selectedEntry?.name === entry.name
                  ? 'bg-primary/10'
                  : 'hover:bg-muted/50'
              "
              @click.stop="selectEntry(entry)"
              @dblclick="openEntry(entryRef(entry))"
              @contextmenu="onEntryContextmenu($event, entry)"
            >
              <td class="px-3 py-1.5">
                <div class="flex min-w-0 items-center gap-2">
                  <component
                    :is="getEntryIcon(entry)"
                    class="size-4 shrink-0"
                    :class="entry.is_dir ? 'text-primary' : 'text-muted-foreground'"
                    :stroke-width="1.75"
                  />
                  <span class="truncate">{{ readableName(entry.name) }}</span>
                </div>
              </td>
              <td class="px-3 py-1.5 text-right text-[12px] tabular-nums text-muted-foreground">
                {{ entry.is_dir ? '—' : formatSize(entry.size) }}
              </td>
              <td class="px-3 py-1.5 text-[12px] text-muted-foreground">
                {{ formatDate(entry.modified) }}
              </td>
            </tr>
          </tbody>
        </table>

        <div
          v-if="sftp.entries.length === 0 && !sftp.loading"
          class="flex flex-col items-center justify-center py-16 text-muted-foreground"
        >
          <Folder class="mb-2 size-8" :stroke-width="1.5" />
          <p class="text-[13px]">This directory is empty</p>
        </div>

        <div v-if="sftp.loading" class="flex items-center justify-center py-8">
          <Loader2 class="size-5 animate-spin text-muted-foreground" />
        </div>
      </div>

      <div class="flex items-center gap-3 border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
        <span>{{ sftp.entries.length }} items</span>
        <span v-if="sftp.selectedEntry" class="truncate">
          Selected: {{ readableName(sftp.selectedEntry.name) }}
        </span>
      </div>
    </div>

    <div
      v-if="showNewDirDialog"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      @click.self="showNewDirDialog = false"
    >
      <div class="w-[320px] rounded-lg border border-border bg-card p-4 shadow-lg">
        <h3 class="mb-3 text-[14px] font-semibold">New Folder</h3>
        <Input
          v-model="newDirName"
          placeholder="Folder name"
          class="mb-3"
          @keydown.enter="createDir"
          @keydown.escape="showNewDirDialog = false"
        />
        <div class="flex justify-end gap-2">
          <Button variant="ghost" size="sm" @click="showNewDirDialog = false">
            Cancel
          </Button>
          <Button size="sm" @click="createDir">Create</Button>
        </div>
      </div>
    </div>

    <div
      v-if="showRenameDialog"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      @click.self="showRenameDialog = false"
    >
      <div class="w-[320px] rounded-lg border border-border bg-card p-4 shadow-lg">
        <h3 class="mb-3 text-[14px] font-semibold">Rename</h3>
        <Input
          v-model="renameValue"
          placeholder="New name"
          class="mb-3"
          @keydown.enter="confirmRename"
          @keydown.escape="showRenameDialog = false"
        />
        <div class="flex justify-end gap-2">
          <Button variant="ghost" size="sm" @click="showRenameDialog = false">
            Cancel
          </Button>
          <Button size="sm" @click="confirmRename">Rename</Button>
        </div>
      </div>
    </div>

    <div
      v-if="showContextMenu && contextMenuTarget"
      class="fixed z-50 min-w-[160px] rounded-md border border-border bg-popover py-1 shadow-lg"
      :style="{ left: `${contextMenuX}px`, top: `${contextMenuY}px` }"
      @click.stop
    >
      <button
        v-if="contextMenuTarget.entry.is_dir"
        class="flex w-full items-center gap-2 px-3 py-1.5 text-[12px] hover:bg-muted"
        @click="openEntry(contextMenuTarget); closeContextMenu()"
      >
        <Folder class="size-3.5" />
        Open
      </button>
      <button
        v-else
        class="flex w-full items-center gap-2 px-3 py-1.5 text-[12px] hover:bg-muted"
        @click="downloadEntry(contextMenuTarget)"
      >
        <Download class="size-3.5" />
        Download
      </button>
      <button
        class="flex w-full items-center gap-2 px-3 py-1.5 text-[12px] hover:bg-muted"
        @click="startRename(contextMenuTarget)"
      >
        <Pencil class="size-3.5" />
        Rename
      </button>
      <div class="my-1 h-px bg-border" />
      <button
        class="flex w-full items-center gap-2 px-3 py-1.5 text-[12px] text-destructive hover:bg-destructive/10"
        @click="deleteEntry(contextMenuTarget)"
      >
        <Trash2 class="size-3.5" />
        Delete
      </button>
    </div>
  </div>
</template>