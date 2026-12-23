export function createGate() {
  let open: () => void = () => { throw new Error('Gate was not initialized'); };
  const reached = new Promise<void>((resolve) => { open = resolve; });
  return { promise: reached, resolve: open };
}
