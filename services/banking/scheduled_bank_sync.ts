import { D1BankConnectionRepository } from "@/repositories/bank_connection_repository.ts";
import {
  BANK_TIME_ZONE,
  BankSyncError,
  createBankSyncService,
  defaultBankSyncPeriod,
} from "@/services/banking/bank_sync_service.ts";

export async function runDailyBankSync(scheduledTime: number): Promise<void> {
  // Cloudflare triggers use UTC. Only one of the two UTC hours is 10:00 in Prague.
  const localTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: BANK_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(scheduledTime);
  if (localTime !== "10:00") return;

  const accounts = await new D1BankConnectionRepository().listForDailySync();
  if (accounts.length === 0) return;
  const service = createBankSyncService();
  const period = defaultBankSyncPeriod(new Date(scheduledTime));
  let failures = 0;
  for (const account of accounts) {
    try {
      await service.sync({ ...account, ...period });
    } catch (error) {
      failures++;
      console.error("Daily bank sync failed for account", {
        bankAccountId: account.bankAccountId,
        kind: error instanceof BankSyncError ? error.kind : "UNEXPECTED",
      });
    }
  }
  if (failures > 0) {
    throw new Error(
      `Daily bank sync failed for ${failures} of ${accounts.length} accounts`,
    );
  }
}
