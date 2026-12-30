import { revalidateAppData } from "@/app/actions/sync";
import { emitSyncEvent } from "@/lib/sync/bus";
import {
  domainsForMutation,
  type MutationName,
} from "@/lib/sync/domains";

export async function afterSuccessfulMutation(
  mutation: MutationName,
): Promise<void> {
  emitSyncEvent(domainsForMutation(mutation));

  if (!navigator.onLine) {
    return;
  }
  try {
    await revalidateAppData();
  } catch {
    // Client refetch still runs from the in-tab event bus.
  }
}
