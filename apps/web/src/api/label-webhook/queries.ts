/**
 * The label webhook's fetchers, keys and hooks (kept#624) over ./types.ts and ./paths.ts.
 *
 * A failed print is an `ApiError` with code `webhook_failed` (502): `details.reason` says why
 * (`http_500`, `timeout`, `network`, …), `hint` is the sentence for the person. A 409
 * `label_code_pending` (no short code yet) and a 400 `private_address` come back as the same
 * kind of error.
 */
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef } from 'react';
import { api, isApiError } from '../client';
import { labelWebhookPaths as p } from './paths';
import type {
  ContentsList,
  ContentsQuery,
  LabelTarget,
  LabelWebhook,
  LabelWebhookInput,
  LabelWebhookResponse,
  LabelWebhookStatus,
  LabelWebhookTestResult,
  PrintFailureDetails,
  PrintJob,
  PrintJobCreated,
  PrintLabelBody,
  PrintManyBody,
  PrintResult,
} from './types';

export const labelWebhookKeys = {
  all: ['label-webhook'] as const,
  config: (locationId: string) => ['label-webhook', 'config', locationId] as const,
  status: (locationId: string) => ['label-webhook', 'status', locationId] as const,
  targets: (locationId: string, q: ContentsQuery) =>
    ['label-webhook', 'targets', locationId, q] as const,
  job: (locationId: string, jobId: string) => ['label-webhook', 'job', locationId, jobId] as const,
};

export const IDEMPOTENCY_KEY = 'idempotency-key';

/** A fresh key for one print click. */
export const newPrintKey = (): string => crypto.randomUUID();

/**
 * The body as it is sent: `copies` always set, so the server's request hash (over the body) and
 * this client's fingerprint describe the same request whether or not the caller named a count.
 */
const normalized = (body: PrintLabelBody): PrintLabelBody => ({
  target: { kind: body.target.kind, id: body.target.id },
  copies: body.copies ?? 1,
  ...(body.test ? { test: true } : {}),
});

/** The query string of the contents listing, in the order the server's docs name it. */
const contentsQuery = (q: ContentsQuery): string => {
  const params = new URLSearchParams();
  params.set(q.root.kind, q.root.id);
  params.set('which', q.which);
  params.set('depth', q.depth);
  params.set('self', q.self ? '1' : '0');
  return params.toString();
};

export const labelWebhookApi = {
  config: (locationId: string) => api.get<LabelWebhookResponse>(p.config(locationId)),
  save: (locationId: string, body: LabelWebhookInput) =>
    api.put<{ webhook: LabelWebhook }>(p.config(locationId), body),
  remove: (locationId: string) => api.del(p.config(locationId)),
  status: (locationId: string) => api.get<LabelWebhookStatus>(p.status(locationId)),
  test: (locationId: string) => api.post<LabelWebhookTestResult>(p.test(locationId)),
  /** The same `idempotencyKey` on a retry: a label that already went out is answered, not resent. */
  print: (locationId: string, body: PrintLabelBody, idempotencyKey: string) =>
    api.post<PrintResult>(p.print(locationId), normalized(body), {
      [IDEMPOTENCY_KEY]: idempotencyKey,
    }),
  printMany: (locationId: string, body: PrintManyBody, idempotencyKey: string) =>
    api.post<PrintJobCreated>(p.printMany(locationId), body, { [IDEMPOTENCY_KEY]: idempotencyKey }),
  printJob: (locationId: string, jobId: string) => api.get<PrintJob>(p.printJob(locationId, jobId)),
  targets: (locationId: string, q: ContentsQuery) =>
    api.get<ContentsList>(`${p.targets(locationId)}?${contentsQuery(q)}`),
};

/** The configuration, for owners and admins only (the server answers anyone else 403). */
export function useLabelWebhook(locationId: string, enabled = true) {
  return useQuery({
    queryKey: labelWebhookKeys.config(locationId),
    queryFn: () => labelWebhookApi.config(locationId),
    enabled,
    retry: false,
  });
}

/** Whether printing to the webhook is set up here: every member may ask. */
export function useLabelWebhookStatus(locationId: string, enabled = true) {
  return useQuery({
    queryKey: labelWebhookKeys.status(locationId),
    queryFn: () => labelWebhookApi.status(locationId),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

const refresh = (qc: QueryClient, locationId: string) =>
  Promise.all([
    qc.invalidateQueries({ queryKey: labelWebhookKeys.config(locationId) }),
    qc.invalidateQueries({ queryKey: labelWebhookKeys.status(locationId) }),
  ]);

export function useSaveLabelWebhook(locationId: string) {
  const qc = useQueryClient();
  return useMutation({
    // The variables hold the secret just typed: drop the mutation (and them) as soon as it is
    // not observed, rather than keeping them for the cache's default five minutes.
    gcTime: 0,
    mutationFn: (body: LabelWebhookInput) => labelWebhookApi.save(locationId, body),
    onSuccess: () => refresh(qc, locationId),
  });
}

export function useRemoveLabelWebhook(locationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => labelWebhookApi.remove(locationId),
    onSuccess: () => refresh(qc, locationId),
  });
}

export function useTestLabelWebhook(locationId: string) {
  return useMutation({ mutationFn: () => labelWebhookApi.test(locationId) });
}

/** The request a key belongs to: a key is only reused for the very same request. */
const fingerprint = (body: PrintLabelBody) =>
  JSON.stringify([body.target.kind, body.target.id, body.copies ?? 1, body.test === true]);

/**
 * Whether Kept itself answered (a 200, or an error with a Kept code such as 502 `webhook_failed`
 * or a 409), so the server has stored the reply under the key. No answer (`offline`), or a 5xx
 * that carries no Kept code (a proxy's 502/504 page, which maps to `internal`), says nothing about
 * whether the server sent the label: the key must be kept for the retry.
 */
export function keptAnswered(e: unknown): boolean {
  return isApiError(e) && e.status > 0 && e.code !== 'offline' && e.code !== 'internal';
}

export class PrintBusyError extends Error {
  constructor() {
    super('A label is already being sent.');
    this.name = 'PrintBusyError';
  }
}

/**
 * Print a label. One click is one Idempotency-Key. The same key is sent again only when Kept gave
 * no answer (`keptAnswered`: offline, or a proxy's 5xx; the label may have gone out, so a repeat
 * must not print twice) and for the very same label and copies. Any Kept answer ends the click:
 * the server stores a 502 under its key and replays it, so "Try again" after a refusal needs a
 * new key.
 *
 * One print at a time: while one is running, `mutate`/`mutateAsync` do nothing (the latter
 * rejects with `PrintBusyError`). The caller still has to disable its button while `isPending`;
 * this guard is for the double click that lands before React has re-rendered.
 *
 * `opts.onSuccess` runs with the answer and the body that was sent, even when the component has
 * unmounted meanwhile.
 */
export function usePrintLabel(
  locationId: string,
  opts: { onSuccess?: (result: PrintResult, body: PrintLabelBody) => void } = {},
) {
  const last = useRef<{ fingerprint: string; key: string } | null>(null);
  const busy = useRef(false);
  const m = useMutation<PrintResult, Error, PrintLabelBody>({
    mutationFn: (body) => {
      const f = fingerprint(body);
      if (last.current?.fingerprint !== f) last.current = { fingerprint: f, key: newPrintKey() };
      return labelWebhookApi.print(locationId, body, last.current.key);
    },
    // Options of the hook, not of one `mutate` call: they still run when the component that
    // asked has gone by the time Kept answers (a sheet closed while the label was sending).
    onSuccess: (result, body) => {
      last.current = null;
      opts.onSuccess?.(result, body);
    },
    onError: (e) => {
      if (keptAnswered(e)) last.current = null;
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  const { mutate, mutateAsync } = m;
  // Stable between renders (react-query's own are), so an effect or a memo that lists them as a
  // dependency doesn't run again on every render.
  const guardedMutate = useCallback(
    ((body, options) => {
      if (busy.current) return;
      busy.current = true;
      mutate(body, options);
    }) as typeof mutate,
    [mutate],
  );
  const guardedMutateAsync = useCallback(
    ((body, options) => {
      if (busy.current) return Promise.reject(new PrintBusyError());
      busy.current = true;
      return mutateAsync(body, options);
    }) as typeof mutateAsync,
    [mutateAsync],
  );
  return { ...m, mutate: guardedMutate, mutateAsync: guardedMutateAsync };
}

/** A print's failure details, or null when the error is not a delivery failure. */
export function printFailure(details: Record<string, unknown>): PrintFailureDetails | null {
  return typeof details.reason === 'string'
    ? {
        reason: details.reason,
        ...(typeof details.status === 'number' ? { status: details.status } : {}),
      }
    : null;
}

/** What to print and how, for several labels at once. */
export type PrintManyRequest = PrintManyBody;

/** The polling interval while a job runs. */
const JOB_POLL_MS = 1000;

/** The request's fingerprint: a key is reused only for the very same request. */
const manyFingerprint = (r: PrintManyRequest) =>
  JSON.stringify([
    r.targets?.map((t) => `${t.kind}:${t.id}`) ?? null,
    r.source ?? null,
    r.copies ?? 1,
    r.test === true,
  ]);

/**
 * Print several labels: one click is one print job on the server (up to 500 labels), made by one
 * request that answers at once with how many labels it sends and which targets it cannot. The
 * labels themselves are sent afterwards, one after another, by the server; `usePrintJob` follows
 * the job. The key follows `usePrintLabel`'s rule: kept for a retry only when Kept gave no answer
 * (the server then answers the same job, never a second), renewed after any Kept answer, and
 * another request ("Send the unprinted again" is a shorter list) has its own.
 *
 * One at a time: while the request runs, `mutate`/`mutateAsync` do nothing. `opts.onSuccess` runs
 * with the created job and the request, even when the component that asked has gone.
 */
export function usePrintMany(
  locationId: string,
  opts: { onSuccess?: (job: PrintJobCreated, request: PrintManyRequest) => void } = {},
) {
  const last = useRef<{ fingerprint: string; key: string } | null>(null);
  const busy = useRef(false);
  const m = useMutation<PrintJobCreated, Error, PrintManyRequest>({
    mutationFn: (request) => {
      const f = manyFingerprint(request);
      if (last.current?.fingerprint !== f) last.current = { fingerprint: f, key: newPrintKey() };
      return labelWebhookApi.printMany(locationId, request, last.current.key);
    },
    onSuccess: (job, request) => {
      last.current = null;
      opts.onSuccess?.(job, request);
    },
    onError: (e) => {
      if (keptAnswered(e)) last.current = null;
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  const { mutate, mutateAsync } = m;
  const guardedMutate = useCallback(
    ((body, options) => {
      if (busy.current) return;
      busy.current = true;
      mutate(body, options);
    }) as typeof mutate,
    [mutate],
  );
  const guardedMutateAsync = useCallback(
    ((body, options) => {
      if (busy.current) return Promise.reject(new PrintBusyError());
      busy.current = true;
      return mutateAsync(body, options);
    }) as typeof mutateAsync,
    [mutateAsync],
  );
  return { ...m, mutate: guardedMutate, mutateAsync: guardedMutateAsync };
}

/** A print job's state, asked again every second until it is done (or has failed). */
export function usePrintJob(locationId: string, jobId: string | null) {
  return useQuery({
    queryKey: labelWebhookKeys.job(locationId, jobId ?? ''),
    queryFn: () => labelWebhookApi.printJob(locationId, jobId as string),
    enabled: jobId !== null,
    gcTime: 0,
    retry: 2,
    refetchInterval: (q) =>
      q.state.data && (q.state.data.status === 'done' || q.state.data.status === 'failed')
        ? false
        : JOB_POLL_MS,
  });
}

/** What "print the contents" of a place or container would print, read from the server. */
export function useContentsTargets(locationId: string, q: ContentsQuery | null, enabled = true) {
  return useQuery({
    queryKey: q ? labelWebhookKeys.targets(locationId, q) : ['label-webhook', 'targets', 'none'],
    queryFn: () => labelWebhookApi.targets(locationId, q as ContentsQuery),
    enabled: enabled && q !== null,
    // A print or an edit in between changes the list: never reuse one the person has seen.
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
}
