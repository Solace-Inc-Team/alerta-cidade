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
const { resendConfirmationSchema } = require('../src/validators/authValidators');
const { updateMyProfileSchema } = require('../src/validators/userValidators');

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
    data: { user, session: { access_token: 'test-token', refresh_token: 'test-refresh-token' } },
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
  assert.equal(res.body.refreshToken, 'test-refresh-token');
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

test('confirmation can be resent with only an email address', async t => {
  const email = 'resend-without-password@example.test';
  let request;
  t.mock.method(supabase.auth, 'resend', async input => {
    request = input;
    return { data: {}, error: null };
  });

  const res = responseMock();
  await authController.resendConfirmation({
    validated: { body: { email } },
  }, res);

  assert.equal(res.statusCode, 202);
  assert.equal(res.body.message, 'Se houver uma confirmação pendente para esta conta, enviaremos as instruções.');
  assert.equal(request.type, 'signup');
  assert.equal(request.email, email);
  assert.equal(request.options.emailRedirectTo, process.env.AUTH_REDIRECT_URL);
  assert.deepEqual(resendConfirmationSchema.parse({ body: { email } }).body, { email });
});

test('confirmation resend is throttled for one minute per email', async t => {
  const email = 'resend-cooldown@example.test';
  let resendCalls = 0;
  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalls += 1;
    return { data: {}, error: null };
  });

  await authController.resendConfirmation({
    validated: { body: { email } },
  }, responseMock());
  await assert.rejects(
    authController.resendConfirmation({
      validated: { body: { email } },
    }, responseMock()),
    error => error.statusCode === 429
  );
  assert.equal(resendCalls, 1);
});

test('confirmation resend becomes available after the cooldown', async t => {
  const email = 'resend-after-cooldown@example.test';
  let now = Date.now();
  let resendCalls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalls += 1;
    return { data: {}, error: null };
  });

  await authController.resendConfirmation({
    validated: { body: { email } },
  }, responseMock());
  now += 60_001;
  await authController.resendConfirmation({
    validated: { body: { email } },
  }, responseMock());

  assert.equal(resendCalls, 2);
});

test('Supabase resend errors do not expose internal details', async t => {
  const internalError = new Error('sensitive Supabase resend details');
  t.mock.method(supabase.auth, 'resend', async () => ({
    data: {},
    error: { status: 500, code: 'internal_error', message: internalError.message },
  }));

  await assert.rejects(
    authController.resendConfirmation({
      validated: { body: { email: 'resend-error@example.test' } },
    }, responseMock()),
    error => error.statusCode === 503
      && !error.message.includes(internalError.message)
  );
});

test('simultaneous confirmation resend requests send at most one email per process', async t => {
  const email = 'resend-concurrently@example.test';
  let resendCalls = 0;
  let releaseSend;
  let notifySendStarted;
  const sendGate = new Promise(resolve => {
    releaseSend = resolve;
  });
  const sendStarted = new Promise(resolve => {
    notifySendStarted = resolve;
  });

  t.mock.method(supabase.auth, 'resend', async () => {
    resendCalls += 1;
    notifySendStarted();
    await sendGate;
    return { data: {}, error: null };
  });

  const firstRequest = authController.resendConfirmation({
    validated: { body: { email } },
  }, responseMock());
  await sendStarted;

  await assert.rejects(
    authController.resendConfirmation({
      validated: { body: { email } },
    }, responseMock()),
    error => error.statusCode === 429
  );
  releaseSend();
  await firstRequest;

  assert.equal(resendCalls, 1);
});

test('superadmin deletion anonymizes the profile and preserves linked content', async t => {
  const admin = getSupabaseAdmin();
  const userId = '00000000-0000-4000-8000-000000000002';
  let authUpdate;
  let profileUpdate;
  t.mock.method(admin.auth.admin, 'updateUserById', async (id, attributes) => {
    authUpdate = { id, attributes };
    return { data: { user: authUser({ id }) }, error: null };
  });
  stubMethod(t, prisma.user, 'findUnique', async () => ({
    id: userId,
    name: 'Pessoa Excluída',
    role: 'cidadao',
    photo_url: null,
  }));
  stubMethod(t, prisma.user, 'update', async input => {
    profileUpdate = input;
    return input.data;
  });

  const res = responseMock();
  await userController.deleteUser({
    validated: { params: { id: userId } },
    user: { id: '00000000-0000-4000-8000-000000000003', role: 'superadmin' },
  }, res);

  assert.equal(authUpdate.id, userId);
  assert.equal(authUpdate.attributes.email, `removido-${userId}@example.invalid`);
  assert.equal(authUpdate.attributes.email_confirm, true);
  assert.equal(authUpdate.attributes.password.length, 64);
  assert.equal(authUpdate.attributes.ban_duration, '876000h');
  assert.equal(authUpdate.attributes.user_metadata.name, 'Conta removida');
  assert.deepEqual(profileUpdate.where, { id: userId });
  assert.deepEqual(profileUpdate.data, {
    name: 'Conta removida',
    role: 'removido',
    photo_url: null,
  });
  assert.equal(res.body.ok, true);
  assert.equal(res.body.cleanupWarning, null);
});

test('authenticated users can update their own name and bio', async t => {
  const userId = '00000000-0000-4000-8000-000000000005';
  let updateInput;
  stubMethod(t, prisma.user, 'update', async input => {
    updateInput = input;
    return {
      id: userId,
      name: input.data.name,
      role: 'cidadao',
      bio: input.data.bio,
      photo_url: null,
    };
  });

  const res = responseMock();
  await userController.updateMyProfile({
    user: { id: userId, email: 'person@example.test' },
    validated: { body: { name: 'Novo Nome', bio: 'Minha bio' } },
  }, res);

  assert.deepEqual(updateInput, {
    where: { id: userId },
    data: { name: 'Novo Nome', bio: 'Minha bio' },
    include: { authUser: { select: { email: true } } },
  });
  assert.equal(res.body.user.name, 'Novo Nome');
  assert.equal(res.body.user.bio, 'Minha bio');
  assert.equal(res.body.user.email, 'person@example.test');
});

test('profile update validates name and caps bio at 280 characters', () => {
  assert.equal(updateMyProfileSchema.safeParse({
    body: { name: 'Nome válido', bio: 'x'.repeat(280) },
  }).success, true);
  assert.equal(updateMyProfileSchema.safeParse({
    body: { name: 'Nome válido', bio: 'x'.repeat(281) },
  }).success, false);
  assert.equal(updateMyProfileSchema.safeParse({
    body: { name: 'A', bio: '' },
  }).success, false);
});

test('superadmin cannot remove their own account', async () => {
  const userId = '00000000-0000-4000-8000-000000000003';
  await assert.rejects(
    userController.deleteUser({
      validated: { params: { id: userId } },
      user: { id: userId, role: 'superadmin' },
    }, responseMock()),
    error => error.statusCode === 400
  );
});

test('superadmin cannot remove the last active superadmin', async t => {
  const userId = '00000000-0000-4000-8000-000000000004';
  let authUpdateCalled = false;
  stubMethod(t, prisma.user, 'findUnique', async () => ({
    id: userId,
    name: 'Último Super Admin',
    role: 'superadmin',
    photo_url: null,
  }));
  stubMethod(t, prisma.user, 'count', async () => 1);
  t.mock.method(getSupabaseAdmin().auth.admin, 'updateUserById', async () => {
    authUpdateCalled = true;
    return { data: {}, error: null };
  });

  await assert.rejects(
    userController.deleteUser({
      validated: { params: { id: userId } },
      user: { id: '00000000-0000-4000-8000-000000000003', role: 'superadmin' },
    }, responseMock()),
    error => error.statusCode === 409
  );
  assert.equal(authUpdateCalled, false);
});

test('removed accounts cannot log in or access authenticated API routes', async t => {
  const user = authUser({ email_confirmed_at: new Date().toISOString() });
  t.mock.method(supabase.auth, 'signInWithPassword', async () => ({
    data: { user, session: { access_token: 'test-token' } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user },
    error: null,
  }));
  stubMethod(t, prisma.user, 'findUnique', async () => ({
    id: user.id,
    name: 'Conta removida',
    role: 'removido',
    photo_url: null,
  }));

  await assert.rejects(
    authController.login({
      validated: { body: { email: user.email, password: 'valid-test-password' } },
    }, responseMock()),
    error => error.statusCode === 401
  );
  await assert.rejects(
    authenticate({ headers: { authorization: 'Bearer test-token' } }, {}, () => {}),
    error => error.statusCode === 403
  );
});
