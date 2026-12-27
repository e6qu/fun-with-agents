import type { Store } from '@fwa/ports';

/** Both backends work on the same live workspace. A snapshot identifies
 * the runtime to attach to that tree, never a copy of conversation data. */
export type SandboxSnapshot =
  | { readonly kind: 'Wasm' }
  | { readonly kind: 'Docker'; readonly image: string };

export type EnvironmentSelection = SandboxSnapshot | { readonly kind: 'Docker'; readonly image?: undefined };

const currentKey = 'shell-environment';
const imageKey = 'docker-image';

export function snapshots(store: Store) {
  const active = store.getValue(currentKey);
  const saved = store.getValue(imageKey);
  const current = active.kind === 'Some' && active.value !== 'sandbox' ? 'Docker' : 'Wasm';
  const image = current === 'Docker' && active.kind === 'Some' ? active.value : saved.kind === 'Some' ? saved.value : undefined;
  if (image !== undefined && !/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error('invalid saved Docker image ID');
  const available: SandboxSnapshot[] = [{ kind: 'Wasm' }];
  if (image) available.push({ kind: 'Docker', image });
  return { current, image, available } as const;
}

export function checkSwitch(store: Store, selected: SandboxSnapshot): void {
  const saved = snapshots(store);
  if (saved.current === selected.kind && (selected.kind === 'Wasm' || selected.image === saved.image)) return;
  // A committed effect can outlive its process. Also guard queued input
  // and a turn between effects, including work delegated to other actors.
  for (const { id, kind } of store.listActors()) {
    const latest = (event: string) => {
      const row = store.latestOfKind(id, event);
      return row.kind === 'Some' ? row.value : -1;
    };
    if (store.mailboxDepth(id) || store.pendingEffects(id).length ||
        (kind === 'Agent' && Math.max(latest('user_message'), latest('model_call')) > latest('stopped'))) {
      throw new Error(`cannot switch environments with unfinished work, resume with --environment ${saved.current.toLowerCase()} first`);
    }
  }
}

export function saveSnapshot(store: Store, selected: SandboxSnapshot): void {
  store.transaction(() => {
    checkSwitch(store, selected);
    if (selected.kind === 'Docker') store.setValue(imageKey, selected.image);
    store.setValue(currentKey, selected.kind === 'Docker' ? selected.image : 'sandbox');
  });
}
