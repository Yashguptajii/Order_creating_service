
const express = require('express');
const {asyncHandler}=require('../utils/Asynchandler.js')
const {
  registerSchema,
  loginSchema,
} = require('../middleware/auth.schema.js');

const {
  registerUser,
  loginUser,
  getProfile,
} = require('../services/auth.service.js');

const validate = require('../middleware/validate.js');
const { authenticate } = require('../middleware/auth.validation.js');

const router = express.Router();

// POST /api/auth/register
router.post(
  '/register',
  validate(registerSchema),
  asyncHandler(async (req, res) => {
    const result = await registerUser(req.body);

    res.status(201).json({
      success: true,
      message: 'Registration successful',
      data: result,
    });
  })
);

// POST /api/auth/login
router.post(
  '/login',
  validate(loginSchema),
  asyncHandler(async (req, res) => {
    const result = await loginUser(req.body);

    res.status(200).json({
      success: true,
      message: 'Login successful',
      data: result,
    });
  })
);

// GET /api/auth/me
router.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const profile = await getProfile(req.user.id);

    res.status(200).json({
      success: true,
      data: profile,
    });
  })
);

module.exports = router;
