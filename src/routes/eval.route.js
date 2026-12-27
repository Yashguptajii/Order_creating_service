const express = require('express')
const validate = require('../middleware/validate.js')
const { evalActorSchema } = require('../middleware/eval.validator.js')
const { asyncHandler } = require('../utils/Asynchandler.js')
const { createEvalActors } = require('../services/eval.service.js')

const router = express.Router()

router.post('/actors', validate(evalActorSchema), asyncHandler(async (req, res) => {
    const result = await createEvalActors(req.body)
    res.status(201).json(result)
}));

module.exports = router