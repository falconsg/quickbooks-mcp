/**
 * An error whose message is safe to show to the user or to Claude.
 *
 * For writes, `definite` matters: true means QuickBooks certainly did not save
 * anything (nothing was sent, or it answered with a refusal). When it is not
 * true, the write may have gone through and must be checked by a person.
 */
export class QuickBooksError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly definite = false,
  ) {
    super(message);
    this.name = 'QuickBooksError';
  }
}

export const badInput = (message: string) => new QuickBooksError('bad_input', message, true);
