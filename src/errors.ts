export type RunnerErrorCode = 'bad_flow' | 'bad_input';

/** Every error this library throws on its own. Device and RCE errors pass through as they are. */
export class RunnerError extends Error {
  readonly code: RunnerErrorCode;
  constructor(code: RunnerErrorCode, message: string) {
    super(message);
    this.name = 'RunnerError';
    this.code = code;
  }
}
