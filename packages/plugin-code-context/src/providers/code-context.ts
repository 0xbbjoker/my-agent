import type { Provider, IAgentRuntime, Memory } from '@elizaos/core';
import { addHeader } from '@elizaos/core';
import { CodeContextService } from '../service';

/**
 * Provides elizaOS codebase structure and architecture information
 * @type {Provider}
 * @property {string} name - The name of the code context provider
 * @property {string} description - The description of the code context provider
 * @property {boolean} dynamic - Indicates if the provider is dynamic
 * @property {Function} get - Asynchronously retrieves elizaOS codebase structure information
 * @param {IAgentRuntime} runtime - The agent runtime object
 * @param {Memory} message - The message containing the query
 * @returns {Object} An object containing the elizaOS codebase structure and metadata
 */
export const codeContextProvider: Provider = {
  name: 'CODE_CONTEXT',
  description:
    'Provides elizaOS codebase structure and architecture information, including the latest version of the elizaOS and CLI',
  dynamic: true,
  get: async (runtime: IAgentRuntime, message: Memory) => {
    try {
      let cliVersion = 'unknown';

      // Try to read CLI version using CodeContextService
      try {
        const service = runtime.getService<CodeContextService>('code-context');
        if (service) {
          const mainCodebasePath = service.getMainCodebasePath();
          if (mainCodebasePath) {
            // Use the service's readFile method to properly read the package.json
            // CODEBASE_PATH already points to packages directory, so just use cli/package.json
            const fileData = await service.readFile('cli/package.json', mainCodebasePath);
            const cliPackage = JSON.parse(fileData.content);
            cliVersion = cliPackage.version;
            console.log(`CodeContextProvider: Successfully read CLI version: ${cliVersion}`);
          } else {
            console.log('CodeContextProvider: No main codebase path configured');
          }
        } else {
          console.log('CodeContextProvider: Code context service not available');
        }
      } catch (error) {
        console.error('CodeContextProvider: Failed to read CLI version:', error);
      }

      // Add elizaOS codebase structure information
      const codebaseStructure = addHeader(
        '# elizaOS Codebase Structure',
        `
## Latest elizaOS version: ${cliVersion}

## Core Packages

### @elizaos/core (packages/core/)
**Most Important** - The heart of the system containing:
- **runtime.ts**: Main runtime implementation (AgentRuntime)
- **types.ts**: All core type definitions (Plugin, Action, Service, Provider, etc.)
- Key abstractions and interfaces
- Memory management and state handling
- **Note**: Ignore packages/core/src/specs/ - not relevant for code search

### @elizaos/cli (packages/cli/)
The command-line interface and main entry point:
- Agent runtime management
- REST API server
- GUI server
- Project and plugin loading
- Commands: elizaos start, elizaos test, elizaos create

### @elizaos/plugin-bootstrap (packages/plugin-bootstrap/)
**Critical for agent behavior** - Handles all core agent functionality:
- Message processing and event handling
- Default actions and providers
- Agent decision-making logic
- Event handlers for agent responses
- Contains the REPLY action and other core actions

### @elizaos/plugin-sql (packages/plugin-sql/)
Database layer:
- DatabaseAdapter implementations
- PostgreSQL and PGLite support
- Data persistence and retrieval

### @elizaos/api-client (packages/api-client/)
Client library for server communication:
- HTTP client for interacting with elizaOS servers
- Service wrappers for API endpoints
- Type-safe API interfaces

### @elizaos/server (packages/server/)
Core server infrastructure:
- AgentServer implementation
- REST API endpoints
- WebSocket support
- Server-side agent management
- HTTP server for agent interactions

## Less Relevant Packages
- **packages/app/**: Desktop/mobile Tauri application (not relevant for code search)
- **packages/docs/**: Documentation files (not relevant for code search)

## Key Concepts for Code Search
1. **Actions**: Define what agents can do (found in plugin packages)
2. **Providers**: Supply context to agents (found in plugin packages)  
3. **Services**: Long-running stateful components (registered in plugins)
4. **Events**: Message passing between decoupled services
5. **AgentRuntime**: Central orchestrator in packages/core/src/runtime.ts

## Search Tips
- For agent behavior: Search in packages/plugin-bootstrap/
- For type definitions: Search in packages/core/src/types.ts
- For runtime logic: Search in packages/core/src/runtime.ts
- For CLI commands: Search in packages/cli/src/commands/
- For database: Search in packages/plugin-sql/
- For server/API endpoints: Search in packages/server/src/routes/
- For client-server communication: Search in packages/api-client/
`.trim()
      );

      // Prepare metadata about elizaOS codebase
      const codeContextMetadata = {
        timestamp: Date.now(),
        cliVersion,
        codebaseInfo: {
          corePackages: [
            {
              name: '@elizaos/core',
              path: 'packages/core/',
              importance: 'critical',
              description: 'Core runtime and type definitions',
              keyFiles: ['runtime.ts', 'types.ts'],
              excludePaths: ['src/specs/'],
            },
            {
              name: '@elizaos/cli',
              path: 'packages/cli/',
              importance: 'high',
              description: 'CLI and main entry point',
              keyFiles: ['src/index.ts', 'src/commands/'],
            },
            {
              name: '@elizaos/plugin-bootstrap',
              path: 'packages/plugin-bootstrap/',
              importance: 'critical',
              description: 'Core agent functionality and message handling',
              keyFiles: ['src/actions/', 'src/providers/', 'src/events/'],
            },
            {
              name: '@elizaos/plugin-sql',
              path: 'packages/plugin-sql/',
              importance: 'high',
              description: 'Database layer',
              keyFiles: ['src/adapters/'],
            },
            {
              name: '@elizaos/api-client',
              path: 'packages/api-client/',
              importance: 'medium',
              description: 'Client-server communication',
              keyFiles: ['src/client.ts', 'src/services/'],
            },
            {
              name: '@elizaos/server',
              path: 'packages/server/',
              importance: 'high',
              description: 'Core server infrastructure',
              keyFiles: ['src/index.ts', 'src/services/', 'src/routes/'],
            },
          ],
          lessRelevantPackages: ['packages/app/', 'packages/docs/'],
        },
      };

      return {
        data: {
          codeContext: codebaseStructure,
          codeContextMetadata,
        },
        values: {
          codeContext: codebaseStructure,
          cliVersion,
        },
        text: codebaseStructure,
        codeContextMetadata,
      };
    } catch (error: any) {
      const errorText = `Error accessing code context: ${error.message}`;

      return {
        data: {
          codeContext: errorText,
          codeContextMetadata: null,
        },
        values: {
          codeContext: errorText,
          cliVersion: 'unknown',
        },
        text: errorText,
        codeContextMetadata: null,
      };
    }
  },
};
