import { LABEL_WEBHOOK_MAX_COPIES } from '@kept/shared';

// What a label webhook's routes allow (kept#624). Apart from routes.ts so print-many.ts can read
// them without importing the file that registers it.

export const TESTS_PER_MINUTE = 6;
/** Labels a location may send a minute, every target of a print counting one. The receiver sets
 * the pace for the printer; this only keeps Kept from being turned into a request firehose. */
export const PRINTS_PER_MINUTE = 300;
export const MAX_COPIES = LABEL_WEBHOOK_MAX_COPIES;

/** Targets in one print-many call. */
export const MAX_TARGETS = 100;
/** Labels in one job, which may take several calls, and in one listing of a place's contents. */
export const MAX_JOB_LABELS = 1000;
