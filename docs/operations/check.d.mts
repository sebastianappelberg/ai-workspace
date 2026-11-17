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
/**
 * A key whose private half stays where it is: it signs a token itself. Any
 * call taking a key takes one, as the workbench's runner passes it.
 */
export interface ContractSigner {
  x: string;
  kid: string;
  token(
    audience: string,
    options?: {
      claims?: Record<string, unknown>;
      header?: Record<string, unknown>;
      at?: number;
    },
  ): string;
}
export function keyId(publicKey: string): string;
export function generateKey(): ContractKey;
export function signToken(
  key: ContractKey | ContractSigner,
  audience: string,
  options?: {
    claims?: Record<string, unknown>;
    header?: Record<string, unknown>;
    at?: number;
  },
): string;
export function bodyHash(body: string | Uint8Array): string;
export function signWrite(
  key: ContractKey | ContractSigner,
  audience: string,
  path: string,
  idempotencyKey: string,
  /** The exact body, whose hash the token names as `bdh`. */
  body?: string,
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
  key: ContractKey | ContractSigner;
  fetcher?: (
    url: string,
    init: { method?: string; headers: Record<string, string>; body?: string },
  ) => Promise<Response>;
  /** Sends actions too: only ever against a development app. */
  writes?: boolean;
  /** The write to check, instead of the first safe one. */
  write?: { id: string; input?: Record<string, unknown> };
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

export interface SealPublicKey {
  kty: "OKP";
  crv: "X25519";
  kid?: string;
  x: string;
}
export interface SealPrivateKey extends SealPublicKey {
  d: string;
}
export function isX25519(jwk: unknown): boolean;
export function generateSealKey(kid?: string): SealPrivateKey & { kid: string };
export function sealThumbprint(jwk: {
  kty: string;
  crv: string;
  x: string;
}): string;
export function sealValue(
  publicJwk: SealPublicKey,
  plaintext: string,
  kid?: string,
): string;
export function sealedHeader(
  value: unknown,
): { alg: string; enc: string; kid?: string; epk: SealPublicKey } | undefined;
export function openValue(
  privateJwk: SealPrivateKey,
  value: string,
  options?: { kid?: string },
): string;

export const operationsKept: number;
export const operationFieldsMax: number;
export const catalogueBytes: number;
export const writeBodyBytes: number;
export const outputBytes: number;
export const operationId: RegExp;
export const fieldName: RegExp;
export const operationResults: (
  "done" | "already_done" | "conflict" | "refused" | "unknown"
)[];
export function operationPath(id: string): string;
export type OperationItemSpec =
  | { kind: "enum"; values: (string | number)[] }
  | {
      kind: "string";
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      format?: "date" | "date-time" | "uri";
    }
  | { kind: "integer"; minimum?: number; maximum?: number };
export type OperationFieldSpec = {
  name: string;
  required: boolean;
  title?: string;
  description?: string;
  default?: unknown;
} & (
  | { kind: "enum"; values: (string | number)[] }
  | {
      kind: "string";
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      format?: "date" | "date-time" | "uri";
      secret?: boolean;
    }
  | { kind: "integer" | "number"; minimum?: number; maximum?: number }
  | { kind: "boolean" }
  | {
      kind: "array";
      items: OperationItemSpec;
      minItems?: number;
      maxItems: number;
    }
);
export interface OperationSpec {
  id: string;
  title: string;
  description?: string;
  kind: "read" | "write";
  group?: string;
  reversible?: boolean;
  destructive?: boolean;
  /** A write that acts outside the app, such as sending an email: never run without a passkey. */
  external?: boolean;
  fields: OperationFieldSpec[];
  secretOutputs?: string[];
  /** Why the workbench can't draw it, when it can't. */
  unavailable?: string;
}
export function readCatalogue(body: unknown): {
  problems: string[];
  catalogue?: {
    sealKey?: SealPublicKey & { kid: string };
    operations: OperationSpec[];
  };
};
export function valueProblem(
  field: OperationFieldSpec | OperationItemSpec,
  value: unknown,
): string | undefined;
export function inputProblems(
  fields: OperationFieldSpec[],
  input: unknown,
  options?: { secrets?: "required" | "absent" | "sealed" },
): { field?: string; message: string }[];
export function operationQuery(
  input: Record<string, unknown> | undefined,
): string;
export function minimalInput(
  fields: OperationFieldSpec[],
): Record<string, unknown>;
