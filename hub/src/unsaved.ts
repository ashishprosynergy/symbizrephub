/* Forms with changes that have not been saved: asks before they are lost */
import { useEffect } from 'react';

const open = new Map<object, string>();
const leaving = (e: BeforeUnloadEvent) => { if (open.size) e.preventDefault(); };
/** True when nothing would be lost, or the person says to go on anyway */
export const okToLeave = (only?: string) => {
  const names = [...new Set(open.values())].filter(n => !only || n === only);
  return !names.length || window.confirm(`Your changes to ${names.join(' and ')} are not saved. Leave without saving?`);
};
/** While `dirty`, leaving the page or the tab asks first. `name` is what the question calls the form. */
export function useUnsaved(dirty: boolean, name: string) {
  useEffect(() => {
    if (!dirty) return;
    const me = {};
    open.set(me, name); window.addEventListener('beforeunload', leaving);
    return () => { open.delete(me); if (!open.size) window.removeEventListener('beforeunload', leaving); };
  }, [dirty, name]);
}
