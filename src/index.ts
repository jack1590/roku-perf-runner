export { errorText, RunnerError, type RunnerErrorCode } from './errors.js';
export { activeAppId, contentPosition, mediaState, playerSettled, sceneRootCount } from './ecp.js';
export { runFlow, validateFlow, type DeepLink, type Device, type Flow, type FlowOptions, type FlowResult, type Probe, type Step, type StepResult } from './flow.js';
export { compare, median, type CompareOptions, type Row, type Samples, type Verdict } from './stats.js';
export { bsprofMetrics, rrmMetrics, rrmPanelCounts, HIGHER_IS_BETTER, RCE_REPORT_ONLY, RRM_PANEL_METRICS, type Metrics, type SampleWindow } from './metrics.js';
export { buildReport, reportMarkdown, type RepeatResult, type Report, type ReportInput, type ReportOnlyRow } from './report.js';
export { channelVariants, compareBuilds, typicalTryMs, warmUpAllowanceMs, type CompareBuildsOptions, type InstallDevice, type RepeatRecord, type ZipLimits } from './compare.js';
export { runOnRce, type RceRunClient, type RunContext, type RunOnRceOptions, type RunProcess } from './rce-run.js';
export { main as cliMain, USAGE as CLI_USAGE, type CliDeps } from './cli.js';
