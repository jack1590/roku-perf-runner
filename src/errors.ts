export type RunnerErrorCode = 'bad_flow' | 'bad_input' | 'flow_failed' | 'scene_timeout' | 'profile_too_short' | 'out_of_time';

/** Every error this library throws on its own. Device and RCE errors pass through as they are. */
export class RunnerError extends Error {
  readonly code: RunnerErrorCode;
  constructor(code: RunnerErrorCode, message: string) {
    super(message);
    this.name = 'RunnerError';
    this.code = code;
  }
}

/**
 * An error's message on one line: newlines and other control characters escaped, so text from a
 * device or the RCE API can't start a CI workflow command (`::error::`) in a log.
 */
export function errorText(e: unknown): string {
  return JSON.stringify(e instanceof Error ? e.message : String(e)).slice(1, -1);
}
