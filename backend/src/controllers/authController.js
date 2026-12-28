const supabase = require('../config/supabase');
const prisma = require('../config/prisma');
const ApiError = require('../utils/ApiError');
const sanitizeUser = require('../utils/sanitizeUser');
const {
  EMAIL_VERIFICATION_FLAG,
  createPendingAuthUser,
  getAuthRedirectUrl,
  hasGoogleIdentity,
  requiresEmailVerification,
  sendSignupConfirmation,
} = require('../services/emailVerificationService');

const GENERIC_RESEND_MESSAGE = 'Se houver uma confirmação pendente para esta conta, enviaremos as instruções.';
const confirmationResendsInProgress = new Set();
const confirmationResendTimestamps = new Map();
const CONFIRMATION_RESEND_INTERVAL_MS = 60_000;

function recordConfirmationEmailSent(email, sentAt = Date.now()) {
  for (const [address, timestamp] of confirmationResendTimestamps) {
    if (sentAt - timestamp >= CONFIRMATION_RESEND_INTERVAL_MS) {
      confirmationResendTimestamps.delete(address);
    }
  }
  confirmationResendTimestamps.set(email, sentAt);
}

function isDuplicateAuthUser(error) {
  return error?.code === 'user_already_exists'
    || error?.code === 'email_exists'
    || /already (registered|exists)/i.test(error?.message || '');
}

function getBearerToken(req) {
  const [scheme, token] = String(req.headers.authorization || '').split(' ');
  return scheme === 'Bearer' ? token : null;
}

async function register(req, res) {
  const { name, email, password } = req.validated.body;

  getAuthRedirectUrl();
  const { data, error } = await createPendingAuthUser({ email, password, name });

  if (error) {
    if (isDuplicateAuthUser(error)) {
      return res.status(202).json({
        message: 'Se o endereço puder ser usado, enviaremos um link de confirmação. Confirme-o antes de entrar.',
        emailConfirmationRequired: true,
      });
    }

    throw new ApiError(503, 'Não foi possível iniciar o cadastro. Tente novamente.');
  }

  if (!data.user) {
    throw new ApiError(503, 'Não foi possível iniciar o cadastro. Tente novamente.');
  }

  await prisma.user.upsert({
    where: { id: data.user.id },
    update: {},
    create: {
      id: data.user.id,
      name,
      role: 'cidadao',
    },
  });

  await sendSignupConfirmation(email);
  recordConfirmationEmailSent(email);

  res.status(202).json({
    message: 'Se o endereço puder ser usado, enviaremos um link de confirmação. Confirme-o antes de entrar.',
    emailConfirmationRequired: true,
  });
}

async function login(req, res) {
  const { email, password } = req.validated.body;

  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error || !data.user) {
    throw ApiError.unauthorized('E-mail ou senha inválidos.');
  }

  if (requiresEmailVerification(data.user)) {
    throw new ApiError(403, 'Confirme seu endereço de e-mail antes de utilizar o AlertaCidade.', {
      code: 'EMAIL_CONFIRMATION_REQUIRED',
    });
  }

  const user = await prisma.user.findUnique({
    where: { id: data.user.id },
  });

  if (!user) {
    throw ApiError.unauthorized('Perfil do usuário não encontrado.');
  }
  if (String(user.role || '').trim().toLowerCase() === 'removido') {
    throw ApiError.unauthorized('E-mail ou senha inválidos.');
  }

  res.json({
    token: data.session.access_token,
    refreshToken: data.session.refresh_token,
    user: sanitizeUser(user, data.user.email),
  });
}

async function resendConfirmation(req, res) {
  const { email } = req.validated.body;
  const now = Date.now();
  const lastSentAt = confirmationResendTimestamps.get(email);
  if (
    confirmationResendsInProgress.has(email)
    || (lastSentAt && now - lastSentAt < CONFIRMATION_RESEND_INTERVAL_MS)
  ) {
    throw new ApiError(429, 'Aguarde antes de solicitar outro e-mail de confirmação.');
  }

  confirmationResendsInProgress.add(email);
  try {
    await sendSignupConfirmation(email);
    recordConfirmationEmailSent(email);
    res.status(202).json({ message: GENERIC_RESEND_MESSAGE });
  } finally {
    confirmationResendsInProgress.delete(email);
  }
}

async function completeAuthSession(req, res) {
  const token = getBearerToken(req);
  if (!token) throw ApiError.unauthorized('Token de autenticação ausente.');

  const { data, error } = await supabase.auth.getUser(token);
  const authUser = data?.user;
  if (error || !authUser) throw ApiError.unauthorized('Token inválido ou expirado.');
  if (requiresEmailVerification(authUser)) {
    throw new ApiError(403, 'Confirme seu endereço de e-mail antes de utilizar o AlertaCidade.', {
      code: 'EMAIL_CONFIRMATION_REQUIRED',
    });
  }
  if (hasGoogleIdentity(authUser) && !authUser.email_confirmed_at) {
    throw ApiError.forbidden('O Google não confirmou o endereço de e-mail desta conta.');
  }

  let user = await prisma.user.findUnique({ where: { id: authUser.id } });
  if (user && String(user.role || '').trim().toLowerCase() === 'removido') {
    throw ApiError.forbidden('Esta conta foi removida.');
  }
  if (!user) {
    const isVerifiedSignup = authUser.app_metadata?.[EMAIL_VERIFICATION_FLAG] === true
      && !!authUser.email_confirmed_at;
    const isGoogleUser = hasGoogleIdentity(authUser);

    if (!isVerifiedSignup && !isGoogleUser) {
      throw ApiError.forbidden('Não foi possível localizar um perfil para esta conta.');
    }
    const name = authUser.user_metadata?.name
      || authUser.user_metadata?.full_name
      || authUser.email?.split('@')[0]
      || 'Usuário';
    const allowedRoles = ['cidadao', 'moderador', 'admin', 'superadmin'];
    const initialRole = authUser.app_metadata?.initial_role;
    user = await prisma.user.create({
      data: {
        id: authUser.id,
        name,
        role: isVerifiedSignup && allowedRoles.includes(initialRole) ? initialRole : 'cidadao',
      },
    });
  }

  res.json({
    user: sanitizeUser(user, authUser.email),
    emailConfirmationRequired: false,
  });
}

function clientConfig(req, res) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!supabaseUrl || !publishableKey) {
    throw new ApiError(503, 'A autenticação do navegador não está configurada.');
  }

  res.json({
    supabaseUrl,
    publishableKey,
    redirectUrl: process.env.AUTH_REDIRECT_URL || null,
    googleOAuthEnabled: process.env.SUPABASE_GOOGLE_OAUTH_ENABLED === 'true',
  });
}

async function me(req, res) {
  res.json({ user: req.user });
}

module.exports = {
  register,
  login,
  resendConfirmation,
  completeAuthSession,
  clientConfig,
  me,
};
