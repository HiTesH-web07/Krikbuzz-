import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
/** An empty variable (common in .env files) counts as unset. */
const opt = z.string().optional().transform((v) => v?.trim() || undefined);

const Env = z.object({
  PORT: z.coerce.number().default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  /** Unset: an embedded Postgres (PGlite) under DATA_DIR. Suits a single instance. */
  DATABASE_URL: opt,
  DATABASE_SSL: bool.default(false),
  DATA_DIR: z.string().default('./data'),
  /** Unset: in-process pub/sub, for a single instance. */
  REDIS_URL: opt,
  /** Unset: generated once and kept in the database, so every instance shares it. */
  JWT_SECRET: opt,
  ADMIN_EMAIL: opt,
  ADMIN_PASSWORD: opt,
  /** The brief requires at least one ball every 3 seconds; 2.5s leaves room for jitter. */
  BALL_INTERVAL_MS: z.coerce.number().min(20).max(2800).default(2500),
  DEMO_OVERS: z.coerce.number().int().min(1).max(20).default(10),
  /** Loops of the demo kept in the database. 0 keeps everything. */
  RETAIN_CYCLES: z.coerce.number().int().min(0).default(40),
  RUN_SIMULATOR: bool.default(true),
  GEMINI_API_KEY: opt,
  /** Gemini counts quota per model, so each job has its own and commentary cannot starve chat moderation. */
  GEMINI_MODEL: z.string().default('gemini-flash-lite-latest'),
  GEMINI_ASK_MODEL: z.string().default('gemini-2.5-flash'),
  GEMINI_COMMENTARY_MODEL: z.string().default('gemini-3.1-flash-lite'),
  GROQ_API_KEY: opt,
  /** Any OpenAI-compatible endpoint, e.g. OpenRouter. */
  LLM_BASE_URL: opt,
  LLM_API_KEY: opt,
  LLM_MODEL: opt,
  /** Ceiling on live commentary calls. Balls beyond it use the AI-written phrase bank. */
  COMMENTARY_PER_MINUTE: z.coerce.number().min(0).default(10),
  VAPID_PUBLIC_KEY: opt,
  VAPID_PRIVATE_KEY: opt,
  VAPID_SUBJECT: z.string().default('mailto:admin@example.com'),
});
export type Config = z.infer<typeof Env>;
export const loadConfig = (env: Record<string, string | undefined> = process.env): Config => Env.parse(env);
