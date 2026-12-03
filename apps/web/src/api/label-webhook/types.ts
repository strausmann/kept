/**
 * The label webhook's types (kept#624), as `apps/server/src/label-webhook/routes.ts` answers them.
 * The secret is write-only: sent in a PUT, never answered (`hasSecret` says whether one is saved).
 */

/**
 * What the receiver's delivery code means (`reason` on a 502, `error` on a test): today
 * `timeout`, `network`, `private_address`, `redirect_refused` or `http_<status>`. A plain string
 * because the server may add reasons; unknown ones still carry a `hint`.
 */
export type LabelWebhookReason = string;

/** GET /api/v1/locations/:id/label-webhook → `{webhook}` (owners and admins; never a secret). */
export type LabelWebhook = {
  url: string;
  headerName: string | null;
  params: Record<string, string>;
  hasSecret: boolean;
  updatedAt: string;
};

export type LabelWebhookResponse = { webhook: LabelWebhook | null };

/**
 * PUT body. Send every field, always: a left-out `headerName` or `params` is saved as empty (a
 * replacement, not a merge). `secret`: an empty string keeps the saved one, `null` clears it,
 * text replaces it. A changed `url` or `headerName` without a new secret drops the saved one:
 * the form shows "enter the secret again" for that case.
 */
export type LabelWebhookInput = {
  url: string;
  headerName?: string | null;
  secret?: string | null;
  params?: Record<string, string> | null;
};

/** GET …/label-webhook/status → every member; no address, no header name. */
export type LabelWebhookStatus = { configured: boolean };

/** POST …/label-webhook/test → a sample label sent now. */
export type LabelWebhookTestResult = { ok: boolean; status?: number; error?: string };

export type LabelTarget = { kind: 'thing' | 'place'; id: string };

/** POST …/label-webhook/print body. `test`: "Send as test", nothing is marked printed. */
export type PrintLabelBody = { target: LabelTarget; copies?: number; test?: boolean };

/** The 200: the receiver took the label. `auditRecorded: false` when only the audit row failed. */
export type PrintResult = { ok: true; status: number; auditRecorded?: false };

/**
 * The fields of a 502 `webhook_failed` (an `ApiError`'s `details`): `reason` says what went
 * wrong (the field is `reason`, not `error`), `status` is the receiver's HTTP status when it
 * answered. The person-facing sentence is the error's `hint`.
 */
export type PrintFailureDetails = { reason: LabelWebhookReason; status?: number };

/**
 * What a print job prints: a source the server lists (the contents of a place or a box, or a
 * piece of furniture's compartments in counting order, the furniture's own label first with
 * `self`), or an explicit list.
 */
export type PrintSource =
  | {
      type: 'contents';
      root: { kind: 'place' | 'container'; id: string };
      which?: 'unprinted' | 'all';
      depth?: 'direct' | 'all';
      self?: boolean;
    }
  | { type: 'compartments'; placeId: string; self?: boolean };

/**
 * POST …/label-webhook/print-many: a print job, `targets` (1 to 500, in order) or a `source`,
 * the same `copies` for all. The server checks every target at once and queues the job.
 */
export type PrintManyBody = { copies?: number; test?: boolean } & (
  | { targets: LabelTarget[]; source?: never }
  | { source: PrintSource; targets?: never }
);

/** Most labels one job takes. */
export const PRINT_JOB_MAX = 500;

/**
 * What became of one target. `sent`: the receiver took it. `rejected`: it answered with an HTTP
 * error (`receiverStatus`, `error` = `http_<status>`). `failed`: not sent (`error`: `not_found`,
 * `label_code_pending`, `timeout`, `network`, …). `skipped`: not sent and not tried (`error`
 * `needs_label_code` for a place with no code in a test; none for what came after a label that
 * could not be sent). `pending` and `sending`: the job has not got to it. `index` is its number in
 * the job among the targets that can be sent; none for the others.
 */
export type PrintJobTarget = {
  kind: 'thing' | 'place';
  id: string;
  status: 'pending' | 'sending' | 'sent' | 'rejected' | 'failed' | 'skipped';
  index: number | null;
  receiverStatus?: number;
  error?: string;
  /** The short code the label went out with (a place may have been given it just now). */
  shortCode?: string;
};

/** The 202 of print-many: the job, how many labels it sends, and what could not be sent at all. */
export type PrintJobCreated = {
  printJobId: string;
  total: number;
  notSendable: PrintJobTarget[];
};

/** GET …/label-webhook/print-jobs/:jobId. */
export type PrintJob = {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  test: boolean;
  copies: number;
  /** The labels the job sends, and how many of them are dealt with. */
  total: number;
  processed: number;
  /** Every target, in the order asked. */
  results: PrintJobTarget[];
  /** Why the whole job failed (`webhook_unusable`). */
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

/** GET …/label-webhook/targets: the root, and what of its contents to list. */
export type ContentsQuery = {
  root: { kind: 'place' | 'container'; id: string };
  /** `unprinted` (the default): only labels never printed. */
  which: 'unprinted' | 'all';
  /** `direct` (the default): what lies right there; `all`: everything inside, places too. */
  depth: 'direct' | 'all';
  /** With the place's or container's own label first. */
  self: boolean;
};

/** The listing: in the order they are read in; a place without a code is given one when printed. */
export type ContentsList = {
  targets: { kind: 'thing' | 'place'; id: string; name: string; shortCode: string | null }[];
  /** Things with no short code yet (they can't be printed). */
  pending: number;
  /** What a list this long leaves out. */
  more: number;
};
