// The Storybook frame: no addon panel, since the stories have no controls or
// actions to show in it and the panel took a third of the screen.

import { addons } from 'storybook/manager-api';

addons.setConfig({ showPanel: false });
