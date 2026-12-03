/**
 * Print several labels to the location's webhook (kept#624): the same sheet as one label's
 * (`PrintToWebhookDialog`), for a list. What is printed comes from one of two places:
 *
 * - a **list** the page already knows: the things selected in a list, or a piece of furniture and
 *   its compartments (the furniture first, which a switch can leave out);
 * - the **contents** of a place or a container, which the server lists as the caller (what was
 *   never printed or all of it, right here or everything inside, with its own label or without).
 *
 * The count is said before anything is sent. One click is one print job on the server (at most 500
 * labels): the answer comes at once, the labels go out one after another behind it, and the sheet
 * shows how far it is ("12 of 40 sent", asked every second) until the job is done. When some were
 * not taken, the sheet stays with "7 of 10 printed", says which and why, and offers to send exactly
 * those again as a new job. "Print in browser instead" hands the same list to the caller's older way.
 */
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useInvalidateThing } from '@/api/inventory/thing-api';
import { useContentsTargets, usePrintJob, usePrintMany } from '@/api/label-webhook/queries';
import {
  type ContentsQuery,
  PRINT_JOB_MAX,
  type PrintJob,
  type PrintJobTarget,
  type PrintManyBody,
} from '@/api/label-webhook/types';
import { markJustPrinted } from '@/components/labels/just-printed';
import { Notice, useErrorText } from '@/components/page';
import { useInvalidateBrowse } from '@/components/places/api';
import { Sheet } from '@/components/things/sheet';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { isolate } from '@/lib/bidi';
import { useFormat } from '@/lib/format';
import { CopiesField, TestSwitch } from './print-dialog';
import { useReasonWords } from './words';

/** One label to print: what it is called, and its short code if it has one (a place may not yet). */
export type ManyTarget = {
  kind: 'thing' | 'place';
  id: string;
  name?: string | null;
  code?: string | null;
};

export type ManySource =
  | {
      type: 'list';
      /** In the order they print. */
      targets: readonly ManyTarget[];
      /** A first label the person may leave out: a piece of furniture before its compartments. */
      first?: { target: ManyTarget; label: ReactNode };
    }
  | {
      type: 'contents';
      root: { kind: 'place' | 'container'; id: string; name: string; code?: string | null };
    };

/** The words for what became of one label that was not taken. */
function useResultWords() {
  const { t } = useLingui();
  const reasonWords = useReasonWords();
  return (r: PrintJobTarget): string => {
    if (r.status === 'skipped' && r.error === 'needs_label_code')
      return t`Has no label code yet. A test doesn't give it one: print it for real first.`;
    if (r.status === 'skipped') return t`Not tried: an earlier label could not be sent.`;
    if (r.error === 'not_found') return t`Not found, or not yours to print.`;
    if (r.error === 'label_code_pending') return t`Its ID is still being made.`;
    return reasonWords(r.error);
  };
}

export function PrintManyDialog({
  locationId,
  source,
  isOpen,
  onOpenChange,
  onPrintInBrowser,
  onPrinted,
  title,
}: {
  locationId: string;
  source: ManySource;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /** The batch builder's way, offered under the button, with what was about to print. */
  onPrintInBrowser: (targets: readonly ManyTarget[]) => void;
  /** Every label was taken (not for a test): the caller's selection can end. */
  onPrinted?: () => void;
  title: string;
}) {
  const { t } = useLingui();
  const fmt = useFormat();
  const errorText = useErrorText();
  const resultWords = useResultWords();
  const invalidateThing = useInvalidateThing();
  const invalidateBrowse = useInvalidateBrowse();

  const [copies, setCopies] = useState(1);
  const [test, setTest] = useState(false);
  const [withFirst, setWithFirst] = useState(true);
  const [which, setWhich] = useState<'unprinted' | 'all'>('unprinted');
  const [depth, setDepth] = useState<'direct' | 'all'>('all');
  const [withSelf, setWithSelf] = useState(false);
  /** The job this sheet started and follows: what was asked, and how the request was made. */
  const [started, setStarted] = useState<{
    id: string;
    asked: ManyTarget[];
    test: boolean;
  } | null>(null);
  /** What the finished job came to, when something was not taken. */
  const [outcome, setOutcome] = useState<{
    results: PrintJobTarget[];
    test: boolean;
    asked: ManyTarget[];
  } | null>(null);
  /** The jobs already dealt with, so that polling again never marks or says it twice. */
  const finished = useRef(new Set<string>());

  const print = usePrintMany(locationId, {
    // Here, not in a `mutate` call: it has to happen when the sheet was closed while sending.
    onSuccess: (job, request) => {
      setStarted({ id: job.printJobId, asked: lastAsked.current, test: request.test === true });
    },
  });
  const { reset } = print;
  /** What the request in flight stands for (names for the result lines), kept beside it. */
  const lastAsked = useRef<ManyTarget[]>([]);
  const job = usePrintJob(locationId, started?.id ?? null);

  // The job is done: mark what went out, say how it went, close the sheet when all was taken.
  // This runs while the sheet is closed too (it stays mounted), so a close never loses it.
  useEffect(() => {
    const done = job.data;
    if (!started || !done || (done.status !== 'done' && done.status !== 'failed')) return;
    if (finished.current.has(done.id)) return;
    finished.current.add(done.id);
    const sent = done.results.filter((r) => r.status === 'sent');
    // A test marks nothing: no amber tape, and nothing for the lists to refresh.
    if (!started.test) {
      markJustPrinted(
        sent.map(
          (r) =>
            r.shortCode ??
            started.asked.find((a) => a.kind === r.kind && a.id === r.id)?.code ??
            null,
        ),
      );
      void invalidateThing();
      void invalidateBrowse();
    }
    if (done.status === 'done' && sent.length === done.results.length) {
      toast({
        title: started.test
          ? plural(sent.length, {
              one: '# test label sent to the printer',
              other: '# test labels sent to the printer',
            })
          : plural(sent.length, {
              one: '# label sent to the printer',
              other: '# labels sent to the printer',
            }),
        tone: 'ok',
      });
      if (!started.test) onPrinted?.();
      setStarted(null);
      onOpenChange(false);
    } else {
      setOutcome({ results: done.results, test: started.test, asked: started.asked });
      setStarted(null);
    }
  }, [job.data, started, invalidateThing, invalidateBrowse, onPrinted, onOpenChange]);

  // Each opening starts fresh: one copy, a real print, the first label in, nothing done yet.
  useEffect(() => {
    if (isOpen) {
      setCopies(1);
      setTest(false);
      setWithFirst(true);
      setWhich('unprinted');
      setDepth('all');
      setWithSelf(false);
      setOutcome(null);
      setStarted(null);
      reset();
    }
  }, [isOpen, reset]);

  // What would print: a list as it is, or the server's listing of the contents.
  const query: ContentsQuery | null =
    source.type === 'contents'
      ? { root: { kind: source.root.kind, id: source.root.id }, which, depth, self: withSelf }
      : null;
  const listing = useContentsTargets(locationId, query, isOpen && source.type === 'contents');
  const targets: readonly ManyTarget[] = useMemo(() => {
    if (source.type === 'list')
      return [...(source.first && withFirst ? [source.first.target] : []), ...source.targets];
    return (listing.data?.targets ?? []).map((x) => ({
      kind: x.kind,
      id: x.id,
      name: x.name,
      code: x.shortCode,
    }));
  }, [source, withFirst, listing.data]);
  const counting = source.type === 'contents' && listing.isPending;

  const running = started !== null;
  const pending = print.isPending || running;
  /** Explicit targets (a list, or what is sent again), or the source the server lists itself. */
  const send = (list: readonly ManyTarget[], viaSource = false) => {
    setOutcome(null);
    lastAsked.current = [...list];
    const body: PrintManyBody =
      viaSource && source.type === 'contents'
        ? {
            source: {
              type: 'contents',
              root: { kind: source.root.kind, id: source.root.id },
              which,
              depth,
              self: withSelf,
            },
            copies,
            ...(test ? { test } : {}),
          }
        : {
            targets: list.map((x) => ({ kind: x.kind, id: x.id })),
            copies,
            ...(test ? { test } : {}),
          };
    print.mutate(body);
  };
  /** How far a running job is: the labels it sends, and how many are dealt with. */
  const progress: PrintJob | undefined = running ? job.data : undefined;

  const plain = (x: ManyTarget) => x.name || x.code || '…';
  /** Inside running text, the name keeps its own direction (bidi-isolated). */
  const label = (x: ManyTarget) => isolate(plain(x));
  const notTaken = outcome?.results.filter((r) => r.status !== 'sent') ?? [];
  const total = outcome?.results.length ?? 0;
  const taken = total - notTaken.length;
  const takenText = fmt.num(taken);
  const totalText = fmt.num(total);
  const nameOf = (r: PrintJobTarget) => {
    const a = outcome?.asked.find((x) => x.kind === r.kind && x.id === r.id);
    return a ? plain(a) : '…';
  };
  const sentText = fmt.num(progress?.processed ?? 0);
  const sumText = fmt.num(progress?.total ?? 0);
  const tooMany = source.type === 'list' && targets.length > PRINT_JOB_MAX;
  const failure = print.isError
    ? errorText(print.error)
    : job.isError
      ? errorText(job.error)
      : null;
  const unit = source.type === 'contents' ? isolate(source.root.name) : '';

  return (
    <Sheet
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={title}
      className="data-entering:animate-[kept-sheet-in_200ms_cubic-bezier(0.23,1,0.32,1)] data-exiting:animate-[kept-sheet-out_150ms_ease-out_forwards]"
    >
      <div className="grid gap-3">
        {running ? (
          <div className="grid gap-2" data-testid="print-progress">
            <p role="status" className="m-0 text-[15px] font-semibold text-ink">
              {progress && progress.total > 0 ? (
                progress.test ? (
                  <Trans>
                    {sentText} of {sumText} sent as a test
                  </Trans>
                ) : (
                  <Trans>
                    {sentText} of {sumText} sent
                  </Trans>
                )
              ) : (
                <Trans>Starting…</Trans>
              )}
            </p>
            <progress
              className="h-2 w-full overflow-hidden rounded-full accent-ok"
              max={Math.max(progress?.total ?? 0, 1)}
              value={progress?.processed ?? 0}
              aria-label={t`Labels sent`}
            />
            <p className="m-0 text-small text-ink-2">
              <Trans>You can close this. The labels keep going out.</Trans>
            </p>
          </div>
        ) : outcome ? (
          <div className="grid gap-2" data-testid="print-result">
            <p role="status" className="m-0 text-[15px] font-semibold text-ink">
              {outcome.test ? (
                <Trans>
                  {takenText} of {totalText} sent as a test
                </Trans>
              ) : (
                <Trans>
                  {takenText} of {totalText} printed
                </Trans>
              )}
            </p>
            <ul className="m-0 grid list-none gap-1.5 rounded-[10px] bg-sunken p-3">
              {notTaken.map((r) => (
                <li key={`${r.kind}:${r.id}`} className="grid gap-0.5">
                  <bdi className="text-small font-semibold text-ink [overflow-wrap:anywhere]">
                    {nameOf(r)}
                  </bdi>
                  <span className="text-small text-ink-2">{resultWords(r)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <>
            {source.type === 'contents' ? (
              <div className="grid gap-3">
                <Segmented<'unprinted' | 'all'>
                  label={t`Which labels`}
                  value={which}
                  onChange={setWhich}
                  isDisabled={pending}
                  options={[
                    { id: 'unprinted', label: t`Not printed yet` },
                    { id: 'all', label: t`All` },
                  ]}
                />
                <Segmented<'direct' | 'all'>
                  label={t`How far`}
                  value={depth}
                  onChange={setDepth}
                  isDisabled={pending}
                  options={[
                    { id: 'direct', label: t`Only what lies here` },
                    { id: 'all', label: t`Everything inside` },
                  ]}
                />
                <Switch isSelected={withSelf} onChange={setWithSelf} isDisabled={pending}>
                  <Trans>With the label of {unit}</Trans>
                </Switch>
              </div>
            ) : source.first ? (
              <Switch isSelected={withFirst} onChange={setWithFirst} isDisabled={pending}>
                {source.first.label}
              </Switch>
            ) : null}
            <div className="grid gap-1 rounded-[10px] bg-sunken px-3 py-2.5">
              <b className="text-[14.5px]" role="status">
                {counting ? (
                  <Trans>Counting…</Trans>
                ) : targets.length === 0 ? (
                  <Trans>Nothing to print</Trans>
                ) : (
                  plural(targets.length, { one: '# label', other: '# labels' })
                )}
              </b>
              {targets.length > 0 ? (
                <p className="m-0 text-small text-ink-3 [overflow-wrap:anywhere]">
                  {targets
                    .slice(0, 3)
                    .map((x) => label(x))
                    .join(', ')}
                  {targets.length > 3 ? ' …' : ''}
                </p>
              ) : null}
              {tooMany ? (
                <p className="m-0 text-small text-danger">
                  {plural(PRINT_JOB_MAX, {
                    one: 'A print takes at most # label at once. Choose fewer.',
                    other: 'A print takes at most # labels at once. Choose fewer.',
                  })}
                </p>
              ) : null}
              {listing.data && listing.data.pending > 0 ? (
                <p className="m-0 text-small text-ink-2">
                  {plural(listing.data.pending, {
                    one: '# thing has no ID yet and is left out',
                    other: '# things have no ID yet and are left out',
                  })}
                </p>
              ) : null}
              {listing.data && listing.data.more > 0 ? (
                <p className="m-0 text-small text-ink-2">
                  {plural(listing.data.more, {
                    one: "# more isn't listed: print these first, then open this sheet again",
                    other: "# more aren't listed: print these first, then open this sheet again",
                  })}
                </p>
              ) : null}
            </div>
            {listing.isError ? (
              <Notice tone="danger">
                <Trans>The list couldn't be read. Close this and try again.</Trans>
              </Notice>
            ) : null}
            <p className="m-0 flex items-center gap-2 text-small text-ink-2">
              <span aria-hidden="true" className="size-2 flex-none rounded-full bg-ok" />
              <Trans>To the printer</Trans>
            </p>
            <CopiesField copies={copies} onChange={setCopies} isDisabled={pending} />
            <TestSwitch isSelected={test} onChange={setTest} isDisabled={pending} />
          </>
        )}
        {failure ? (
          <div
            role="alert"
            className="grid gap-1 rounded-[10px] border border-danger/45 bg-danger/10 px-3 py-2.5"
          >
            <b className="text-small text-danger">
              <Trans>The labels weren't sent</Trans>
            </b>
            <span className="text-small text-ink-2">{failure}</span>
          </div>
        ) : null}
        {/* The button first in the DOM, so Tab goes the way the eye does on a phone (see
            PrintToWebhookDialog). */}
        <div className="flex flex-col gap-1 md:flex-row-reverse md:items-center md:justify-between">
          {outcome ? (
            <Button
              variant="primary"
              isPending={pending}
              onPress={() =>
                send(
                  notTaken
                    .map((r) => outcome.asked.find((a) => a.kind === r.kind && a.id === r.id))
                    .filter((a): a is ManyTarget => a !== undefined),
                )
              }
              className="min-h-11 w-full md:w-auto md:min-w-28"
            >
              {pending ? <Trans>Sending…</Trans> : <Trans>Send the unprinted again</Trans>}
            </Button>
          ) : (
            <Button
              variant="primary"
              isPending={pending}
              isDisabled={counting || targets.length === 0 || listing.isError || tooMany}
              onPress={() => send(targets, source.type === 'contents')}
              className="min-h-11 w-full transition-[color,background-color,filter,transform] duration-150 ease-out data-pressed:scale-[0.97] md:w-auto md:min-w-28"
            >
              {pending ? (
                <Trans>Sending…</Trans>
              ) : failure ? (
                <Trans>Try again</Trans>
              ) : (
                <Trans>Print</Trans>
              )}
            </Button>
          )}
          <button
            type="button"
            onClick={() => {
              onOpenChange(false);
              onPrintInBrowser(outcome ? outcome.asked : targets);
            }}
            className="min-h-11 cursor-pointer self-center md:self-auto rounded-sm bg-transparent px-1 text-small text-ink-2 underline underline-offset-4 outline-none focus-visible:outline-2 focus-visible:outline-info [@media(hover:hover)]:hover:text-ink"
          >
            <Trans>Print in browser instead</Trans>
          </button>
        </div>
      </div>
    </Sheet>
  );
}
