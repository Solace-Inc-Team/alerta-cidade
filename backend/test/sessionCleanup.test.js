const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const apiSource = fs.readFileSync(
  path.join(__dirname, '../../frontend/js/api.js'),
  'utf8'
);
const authSource = fs.readFileSync(
  path.join(__dirname, '../../frontend/js/auth.js'),
  'utf8'
);

function createStorage(initialValues = {}) {
  const values = new Map(Object.entries(initialValues));
  return {
    getItem(key) {
      return values.get(key) || null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

class HeadersMock {
  constructor(initialValues = {}) {
    this.values = new Map(
      Object.entries(initialValues).map(([key, value]) => [key.toLowerCase(), value])
    );
  }

  has(key) {
    return this.values.has(key.toLowerCase());
  }

  set(key, value) {
    this.values.set(key.toLowerCase(), value);
  }

  get(key) {
    return this.values.get(key.toLowerCase()) || null;
  }
}

function createBootstrapScenario(apiClientAuthConfig) {
  const listeners = new Map();
  const loggedErrors = [];
  const sessionStorage = createStorage({
    ac_token: 'expired-token',
    ac_supabase_session: 'true',
  });
  const window = {
    location: { href: 'https://alertacidade.example.test/' },
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    dispatchEvent(event) {
      listeners.get(event.type)?.(event);
      return true;
    },
    history: { replaceState() {} },
    apiClientAuthConfig,
  };
  const context = {
    AbortController,
    Headers: HeadersMock,
    URL,
    clearTimeout,
    console: { error(...args) { loggedErrors.push(args); } },
    fetch: async (_url, options) => {
      assert.equal(options.headers.get('authorization'), 'Bearer expired-token');
      return {
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ message: 'Token expirado.' }),
      };
    },
    localStorage: createStorage(),
    sessionStorage,
    setTimeout,
    window,
    CustomEvent: class CustomEvent {
      constructor(type, options = {}) {
        this.type = type;
        this.detail = options.detail;
      }
    },
  };

  vm.createContext(context);
  vm.runInContext(apiSource, context, { filename: 'frontend/js/api.js' });

  window.addEventListener('alertacidade:session-expired', () => context.apiLogout());
  return { context, loggedErrors, sessionStorage, window };
}

async function triggerBootstrap401({ context, sessionStorage }) {
  await assert.rejects(
    context.apiFetch('/auth/me', { timeoutMs: 0 }),
    error => error.status === 401
  );
  assert.equal(sessionStorage.getItem('ac_token'), null);
}

function loadAuthModule(context) {
  vm.runInContext(authSource, context, { filename: 'frontend/js/auth.js' });
}

test('401 during bootstrap queues Supabase cleanup until auth registers its handler', async () => {
  const scenario = createBootstrapScenario(async () => ({
    supabaseUrl: 'https://auth.example.test',
    publishableKey: 'test-publishable-key',
    googleOAuthEnabled: false,
    redirectUrl: null,
  }));
  const { context, sessionStorage, window } = scenario;
  let resolveSignOut;
  let signOutScope;
  let supabaseCleanupCalls = 0;
  const signOutObserved = new Promise(resolve => {
    resolveSignOut = resolve;
  });

  await triggerBootstrap401(scenario);
  assert.equal(sessionStorage.getItem('ac_supabase_session'), 'true');

  const registerCleanupHandler = window.registerSupabaseSessionCleanupHandler;
  window.__mockAuthClient = {
    auth: {
      async signOut(options) {
        supabaseCleanupCalls += 1;
        signOutScope = options.scope;
        resolveSignOut();
        return { error: null };
      },
    },
  };
  window.registerSupabaseSessionCleanupHandler = handler => {
    vm.runInContext('authClient = window.__mockAuthClient', context);
    registerCleanupHandler(handler);
  };

  loadAuthModule(context);
  await signOutObserved;
  assert.equal(supabaseCleanupCalls, 1);
  assert.equal(signOutScope, 'local');
  assert.equal(sessionStorage.getItem('ac_supabase_session'), null);
});

test('failed Supabase client initialization is caught and does not restore cleared session markers', async () => {
  let configCalls = 0;
  const scenario = createBootstrapScenario(async () => {
    configCalls += 1;
    throw new Error('test configuration failure');
  });

  await triggerBootstrap401(scenario);
  loadAuthModule(scenario.context);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(configCalls, 1);
  assert.equal(scenario.sessionStorage.getItem('ac_supabase_session'), null);
  assert.ok(scenario.loggedErrors.length > 0);
});

test('Supabase signOut failures are caught without retrying or restoring the API token', async () => {
  const scenario = createBootstrapScenario(async () => ({
    supabaseUrl: 'https://auth.example.test',
    publishableKey: 'test-publishable-key',
    googleOAuthEnabled: false,
    redirectUrl: null,
  }));
  let resolveSignOut;
  let signOutCalls = 0;
  const signOutObserved = new Promise(resolve => {
    resolveSignOut = resolve;
  });

  await triggerBootstrap401(scenario);
  const registerCleanupHandler = scenario.window.registerSupabaseSessionCleanupHandler;
  scenario.window.__mockAuthClient = {
    auth: {
      async signOut() {
        signOutCalls += 1;
        resolveSignOut();
        return { error: new Error('test signOut failure') };
      },
    },
  };
  scenario.window.registerSupabaseSessionCleanupHandler = handler => {
    vm.runInContext('authClient = window.__mockAuthClient', scenario.context);
    registerCleanupHandler(handler);
  };

  loadAuthModule(scenario.context);
  await signOutObserved;
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(signOutCalls, 1);
  assert.equal(scenario.sessionStorage.getItem('ac_token'), null);
  assert.equal(scenario.sessionStorage.getItem('ac_supabase_session'), null);
  assert.ok(scenario.loggedErrors.length > 0);
});

test('auth configuration remains available without exposing Google OAuth in the frontend', async () => {
  const scenario = createBootstrapScenario(async () => ({
    supabaseUrl: 'https://auth.example.test',
    publishableKey: 'test-publishable-key',
    googleOAuthEnabled: true,
    redirectUrl: 'https://app.example.test/',
  }));

  loadAuthModule(scenario.context);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(
    vm.runInContext('clientConfig.supabaseUrl', scenario.context),
    'https://auth.example.test'
  );
  assert.equal(vm.runInContext('typeof window.startGoogleOAuth', scenario.context), 'undefined');
});
