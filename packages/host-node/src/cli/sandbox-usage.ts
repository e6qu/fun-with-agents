// The usage of `fwa sandbox` (section 28), apart from its code, which is loaded only when it is run.

export const SANDBOX_USAGE = `named sandboxes (sessions allocated to one share its working tree):
  fwa sandbox create <name> --sandboxes <directory> --config <file>
  fwa sandbox start  <name> --sandboxes <directory>
  fwa sandbox stop   <name> --sandboxes <directory>
  fwa sandbox status <name> --sandboxes <directory>
  fwa sandbox list          --sandboxes <directory>

\`create\` makes the sandbox with the realm settings of the configuration and
starts its process; \`start\` starts the process of one whose process has gone;
\`stop\` kills its realm and ends its process. Give \`run\`, \`chat\`, \`serve\`
(and the commands that read a session) --sandbox <name> --sandboxes <directory>
to put a session in it; without them a session has a sandbox of its own.
A sandbox's name is 1 to 64 letters, digits, ".", "_" or "-", starting with a
letter or digit.`;
