export const contractFormat: string;
export const healthStatuses: string[];
export const checkName: RegExp;
export const logPageLimit: number;
export const logCursorLength: number;
export interface ContractKey {
  x: string;
  d: string;
  kid: string;
}
export function keyId(publicKey: string): string;
export function generateKey(): ContractKey;
export function signToken(
  key: ContractKey,
  audience: string,
  options?: {
    claims?: Record<string, unknown>;
    header?: Record<string, unknown>;
    at?: number;
  },
): string;
export function signWrite(
  key: ContractKey,
  audience: string,
  path: string,
  idempotencyKey: string,
  options?: {
    claims?: Record<string, unknown>;
    header?: Record<string, unknown>;
    at?: number;
  },
): string;
export const queuePageLimit: number;
export const queueItemsKept: number;
export const queuesKept: number;
export const actionResults: ("done" | "already_done" | "conflict")[];
export function actionPath(queue: string, item: string, action: string): string;
export function queuesProblems(body: unknown): string[];
export function queuePageProblems(body: unknown): string[];
export function queueList(
  body: unknown,
): { id: string; title: string; open: number }[] | undefined;
export interface CheckedField {
  label: string;
  value: string;
  kind?: "text" | "url" | "time";
}
export function queueItems(body: unknown):
  | {
      id: string;
      title: string;
      summary?: string;
      updatedAt?: string;
      fields: CheckedField[];
      sections: { title: string; fields: CheckedField[] }[];
      actions: { id: string; label: string; reversible: boolean }[];
    }[]
  | undefined;
export function healthProblems(body: unknown): string[];
export function healthChecks(body: unknown): {
  id: string;
  status: "pass" | "warn" | "fail";
  value?: string | number;
  unit?: string;
  output?: string;
}[];
export function logsProblems(body: unknown): string[];
export function logLines(
  body: unknown,
  receivedAt?: string,
):
  | {
      cursor: string;
      time: string;
      severity: number;
      severityText?: string;
      body: string;
      attributes?: Record<string, string>;
    }[]
  | undefined;
export function checkContract(options: {
  base: string;
  key: ContractKey;
  fetcher?: (
    url: string,
    init: { method?: string; headers: Record<string, string>; body?: string },
  ) => Promise<Response>;
  /** Sends actions too: only ever against a development app. */
  writes?: boolean;
}): Promise<{
  reachable: boolean;
  outcome: "ok" | "unauthorized" | "clock_skew" | "unreachable";
  contract?: {
    format?: string;
    app?: string;
    build?: string;
    capabilities?: string[];
  };
  problems: string[];
  /** What couldn't be checked, without being wrong. */
  notes?: string[];
}>;
