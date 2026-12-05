import { z } from 'zod';

const service = z.literal('alias-api').describe('Which service answered: always the Alias API.');
const timestamp = z.string().describe('When the API answered, as an ISO 8601 UTC timestamp.');

/** `GET /health` 200: the API is up and PostgreSQL answered the ping. */
export const HealthOkResponseSchema = z.object({
  status: z.literal('ok').describe('The API can serve traffic.'),
  service,
  database: z.literal('connected').describe('PostgreSQL answered the ping in time.'),
  timestamp,
});
export type HealthOkResponse = z.infer<typeof HealthOkResponseSchema>;

/** `GET /health` 503: PostgreSQL refused, failed or did not answer the ping in time. */
export const HealthUnavailableResponseSchema = z.object({
  status: z
    .literal('unavailable')
    .describe('The API is up but cannot serve traffic for now; retry later.'),
  service,
  database: z
    .literal('disconnected')
    .describe('PostgreSQL refused, failed or did not answer the ping in time.'),
  timestamp,
});
export type HealthUnavailableResponse = z.infer<typeof HealthUnavailableResponseSchema>;

/** Either `GET /health` body, told apart by `status`. */
export const HealthResponseSchema = z.discriminatedUnion('status', [
  HealthOkResponseSchema,
  HealthUnavailableResponseSchema,
]);
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
