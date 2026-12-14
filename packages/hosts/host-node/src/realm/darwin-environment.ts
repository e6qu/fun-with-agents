// macOS sets this even for a child started with env: {}. Remove it before
// loading the workspace. The realm still refuses any nonempty environment.
import process from 'node:process';

delete process.env['__CF_USER_TEXT_ENCODING'];
