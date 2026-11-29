/**
 * Input sent to a session must arrive in the order it was typed, but each
 * Tauri command call runs on its own: two calls in flight can overtake each
 * other (fast typing, a held key, auto-typed text, a broadcast to several
 * panes). So per session, at most one send is on its way; whatever comes in
 * meanwhile is held and goes out together, in order, as the next send.
 */
export function orderedSender<T>(send: (key: string, items: T[]) => Promise<unknown>): (key: string, item: T) => void {
  /** Items waiting per session while a send is on its way. */
  const waiting = new Map<string, T[]>();

  const drain = async (key: string, items: T[]) => {
    for (;;) {
      try {
        await send(key, items);
      } catch {
        // The session closed or the send failed; later input is still tried.
      }
      const next = waiting.get(key) ?? [];
      if (next.length === 0) {
        waiting.delete(key);
        return;
      }
      items = next.splice(0);
    }
  };

  return (key, item) => {
    const queue = waiting.get(key);
    if (queue) {
      queue.push(item);
      return;
    }
    waiting.set(key, []);
    void drain(key, [item]);
  };
}
