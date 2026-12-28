const { Router } = require('express');
const authController = require('../controllers/authController');
const validate = require('../middlewares/validate');
const { authenticate } = require('../middlewares/auth');
const {
  registerSchema,
  loginSchema,
  resendConfirmationSchema,
} = require('../validators/authValidators');

const router = Router();

router.post('/register', validate(registerSchema), authController.register);
router.post('/login', validate(loginSchema), authController.login);
router.post('/resend-confirmation', validate(resendConfirmationSchema), authController.resendConfirmation);
router.post('/session', authController.completeAuthSession);
router.get('/client-config', authController.clientConfig);
router.get('/me', authenticate, authController.me);

module.exports = router;
