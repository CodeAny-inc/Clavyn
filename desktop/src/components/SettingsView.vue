<script setup lang="ts">
import { ref, onMounted, computed, nextTick } from "vue";
import * as api from "../api";
import { useUpdateStore } from "../stores/update";
import { useSettingsStore } from "../stores/settings";
import type { Appearance } from "../lib/appearance";
import Button from "./ui/Button.vue";
import Badge from "./ui/Badge.vue";
import {
  Settings as SettingsIcon,
  Download,
  RefreshCw,
  CheckCircle2,
  ArrowUpCircle,
  Loader2,
  AlertCircle,
  Github,
  ExternalLink,
  Info,
  Shield,
  Palette,
  Lock,
  Clock,
  EyeOff,
  Accessibility,
} from "lucide-vue-next";

const update = useUpdateStore();
const settings = useSettingsStore();
const appInfo = ref<api.AppInfo | null>(null);

const appearanceOptions: { value: Appearance; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

// A radio group is one Tab stop; the arrow keys move and select within it.
function appearanceKey(event: KeyboardEvent) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  if (!step) return;
  event.preventDefault();
  const values = appearanceOptions.map((option) => option.value);
  const next = values[(values.indexOf(settings.appearance) + step + values.length) % values.length];
  settings.setAppearance(next);
  const group = (event.currentTarget as HTMLElement).parentElement;
  void nextTick(() => group?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
}

const autoLockOptions = [
  { value: 0, label: "Never" },
  { value: 5, label: "5 minutes" },
  { value: 10, label: "10 minutes" },
  { value: 15, label: "15 minutes" },
  { value: 30, label: "30 minutes" },
  { value: 60, label: "1 hour" },
];

const updateAvailable = computed(() => update.available);

const statusText = computed(() => {
  if (update.installing) return "Installing...";
  if (update.extracting) return "Extracting...";
  if (update.checking) return "Checking for updates...";
  if (update.error) return "Update check failed";
  if (updateAvailable.value) return "Update available";
  if (update.info && !update.info.available) return "Up to date";
  return "Not checked yet";
});

onMounted(async () => {
  try {
    appInfo.value = await api.getAppInfo();
  } catch (e) {
    console.error("Failed to get app info:", e);
  }
  if (!update.lastChecked) {
    await update.check();
  }
});

function openGitHub() {
  import("@tauri-apps/plugin-shell").then(({ open }) => {
    open("https://github.com/CodeAny-inc/Clavyn");
  }).catch(() => {
    window.open("https://github.com/CodeAny-inc/Clavyn", "_blank");
  });
}

function openReleases() {
  import("@tauri-apps/plugin-shell").then(({ open }) => {
    open("https://github.com/CodeAny-inc/Clavyn/releases");
  }).catch(() => {
    window.open("https://github.com/CodeAny-inc/Clavyn/releases", "_blank");
  });
}
</script>

<template>
  <div class="flex flex-col h-full overflow-hidden">
    <div class="flex h-11 items-center gap-2 border-b border-border px-4 pl-12 md:pl-4">
      <SettingsIcon class="size-4 text-muted-foreground" :stroke-width="1.75" />
      <h2 class="text-[14px] font-semibold">Settings</h2>
    </div>

    <div class="flex-1 overflow-y-auto p-4 sm:p-6">
      <div class="max-w-[640px] mx-auto flex flex-col gap-4 sm:gap-6">
        <section class="rounded-lg border border-border bg-card p-4 sm:p-5">
          <h3 class="text-[14px] font-semibold mb-4 flex items-center gap-2">
            <Info class="size-4 text-muted-foreground" :stroke-width="1.75" />
            About
          </h3>
          <div class="flex items-center gap-3 sm:gap-4 mb-4">
            <div class="flex h-12 w-12 sm:h-14 sm:w-14 items-center justify-center rounded-xl bg-primary/10 shrink-0">
              <SettingsIcon class="size-6 sm:size-7 text-primary" :stroke-width="1.5" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="text-[15px] sm:text-[16px] font-semibold truncate">{{ appInfo?.name ?? 'Clavyn' }}</div>
              <div class="text-[12px] text-muted-foreground mt-0.5">
                Version <span class="font-mono font-medium text-foreground">v{{ appInfo?.version ?? '—' }}</span>
              </div>
            </div>
            <Badge class="hidden sm:inline-flex">{{ appInfo?.platform ?? '—' }} / {{ appInfo?.arch ?? '—' }}</Badge>
          </div>
          <div class="flex flex-wrap items-center gap-2 pt-3 border-t border-border">
            <button
              class="inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] text-muted-foreground hover:bg-muted transition-colors duration-100"
              aria-label="GitHub"
              @click="openGitHub"
            >
              <Github class="size-3.5" :stroke-width="1.75" />
              <span class="hidden xs:inline">GitHub</span>
              <ExternalLink class="size-3" :stroke-width="1.75" />
            </button>
            <button
              class="inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] text-muted-foreground hover:bg-muted transition-colors duration-100"
              aria-label="Releases"
              @click="openReleases"
            >
              <Download class="size-3.5" :stroke-width="1.75" />
              <span class="hidden xs:inline">Releases</span>
              <ExternalLink class="size-3" :stroke-width="1.75" />
            </button>
          </div>
        </section>

        <section class="rounded-lg border border-border bg-card p-4 sm:p-5">
          <h3 id="appearance-heading" class="text-[14px] font-semibold mb-4 flex items-center gap-2">
            <Palette class="size-4 text-muted-foreground" :stroke-width="1.75" />
            Appearance
          </h3>
          <div class="flex items-center gap-3">
            <div class="flex-1 min-w-0">
              <div class="text-[13px] font-medium">Theme</div>
              <div class="text-[11px] text-muted-foreground mt-0.5">
                System follows your operating system, including when it switches on its own. Terminals keep their own dark surface either way.
              </div>
            </div>
            <div class="flex gap-1 p-1 rounded-md bg-muted shrink-0" role="radiogroup" aria-labelledby="appearance-heading">
              <button
                v-for="option in appearanceOptions"
                :key="option.value"
                type="button"
                role="radio"
                :aria-checked="settings.appearance === option.value"
                :tabindex="settings.appearance === option.value ? 0 : -1"
                class="h-7 rounded px-3 text-[12px] font-medium transition-colors duration-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                :class="settings.appearance === option.value ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
                @click="settings.setAppearance(option.value)"
                @keydown="appearanceKey"
              >
                {{ option.label }}
              </button>
            </div>
          </div>
        </section>

        <section class="rounded-lg border border-border bg-card p-4 sm:p-5">
          <h3 class="text-[14px] font-semibold mb-4 flex items-center gap-2">
            <Shield class="size-4 text-muted-foreground" :stroke-width="1.75" />
            Security
          </h3>

          <div class="flex items-center gap-3 mb-4">
            <div class="flex h-9 w-9 items-center justify-center rounded-md bg-muted shrink-0">
              <Clock class="size-4 text-muted-foreground" :stroke-width="1.75" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="text-[13px] font-medium">Auto-lock after inactivity</div>
              <div class="text-[11px] text-muted-foreground mt-0.5">
                Locks the vault after a period of no user activity. Live terminal sessions keep running.
              </div>
            </div>
            <select
              aria-label="Auto-lock after inactivity"
              class="h-8 rounded-md border border-border bg-background px-2 text-[12px] text-foreground outline-hidden cursor-pointer hover:border-muted-foreground/50 transition-colors duration-100"
              :value="settings.autoLockMinutes"
              @change="settings.setAutoLockMinutes(Number(($event.target as HTMLSelectElement).value))"
            >
              <option v-for="option in autoLockOptions" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
          </div>

          <div class="flex items-center gap-3 pt-4 border-t border-border">
            <div class="flex h-9 w-9 items-center justify-center rounded-md bg-muted shrink-0">
              <Lock class="size-4 text-muted-foreground" :stroke-width="1.75" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="text-[13px] font-medium">Lock on suspend / extended background</div>
              <div class="text-[11px] text-muted-foreground mt-0.5">
                Locks the vault after a detected suspend/resume gap or an extended period in the background.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Lock on suspend / extended background"
              :aria-checked="settings.lockOnSleep"
              class="flex h-6 w-11 items-center rounded-full transition-colors duration-100 shrink-0"
              :class="settings.lockOnSleep ? 'bg-primary' : 'bg-muted-foreground/30'"
              @click="settings.setLockOnSleep(!settings.lockOnSleep)"
            >
              <span
                class="h-4 w-4 rounded-full transition-transform duration-100"
                :class="settings.lockOnSleep ? 'translate-x-6 bg-primary-foreground' : 'translate-x-1 bg-white'"
              />
            </button>
          </div>

          <div class="flex items-center gap-3 pt-4 border-t border-border">
            <div class="flex h-9 w-9 items-center justify-center rounded-md bg-muted shrink-0">
              <EyeOff class="size-4 text-muted-foreground" :stroke-width="1.75" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="text-[13px] font-medium">Mask host addresses</div>
              <div class="text-[11px] text-muted-foreground mt-0.5">
                Hides full host addresses (IPs and hostnames) across the app so they are not exposed at a glance. Turn off to show full addresses everywhere.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Mask host addresses"
              :aria-checked="settings.maskAddresses"
              class="flex h-6 w-11 items-center rounded-full transition-colors duration-100 shrink-0"
              :class="settings.maskAddresses ? 'bg-primary' : 'bg-muted-foreground/30'"
              @click="settings.setMaskAddresses(!settings.maskAddresses)"
            >
              <span
                class="h-4 w-4 rounded-full transition-transform duration-100"
                :class="settings.maskAddresses ? 'translate-x-6 bg-primary-foreground' : 'translate-x-1 bg-white'"
              />
            </button>
          </div>
        </section>

        <section class="rounded-lg border border-border bg-card p-4 sm:p-5">
          <h3 class="text-[14px] font-semibold mb-4 flex items-center gap-2">
            <Accessibility class="size-4 text-muted-foreground" :stroke-width="1.75" />
            Accessibility
          </h3>

          <div class="flex items-center gap-3">
            <div class="flex h-9 w-9 items-center justify-center rounded-md bg-muted shrink-0">
              <Accessibility class="size-4 text-muted-foreground" :stroke-width="1.75" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="text-[13px] font-medium">Screen reader support</div>
              <div class="text-[11px] text-muted-foreground mt-0.5">
                Announces terminal output and makes the visible rows readable by a screen reader. Terminals draw their rows for the eye, so without this there is nothing for assistive technology to read. Costs a little memory per terminal.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Screen reader support"
              :aria-checked="settings.screenReaderMode"
              class="flex h-6 w-11 items-center rounded-full transition-colors duration-100 shrink-0"
              :class="settings.screenReaderMode ? 'bg-primary' : 'bg-muted-foreground/30'"
              @click="settings.setScreenReaderMode(!settings.screenReaderMode)"
            >
              <span
                class="h-4 w-4 rounded-full transition-transform duration-100"
                :class="settings.screenReaderMode ? 'translate-x-6 bg-primary-foreground' : 'translate-x-1 bg-white'"
              />
            </button>
          </div>
        </section>

        <section class="rounded-lg border border-border bg-card p-4 sm:p-5">
          <h3 class="text-[14px] font-semibold mb-4 flex items-center gap-2">
            <ArrowUpCircle class="size-4 text-muted-foreground" :stroke-width="1.75" />
            Updates
          </h3>

          <div class="flex items-start sm:items-center gap-3 mb-4 flex-wrap">
            <div class="flex h-9 w-9 items-center justify-center rounded-md shrink-0"
              :class="{
                'bg-green-500/10': update.info && !update.info.available && !update.error,
                'bg-primary/10': updateAvailable,
                'bg-destructive/10': update.error,
                'bg-muted': update.checking || (!update.info && !update.error),
              }"
            >
              <CheckCircle2 v-if="update.info && !update.info.available && !update.error" class="size-5 text-green-500" :stroke-width="1.75" />
              <ArrowUpCircle v-else-if="updateAvailable" class="size-5 text-primary" :stroke-width="1.75" />
              <AlertCircle v-else-if="update.error" class="size-5 text-destructive" :stroke-width="1.75" />
              <Loader2 v-else-if="update.checking" class="size-5 text-muted-foreground animate-spin" :stroke-width="1.75" />
              <Info v-else class="size-5 text-muted-foreground" :stroke-width="1.75" />
            </div>

            <div class="flex-1 min-w-0">
              <div class="text-[13px] font-medium">{{ statusText }}</div>
              <div class="text-[11px] text-muted-foreground mt-0.5">
                <template v-if="updateAvailable">
                  v{{ update.version }} is available (current: v{{ update.currentVersion }})
                </template>
                <template v-else-if="update.info && !update.info.available">
                  You're on the latest version
                </template>
                <template v-else-if="update.error">
                  {{ update.error }}
                </template>
                <template v-else>
                  Click "Check Now" to check for updates
                </template>
              </div>
              <div v-if="update.lastChecked" class="text-[10px] text-muted-foreground mt-0.5">
                Last checked: {{ update.lastChecked.toLocaleTimeString() }}
              </div>
            </div>

            <Button
              size="sm"
              variant="outline"
              :disabled="update.checking || update.installing"
              @click="update.check()"
            >
              <RefreshCw class="size-3.5 mr-1" :class="{ 'animate-spin': update.checking }" :stroke-width="1.75" />
              Check Now
            </Button>
          </div>

          <div v-if="updateAvailable" class="border-t border-border pt-4">
            <div v-if="update.body" class="mb-4">
              <div class="text-[11px] font-medium text-muted-foreground uppercase tracking-wide mb-1.5">
                Release Notes
              </div>
              <div class="text-[12px] text-muted-foreground whitespace-pre-wrap rounded-md bg-muted/50 p-3 max-h-[200px] overflow-y-auto">
                {{ update.body }}
              </div>
            </div>

            <div v-if="update.installing" class="mb-4">
              <div class="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                <div
                  class="h-full bg-primary transition-all duration-140 ease-grok"
                  :style="{ width: update.extracting ? '100%' : `${update.progress}%` }"
                />
              </div>
              <div class="text-[11px] text-muted-foreground mt-1.5 flex items-center gap-1.5">
                <Loader2 class="size-3 animate-spin" :stroke-width="1.75" />
                {{ update.extracting ? "Extracting and installing..." : `Downloading... ${Math.round(update.progress)}%` }}
              </div>
            </div>

            <div v-else class="flex flex-wrap items-center gap-2">
              <Button size="sm" @click="update.install()">
                <Download class="size-3.5 mr-1" :stroke-width="1.75" />
                Download & Restart
              </Button>
              <Button size="sm" variant="outline" @click="update.showUpdateDialog()">
                <ArrowUpCircle class="size-3.5 mr-1" :stroke-width="1.75" />
                Show Update Dialog
              </Button>
            </div>
          </div>

          <div v-if="update.error && !update.installing" class="border-t border-border pt-4">
            <Button size="sm" variant="outline" @click="update.check()">
              <RefreshCw class="size-3.5 mr-1" :stroke-width="1.75" />
              Try Again
            </Button>
          </div>
        </section>

        <section class="rounded-lg border border-border bg-muted/30 p-4">
          <div class="flex items-start gap-3">
            <Info class="size-4 text-muted-foreground shrink-0 mt-0.5" :stroke-width="1.75" />
            <div class="text-[12px] text-muted-foreground leading-relaxed">
              <p class="font-medium text-foreground mb-1">Automatic Updates</p>
              <p>
                Clavyn automatically checks for updates on startup.
                When a new version is available, the update dialog can notify you.
                You can also manually check for updates here at any time.
              </p>
              <p class="mt-2">
                Updates are downloaded, signature-verified, and installed automatically.
                The app restarts to apply the update.
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
