<script setup lang="ts">
/** Live progress of a network change, with the countdown while TrueNAS waits, and how it ended. */
import { computed, ref, watch } from 'vue';
import { CircleCheck, RotateCcw, TriangleAlert } from 'lucide-vue-next';
import type { Task } from '@apexos/api-types';
import TaskItem from '../notifications/TaskItem.vue';
import { api } from '../../lib/api.ts';
import { live } from '../../lib/events.ts';
import { outcome } from './network.ts';

const props = defineProps<{
  task: Task;
  /** Where ApexOs can be opened after the change, when this browser used the old address. */
  newUrl?: string | null;
  savedText?: string;
}>();

const busy = ref(false);
const confirmError = ref('');
const now = ref(Date.now());
const secondsLeft = computed(() => Math.max(0, Math.ceil(((props.task.confirmation?.expiresAt ?? 0) - now.value) / 1000)));
watch(() => props.task.confirmation?.token, (token, _, onCleanup) => {
  busy.value = false;
  confirmError.value = '';
  if (!token) return;
  now.value = Date.now();
  const timer = setInterval(() => { now.value = Date.now(); }, 500);
  onCleanup(() => clearInterval(timer));
}, { immediate: true });

async function keep() {
  const token = props.task.confirmation?.token;
  if (!token || busy.value) return;
  busy.value = true;
  confirmError.value = '';
  try {
    await api.post('/system/network/confirm', { taskId: props.task.id, token });
  } catch (err) {
    confirmError.value = err instanceof Error ? err.message : String(err);
    busy.value = false;
  }
}

const result = computed(() => outcome(props.task));
const waitingStep = computed(() =>
  props.task.status === 'running' ? props.task.steps.find((s) => s.status === 'running' && s.name === 'Reconnecting') : undefined,
);
/** The countdown and the outcome are shown below in plain words, so the checklist doesn't repeat them. */
const shown = computed<Task>(() => ({
  ...props.task,
  error: undefined,
  steps: props.task.steps.map((s) => (s === waitingStep.value ? { ...s, message: undefined } : s)),
}));
</script>

<template>
  <div class="stack progress" style="--gap: 12px">
    <TaskItem :task="shown" show-steps />
    <div aria-live="polite" class="stack" style="--gap: 10px">
      <p v-if="waitingStep?.message" class="callout small countdown">{{ waitingStep.message }}</p>
      <p v-if="result === 'running' && newUrl" class="callout warn small">
        Open <a :href="newUrl" target="_blank" rel="noopener">{{ newUrl.replace(/\/settings.*$/, '') }}</a> and sign in to keep the settings at the new address.
      </p>
      <p v-else-if="result === 'running' && !live.connected" class="callout warn small">
        ApexOs isn’t answering. If the address changed, open Settings → Network at the new address to confirm.
      </p>
      <div v-if="task.confirmation && !newUrl" class="callout warn stack countdown" style="--gap: 8px">
        <strong>Do the new network settings work?</strong>
        <span>Confirm within {{ secondsLeft }} seconds to keep the change. Otherwise ApexOs will try to restore the previous settings.</span>
        <div><button class="btn primary" :disabled="busy" @click="keep">{{ busy ? 'Confirming…' : 'Keep settings' }}</button></div>
        <span v-if="confirmError" role="alert" class="small">{{ confirmError }}</span>
      </div>
      <p v-if="result === 'saved'" class="callout ok row" style="--gap: 8px">
        <CircleCheck :size="18" style="color: var(--ok); flex: none" />
        <span>{{ savedText ?? 'Saved. The new settings work and are kept.' }}</span>
      </p>
      <p v-if="result === 'saved' && newUrl" class="callout small">
        This page still uses the old address. Open ApexOs at <a :href="newUrl">{{ newUrl.replace(/\/settings.*$/, '') }}</a>.
      </p>
      <div v-if="result === 'restored'" class="callout warn stack" style="--gap: 6px">
        <strong class="row" style="--gap: 8px"><RotateCcw :size="16" /> Nothing changed</strong>
        <span>{{ task.error }}</span>
        <span class="small muted">Check the settings (for example, that the address belongs to your network) and try again.</span>
      </div>
      <div v-if="result === 'failed'" class="callout err stack" style="--gap: 6px">
        <strong class="row" style="--gap: 8px"><TriangleAlert :size="16" /> The change didn’t go through</strong>
        <span>{{ task.error ?? 'Something went wrong.' }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.countdown {
  font-variant-numeric: tabular-nums;
}
</style>
