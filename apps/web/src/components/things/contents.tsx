/**
 * A container's Contents tab. The list itself is task 25's `ContentsList` (places/contents-list),
 * the same one the Location and Place pages use, so a box lists, filters, selects and moves its
 * contents exactly like a room. Adding here opens the full create sheet with the box as the place.
 */
import { Trans, useLingui } from '@lingui/react/macro';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { PlusIcon } from '@/components/icons';
import { builderSearch } from '@/components/label-webhook/browser-list';
import { PrintManyDialog } from '@/components/label-webhook/print-many-dialog';
import { useWebhookRoute } from '@/components/label-webhook/use-webhook-route';
import { EmptyState, Section } from '@/components/page';
import { ContentsList } from '@/components/places/contents-list';
import { Button } from '@/components/ui/button';
import { useThingCtx } from './context';
import { CreateThingSheet } from './create-sheet';

export function ContentsSection() {
  const { thing, can, location } = useThingCtx();
  const navigate = useNavigate();
  const { t } = useLingui();
  const [adding, setAdding] = useState(false);
  const canEdit = can('things.edit');
  const name = thing.name ?? t`Untitled`;
  // With a label webhook set up (every member may ask), the box's contents can be printed from
  // here: which labels, how far in, with the box's own.
  const labelsOn = (location.effectiveModules ?? location.modules).includes('labels');
  const route = useWebhookRoute(thing.locationId, labelsOn && can('labels.use'));
  const [printing, setPrinting] = useState(false);
  return (
    <Section
      title={<Trans>Contents</Trans>}
      action={
        canEdit || route.configured ? (
          <div className="flex flex-wrap gap-2">
            {route.configured ? (
              <Button size="small" variant="secondary" onPress={() => setPrinting(true)}>
                <Trans>Label everything here</Trans>
              </Button>
            ) : null}
            {canEdit ? (
              <Button size="small" onPress={() => setAdding(true)}>
                <PlusIcon className="size-4" />
                <Trans>Add a thing</Trans>
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
    >
      <ContentsList
        parent={{ kind: 'container', id: thing.id, locationId: thing.locationId, name }}
        canEdit={canEdit}
        empty={
          <EmptyState title={<Trans>{name} is empty</Trans>}>
            {canEdit ? (
              <Trans>Add what's inside, so you can find it without opening it.</Trans>
            ) : null}
          </EmptyState>
        }
      />
      {route.configured ? (
        <PrintManyDialog
          locationId={thing.locationId}
          title={t`Label everything here`}
          source={{
            type: 'contents',
            root: { kind: 'container', id: thing.id, name, code: thing.shortCode },
          }}
          isOpen={printing}
          onOpenChange={setPrinting}
          onPrintInBrowser={(list) =>
            void navigate({ to: '/labels', search: builderSearch(thing.locationId, list) })
          }
        />
      ) : null}
      {canEdit ? (
        <CreateThingSheet
          isOpen={adding}
          onClose={() => setAdding(false)}
          locationId={thing.locationId}
          target={{ containerId: thing.id }}
          openAfter={false}
        />
      ) : null}
    </Section>
  );
}
