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
