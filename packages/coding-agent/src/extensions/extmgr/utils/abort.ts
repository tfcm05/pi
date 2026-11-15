export function createAbortError(message = "Operation cancelled"): DOMException {
  return new DOMException(message, "AbortError");
}
