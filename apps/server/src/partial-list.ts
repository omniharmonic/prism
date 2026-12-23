/**
 * Has a listing lost more than a fifth of what we knew? Then it is more likely cut short, or read
 * from a vault in the middle of a restart or an upgrade, than that much was deleted at once: keep
 * everything and let a later, ordinary pass remove what is really gone. Up to five missing entries
 * are always believed, so a small vault can still delete.
 */
export const lostTooMany = (missing: number, known: number): boolean => missing > 5 && missing > known * 0.2;
