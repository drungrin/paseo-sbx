/**
 * A queue per sandbox: each task starts once the one before it for the same sandbox has ended (a
 * failure does not stop the next). Each caller makes its own (`hostQueue()`).
 */
export function hostQueue(): <T>(name: string, task: () => Promise<T>) => Promise<T> {
  const queues = new Map<string, Promise<unknown>>();
  return <T>(name: string, task: () => Promise<T>): Promise<T> => {
    const previous = queues.get(name) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    queues.set(name, next);
    void next
      .finally(() => {
        if (queues.get(name) === next) queues.delete(name);
      })
      .catch(() => undefined);
    return next;
  };
}
