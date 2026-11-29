/* THE STUDENT'S DATA WAS REPLACED: a sign-in brought the account's data to this device,
   or a log-out / account deletion removed it.

   Every store that keeps a copy of localStorage in memory registers here and reads it
   again; then the screens start over from the new data (see App). This replaces a page
   reload, so the app moves straight to the next screen without the opening animation. */

const stores = new Set<() => void>();
const listeners = new Set<() => void>();
let version = 0;

/** A store that holds localStorage data in memory: how to read it again. */
export function onDataReplaced(reload: () => void) {
  stores.add(reload);
}

/** Called in the same tick as the data changes, so no old copy can be written over it. */
export function dataReplaced() {
  stores.forEach(reload => reload());
  version += 1;
  listeners.forEach(l => l());
}

export const dataVersion = () => version;
export function subscribeDataVersion(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
