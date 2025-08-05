import { Plugin } from '@elizaos/core';
import { CodeContextService } from './service';
import { searchCodeBasicAction } from './actions/search-code-basic';
import { searchCodeIntermediateAction } from './actions/search-code-intermediate';
import { searchCodeAdvancedAction } from './actions/search-code-advanced';
import { codeContextProvider } from './providers/code-context';

export { CodeContextService } from './service';
export * from './code-loader';

const codeContextPlugin: Plugin = {
  name: 'code-context',
  description: 'Code search plugin for ElizaOS using @zilliz/code-context-core',

  services: [CodeContextService],

  actions: [searchCodeBasicAction, searchCodeIntermediateAction],

  providers: [codeContextProvider],

  evaluators: [],
};

export default codeContextPlugin;
