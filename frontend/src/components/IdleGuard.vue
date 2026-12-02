<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useHotelsStore } from '@/stores/hotels';
import { IDLE_LIMIT_MS, IDLE_WARNING_MS, lastActivity, markActivity } from '@/utils/idle';

const EXEMPT_ROUTES = new Set(['kitchen']);
const EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

const { t } = useI18n();
const auth = useAuthStore();
const hotels = useHotelsStore();
const route = useRoute();
const router = useRouter();
const seconds = ref<number | null>(null);
let lastMark = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let ending = false;

function touch() {
  const now = Date.now();
  if (now - lastMark >= 1000) {
    markActivity(now);
    lastMark = now;
  }
  seconds.value = null;
}

async function expire() {
  if (ending) return;
  ending = true;
  seconds.value = null;
  await auth.logout();
  hotels.reset();
  await router.push({ name: 'login', query: { reason: 'idle' } });
  ending = false;
}

function tick() {
  if (!auth.isAuthenticated || ending) return;
  if (EXEMPT_ROUTES.has(String(route.name))) {
    touch();
    return;
  }
  const last = lastActivity();
  if (last === null) {
    markActivity();
    return;
  }
  const left = IDLE_LIMIT_MS - (Date.now() - last);
  if (left <= 0) {
    void expire();
    return;
  }
  seconds.value = left <= IDLE_WARNING_MS ? Math.ceil(left / 1000) : null;
}

onMounted(() => {
  for (const name of EVENTS) window.addEventListener(name, touch, { passive: true, capture: true });
  document.addEventListener('visibilitychange', tick);
  tick();
  timer = setInterval(tick, 1000);
});

onBeforeUnmount(() => {
  for (const name of EVENTS) window.removeEventListener(name, touch, { capture: true });
  document.removeEventListener('visibilitychange', tick);
  clearInterval(timer);
});
</script>

<template>
  <div v-if="seconds !== null" class="fixed inset-0 z-[950] flex items-center justify-center bg-slate-900/50 p-4" role="alertdialog" aria-modal="true" :aria-label="t('idle.title')" data-testid="idle-warning">
    <div class="w-full max-w-sm space-y-4 rounded-2xl bg-white p-5 text-center shadow-xl">
      <h2 class="text-lg font-semibold text-slate-900">{{ t('idle.title') }}</h2>
      <p class="text-slate-600">{{ t('idle.message', { s: seconds }) }}</p>
      <button class="btn min-h-12 w-full text-base" type="button" @click="touch">{{ t('idle.continue') }}</button>
    </div>
  </div>
</template>
