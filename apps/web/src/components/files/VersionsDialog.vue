<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ArrowUp, CalendarClock, Download, History, RefreshCw, RotateCcw } from 'lucide-vue-next';
import type { FileEntry, FileListing, FileRoot, FileVersions, TaskStarted, VersionSchedule } from '@apexos/api-types';
import { api } from '../../lib/api.ts';
import { formatBytes } from '../../lib/format.ts';
import ConfirmDialog from '../ConfirmDialog.vue';
import Modal from '../Modal.vue';
import { baseName, downloadUrl, entryIcon, formatDate, parentPath, viewPrefs } from './files.ts';

const props = defineProps<{ root: FileRoot; startPath: string }>();
const emit = defineEmits<{ close: []; started: [started: TaskStarted] }>();

const folder = props.root.dataset;
const history = ref<FileVersions | null>(null);
const schedule = ref<VersionSchedule>('off');
const editing = ref(false);
const showSettings = computed(() => editing.value || !history.value?.versions.length);
const schedules = { off: 'Off', daily: 'Daily at 2 am · keep 30 days', hourly: 'Hourly · keep 7 days' };
const version = ref('');
const path = ref(props.startPath);
const hidden = ref(viewPrefs.showHidden);
const listing = ref<FileListing | null>(null);
const busy = ref(false);
const error = ref('');
const browseError = ref('');
const notice = ref('');
const restoring = ref<string | null>(null);
const restoreError = ref('');
const pageSize = 100;

const selected = computed(() => history.value?.versions.find((v) => v.name === version.value));
const location = (relative: string) => [props.root.name, ...relative.split('/').filter(Boolean)].join(' › ');
const when = (v: FileVersions['versions'][number]) =>
  v.createdAt ? new Date(v.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : v.name;
const source = { versions: 'ApexOs', backup: 'Backup', truenas: 'TrueNAS' };
const restoreMessage = computed(() => {
  const name = restoring.value ? baseName(restoring.value) : `${props.root.name} (restored)`;
  return `Copy “${name}” from ${when(selected.value!)} into ${location(props.startPath)}. If the name is taken, ApexOs adds a number. Your current files stay in place.`;
});

async function browse(next: string, offset = 0) {
  busy.value = true;
  path.value = next;
  browseError.value = '';
  listing.value = null;
  try {
    const q = new URLSearchParams({
      folder, version: version.value, path: next, hidden: hidden.value ? '1' : '0', offset: String(offset), limit: String(pageSize),
    });
    listing.value = await api.get<FileListing>(`/files/versions/list?${q}`);
  } catch (e) {
    browseError.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function refresh(action: 'load' | 'apply' | 'save' = 'load') {
  busy.value = true;
  error.value = notice.value = '';
  try {
    const url = '/files/versions';
    const data = action === 'save' ? await api.post<FileVersions>(url, { folder })
      : action === 'apply' ? await api.put<FileVersions>(url, { folder, schedule: schedule.value })
      : await api.get<FileVersions>(`${url}?${new URLSearchParams({ folder })}`);
    if (action === 'save') notice.value = 'Version saved.';
    if (action === 'apply') notice.value = data.schedule === 'off' ? 'Automatic versions are off.' : 'Automatic versions are on.';
    if (action === 'apply') editing.value = false;
    history.value = data;
    schedule.value = data.schedule;
    if (action !== 'load' || !selected.value) version.value = data.versions[0]?.name ?? '';
    if (version.value) await browse(path.value);
  } catch (e) {
    // A schedule can be saved even if taking the first snapshot failed.
    if (action === 'apply') await refresh('load');
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

function askRestore(entry?: FileEntry) {
  restoreError.value = '';
  restoring.value = entry?.path ?? path.value;
}

async function restore() {
  busy.value = true;
  restoreError.value = '';
  try {
    const started = await api.post<TaskStarted>('/files/versions/restore', {
      folder, version: version.value, path: restoring.value, destination: props.startPath,
    });
    emit('started', started);
  } catch (e) {
    restoreError.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

onMounted(() => refresh());
</script>

<template>
  <Modal title="Previous versions" wide @close="emit('close')">
    <section class="stack intro" style="--gap: 8px">
      <div class="row">
        <History :size="20" class="accent" aria-hidden="true" />
        <strong class="spacer">{{ root.name }}</strong>
        <button type="button" class="btn small" aria-label="Refresh versions" title="Refresh versions" :disabled="busy" @click="refresh()">
          <RefreshCw :size="15" />
        </button>
      </div>
      <p v-if="showSettings" class="small muted">
        Recover deleted files or earlier edits. Versions use space on this pool as files change. Keep a separate backup in case the pool fails.
      </p>
      <p v-if="history?.hasChildDatasets" class="small muted">Folders stored separately inside {{ root.name }} aren’t included.</p>
    </section>
    <p v-if="error" class="callout err" role="alert">{{ error }}</p>
    <p v-if="!history && busy" class="row muted"><span class="spin" /> Checking versions…</p>
    <template v-if="history">
      <section class="stack settings" style="--gap: 8px" aria-label="Automatic versions">
        <div v-if="!showSettings" class="row wrap" style="--gap: 8px">
          <CalendarClock :size="17" class="muted" aria-hidden="true" />
          <span class="spacer small">{{ history.schedule === 'off' ? 'Automatic versions off' : schedules[history.schedule] }}</span>
          <button type="button" class="btn small" :disabled="busy" @click="editing = true">Schedule</button>
          <button v-if="history.schedule !== 'off'" type="button" class="btn small" :disabled="busy" @click="refresh('save')">Save now</button>
        </div>
        <template v-else>
          <div class="row wrap controls">
            <div class="field spacer">
              <label for="version-schedule">Save automatically</label>
              <select id="version-schedule" v-model="schedule" :disabled="busy">
                <option v-for="(label, key) in schedules" :key="key" :value="key">{{ label }}</option>
              </select>
            </div>
            <button v-if="editing" type="button" class="btn" :disabled="busy" @click="editing = false; schedule = history.schedule">Cancel</button>
            <button v-if="schedule !== history.schedule" type="button" class="btn primary" :disabled="busy" @click="refresh('apply')">
              {{ schedule === 'off' ? 'Turn off' : history.schedule === 'off' ? 'Turn on' : 'Apply' }}
            </button>
            <button v-else-if="schedule !== 'off' && !editing" type="button" class="btn" :disabled="busy" @click="refresh('save')">Save now</button>
          </div>
          <p v-if="schedule === 'off' && history.schedule !== 'off'" class="small muted">Saved versions keep their expiration dates. Backups continue as before.</p>
          <p v-else-if="schedule !== 'off'" class="small muted">
            <template v-if="history.schedule === 'off'">The first version is saved immediately. </template>Schedules use the server’s time zone.
          </p>
        </template>
        <p v-if="history.scheduleError" class="small callout err" role="alert">{{ history.scheduleError }}</p>
        <p v-if="notice" class="small" role="status">{{ notice }}</p>
      </section>

      <div v-if="!history.versions.length" class="card flat empty stack" style="--gap: 6px">
        <strong>No saved versions yet</strong>
        <p class="small muted">{{ history.schedule === 'off' ? 'Choose a schedule above to start saving versions of this folder.' : 'Save a version now or wait for the next scheduled one.' }}</p>
      </div>
      <template v-else>
        <div class="field">
          <label for="saved-version">Browse a saved version</label>
          <select id="saved-version" v-model="version" :disabled="busy" @change="browse(path)">
            <option v-for="v in history.versions" :key="v.name" :value="v.name">{{ when(v) }} · {{ source[v.source] }}{{ v.source === 'truenas' && v.createdAt ? ' · ' + v.name : '' }}</option>
          </select>
        </div>
        <div class="stack" style="--gap: 8px">
          <div class="row wrap" style="--gap: 8px">
            <button type="button" class="btn small" aria-label="Up one level" :disabled="busy || !path" @click="browse(parentPath(path))"><ArrowUp :size="15" /></button>
            <strong class="spacer location">{{ location(path) }}</strong>
            <label class="row small muted" style="--gap: 6px"><input v-model="hidden" type="checkbox" :disabled="busy" @change="browse(path)" /> Show hidden</label>
          </div>
          <p v-if="browseError" class="callout warn" role="alert">
            {{ browseError }}
            <button v-if="path" type="button" class="btn small" :disabled="busy" @click="browse('')">Go to {{ root.name }}</button>
          </p>
          <div v-else-if="!listing" class="row muted"><span class="spin" /> Opening version…</div>
          <template v-else>
            <ul class="entries" aria-label="Saved files" :key="version + '/' + path + '/' + listing.offset">
              <li v-if="!listing.entries.length" class="empty small muted">No items to show.</li>
              <li v-for="entry in listing.entries" :key="entry.path" class="entry row" style="--gap: 8px">
                <component :is="entryIcon(entry)" :size="18" :class="entry.type === 'folder' ? 'accent' : 'muted'" aria-hidden="true" />
                <div class="spacer">
                  <button v-if="entry.type === 'folder' && !entry.separate" class="open" type="button" :disabled="busy" @click="browse(entry.path)">{{ entry.name }}</button>
                  <span v-else>{{ entry.name }}</span>
                  <p class="small muted">
                    <template v-if="entry.type === 'file'">{{ formatBytes(entry.size) }} · </template>{{ formatDate(entry.modified) }}
                  </p>
                </div>
                <a v-if="entry.type === 'file'" class="btn small" :aria-label="`Download ${entry.name}`" title="Download" :href="downloadUrl(folder, entry.path, version)" download>
                  <Download :size="15" />
                </a>
                <button v-if="!entry.separate && (entry.type === 'file' || entry.type === 'folder')" class="btn small" type="button" :disabled="busy" :aria-label="`Restore ${entry.name}`" @click="askRestore(entry)">Restore…</button>
                <span v-else class="small muted">{{ entry.separate ? 'Separate' : 'Unavailable' }}</span>
              </li>
            </ul>
            <p v-if="listing.truncated" class="small muted">Only the first {{ listing.scanLimit.toLocaleString() }} items are shown.</p>
            <div v-if="listing.total > pageSize" class="row wrap small">
              <button class="btn small" type="button" :disabled="busy || !listing.offset" @click="browse(path, listing.offset - pageSize)">Previous</button>
              <span class="muted">{{ listing.offset + 1 }}–{{ listing.offset + listing.entries.length }} of {{ listing.total }}</span>
              <button class="btn small" type="button" :disabled="busy || listing.offset + pageSize >= listing.total" @click="browse(path, listing.offset + pageSize)">Next</button>
            </div>
            <p class="small muted">Restores go to {{ location(startPath) }}. Existing files are kept.</p>
          </template>
        </div>
      </template>
    </template>
    <template #footer>
      <button type="button" class="btn" @click="emit('close')">Close</button>
      <button v-if="selected && listing" type="button" class="btn primary" :disabled="busy" @click="askRestore()">
        <RotateCcw :size="15" /> Restore folder…
      </button>
    </template>
  </Modal>
  <ConfirmDialog
    v-if="restoring !== null && selected"
    title="Restore a copy?"
    :message="restoreMessage"
    action-label="Restore copy"
    :busy="busy"
    :error="restoreError"
    @confirm="restore"
    @close="!busy && (restoring = null)"
  />
</template>

<style scoped>
.intro, .spacer, .location, .open, p { min-width: 0; overflow-wrap: anywhere; }
.controls { align-items: flex-end; }
.controls .field { flex: 1 1 225px; }
.settings { background: var(--surface-2); padding: 14px; border-radius: var(--radius-sm); }
.entries { list-style: none; margin: 0; padding: 0; max-height: clamp(165px, 100vh - 510px, 360px); overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); }
.entry { padding: 10px 12px; }
.entry + .entry { border-top: 1px solid var(--border); }
.open { appearance: none; background: none; border: 0; color: var(--accent-strong); cursor: pointer; font: inherit; padding: 0; text-align: left; }
.open:hover { text-decoration: underline; }
.empty { padding: 24px 12px; text-align: center; }
.accent { color: var(--accent); flex: none; }
</style>
