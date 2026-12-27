const { z } = require('zod');

const locationPingSchema = z
  .object({
    lat: z.number().min(-85.05112878).max(85.05112878), // Redis GEO limit
    lng: z.number().min(-180).max(180),
  })
  .strict();

module.exports = { locationPingSchema };