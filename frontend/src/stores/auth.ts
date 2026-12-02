import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '@/services/api';
import type { AuthUser } from '@/types';
import { clearActivity, idleExpired, markActivity } from '@/utils/idle';

interface Session {
  accessToken: string;
  refreshToken: string;
  user: AuthUser;
}

const STORAGE_KEY = 'mavie-hgest-session';

function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

function initialSession(): Session | null {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
  const stored = loadSession();
  if (stored && idleExpired()) {
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {}
    clearActivity();
    void api.post('/auth/logout', { refreshToken: stored.refreshToken }).catch(() => undefined);
    return null;
  }
  return stored;
}

export const useAuthStore = defineStore('auth', () => {
  const session = ref<Session | null>(initialSession());

  const accessToken = computed(() => session.value?.accessToken ?? null);
  const user = computed(() => session.value?.user ?? null);
  const isAuthenticated = computed(() => session.value !== null);
  const isManager = computed(() => user.value?.role === 'ADMIN' || user.value?.role === 'MANAGER');
  const isCashier = computed(() => user.value?.role === 'CASHIER');

  function setSession(value: Session | null) {
    const fresh = !session.value;
    session.value = value;
    try {
      if (value) {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(value));
        if (fresh) markActivity();
      } else {
        sessionStorage.removeItem(STORAGE_KEY);
        clearActivity();
      }
    } catch {}
  }

  async function login(email: string, password: string) {
    const { data } = await api.post<Session | { twoFactorRequired: true; challenge: string }>('/auth/login', { email, password });
    if ('twoFactorRequired' in data) return { challenge: data.challenge };
    setSession(data);
    return null;
  }

  async function loginPin(userId: number, pin: string) {
    const { data } = await api.post<Session>('/auth/login/pin', { userId, pin });
    setSession(data);
  }

  async function loginTwoFactor(challenge: string, code: string) {
    const { data } = await api.post<Session>('/auth/login/2fa', { challenge, code });
    setSession(data);
  }

  async function refreshPermissions() {
    if (!session.value) return;
    try {
      const { data } = await api.get<AuthUser>('/auth/me');
      if (session.value) setSession({ ...session.value, user: { ...session.value.user, role: data.role, permissions: data.permissions } });
    } catch {
      return;
    }
  }

  function adoptNewerSession(usedRefreshToken: string) {
    const stored = loadSession();
    if (stored && stored.refreshToken !== usedRefreshToken) {
      session.value = stored;
      return true;
    }
    return false;
  }

  async function refresh(): Promise<'ok' | 'expired' | 'unavailable'> {
    if (!session.value) {
      return 'expired';
    }
    const used = session.value.refreshToken;
    if (adoptNewerSession(used)) {
      return 'ok';
    }
    try {
      const { data } = await api.post<Session>('/auth/refresh', { refreshToken: used });
      setSession(data);
      return 'ok';
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status;
      if (status === 401 || status === 400) {
        for (let attempt = 0; attempt < 10; attempt++) {
          if (adoptNewerSession(used)) {
            return 'ok';
          }
          await new Promise((done) => setTimeout(done, 200));
        }
        setSession(null);
        return 'expired';
      }
      return 'unavailable';
    }
  }


  async function logout() {
    await api.post('/auth/logout', { refreshToken: session.value?.refreshToken }).catch(() => undefined);
    setSession(null);
  }

  return { accessToken, user, isAuthenticated, isManager, isCashier, login, loginPin, loginTwoFactor, refreshPermissions, refresh, logout };
});
