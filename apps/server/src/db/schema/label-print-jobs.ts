import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { id, textEnum, tstz } from './common.js';
import { locations } from './tenancy.js';

// A print of several labels to a location's label webhook (1.15.0, kept#624): one row per
// request, worked off by the `label-print` job one target after another. `targets` holds every
// target in the order asked, each `{kind, id, index, status, ...}`: the ones that can be sent
// carry their 1-based `index` among the sendable (the job's `job.index`; `total` is how many
// there are), the others carry why not and no index. The worker records each target's outcome
// in the same transaction that marks it printed and audits it, so a restart resumes at the first
// target not recorded. The row holds no address, secret or payload: only ids and outcomes.
// Row-level security and grants are in the custom migration that follows; see
// src/label-webhook/print-many.test.ts and test/leak.test.ts.

export const LABEL_PRINT_JOB_STATUSES = ['queued', 'running', 'done', 'failed'] as const;
const status = textEnum('status', LABEL_PRINT_JOB_STATUSES);

export const labelPrintJobs = pgTable(
  'label_print_jobs',
  {
    id: id(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    /** Who asked, and with which token and second factor: the worker re-assumes exactly that. */
    createdBy: uuid('created_by').notNull(),
    tokenId: uuid('token_id'),
    mfa: boolean('mfa').notNull().default(false),
    /** "Send as test": every request is marked, nothing is marked printed. */
    test: boolean('test').notNull().default(false),
    copies: integer('copies').notNull(),
    status: status.col().notNull().default('queued'),
    /** How many targets can be sent: the job's `total`. */
    total: integer('total').notNull(),
    targets: jsonb('targets').notNull(),
    error: text('error'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
    startedAt: tstz('started_at'),
    finishedAt: tstz('finished_at'),
  },
  (t) => [
    index('label_print_jobs_location_idx').on(t.locationId, t.createdAt),
    status.check('label_print_jobs'),
    check('label_print_jobs_copies_chk', sql`copies BETWEEN 1 AND 99`),
    check('label_print_jobs_total_chk', sql`total BETWEEN 0 AND 500`),
    check('label_print_jobs_targets_chk', sql`jsonb_typeof(targets) = 'array'`),
  ],
);
