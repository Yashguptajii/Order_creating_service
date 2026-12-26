
const { z } = require('zod');

const passwordSchema = z
  .string()
  .min(8, 'Password must contain at least 8 characters')
  .max(128, 'Password must not exceed 128 characters')
  .refine(
    (password) => Buffer.byteLength(password, 'utf8') <= 72,
    'Password must not exceed 72 bytes'
  );

const registerSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email('Invalid email address')
      .max(255)
      .transform((email) => email.toLowerCase()),

    password: passwordSchema,

    // Admin registration is deliberately excluded.
    role: z.enum(['customer', 'restaurant', 'rider']),

    name: z.string().trim().min(1).max(120).optional(),

    lat: z.number().min(-90).max(90).optional(),

    lng: z.number().min(-180).max(180).optional(),

    capacity: z.number().int().min(1).max(10).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.role === 'restaurant') {
      if (!data.name) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['name'],
          message: 'Restaurant name is required',
        });
      }

      if (data.lat === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['lat'],
          message: 'Restaurant latitude is required',
        });
      }

      if (data.lng === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['lng'],
          message: 'Restaurant longitude is required',
        });
      }
    }

    if (data.role === 'rider' && data.name !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: 'Rider registration does not accept a restaurant name',
      });
    }

    if (data.role !== 'rider' && data.capacity !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['capacity'],
        message: 'Capacity is only applicable to riders',
      });
    }

    if (data.role !== 'restaurant' &&
      (data.lat !== undefined || data.lng !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lat'],
        message: 'Coordinates are only applicable to restaurants',
      });
    }
  });

const loginSchema = z.object({
  email: z.string().trim().email().max(255),

  password: z.string().min(1).max(128),
}).strict();

module.exports = {
  registerSchema,
  loginSchema,
};
