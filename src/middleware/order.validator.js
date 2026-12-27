const { z } = require('zod');

const latSchema = z.number().min(-90).max(90);
const lngSchema = z.number().min(-180).max(180);

const itemSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    price: z.number().min(0).optional(),
    quantity: z.number().int().min(1).optional(),
    qty: z.number().int().min(1).optional(),
  })
  .passthrough();

const createOrderSchema = z
  .object({
    restaurant_id: z.string().uuid('Invalid restaurant_id'),
    items: z.array(itemSchema).default([]),
    total: z.number().min(0).optional(),
    dropoff_lat: latSchema.optional(),
    dropoff_lng: lngSchema.optional(),
    delivery_lat: latSchema.optional(),
    delivery_lng: lngSchema.optional(),
    dropoff: z.object({ lat: latSchema, lng: lngSchema }).optional(),
    delivery: z.object({ lat: latSchema, lng: lngSchema }).optional(),
  })
  .superRefine((data, ctx) => {
    const lat = data.dropoff_lat ?? data.delivery_lat ?? data.dropoff?.lat ?? data.delivery?.lat;
    const lng = data.dropoff_lng ?? data.delivery_lng ?? data.dropoff?.lng ?? data.delivery?.lng;

    if (lat === undefined || lng === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dropoff_lat'],
        message: 'Drop-off coordinates (dropoff_lat and dropoff_lng) are required',
      });
    }
  })
  .transform((data) => {
    const dropoff_lat =
      data.dropoff_lat ?? data.delivery_lat ?? data.dropoff?.lat ?? data.delivery?.lat;
    const dropoff_lng =
      data.dropoff_lng ?? data.delivery_lng ?? data.dropoff?.lng ?? data.delivery?.lng;

    return {
      restaurant_id: data.restaurant_id,
      items: data.items,
      total: data.total,
      dropoff_lat,
      dropoff_lng,
    };
  });

const updateStatusSchema = z.object({
  status: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .pipe(z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'])),
  cancel_reason: z.string().trim().max(500).optional(),
});

module.exports = {
  createOrderSchema,
  updateStatusSchema,
};