// The names of the self-improvement tools, by mode (18.2, X10). They are here,
// in a pure package, so the configuration check and the tool registry agree on
// them without one depending on the other.

export type SelfImprovementModeName = 'off' | 'report' | 'propose';

/** Recording and filing: what `report` adds. */
export const REPORT_TOOL_NAMES: readonly string[] = ['record_bug', 'record_improvement', 'records_list', 'records_file', 'retrospective'];

/** The proposal flow and its review: what `propose` adds to `report`. */
export const PROPOSE_TOOL_NAMES: readonly string[] = [
  'proposal_begin',
  'proposal_regression',
  'proposal_change',
  'proposal_tests',
  'proposal_push',
  'proposal_report',
  'proposal_submit',
  'proposal_status',
  'proposal_abandon',
  'review_finding',
  'review_resolve',
  'review_done',
];

/** Every tool of design sections 18.1 to 18.4, in any mode. */
export const SELF_IMPROVEMENT_TOOL_NAMES: readonly string[] = [...REPORT_TOOL_NAMES, ...PROPOSE_TOOL_NAMES];

/** The tools that exist in a mode. In `off` there are none, for any role. */
export function selfImprovementToolNames(mode: SelfImprovementModeName): readonly string[] {
  switch (mode) {
    case 'off':
      return [];
    case 'report':
      return REPORT_TOOL_NAMES;
    case 'propose':
      return SELF_IMPROVEMENT_TOOL_NAMES;
  }
}
