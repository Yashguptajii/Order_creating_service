const { z } = require('zod');

const supportAskSchema = z
  .object({
    order_id: z.string().uuid('Invalid order_id'),
    question: z.string().trim().min(1).max(1000).optional(),
    message: z.string().trim().min(1).max(1000).optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.question && !data.message) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['question'],
        message: 'question is required',
      });
    }
  })
  .transform((data) => ({
    order_id: data.order_id,
    question: data.question || data.message,
  }));

module.exports = { supportAskSchema };