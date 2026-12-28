const SUPABASE_JS_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.117.2/+esm';
let authClient;
let clientConfig;
let clientPromise;
let clientConfigPromise;
let localSignOutPromise;

function getSupabaseBrowserSessionMarker() {
  try {
    return sessionStorage.getItem('ac_supabase_session') === 'true';
  } catch {
    return null;
  }
}

function hasSupabaseBrowserSessionMarker() {
  return getSupabaseBrowserSessionMarker() === true;
}

function loadClientConfig() {
  if (!clientConfigPromise) {
    clientConfigPromise = Promise.resolve()
      .then(() => window.apiClientAuthConfig())
      .then(config => {
        clientConfig = config;
        return config;
      })
      .catch(error => {
        clientConfigPromise = null;
        throw error;
      });
  }
  return clientConfigPromise;
}

async function getClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      clientConfig = await loadClientConfig();
      const { createClient } = await import(SUPABASE_JS_URL);
      authClient = createClient(clientConfig.supabaseUrl, clientConfig.publishableKey, {
        auth: {
          flowType: 'pkce',
          persistSession: true,
          storage: window.sessionStorage,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      });
      return authClient;
    })().catch(error => {
      clientPromise = null;
      throw error;
    });
  }
  return clientPromise;
}

function cleanAuthUrl() {
  const url = new URL(window.location.href);
  ['auth', 'code', 'token_hash', 'type', 'error', 'error_code', 'error_description'].forEach(key => {
    url.searchParams.delete(key);
  });
  window.history.replaceState({}, document.title, `${url.pathname}${url.search}`);
}

function callbackErrorMessage(message) {
  const normalized = String(message || '').toLowerCase();
  if (normalized.includes('expired') || normalized.includes('invalid') || normalized.includes('otp')) {
    return 'O link de confirmação é inválido, expirou ou já foi utilizado. Solicite um novo e-mail.';
  }
  if (normalized.includes('access_denied') || normalized.includes('cancel')) {
    return 'A autenticação foi cancelada.';
  }
  return 'Não foi possível concluir a autenticação. Tente novamente.';
}

function dispatchAuthCallbackError(message) {
  window.dispatchEvent(new CustomEvent('alertacidade:auth-callback-error', {
    detail: { message: callbackErrorMessage(message) },
  }));
}

async function completeSession(session) {
  if (!session?.access_token) {
    throw new Error('O provedor não retornou uma sessão válida.');
  }

  try {
    await window.apiCompleteAuthSession(session.access_token);
  } catch (error) {
    try {
      await authClient.auth.signOut({ scope: 'local' });
    } catch (cleanupError) {
      console.error('Não foi possível limpar a sessão Supabase recusada pela API:', cleanupError);
    }
    throw error;
  }
  try {
    sessionStorage.setItem('ac_supabase_session', 'true');
  } catch {
    console.warn('A sessão Supabase não poderá ser renovada após recarregar a página.');
  }
  window.dispatchEvent(new CustomEvent('alertacidade:auth-session-ready'));
}

async function processAuthCallback() {
  const url = new URL(window.location.href);
  const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
  const code = url.searchParams.get('code');
  const tokenHash = url.searchParams.get('token_hash');
  const error = url.searchParams.get('error_description')
    || url.searchParams.get('error')
    || hash.get('error_description')
    || hash.get('error');
  const hasCallbackData = url.searchParams.has('auth')
    || !!code
    || !!tokenHash
    || hash.has('access_token')
    || !!error;

  if (!hasCallbackData) return;
  cleanAuthUrl();

  if (error) {
    dispatchAuthCallbackError(error);
    return;
  }

  try {
    const client = await getClient();
    let session;

    if (tokenHash) {
      const { data, error: verifyError } = await client.auth.verifyOtp({
        token_hash: tokenHash,
        type: url.searchParams.get('type') || 'signup',
      });
      if (verifyError) throw verifyError;
      session = data.session;
    } else if (code) {
      const { data, error: exchangeError } = await client.auth.exchangeCodeForSession(code);
      if (exchangeError) throw exchangeError;
      session = data.session;
    } else if (hash.has('access_token')) {
      const { data, error: sessionError } = await client.auth.setSession({
        access_token: hash.get('access_token'),
        refresh_token: hash.get('refresh_token') || '',
      });
      if (sessionError) throw sessionError;
      session = data.session;
    } else {
      const { data, error: sessionError } = await client.auth.getSession();
      if (sessionError) throw sessionError;
      session = data.session;
    }

    await completeSession(session);
  } catch (callbackError) {
    dispatchAuthCallbackError(callbackError.message);
  }
}

window.getSupabaseAccessToken = async function getSupabaseAccessToken() {
  if (!hasSupabaseBrowserSessionMarker()) return null;
  if (!authClient) {
    await getClient();
  }
  if (!hasSupabaseBrowserSessionMarker() || !authClient) return null;
  const { data, error } = await authClient.auth.getSession();
  if (error) throw error;
  if (!hasSupabaseBrowserSessionMarker()) return null;
  return data.session?.access_token || null;
};

window.setSupabaseBrowserSession = async function setSupabaseBrowserSession(session) {
  const client = await getClient();
  const { error } = await client.auth.setSession({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
  });
  if (error) throw error;
  try {
    sessionStorage.setItem('ac_supabase_session', 'true');
  } catch {
    console.warn('A sessão Supabase não poderá ser renovada após recarregar a página.');
  }
};

window.requestSupabaseEmailChange = async function requestSupabaseEmailChange(email) {
  if (!hasSupabaseBrowserSessionMarker()) throw new Error('Sua sessão expirou. Entre novamente.');
  const client = await getClient();
  const options = clientConfig.redirectUrl
    ? { emailRedirectTo: clientConfig.redirectUrl }
    : undefined;
  const { error } = await client.auth.updateUser({ email }, options);
  if (error) throw error;
};

window.updateSupabasePassword = async function updateSupabasePassword(password) {
  if (!hasSupabaseBrowserSessionMarker()) throw new Error('Sua sessão expirou. Entre novamente.');
  const client = await getClient();
  const { error } = await client.auth.updateUser({ password });
  if (error) throw error;
};

window.clearSupabaseBrowserSession = function clearSupabaseBrowserSession() {
  const sessionMarker = getSupabaseBrowserSessionMarker();
  try {
    sessionStorage.removeItem('ac_supabase_session');
  } catch {
    // The local API token is cleared independently.
  }

  if (!authClient && sessionMarker === false) return;
  if (localSignOutPromise) return;

  localSignOutPromise = (async () => {
    try {
      const client = authClient || await getClient();
      const { error } = await client.auth.signOut({ scope: 'local' });
      if (error) throw error;
    } catch (error) {
      console.error('Não foi possível encerrar a sessão local do Supabase:', error);
    } finally {
      localSignOutPromise = null;
    }
  })();
};

if (typeof window.registerSupabaseSessionCleanupHandler === 'function') {
  window.registerSupabaseSessionCleanupHandler(window.clearSupabaseBrowserSession);
}

loadClientConfig().catch(error => {
  console.error('Não foi possível carregar a configuração pública de autenticação:', error);
});

processAuthCallback().catch(error => dispatchAuthCallbackError(error.message));
