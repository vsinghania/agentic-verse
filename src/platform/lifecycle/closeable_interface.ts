export interface CloseableResource {
  close(): Promise<void>;
  /** Releases the resource immediately when the shutdown deadline elapses. */
  forceClose?(): void;
}
