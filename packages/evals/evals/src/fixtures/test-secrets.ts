// The secret values of test sessions in the self-improvement modes and of
// sessions that ask a decision service. They are made up; a test looks for
// them in logs, model requests and outgoing bodies to show that none of them
// leaves the proxy (E3, X6, X7).

export const TEST_SECRETS = {
  ANTHROPIC_API_KEY: 'sk-ant-test-0000',
  FWA_RECORDS_TOKEN: 'records-token-5f1c9a7e2b',
  FWA_REPOSITORY_TOKEN: 'repository-token-8d3e6b4a1f',
  FWA_DECISIONS_KEY: 'decisions-key-3c7a9e1d5b',
};
