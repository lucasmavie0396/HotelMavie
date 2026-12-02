<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import LanguageSwitcher from '@/components/LanguageSwitcher.vue';
import TouchKeyboard from '@/components/TouchKeyboard.vue';
import TouchLogin from '@/components/TouchLogin.vue';
import { readScreen } from '@/utils/screen';
import { api, errorMessage } from '@/services/api';
import { useAuthStore } from '@/stores/auth';

const { t } = useI18n();
const auth = useAuthStore();
const route = useRoute();
const router = useRouter();

const TOUCH_KEY = 'mavie.login-tactil';
function readTouchLogin() {
  try {
    const saved = localStorage.getItem(TOUCH_KEY);
    if (saved !== null) return saved === '1';
  } catch {
    return readScreen().touch;
  }
  return readScreen().touch;
}
function saveTouchLogin(value: boolean) {
  try {
    localStorage.setItem(TOUCH_KEY, value ? '1' : '0');
  } catch {
    return;
  }
}
const touchLogin = ref(readTouchLogin());
function useTouch(value: boolean) {
  touchLogin.value = value;
  saveTouchLogin(value);
  error.value = '';
  if (!value && keyboard.value) focusField('email');
}
const step = ref<'password' | 'code' | 'forgot'>('password');
const email = ref('');
const password = ref('');
const code = ref('');
const challenge = ref('');
const error = ref('');
const notice = ref('');
const loading = ref(false);
type Field = 'email' | 'password' | 'code';
const keyboard = ref(navigator.maxTouchPoints > 0 || window.matchMedia('(pointer: coarse)').matches);
const active = ref<Field>('email');
const fields = { email, password, code };
const inputClass = computed(() => (keyboard.value ? 'input py-3 text-lg' : 'input'));
const inputMode = computed(() => (keyboard.value ? 'none' : undefined));

async function focusField(field: Field) {
  active.value = field;
  await nextTick();
  document.getElementById(`login-${field}`)?.focus();
}

function safeRedirect() {
  const redirect = route.query.redirect;
  return typeof redirect === 'string' && redirect.startsWith('/') && !redirect.startsWith('//') ? redirect : '/';
}

async function attempt(action: () => Promise<void>) {
  error.value = '';
  loading.value = true;
  try {
    await action();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    loading.value = false;
  }
}

const submit = () =>
  attempt(async () => {
    const pending = await auth.login(email.value, password.value);
    if (pending) {
      challenge.value = pending.challenge;
      code.value = '';
      step.value = 'code';
      await focusField('code');
      return;
    }
    await router.push(safeRedirect());
  });

const submitCode = () =>
  attempt(async () => {
    await auth.loginTwoFactor(challenge.value, code.value.trim());
    await router.push(safeRedirect());
  });

const requestReset = () =>
  attempt(async () => {
    await api.post('/auth/forgot-password', { email: email.value });
    notice.value = t('login.resetSent');
    step.value = 'password';
  });

function show(value: 'password' | 'forgot') {
  error.value = '';
  notice.value = '';
  step.value = value;
  focusField('email');
}

onMounted(() => {
  if (keyboard.value && !touchLogin.value) focusField('email');
});

const afterTouchLogin = () => router.push(safeRedirect());

function typeKey(value: string) {
  fields[active.value].value += value;
}

function eraseKey() {
  fields[active.value].value = fields[active.value].value.slice(0, -1);
}

function enterKey() {
  if (loading.value) return;
  if (step.value === 'code') {
    if (code.value) submitCode();
  } else if (step.value === 'forgot') {
    if (email.value) requestReset();
  } else if (active.value === 'email') {
    focusField('password');
  } else if (email.value && password.value) {
    submit();
  } else {
    focusField(email.value ? 'password' : 'email');
  }
}
</script>

<template>
  <div class="relative flex min-h-screen flex-col bg-gradient-to-br from-indigo-800 to-violet-600">
    <LanguageSwitcher class="absolute top-4 right-4 rounded-full bg-white/90 p-1" />
    <p v-if="route.query.reason === 'idle'" class="absolute top-16 left-1/2 w-max max-w-[90vw] -translate-x-1/2 rounded-full bg-white/95 px-4 py-2 text-center text-sm text-slate-800 shadow" role="status" data-testid="idle-notice">{{ t('login.idleNotice') }}</p>
    <div class="flex flex-1 items-center justify-center px-4 py-6">
    <TouchLogin v-if="touchLogin" @done="afterTouchLogin" @password="useTouch(false)" />
    <form v-else-if="step === 'password'" class="card w-full max-w-sm space-y-4" @submit.prevent="submit">
      <h1 class="text-xl font-semibold">{{ t('login.title') }}</h1>

      <label class="block space-y-1">
        <span class="text-sm font-medium">{{ t('login.email') }}</span>
        <input id="login-email" v-model="email" :class="inputClass" :inputmode="inputMode" type="email" autocomplete="username" required @focus="active = 'email'" />
      </label>

      <label class="block space-y-1">
        <span class="text-sm font-medium">{{ t('login.password') }}</span>
        <input id="login-password" v-model="password" :class="inputClass" :inputmode="inputMode" type="password" autocomplete="current-password" required @focus="active = 'password'" />
      </label>

      <p v-if="notice" class="text-sm text-emerald-700">{{ notice }}</p>
      <p v-if="error" class="text-sm text-rose-600">{{ error }}</p>

      <button class="btn w-full" type="submit" :disabled="loading">
        {{ loading ? t('login.submitting') : t('login.submit') }}
      </button>
      <button class="btn-secondary w-full" type="button" @click="useTouch(true)">{{ t('touchLogin.useTouch') }}</button>
      <button class="w-full text-center text-sm text-indigo-600 hover:underline" type="button" @click="show('forgot')">{{ t('login.forgot') }}</button>
    </form>

    <form v-else-if="step === 'code'" class="card w-full max-w-sm space-y-4" @submit.prevent="submitCode">
      <h1 class="text-xl font-semibold">{{ t('login.twoFactorTitle') }}</h1>
      <p class="text-sm text-slate-600">{{ t('login.twoFactorText') }}</p>
      <label class="block space-y-1">
        <span class="text-sm font-medium">{{ t('login.code') }}</span>
        <input id="login-code" v-model="code" class="input text-center text-lg tracking-widest" :inputmode="inputMode ?? 'numeric'" autocomplete="one-time-code" maxlength="12" required autofocus @focus="active = 'code'" />
      </label>
      <p v-if="error" class="text-sm text-rose-600">{{ error }}</p>
      <button class="btn w-full" type="submit" :disabled="loading">{{ loading ? t('login.verifying') : t('login.confirm') }}</button>
      <button class="w-full text-center text-sm text-slate-500 hover:underline" type="button" @click="show('password')">{{ t('login.back') }}</button>
    </form>

    <form v-else class="card w-full max-w-sm space-y-4" @submit.prevent="requestReset">
      <h1 class="text-xl font-semibold">{{ t('login.resetTitle') }}</h1>
      <p class="text-sm text-slate-600">{{ t('login.resetText') }}</p>
      <label class="block space-y-1">
        <span class="text-sm font-medium">{{ t('login.email') }}</span>
        <input id="login-email" v-model="email" :class="inputClass" :inputmode="inputMode" type="email" autocomplete="username" required @focus="active = 'email'" />
      </label>
      <p v-if="error" class="text-sm text-rose-600">{{ error }}</p>
      <button class="btn w-full" type="submit" :disabled="loading">{{ t('login.sendLink') }}</button>
      <button class="w-full text-center text-sm text-slate-500 hover:underline" type="button" @click="show('password')">{{ t('login.back') }}</button>
    </form>
    </div>

    <button v-if="!touchLogin" class="mx-auto mb-2 touch-manipulation rounded-full bg-white/90 px-4 py-2 text-sm font-medium text-slate-700 ring-1 ring-white/50 hover:bg-white" type="button" :aria-pressed="keyboard" @mousedown.prevent @click="keyboard = !keyboard">
      {{ keyboard ? t('login.keyboardHide') : t('login.keyboard') }}
    </button>
    <TouchKeyboard v-if="keyboard && !touchLogin" :numeric="step === 'code'" :enter-label="step === 'code' ? t('login.confirm') : step === 'forgot' ? t('login.sendLink') : active === 'email' ? t('login.keyNext') : t('login.submit')" @key="typeKey" @backspace="eraseKey" @enter="enterKey" />
  </div>
</template>
