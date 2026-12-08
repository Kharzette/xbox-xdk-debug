// Debug adapter entry point, launched by VS Code (see package.json
// "debuggers"). Runs the DAP session over stdio.

import { DebugSession } from '@vscode/debugadapter';
import { XboxDebugSession } from './xboxDebugSession';

DebugSession.run(XboxDebugSession);
