const supabase = require('../config/supabase');
const { getSupabaseAdmin } = require('../config/supabaseAdmin');
const ApiError = require('../utils/ApiError');

const EMAIL_VERIFICATION_FLAG = 'email_verification_required';

function getAuthRedirectUrl() {
  const redirectUrl = process.env.AUTH_REDIRECT_URL;
  if (!redirectUrl) {
    throw new ApiError(503, 'A confirmação de e-mail ainda não está configurada.');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(redirectUrl);
  } catch {
    throw new ApiError(503, 'A URL de retorno da confirmação está inválida.');
  }

  if (parsedUrl.protocol !== 'https:' && parsedUrl.hostname !== 'localhost') {
    throw new ApiError(503, 'A URL de retorno da confirmação precisa usar HTTPS.');
  }

  return parsedUrl.href;
}

async function createPendingAuthUser({ email, password, name, role = 'cidadao' }) {
  const allowedRoles = ['cidadao', 'moderador', 'admin', 'superadmin'];
  const initialRole = allowedRoles.includes(String(role).toLowerCase())
    ? String(role).toLowerCase()
    : 'cidadao';

  return getSupabaseAdmin().auth.admin.createUser({
    email,
    password,
    email_confirm: false,
    user_metadata: { name },
    app_metadata: {
      [EMAIL_VERIFICATION_FLAG]: true,
      initial_role: initialRole,
    },
  });
}

async function sendSignupConfirmation(email) {
  const { error } = await supabase.auth.resend({
    type: 'signup',
    email,
    options: { emailRedirectTo: getAuthRedirectUrl() },
  });

  if (error) {
    if (error.status === 429 || error.code === 'over_email_send_rate_limit') {
      throw new ApiError(429, 'A conta permanece pendente. Aguarde antes de solicitar outro e-mail.');
    }

    throw new ApiError(
      503,
      'A conta permanece pendente, mas não foi possível enviar a confirmação. Use o reenvio após verificar a configuração.'
    );
  }
}

async function getConfirmationSentAt(userId) {
  let response;
  try {
    response = await getSupabaseAdmin().auth.admin.getUserById(userId);
  } catch {
    throw new ApiError(503, 'Não foi possível verificar o reenvio. Tente novamente.');
  }

  if (response?.error || !response?.data?.user) {
    throw new ApiError(503, 'Não foi possível verificar o reenvio. Tente novamente.');
  }

  const confirmationSentAt = response.data.user.confirmation_sent_at;
  if (
    typeof confirmationSentAt !== 'string'
    || !Number.isFinite(Date.parse(confirmationSentAt))
  ) {
    throw new ApiError(503, 'Não foi possível verificar o reenvio. Tente novamente.');
  }

  return confirmationSentAt;
}

function requiresEmailVerification(user) {
  return user?.app_metadata?.[EMAIL_VERIFICATION_FLAG] === true
    && !user.email_confirmed_at;
}

function hasGoogleIdentity(user) {
  return user?.app_metadata?.provider === 'google'
    || user?.app_metadata?.providers?.includes('google')
    || user?.identities?.some(identity => identity.provider === 'google');
}

module.exports = {
  EMAIL_VERIFICATION_FLAG,
  createPendingAuthUser,
  getAuthRedirectUrl,
  getConfirmationSentAt,
  hasGoogleIdentity,
  requiresEmailVerification,
  sendSignupConfirmation,
};
