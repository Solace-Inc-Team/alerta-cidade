const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const prisma = require('../config/prisma');
const ApiError = require('../utils/ApiError');
const sanitizeUser = require('../utils/sanitizeUser');
const { uploadFileToStorage, removeStorageObject } = require('../middlewares/upload');
const { getSupabaseAdmin } = require('../config/supabaseAdmin');

// GET /api/users — apenas SUPERADMIN. Suporta ?role= e ?search= (nome ou id).
async function listUsers(req, res) {
  const { role, search } = req.validated.query;

  const where = {
    NOT: { role: 'removido' },
    ...(role ? { role: { in: [role, role.toUpperCase()] } } : {}),
    ...(search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { id: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const users = await prisma.user.findMany({
    where,
    orderBy: { created_at: 'desc' },
    include: { authUser: { select: { email: true } } },
  });
  res.json({ users: users.map(sanitizeUser) });
}

// POST /api/users — apenas SUPERADMIN. Cria ADMIN, MODERADOR ou SUPERADMIN.
// (Contas CIDADAO só se criam via /api/auth/register.)
async function createUser(req, res) {
  const { name, email, password, role } = req.validated.body;

  const supabaseAdmin = getSupabaseAdmin();
  const { data, error } = await supabaseAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { name },
  });

  if (error) {
    if (error.code === 'user_already_exists') {
      throw ApiError.conflict('Já existe uma conta com esse e-mail.');
    }
    throw ApiError.badRequest(error.message || 'Não foi possível criar a conta.');
  }

  try {
    const user = await prisma.user.upsert({
      where: { id: data.user.id },
      update: { name, role },
      create: { id: data.user.id, name, role },
    });
    res.status(201).json({ user: sanitizeUser(user, data.user.email) });
  } catch (error) {
    await supabaseAdmin.auth.admin.deleteUser(data.user.id).catch(() => {});
    throw error;
  }
}

// PATCH /api/users/:id/role — apenas SUPERADMIN.
async function updateUserRole(req, res) {
  const { id } = req.validated.params;
  const { role } = req.validated.body;

  if (id === req.user.id) {
    throw ApiError.badRequest('Não é possível alterar o próprio papel.');
  }

  const existing = await prisma.user.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Usuário não encontrado.');
  if (String(existing.role || '').trim().toLowerCase() === 'removido') {
    throw ApiError.notFound('Usuário não encontrado.');
  }

  const user = await prisma.user.update({
    where: { id },
    data: { role },
    include: { authUser: { select: { email: true } } },
  });

  res.json({ user: sanitizeUser(user) });
}

// PATCH /api/users/:id/password — apenas SUPERADMIN.
// A senha atual nunca é exibida em lugar nenhum — só é possível redefinir.
async function resetPassword(req, res) {
  const { id } = req.validated.params;
  const { password } = req.validated.body;

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw ApiError.notFound('Usuário não encontrado.');
  if (String(user.role || '').trim().toLowerCase() === 'removido') {
    throw ApiError.notFound('Usuário não encontrado.');
  }

  const { error } = await getSupabaseAdmin().auth.admin.updateUserById(id, { password });
  if (error) throw ApiError.badRequest(error.message);

  res.json({ ok: true });
}

// PATCH /api/users/me — atualiza o nome e a bio do próprio perfil.
async function updateMyProfile(req, res) {
  const { name, bio } = req.validated.body;
  const user = await prisma.user.update({
    where: { id: req.user.id },
    data: { name, bio: bio || null },
    include: { authUser: { select: { email: true } } },
  });

  res.json({ user: sanitizeUser(user, req.user.email) });
}

// DELETE /api/users/:id — anonymiza o perfil e bloqueia o acesso sem apagar o conteúdo.
async function deleteUser(req, res) {
  const { id } = req.validated.params;
  if (id === req.user.id) {
    throw ApiError.badRequest('Não é possível remover a própria conta.');
  }

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw ApiError.notFound('Usuário não encontrado.');

  const role = String(user.role || '').trim().toLowerCase();
  if (role === 'superadmin') {
    const activeSuperadmins = await prisma.user.count({
      where: { role: { in: ['superadmin', 'SUPERADMIN'] } },
    });
    if (activeSuperadmins <= 1) {
      throw new ApiError(409, 'Não é possível remover o último super administrador ativo.');
    }
  }

  const { error } = await getSupabaseAdmin().auth.admin.updateUserById(id, {
    email: `removido-${id}@example.invalid`,
    email_confirm: true,
    password: crypto.randomBytes(32).toString('hex'),
    ban_duration: '876000h',
    user_metadata: { name: 'Conta removida', account_removed: true },
  });
  if (error) {
    console.error('[userController.deleteUser] Falha ao bloquear conta no Supabase:', {
      status: error.status,
      code: error.code,
    });
    throw new ApiError(502, 'Não foi possível bloquear a conta no serviço de autenticação.');
  }

  const avatarObjectPath = getAvatarStorageObjectPath(user.photo_url);
  await prisma.user.update({
    where: { id },
    data: { name: 'Conta removida', role: 'removido', photo_url: null },
  });

  let cleanupWarning = null;
  if (avatarObjectPath) {
    try {
      await removeStorageObject(avatarObjectPath);
    } catch (error) {
      console.error('Conta anonimizada, mas não foi possível remover o avatar do Storage:', error);
      cleanupWarning = 'A conta foi anonimizada, mas não foi possível remover a foto de perfil antiga.';
    }
  }

  res.json({ ok: true, cleanupWarning });
}

function getAvatarStorageObjectPath(photoUrl) {
  if (!photoUrl) return null;
  try {
    const pathname = new URL(photoUrl).pathname;
    const marker = '/storage/v1/object/public/media/';
    const markerIndex = pathname.indexOf(marker);
    if (markerIndex === -1) return null;
    return decodeURIComponent(pathname.slice(markerIndex + marker.length));
  } catch {
    return null;
  }
}

// PATCH /api/users/me/photo — qualquer usuário autenticado, para a própria foto.
// Aceita tanto upload de arquivo (multipart, campo "photo") quanto uma foto
// tirada pela câmera no front-end e enviada já como arquivo (o front converte
// o snapshot do <canvas>/MediaRecorder em Blob antes de enviar).
async function updateMyPhoto(req, res) {
  if (!req.file) throw ApiError.badRequest('Envie um arquivo de imagem no campo "photo".');

  let objectPath;
  let profileUpdated = false;

  try {
    const extension = path.extname(req.file.filename).slice(1).toLowerCase()
      || req.file.mimetype.split('/')[1]?.split('+')[0];
    const uploaded = await uploadFileToStorage(
      req.file,
      'avatars',
      extension,
      req.file.mimetype
    );
    objectPath = uploaded.objectPath;

    const user = await prisma.user.update({
      where: { id: req.user.id },
      data: { photo_url: uploaded.publicUrl },
    });
    profileUpdated = true;

    res.json({ user: sanitizeUser(user, req.user.email) });
  } catch (error) {
    if (objectPath && !profileUpdated) {
      await removeStorageObject(objectPath).catch(() => {});
    }
    throw error;
  } finally {
    await fs.promises.unlink(req.file.path).catch(() => {});
  }
}

module.exports = {
  listUsers,
  createUser,
  updateUserRole,
  updateMyProfile,
  resetPassword,
  deleteUser,
  updateMyPhoto,
};
