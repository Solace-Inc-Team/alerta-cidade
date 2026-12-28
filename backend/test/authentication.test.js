const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL = 'postgresql://unit-test:unit-test@localhost:5432/unit_test';
process.env.JWT_SECRET = 'unit-test-only';
process.env.SUPABASE_URL = 'https://unit-test.supabase.co';
process.env.SUPABASE_PUBLISHABLE_KEY = 'unit-test-publishable-key';
process.env.SUPABASE_SECRET_KEY = 'unit-test-secret-key';
process.env.AUTH_REDIRECT_URL = 'https://alertacidade.example.test/?auth=confirm';

const supabase = require('../src/config/supabase');
const { getSupabaseAdmin } = require('../src/config/supabaseAdmin');
const prisma = require('../src/config/prisma');
const authController = require('../src/controllers/authController');
const userController = require('../src/controllers/userController');
const { authenticate } = require('../src/middlewares/auth');
const {
  EMAIL_VERIFICATION_FLAG,
  sendSignupConfirmation,
} = require('../src/services/emailVerificationService');

function responseMock() {
  return {
    statusCode: 200,
    body: null,
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function authUser(overrides = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'person@example.test',
    email_confirmed_at: null,
    app_metadata: {},
    user_metadata: { name: 'Pessoa Teste' },
    ...overrides,
  };
}

function stubMethod(t, target, methodName, implementation) {
  const original = target[methodName];
  target[methodName] = implementation;
  t.after(() => {
    target[methodName] = original;
  });
}

test('legacy unconfirmed users can still log in', async t => {
  const user = authUser();
  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));
  stubMethod(t, prisma.user, 'findUnique', async () => ({
    id: user.id,
    name: 'Pessoa Teste',
    role: 'cidadao',
    photo_url: null,
  }));

  const res = responseMock();
  await authController.login({
    validated: { body: { email: user.email, password: 'valid-test-password' } },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.token, 'test-token');
});

test('new unconfirmed users are denied at login and protected API middleware', async t => {
  const user = authUser({
    app_metadata: { [EMAIL_VERIFICATION_FLAG]: true },
  });
  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));

  await assert.rejects(
    authController.login({
      validated: { body: { email: user.email, password: 'valid-test-password' } },
    }, responseMock()),
    error => error.statusCode === 403 && error.details?.code === 'EMAIL_CONFIRMATION_REQUIRED'
  );

  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user },
    error: null,
  }));
  await assert.rejects(
    authenticate({ headers: { authorization: 'Bearer test-token' } }, {}, () => {}),
    error => error.statusCode === 403 && error.details?.code === 'EMAIL_CONFIRMATION_REQUIRED'
  );
});

test('confirmed new users can complete the session and receive a profile', async t => {
  const user = authUser({
    email_confirmed_at: new Date().toISOString(),
    app_metadata: {
      [EMAIL_VERIFICATION_FLAG]: true,
      initial_role: 'cidadao',
    },
  });
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user },
    error: null,
  }));
  stubMethod(t, prisma.user, 'findUnique', async () => null);
  stubMethod(t, prisma.user, 'create', async ({ data }) => ({
    ...data,
    photo_url: null,
  }));

  const res = responseMock();
  await authController.completeAuthSession({
    headers: { authorization: 'Bearer test-token' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.user.id, user.id);
  assert.equal(res.body.user.role, 'cidadao');
});

test('invalid bearer tokens cannot pass protected API authentication', async t => {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: null },
    error: new Error('invalid token'),
  }));

  await assert.rejects(
    authenticate({ headers: { authorization: 'Bearer invalid-token' } }, {}, () => {}),
    error => error.statusCode === 401
  );
});

test('public registration creates pending Auth identities and marks them server-side', async t => {
  const admin = getSupabaseAdmin();
  let attributes;
  stubMethod(t, admin.auth.admin, 'createUser', async input => {
    attributes = input;
    return { data: { user: authUser() }, error: null };
  });
  stubMethod(t, prisma.user, 'upsert', async ({ create }) => ({
    ...create,
    photo_url: null,
  }));
  t.mock.method(supabase.auth, 'resend', async () => ({
    data: {},
    error: null,
  }));

  const res = responseMock();
  await authController.register({
    validated: {
      body: {
        email: 'person@example.test',
        password: 'valid-test-password',
        name: 'Pessoa Teste',
      },
    },
  }, res);

  assert.equal(attributes.email_confirm, false);
  assert.equal(attributes.app_metadata[EMAIL_VERIFICATION_FLAG], true);
  assert.equal(attributes.user_metadata.name, 'Pessoa Teste');
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.emailConfirmationRequired, true);
});

test('administrator-created users are confirmed without the email verification marker', async t => {
  const admin = getSupabaseAdmin();
  const createdAuthUser = authUser({ email: 'admin@example.test' });
  let attributes;
  let profileInput;
  t.mock.method(admin.auth.admin, 'createUser', async input => {
    attributes = input;
    return { data: { user: createdAuthUser }, error: null };
  });
  stubMethod(t, prisma.user, 'upsert', async input => {
    profileInput = input;
    return {
      id: input.create.id,
      name: input.create.name,
      role: input.create.role,
      photo_url: null,
    };
  });

  const res = responseMock();
  await userController.createUser({
    validated: {
      body: {
        name: 'Admin Criado',
        email: createdAuthUser.email,
        password: 'valid-test-password',
        role: 'admin',
      },
    },
  }, res);

  assert.equal(attributes.email_confirm, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(attributes, 'app_metadata'),
    false
  );
  assert.notEqual(attributes.app_metadata?.[EMAIL_VERIFICATION_FLAG], true);
  assert.equal(profileInput.where.id, createdAuthUser.id);
  assert.equal(profileInput.create.id, createdAuthUser.id);
  assert.equal(profileInput.create.role, 'admin');
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.user.role, 'admin');
  assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'emailConfirmationRequired'), false);
});

test('administrator profile creation failure deletes the Auth identity and rethrows the error', async t => {
  const admin = getSupabaseAdmin();
  const createdAuthUser = authUser();
  const profileError = new Error('profile creation failed');
  let deletedUserId;
  t.mock.method(admin.auth.admin, 'createUser', async () => ({
    data: { user: createdAuthUser },
    error: null,
  }));
  t.mock.method(admin.auth.admin, 'deleteUser', async id => {
    deletedUserId = id;
    return { data: {}, error: null };
  });
  stubMethod(t, prisma.user, 'upsert', async () => {
    throw profileError;
  });

  await assert.rejects(
    userController.createUser({
      validated: {
        body: {
          name: 'Admin Criado',
          email: createdAuthUser.email,
          password: 'valid-test-password',
          role: 'moderador',
        },
      },
    }, responseMock()),
    error => error === profileError
  );
  assert.equal(deletedUserId, createdAuthUser.id);
});

test('confirmation resend delegates delivery to Supabase with the configured callback', async t => {
  let request;
  t.mock.method(supabase.auth, 'resend', async input => {
    request = input;
    return { data: {}, error: null };
  });

  await sendSignupConfirmation('person@example.test');

  assert.equal(request.type, 'signup');
  assert.equal(request.email, 'person@example.test');
  assert.equal(request.options.emailRedirectTo, process.env.AUTH_REDIRECT_URL);
});

test('resend does not send to legacy unconfirmed accounts', async t => {
  const user = authUser();
  let resendCalled = false;
  let adminLookupCalled = false;
  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));
  t.mock.method(getSupabaseAdmin().auth.admin, 'getUserById', async () => {
    adminLookupCalled = true;
    return { data: { user }, error: null };
  });
  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalled = true;
    return { data: {}, error: null };
  });

  const res = responseMock();
  await authController.resendConfirmation({
    validated: { body: { email: user.email, password: 'valid-test-password' } },
  }, res);

  assert.equal(res.statusCode, 202);
  assert.equal(resendCalled, false);
  assert.equal(adminLookupCalled, false);
});

test('pending account within 60 seconds cannot resend confirmation', async t => {
  const user = authUser({
    app_metadata: { [EMAIL_VERIFICATION_FLAG]: true },
  });
  let requestedUserId;
  let resendCalled = false;
  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));
  t.mock.method(getSupabaseAdmin().auth.admin, 'getUserById', async userId => {
    requestedUserId = userId;
    return {
      data: { user: { confirmation_sent_at: new Date().toISOString() } },
      error: null,
    };
  });
  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalled = true;
    return { data: {}, error: null };
  });

  const res = responseMock();
  await assert.rejects(
    authController.resendConfirmation({
      validated: { body: { email: user.email, password: 'valid-test-password' } },
    }, res),
    error => error.statusCode === 429
  );
  assert.equal(requestedUserId, user.id);
  assert.equal(resendCalled, false);
});

test('pending account outside 60 seconds can resend confirmation', async t => {
  const user = authUser({
    app_metadata: { [EMAIL_VERIFICATION_FLAG]: true },
  });
  let requestedUserId;
  let resendCalled = false;
  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));
  t.mock.method(getSupabaseAdmin().auth.admin, 'getUserById', async userId => {
    requestedUserId = userId;
    return {
      data: { user: { confirmation_sent_at: new Date(Date.now() - 61_000).toISOString() } },
      error: null,
    };
  });
  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalled = true;
    return { data: {}, error: null };
  });

  const res = responseMock();
  await authController.resendConfirmation({
    validated: { body: { email: user.email, password: 'valid-test-password' } },
  }, res);

  assert.equal(requestedUserId, user.id);
  assert.equal(resendCalled, true);
  assert.equal(res.statusCode, 202);
});

test('Supabase admin lookup errors do not expose internal details or send email', async t => {
  const user = authUser({
    app_metadata: { [EMAIL_VERIFICATION_FLAG]: true },
  });
  const internalError = new Error('sensitive Supabase admin details');
  let resendCalled = false;
  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));
  t.mock.method(getSupabaseAdmin().auth.admin, 'getUserById', async () => ({
    data: { user: null },
    error: internalError,
  }));
  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalled = true;
    return { data: {}, error: null };
  });

  await assert.rejects(
    authController.resendConfirmation({
      validated: { body: { email: user.email, password: 'valid-test-password' } },
    }, responseMock()),
    error => error.statusCode === 503
      && !error.message.includes(internalError.message)
  );
  assert.equal(resendCalled, false);
});

test('resend fails closed when confirmation_sent_at is absent or invalid', async t => {
  const user = authUser({
    app_metadata: { [EMAIL_VERIFICATION_FLAG]: true },
  });
  const admin = getSupabaseAdmin();
  let confirmationSentAt;
  let adminLookupCalls = 0;
  let resendCalls = 0;

  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));
  t.mock.method(admin.auth.admin, 'getUserById', async () => {
    adminLookupCalls += 1;
    return {
      data: { user: confirmationSentAt === undefined
        ? {}
        : { confirmation_sent_at: confirmationSentAt } },
      error: null,
    };
  });
  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalls += 1;
    return { data: {}, error: null };
  });

  for (const timestamp of [undefined, 'not-a-timestamp']) {
    confirmationSentAt = timestamp;
    await assert.rejects(
      authController.resendConfirmation({
        validated: { body: { email: user.email, password: 'valid-test-password' } },
      }, responseMock()),
      error => error.statusCode === 503
        && error.message === 'Não foi possível verificar o reenvio. Tente novamente.'
    );
  }

  assert.equal(adminLookupCalls, 2);
  assert.equal(resendCalls, 0);
});

test('simultaneous confirmation resend requests send at most one email per process', async t => {
  const user = authUser({
    app_metadata: { [EMAIL_VERIFICATION_FLAG]: true },
  });
  let adminLookupCalls = 0;
  let resendCalls = 0;
  let releaseSend;
  let notifySendStarted;
  const sendGate = new Promise(resolve => {
    releaseSend = resolve;
  });
  const sendStarted = new Promise(resolve => {
    notifySendStarted = resolve;
  });

  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));
  t.mock.method(getSupabaseAdmin().auth.admin, 'getUserById', async () => {
    adminLookupCalls += 1;
    return {
      data: {
        user: {
          confirmation_sent_at: new Date(Date.now() - 61_000).toISOString(),
        },
      },
      error: null,
    };
  });
  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalls += 1;
    notifySendStarted();
    await sendGate;
    return { data: {}, error: null };
  });

  const firstRequest = authController.resendConfirmation({
    validated: { body: { email: user.email, password: 'valid-test-password' } },
  }, responseMock());
  await sendStarted;

  await assert.rejects(
    authController.resendConfirmation({
      validated: { body: { email: user.email, password: 'valid-test-password' } },
    }, responseMock()),
    error => error.statusCode === 429
  );
  releaseSend();
  await firstRequest;

  assert.equal(adminLookupCalls, 1);
  assert.equal(resendCalls, 1);
});
