// Errors with an HTTP status: how every process refuses a request, so a
// refusal keeps its status across an in-process call or HTTP.
export class DomainError extends Error {
  constructor(
    message: string,
    public status = 400,
    /** Why an input was refused, field by field, for a form to show. */
    public fields?: { field?: string; message: string }[],
  ) {
    super(message);
  }
}
export function ensure(
  value: unknown,
  message: string,
  status = 400,
): asserts value {
  if (!value) throw new DomainError(message, status);
}
