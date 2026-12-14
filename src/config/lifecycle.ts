export interface GracefulShutdownOptions {
  name: string;
  timeoutMs?: number;
  cleanup: () => Promise<void>;
  onExit?: (code: number) => void;
}

/**
 * Builds an idempotent process shutdown handler with a bounded force-exit timer.
 */
export function createGracefulShutdown(
  options: GracefulShutdownOptions
): () => Promise<void> {
  const {
    name,
    timeoutMs = 10_000,
    cleanup,
    onExit = (code) => process.exit(code),
  } = options;
  let shutdownPromise: Promise<void> | null = null;

  return () => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      let forced = false;
      const timer = setTimeout(() => {
        forced = true;
        console.error(
          `[${name}] Shutdown timed out after ${timeoutMs}ms; forcing exit`
        );
        onExit(1);
      }, timeoutMs);
      timer.unref();

      let exitCode = 0;
      try {
        await cleanup();
      } catch (err) {
        exitCode = 1;
        console.error(
          `[${name}] Error during shutdown:`,
          err instanceof Error ? err.message : err
        );
      } finally {
        clearTimeout(timer);
      }

      if (!forced) {
        onExit(exitCode);
      }
    })();

    return shutdownPromise;
  };
}
