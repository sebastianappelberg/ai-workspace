import { Domain, redact } from "./domain.ts";

/** The application owns lease expiry even when no worker is alive to poll it. */
export function startLeaseRecovery(domain: Domain, intervalMs = 5000) {
  const recover = () => {
    try {
      domain.store.transaction(() => domain.recover());
    } catch (error) {
      console.error(`Execution recovery: ${redact(String(error))}`);
    }
  };
  recover();
  const timer = setInterval(recover, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
