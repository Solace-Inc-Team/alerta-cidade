const API_BASE_URL = window.ALERTACIDADE_API_URL || 'https://alerta-cidade-api.onrender.com/api';
const API_ORIGIN = new URL(API_BASE_URL).origin;
const TOKEN_KEY = 'ac_token';
const SESSION_EXPIRED_EVENT = 'alertacidade:session-expired';
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const UPLOAD_REQUEST_TIMEOUT_MS = 120000;
let inMemoryAccessToken = null;
let supabaseSessionCleanupHandler = null;
let pendingSupabaseSessionCleanup = false;

function registerSupabaseSessionCleanupHandler(handler) {
  if (typeof handler !== 'function') {
    throw new TypeError('O handler de limpeza da sessão Supabase deve ser uma função.');
  }

  supabaseSessionCleanupHandler = handler;
  if (!pendingSupabaseSessionCleanup) return;

  pendingSupabaseSessionCleanup = false;
  supabaseSessionCleanupHandler();
}

function requestSupabaseSessionCleanup() {
  if (supabaseSessionCleanupHandler) {
    supabaseSessionCleanupHandler();
    return;
  }
  pendingSupabaseSessionCleanup = true;
}

window.registerSupabaseSessionCleanupHandler = registerSupabaseSessionCleanupHandler;

try {
  const legacyToken = localStorage.getItem(TOKEN_KEY);
  if (legacyToken && !sessionStorage.getItem(TOKEN_KEY)) {
    sessionStorage.setItem(TOKEN_KEY, legacyToken);
  }
  if (legacyToken) localStorage.removeItem(TOKEN_KEY);
} catch {
  // Private browsing modes may block browser storage; the in-memory session remains usable.
}

class ApiError extends Error {
  constructor(message, { kind = 'http', status = null, code = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

function getAccessToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY) || inMemoryAccessToken;
  } catch {
    return inMemoryAccessToken;
  }
}

function saveAccessToken(token) {
  if (!token) return;
  inMemoryAccessToken = token;
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Keep the session in memory if browser storage is unavailable.
  }
}

function clearAccessToken() {
  inMemoryAccessToken = null;
  try {
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // No persistent token exists when browser storage is unavailable.
  }
}

function apiAssetUrl(path) {
  if (!path) return null;
  try {
    return new URL(path, `${API_ORIGIN}/`).href;
  } catch {
    return path;
  }
}

async function apiFetch(endpoint, options = {}) {
  const {
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    skipAuth = false,
    ...fetchOptions
  } = options;
  let token = skipAuth ? null : getAccessToken();
  if (!skipAuth && typeof window.getSupabaseAccessToken === 'function') {
    const supabaseToken = await window.getSupabaseAccessToken();
    if (supabaseToken) {
      token = supabaseToken;
      saveAccessToken(token);
    }
  }
  const headers = new Headers(options.headers || {});
  if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);

  let body = options.body;
  if (body !== undefined && !(body instanceof FormData) && typeof body !== 'string') {
    body = JSON.stringify(body);
  }
  if (body !== undefined && !(body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const controller = new AbortController();
  const externalSignal = fetchOptions.signal;
  let timedOut = false;
  let response;
  let responseText;
  const timeoutId = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs)
    : null;
  const abortFromExternalSignal = () => controller.abort(externalSignal.reason);
  if (externalSignal) {
    if (externalSignal.aborted) abortFromExternalSignal();
    else externalSignal.addEventListener('abort', abortFromExternalSignal, { once: true });
  }

  try {
    response = await fetch(`${API_BASE_URL}${endpoint}`, {
      ...fetchOptions,
      headers,
      body,
      signal: controller.signal,
    });
    responseText = await response.text();
  } catch (error) {
    if (timedOut) {
      throw new ApiError('A requisição excedeu o tempo limite. Tente novamente.', { kind: 'timeout' });
    }
    if (externalSignal?.aborted || error?.name === 'AbortError') {
      throw new ApiError('A requisição foi cancelada.', { kind: 'aborted' });
    }
    throw new ApiError('Não foi possível conectar à API. Verifique sua conexão e tente novamente.', { kind: 'network' });
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (externalSignal) externalSignal.removeEventListener('abort', abortFromExternalSignal);
  }

  let data = null;
  if (responseText) {
    try {
      data = JSON.parse(responseText);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    if (response.status === 401) {
      if (token && getAccessToken() === token) {
        clearAccessToken();
        window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { detail: { token } }));
      }
    }
    const kind = response.status === 401 ? 'unauthorized' : response.status >= 500 ? 'server' : 'http';
    throw new ApiError(data?.message || data?.error || data?.detail || 'Erro ao comunicar com a API.', {
      kind,
      status: response.status,
      code: data?.details?.code || data?.code || null,
    });
  }
  return data;
}

async function apiRegister(credentials) {
  return apiFetch('/auth/register', { method: 'POST', body: credentials, skipAuth: true });
}

async function apiLogin(credentials) {
  const data = await apiFetch('/auth/login', {
    method: 'POST',
    body: credentials,
    skipAuth: true,
  });
  if (!data.token || !data.refreshToken || typeof window.setSupabaseBrowserSession !== 'function') {
    throw new ApiError('Não foi possível iniciar a sessão segura. Tente novamente.', { kind: 'auth' });
  }
  try {
    await window.setSupabaseBrowserSession({
      access_token: data.token,
      refresh_token: data.refreshToken,
    });
    saveAccessToken(data.token);
  } catch (error) {
    clearAccessToken();
    throw error;
  }
  return data;
}

function apiLogout() {
  clearAccessToken();
  requestSupabaseSessionCleanup();
}

async function apiMe() {
  return apiFetch('/auth/me');
}

async function apiResendConfirmation(credentials) {
  return apiFetch('/auth/resend-confirmation', {
    method: 'POST',
    body: credentials,
    skipAuth: true,
  });
}

async function apiCompleteAuthSession(token) {
  const data = await apiFetch('/auth/session', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  saveAccessToken(token);
  return data;
}

function apiClientAuthConfig() {
  return apiFetch('/auth/client-config', { method: 'GET', skipAuth: true });
}

async function apiGetDenuncias() {
  const pageSize = 100;
  const firstPage = await apiFetch(`/denuncias?page=1&pageSize=${pageSize}`);
  const pages = [firstPage.denuncias || []];
  const totalPages = Math.ceil((firstPage.total ?? pages[0].length) / pageSize);

  for (let firstPageNumber = 2; firstPageNumber <= totalPages; firstPageNumber += 4) {
    const pageNumbers = Array.from(
      { length: Math.min(4, totalPages - firstPageNumber + 1) },
      (_, index) => firstPageNumber + index
    );
    const batch = await Promise.all(pageNumbers.map(page =>
      apiFetch(`/denuncias?page=${page}&pageSize=${pageSize}`)
    ));
    pages.push(...batch.map(data => data.denuncias || []));
  }

  return pages.flat();
}

async function apiGetDenuncia(id) {
  return apiFetch(`/denuncias/${encodeURIComponent(id)}`);
}

async function apiCreateDenuncia(fields, media) {
  const body = new FormData();
  Object.entries(fields).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') body.append(key, value);
  });
  if (media) {
    const file = await mediaToFile(media);
    body.append('media', file, file.name);
  }
  return apiFetch('/denuncias/', { method: 'POST', body, timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS });
}

async function apiLikeDenuncia(id) {
  return apiFetch(`/denuncias/${encodeURIComponent(id)}/like`, { method: 'POST' });
}

async function apiConfirmResolved(id) {
  return apiFetch(`/denuncias/${encodeURIComponent(id)}/confirm-resolved`, { method: 'POST' });
}

async function apiValidateDenuncia(id) {
  return apiFetch(`/denuncias/${encodeURIComponent(id)}/validate`, { method: 'POST' });
}

async function apiRemoveDenuncia(id) {
  return apiFetch(`/denuncias/${encodeURIComponent(id)}/remove`, { method: 'POST' });
}

async function apiSetDenunciaStatus(id, status) {
  return apiFetch(`/denuncias/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { status } });
}

async function apiRespondToDenuncia(id, text) {
  return apiFetch(`/denuncias/${encodeURIComponent(id)}/respond`, { method: 'POST', body: { text } });
}

async function apiCreateComment(id, text, parentId) {
  return apiFetch(`/denuncias/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    body: { text, ...(parentId ? { parentId } : {}) },
  });
}

async function apiDeleteComment(denunciaId, commentId) {
  return apiFetch(`/denuncias/${encodeURIComponent(denunciaId)}/comments/${encodeURIComponent(commentId)}`, {
    method: 'DELETE',
  });
}

async function apiGetUsers() {
  return apiFetch('/users');
}

async function apiCreateUser(user) {
  return apiFetch('/users', { method: 'POST', body: user });
}

async function apiUpdateUserRole(id, role) {
  return apiFetch(`/users/${encodeURIComponent(id)}/role`, { method: 'PATCH', body: { role } });
}

async function apiResetUserPassword(id, password) {
  return apiFetch(`/users/${encodeURIComponent(id)}/password`, { method: 'PATCH', body: { password } });
}

async function apiDeleteUser(id) {
  return apiFetch(`/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

async function apiUpdateMyPhoto(photo) {
  const body = new FormData();
  const file = await mediaToFile(photo);
  body.append('photo', file, file.name || 'profile-photo.jpg');
  return apiFetch('/users/me/photo', { method: 'PATCH', body, timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS });
}

async function apiUpdateMyProfile(profile) {
  return apiFetch('/users/me', { method: 'PATCH', body: profile });
}

async function apiGetNotifications() {
  return apiFetch('/notifications');
}

async function apiMarkNotificationRead(id) {
  return apiFetch(`/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' });
}

async function apiMarkAllNotificationsRead() {
  return apiFetch('/notifications/read-all', { method: 'PATCH' });
}

async function mediaToFile(media) {
  if (media.file instanceof File) return media.file;
  if (media.blob instanceof Blob) {
    return new File([media.blob], media.filename || 'media.webm', {
      type: media.blob.type || (media.type === 'video' ? 'video/webm' : 'image/jpeg'),
    });
  }
  if (media.url && !media.url.startsWith('data:')) {
    throw new Error('A mídia selecionada não está mais disponível. Selecione o arquivo novamente.');
  }
  const response = await fetch(media.url);
  const blob = await response.blob();
  const ext = blob.type.includes('video') ? 'webm' : (blob.type.split('/')[1] || 'jpg');
  return new File([blob], media.filename || `media.${ext}`, {
    type: blob.type || (media.type === 'video' ? 'video/webm' : 'image/jpeg'),
  });
}
