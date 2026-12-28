/** Append items without spreading large arrays into `push(...)`, which overflows the call stack. */
export function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) {
    target.push(item);
  }
}
