// What every stored record has, whichever process keeps it.
export interface Entity {
  id: string;
  createdAt: string;
  updatedAt: string;
}
/**
 * Who asked for a piece of work, as the host records it: a module keeps it
 * with the work and hands it back to the host unread.
 */
export type HostOrigin = { kind: string } & Record<string, unknown>;
