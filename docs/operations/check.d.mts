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
  fetcher?: (url: string, init: { headers: Record<string, string> }) => Promise<Response>;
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
