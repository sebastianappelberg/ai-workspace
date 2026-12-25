// Errors with an HTTP status: how every process refuses a request, so a
// refusal keeps its status across an in-process call or HTTP.
export class DomainError extends Error {
  status: number;
  /** Why an input was refused, field by field, for a form to show. */
  fields?: { field?: string; message: string }[];
  constructor(
    message: string,
    status = 400,
    fields?: { field?: string; message: string }[],
  ) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}
export function ensure(
  value: unknown,
  message: string,
  status = 400,
): asserts value {
  if (!value) throw new DomainError(message, status);
}
