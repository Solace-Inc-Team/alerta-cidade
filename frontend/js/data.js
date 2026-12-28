const CATEGORIES = {
  buraco: { label: 'Buraco na via', icon: '🕳️' },
  iluminacao: { label: 'Iluminação', icon: '💡' },
  semaforo: { label: 'Semáforo', icon: '🚦' },
  lixo: { label: 'Lixo / Entulho', icon: '🗑️' },
  seguranca: { label: 'Segurança', icon: '🛡️' },
};

const STATUSES = {
  aberto: { label: 'Aberto', cls: 'st-aberto' },
  em_analise: { label: 'Em análise', cls: 'st-analise' },
  em_andamento: { label: 'Em andamento', cls: 'st-andamento' },
  resolvido: { label: 'Resolvido', cls: 'st-resolvido' },
  rejeitado: { label: 'Rejeitado', cls: 'st-rejeitado' },
};

const ROLE_LABELS = {
  cidadao: 'Cidadão',
  moderador: 'Moderador',
  admin: 'Administrador',
  superadmin: 'Super Admin',
};

const DRAFT_TTL_MS = 30 * 60 * 1000;
const DRAFT_PREFIX = 'ac_draft_';
const DRAFT_MEDIA_DB = 'alertacidade-drafts';
const DRAFT_MEDIA_STORE = 'media';
let draftMediaDbPromise;
['ac_users', 'ac_denuncias', 'ac_session', 'ac_notifications', 'ac_current_user', 'ac_access_token']
  .forEach(key => localStorage.removeItem(key));
let usersCache = [];
let denunciasCache = [];
let notificationsCache = [];
let signedInUser = null;
let usersLoaded = false;
let sessionVersion = 0;

function formatDate(iso) {
  const date = new Date(iso);
  return `${date.toLocaleDateString('pt-BR')} às ${date.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}

function escapeHTML(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function toUiEnum(value) {
  return String(value || '').toLowerCase();
}

function toApiEnum(value) {
  return String(value || '').toUpperCase();
}

function normalizeUser(user) {
  if (!user) return null;
  const role = toUiEnum(user.role);
  const photo = apiAssetUrl(user.photoUrl || user.photo_url || user.photo || null);
  return {
    ...user,
    role,
    email: user.email || user.authUser?.email || '',
    bio: user.bio || '',
    createdAt: user.createdAt || user.created_at || null,
    photo,
    photoUrl: photo,
  };
}

function normalizeComment(comment) {
  const author = comment.author || comment.profiles || {};
  return {
    id: comment.id,
    parentId: comment.parentId || comment.parent_id || null,
    authorId: comment.authorId || comment.user_id || author.id,
    authorName: comment.authorName || author.name || 'Usuário',
    authorPhoto: apiAssetUrl(author.photoUrl || author.photo_url || null),
    text: comment.text || comment.content || '',
    createdAt: comment.createdAt || comment.created_at,
  };
}

function normalizeDenuncia(raw, comments) {
  const author = raw.author || {};
  const media = raw.media || null;
  const likesCount = Number(raw.likesCount || 0);
  const liked = !!raw.likedByMe;
  return {
    id: raw.id,
    title: raw.title,
    description: raw.description,
    category: toUiEnum(raw.category),
    location: raw.location,
    latitude: raw.latitude ?? null,
    longitude: raw.longitude ?? null,
    status: toUiEnum(raw.status),
    validated: !!raw.validated,
    removido: !!raw.removed,
    confirmedResolved: !!raw.confirmedResolved,
    createdAt: raw.createdAt,
    authorId: raw.authorId || author.id,
    authorName: author.name || raw.authorName || 'Usuário',
    authorPhoto: apiAssetUrl(author.photoUrl || author.photo_url || null),
    media: media ? {
      ...media,
      type: toUiEnum(media.type),
      url: apiAssetUrl(media.url),
    } : null,
    likesCount,
    likedByMe: liked,
    comments: (comments || []).map(normalizeComment),
    commentsCount: raw.commentsCount || (comments || []).length,
    officialResponse: raw.officialResponse ? {
      ...raw.officialResponse,
      authorName: raw.officialResponse.authorName || raw.officialResponse.author?.name || 'Equipe responsável',
      date: raw.officialResponse.createdAt || raw.officialResponse.date,
    } : null,
  };
}

function currentUser() {
  return signedInUser;
}

function getUsers() {
  return usersCache;
}

function getDenuncias() {
  return denunciasCache;
}

function getDenunciaById(id) {
  return denunciasCache.find(denuncia => denuncia.id === id) || null;
}

function findUserById(id) {
  return usersCache.find(user => user.id === id) || (signedInUser?.id === id ? signedInUser : null);
}

function getUserNotifications(userId) {
  return notificationsCache.filter(notification => notification.userId === userId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function unreadCountFor(userId) {
  return getUserNotifications(userId).filter(notification => !notification.read).length;
}

async function refreshDenuncias() {
  const requestVersion = sessionVersion;
  const rows = await apiGetDenuncias();
  if (requestVersion !== sessionVersion) return denunciasCache;
  denunciasCache = rows.map(row => normalizeDenuncia(row));
  return denunciasCache;
}

async function refreshDenuncia(id) {
  const requestVersion = sessionVersion;
  const { denuncia, comments } = await apiGetDenuncia(id);
  if (requestVersion !== sessionVersion) return null;
  const normalized = normalizeDenuncia(denuncia, comments || []);
  const index = denunciasCache.findIndex(item => item.id === id);
  if (index < 0) denunciasCache.unshift(normalized);
  else denunciasCache[index] = normalized;
  return normalized;
}

async function refreshNotifications() {
  if (!signedInUser) {
    notificationsCache = [];
    return [];
  }
  const requestVersion = sessionVersion;
  const data = await apiGetNotifications();
  if (requestVersion !== sessionVersion) return notificationsCache;
  notificationsCache = (data.notifications || []).map(item => ({
    ...item,
    userId: item.userId || item.user_id,
    denunciaId: item.denunciaId || item.denuncia_id || '',
    createdAt: item.createdAt || item.created_at,
  }));
  return notificationsCache;
}

async function refreshUsers() {
  const requestVersion = sessionVersion;
  const data = await apiGetUsers();
  if (requestVersion !== sessionVersion) return usersCache;
  usersCache = (data.users || []).map(normalizeUser);
  usersLoaded = true;
  return usersCache;
}

async function refreshAuthenticatedData() {
  if (!signedInUser) return;
  const requestVersion = sessionVersion;
  const tasks = [refreshDenuncias(), refreshNotifications()];
  if (signedInUser.role === 'superadmin') tasks.push(refreshUsers());
  await Promise.all(tasks);
  if (requestVersion !== sessionVersion) return;
}

async function initializeData() {
  const token = getAccessToken();
  if (!token) {
    if (signedInUser) logout();
    return { status: 'unauthenticated' };
  }
  const requestVersion = sessionVersion;
  try {
    const data = await apiMe();
    if (requestVersion !== sessionVersion || getAccessToken() !== token) {
      return { status: signedInUser ? 'authenticated' : 'unauthenticated' };
    }
    const user = normalizeUser(data?.user);
    if (!user) {
      return { status: 'indeterminate', error: new Error('A API retornou dados inválidos para a sessão.') };
    }
    signedInUser = user;
    sessionVersion += 1;
    return { status: 'authenticated', user };
  } catch (error) {
    if (requestVersion !== sessionVersion || getAccessToken() !== token) {
      return { status: signedInUser ? 'authenticated' : 'unauthenticated' };
    }
    if (error?.status !== 401 && error?.kind !== 'unauthorized') {
      return { status: 'indeterminate', error };
    }
    apiLogout();
    signedInUser = null;
    usersCache = [];
    denunciasCache = [];
    notificationsCache = [];
    usersLoaded = false;
    sessionVersion += 1;
    return { status: 'unauthenticated', error };
  }
}

function draftKey(userId) {
  return `${DRAFT_PREFIX}${userId}`;
}

function getDraft(userId) {
  try {
    const draft = JSON.parse(localStorage.getItem(draftKey(userId)) || 'null');
    if (!draft) return null;
    if (Date.now() - draft.savedAt > DRAFT_TTL_MS) {
      clearDraft(userId);
      return null;
    }
    return draft;
  } catch {
    return null;
  }
}

function saveDraft(userId, draft) {
  const { media, ...fields } = draft;
  const legacyMedia = media?.url?.startsWith('data:') ? { media } : {};
  localStorage.setItem(draftKey(userId), JSON.stringify({
    ...fields,
    hasMedia: Object.prototype.hasOwnProperty.call(draft, 'media')
      ? !!media
      : fields.hasMedia === true,
    ...legacyMedia,
    savedAt: Date.now(),
  }));
}

function clearDraft(userId) {
  localStorage.removeItem(draftKey(userId));
  saveDraftMedia(userId, null).catch(error => console.error('Não foi possível limpar a mídia do rascunho:', error));
}

function openDraftMediaDb() {
  if (!draftMediaDbPromise) {
    if (!window.indexedDB) {
      return Promise.reject(new Error('Este navegador não oferece armazenamento de mídia para rascunhos.'));
    }
    const openingPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DRAFT_MEDIA_DB, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(DRAFT_MEDIA_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Não foi possível abrir o armazenamento de rascunhos.'));
    });
    const retryablePromise = openingPromise.catch(error => {
      if (draftMediaDbPromise === retryablePromise) draftMediaDbPromise = undefined;
      throw error;
    });
    draftMediaDbPromise = retryablePromise;
  }
  return draftMediaDbPromise;
}

function readDraftMedia(userId) {
  return openDraftMediaDb().then(db => new Promise((resolve, reject) => {
    const request = db.transaction(DRAFT_MEDIA_STORE, 'readonly')
      .objectStore(DRAFT_MEDIA_STORE)
      .get(userId);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error('Não foi possível ler a mídia do rascunho.'));
  }));
}

function saveDraftMedia(userId, media) {
  return openDraftMediaDb().then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction(DRAFT_MEDIA_STORE, 'readwrite');
    const store = transaction.objectStore(DRAFT_MEDIA_STORE);
    if (media && media.blob) {
      store.put({
        blob: media.blob,
        type: media.type,
        filename: media.filename || '',
        durationSeconds: media.durationSeconds || null,
      }, userId);
    } else {
      store.delete(userId);
    }
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Não foi possível salvar a mídia do rascunho.'));
    transaction.onabort = () => reject(transaction.error || new Error('O salvamento da mídia do rascunho foi cancelado.'));
  }));
}

async function loadDraftMedia(userId, legacyMedia) {
  let storedMedia = await readDraftMedia(userId);
  if (!storedMedia && legacyMedia?.url?.startsWith('data:')) {
    const response = await fetch(legacyMedia.url);
    if (!response.ok) throw new Error('Não foi possível recuperar a mídia do rascunho antigo.');
    const blob = await response.blob();
    storedMedia = {
      blob,
      type: legacyMedia.type,
      filename: legacyMedia.filename || '',
      durationSeconds: legacyMedia.durationSeconds || null,
    };
    await saveDraftMedia(userId, storedMedia);
    clearLegacyDraftMedia(userId, legacyMedia.url);
  }

  if (!storedMedia) return null;
  return {
    ...storedMedia,
    url: URL.createObjectURL(storedMedia.blob),
  };
}

function clearLegacyDraftMedia(userId, legacyMediaUrl) {
  const key = draftKey(userId);
  const draft = JSON.parse(localStorage.getItem(key) || 'null');
  if (!draft || draft.media?.url !== legacyMediaUrl) return;
  delete draft.media;
  draft.hasMedia = true;
  localStorage.setItem(key, JSON.stringify(draft));
}

function validationError(message) {
  return { ok: false, msg: message };
}

async function registerCitizen({ name, email, password }) {
  name = (name || '').trim();
  email = (email || '').trim().toLowerCase();
  if (!name || !email || !password) return validationError('Preencha todos os campos.');
  if (password.length < 6) return validationError('A senha deve ter ao menos 6 caracteres.');
  try {
    const result = await apiRegister({ name, email, password });
    signedInUser = null;
    usersCache = [];
    sessionVersion += 1;
    return { ok: true, needsConfirmation: true, message: result.message };
  } catch (error) {
    return validationError(error.message);
  }
}

async function login({ email, password }) {
  email = (email || '').trim().toLowerCase();
  if (!email || !password) return validationError('Preencha e-mail e senha.');
  try {
    const result = await apiLogin({ email, password });
    signedInUser = normalizeUser(result.user);
    usersCache = [signedInUser];
    sessionVersion += 1;
    return { ok: true, user: signedInUser };
  } catch (error) {
    return { ...validationError(error.message), code: error.code };
  }
}

async function resendConfirmation({ email }) {
  email = (email || '').trim().toLowerCase();
  if (!email) return validationError('Informe seu e-mail para solicitar o reenvio.');
  try {
    const result = await apiResendConfirmation({ email });
    return { ok: true, message: result.message };
  } catch (error) {
    return validationError(error.message);
  }
}

function logout() {
  apiLogout();
  signedInUser = null;
  usersCache = [];
  denunciasCache = [];
  notificationsCache = [];
  usersLoaded = false;
  sessionVersion += 1;
}

async function createUserByAdmin({ name, email, password, role }) {
  name = (name || '').trim();
  email = (email || '').trim().toLowerCase();
  role = (role || 'admin').toLowerCase();
  if (!name || !email || !password) return validationError('Preencha todos os campos.');
  if (password.length < 6) return validationError('A senha deve ter ao menos 6 caracteres.');
  if (!['admin', 'moderador', 'superadmin'].includes(role)) return validationError('Função inválida.');
  try {
    const { user, emailConfirmationRequired } = await apiCreateUser({
      name, email, password, role: toApiEnum(role),
    });
    const normalized = normalizeUser(user);
    usersCache = [normalized, ...usersCache.filter(item => item.id !== normalized.id)];
    return { ok: true, user: normalized, emailConfirmationRequired };
  } catch (error) {
    return validationError(error.message);
  }
}

async function resetUserPassword(userId, newPassword) {
  if (!newPassword || newPassword.length < 6) return validationError('A senha deve ter ao menos 6 caracteres.');
  try {
    await apiResetUserPassword(userId, newPassword);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function deleteUserByAdmin(userId) {
  if (!signedInUser || signedInUser.role !== 'superadmin') {
    return validationError('Apenas o super administrador pode remover contas.');
  }
  if (signedInUser.id === userId) {
    return validationError('Não é possível remover a própria conta.');
  }
  try {
    const result = await apiDeleteUser(userId);
    usersCache = usersCache.filter(user => user.id !== userId);
    return { ok: true, cleanupWarning: result.cleanupWarning || null };
  } catch (error) {
    return validationError(error.message);
  }
}

async function updateUserRole(userId, role) {
  if (!['cidadao', 'moderador', 'admin', 'superadmin'].includes(role)) {
    return validationError('Função inválida.');
  }
  try {
    const { user } = await apiUpdateUserRole(userId, toApiEnum(role));
    const normalized = normalizeUser(user);
    usersCache = usersCache.map(item => item.id === userId ? normalized : item);
    return { ok: true, user: normalized };
  } catch (error) {
    return validationError(error.message);
  }
}

async function updateUserPhoto(userId, photoData) {
  if (!signedInUser || signedInUser.id !== userId) return validationError('Sessão expirada.');
  try {
    const { user } = await apiUpdateMyPhoto(photoData);
    signedInUser = normalizeUser(user);
    usersCache = usersCache.map(item => item.id === userId ? signedInUser : item);
    return { ok: true, user: signedInUser };
  } catch (error) {
    return validationError(error.message);
  }
}

async function updateMyProfile({ name, bio }) {
  if (!signedInUser) return validationError('Sessão expirada.');
  try {
    const { user } = await apiUpdateMyProfile({ name: name.trim(), bio: bio.trim() });
    signedInUser = normalizeUser(user);
    usersCache = usersCache.map(item => item.id === signedInUser.id ? signedInUser : item);
    return { ok: true, user: signedInUser };
  } catch (error) {
    return validationError(error.message);
  }
}

async function requestMyEmailChange(email) {
  if (!signedInUser) return validationError('Sessão expirada.');
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return validationError('Informe o novo e-mail.');
  if (normalizedEmail === signedInUser.email.trim().toLowerCase()) {
    return validationError('Esse já é o e-mail atual da conta.');
  }
  if (typeof window.requestSupabaseEmailChange !== 'function') {
    return validationError('O serviço de autenticação ainda está carregando. Tente novamente.');
  }
  try {
    await window.requestSupabaseEmailChange(normalizedEmail);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function updateMyPassword(password) {
  if (!signedInUser) return validationError('Sessão expirada.');
  if (typeof window.updateSupabasePassword !== 'function') {
    return validationError('O serviço de autenticação ainda está carregando. Tente novamente.');
  }
  try {
    await window.updateSupabasePassword(password);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function createDenuncia({ title, description, category, location, latitude, longitude, media }) {
  if (!signedInUser) return validationError('Sessão expirada.');
  if (!title.trim() || !description.trim() || !category || !location.trim()) {
    return validationError('Preencha todos os campos obrigatórios.');
  }
  try {
    const data = await apiCreateDenuncia({
      title: title.trim(),
      description: description.trim(),
      category: toApiEnum(category),
      location: location.trim(),
      latitude,
      longitude,
    }, media);
    const denuncia = normalizeDenuncia(data.denuncia);
    denunciasCache.unshift(denuncia);
    return { ok: true, denuncia };
  } catch (error) {
    return validationError(error.message);
  }
}

async function toggleLike(id) {
  try {
    const result = await apiLikeDenuncia(id);
    const denuncia = getDenunciaById(id);
    if (denuncia) {
      denuncia.likesCount = result.likesCount;
      denuncia.likedByMe = !!result.liked;
    }
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function addComment(id, text, parentId) {
  if (!text.trim()) return validationError('Escreva um comentário.');
  try {
    await apiCreateComment(id, text.trim(), parentId);
    await Promise.all([refreshDenuncia(id), refreshNotifications()]);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function removeComment(denunciaId, commentId) {
  try {
    await apiDeleteComment(denunciaId, commentId);
    await refreshDenuncia(denunciaId);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function moderateValidate(id) {
  try {
    await apiValidateDenuncia(id);
    await Promise.all([refreshDenuncia(id), refreshNotifications()]);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function moderateRemove(id) {
  try {
    await apiRemoveDenuncia(id);
    denunciasCache = denunciasCache.filter(item => item.id !== id);
    await refreshNotifications();
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function adminSetStatus(id, status) {
  try {
    await apiSetDenunciaStatus(id, toApiEnum(status));
    await Promise.all([refreshDenuncia(id), refreshNotifications()]);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function adminRespond(id, text) {
  if (!text.trim()) return validationError('Escreva uma resposta antes de publicar.');
  try {
    await apiRespondToDenuncia(id, text.trim());
    await Promise.all([refreshDenuncia(id), refreshNotifications()]);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function citizenConfirmResolved(id) {
  try {
    await apiConfirmResolved(id);
    await refreshDenuncia(id);
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function markOneRead(id) {
  try {
    await apiMarkNotificationRead(id);
    const notification = notificationsCache.find(item => item.id === id);
    if (notification) notification.read = true;
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}

async function markAllRead() {
  try {
    await apiMarkAllNotificationsRead();
    notificationsCache.forEach(item => { item.read = true; });
    return { ok: true };
  } catch (error) {
    return validationError(error.message);
  }
}
