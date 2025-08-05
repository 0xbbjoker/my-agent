import {
  Action,
  ActionResult,
  IAgentRuntime,
  Memory,
  State,
  HandlerCallback,
  ModelType,
  parseKeyValueXml,
} from '@elizaos/core';
import { CodeContextService } from '../service';

export const searchCodeIntermediateAction: Action = {
  name: 'SEARCH_CODE_INTERMEDIATE',
  description:
    'Intermediate code search with context analysis. Searches code and reads surrounding context from files. Best for understanding code relationships, finding usage patterns, and analyzing code structure. Returns up to 10 results with expanded context and reads relevant files for deeper analysis.',
  validate: async (runtime: IAgentRuntime, message: Memory): Promise<boolean> => {
    const service = runtime.getService<CodeContextService>('code-context');
    if (!service) {
      return false;
    }

    const indexes = await service.getIndexedCodebases();
    return indexes.length > 0;
  },

  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state?: State,
    options?: any,
    callback?: HandlerCallback
  ): Promise<ActionResult> => {
    try {
      const service = runtime.getService<CodeContextService>('code-context');
      if (!service) {
        throw new Error('Code context service not available');
      }

      state = await runtime.composeState(message, ['KNOWLEDGE', 'CODE_CONTEXT']);

      const userQuery = message.content.text || '';

      // Get knowledge context if available
      const knowledgeContext = state?.knowledge || '';

      // Get code context for better search understanding
      const codeContext = state?.codeContext || '';

      // Get the most recently indexed codebase for initial search
      const indexes = await service.getIndexedCodebases();
      if (indexes.length === 0) {
        throw new Error('No indexed codebases found');
      }
      const codebasePath = indexes[indexes.length - 1];

      const initialResults = await service.searchCode(codebasePath, userQuery, 10, 0.25);

      // Format initial results for search term generation
      let initialResultsContext = '';
      if (initialResults.length > 0) {
        initialResultsContext = `\nInitial search found ${initialResults.length} results:\n`;

        // Pass ALL results to the LLM for better search term generation
        initialResults.forEach((result, i) => {
          initialResultsContext += `\nResult ${i + 1}: ${result.path} (lines ${result.startLine}-${result.endLine}, score: ${result.score.toFixed(3)})\n`;
          initialResultsContext += '```\n' + result.content + '\n```\n';
        });
      } else {
        initialResultsContext =
          '\nInitial search found no direct matches. Need to explore alternative search terms.\n';
      }

      // Generate better search terms using LLM with XML format
      const searchPrompt = `# Task: Analyze code search query and generate comprehensive search terms

User Query: ${userQuery}
${knowledgeContext ? `\nKnowledge Context:\n${knowledgeContext}` : ''}
${codeContext ? `\nCodebase Structure:\n${codeContext}` : ''}
${initialResultsContext}

Based on the user query and initial search results above, generate 3-5 specific search terms for deeper code analysis.

Consider:
- If initial results show relevant code, search for related implementations, usage patterns, or dependencies
- Look for alternative naming conventions or patterns not yet found
- Search for test files, configuration, or documentation related to the found code
- Function names, class names, variable names
- Technical terms and patterns
- Alternative naming conventions (camelCase, snake_case, etc.)
- Related concepts and synonyms

Do NOT include any thinking, reasoning, or explanation.
Respond using XML format with comma-separated terms like this:
<search>
    <terms>searchTerm1,searchTerm2,searchTerm3,searchTerm4,searchTerm5</terms>
</search>

IMPORTANT: 
- Your response must ONLY contain the <search></search> XML block above
- Put all search terms in a single <terms> tag, separated by commas
- Do NOT use nested <term> tags
- Start immediately with <search> and end with </search>`;

      const searchTermsResponse = await runtime.useModel(ModelType.TEXT_LARGE, {
        prompt: searchPrompt,
      });

      // Parse XML response
      const parsedXml = parseKeyValueXml(searchTermsResponse);

      let searchTerms: string[] = [];
      if (parsedXml?.terms) {
        // Parse comma-separated terms
        if (typeof parsedXml.terms === 'string') {
          searchTerms = parsedXml.terms
            .split(',')
            .map((term: string) => term.trim())
            .filter((term: string) => term.length > 0);
        } else if (Array.isArray(parsedXml.terms)) {
          // In case parseKeyValueXml is updated to return arrays for 'terms'
          searchTerms = parsedXml.terms;
        }
      }

      searchTerms = searchTerms.slice(0, 5);

      if (searchTerms.length === 0) {
        throw new Error('Could not generate search terms from query');
      }

      // Perform searches with lower threshold for more results
      const allResults = [...initialResults]; // Include initial search results
      for (const term of searchTerms) {
        const results = await service.searchCode(codebasePath, term, 10, 0.3);
        allResults.push(...results);
      }

      // Deduplicate and sort by score
      const uniqueResults = Array.from(new Map(allResults.map((r) => [r.path, r])).values())
        .sort((a, b) => b.score - a.score)
        .slice(0, 10);

      if (uniqueResults.length === 0) {
        return {
          success: true,
          text: `No results found for search terms: ${searchTerms.join(', ')}`,
          data: {
            searchTerms,
            results: [],
            searchType: 'intermediate',
            codebasePath,
          },
        };
      }

      // Read all relevant files
      const fileContents = new Map<string, any>();
      const expandedResults = [];

      // Read files for all unique results
      for (const result of uniqueResults) {
        try {
          // Read expanded context around the match
          const fileData = await service.readFile(result.path, codebasePath, {
            start: Math.max(1, result.startLine - 20),
            end: result.endLine + 20,
          });

          console.log('######### fileData', fileData);

          fileContents.set(result.path, {
            content: fileData.content,
            patterns: fileData.patterns,
            highlightedContent: fileData.highlightedContent,
          });

          expandedResults.push({
            ...result,
            expandedContent: fileData.content,
            fileAnalysis: fileData.patterns,
          });
        } catch (error) {
          console.error(`Failed to read file ${result.path}:`, error);
          // Still include the original result if file read fails
          expandedResults.push(result);
        }
      }

      // Create a summary of findings
      const analysisPrompt = `# Task: Summarize code search findings

Query: "${userQuery}"

Found ${expandedResults.length} relevant code sections across ${fileContents.size} files.

Key files found:
${[...new Set(expandedResults.map((r) => r.path))].map((path) => `- ${path}`).join('\n')}

Based on all the search results, provide a brief summary of what was found.

Respond using XML format:
<analysis>
    <summary>Brief summary of what the code search found related to the user's query</summary>
</analysis>`;

      const analysisResponse = await runtime.useModel(ModelType.TEXT_LARGE, {
        prompt: analysisPrompt,
        temperature: 0.1,
      });

      // Parse XML response
      const analysisXml = parseKeyValueXml(analysisResponse);
      const summary = analysisXml?.summary || 'No summary generated';

      // Format all results for the reply action
      let formattedResults = `## Code Search Results\n\n`;
      formattedResults += `**Query:** ${userQuery}\n`;
      formattedResults += `**Search Terms:** ${searchTerms.join(', ')}\n`;
      formattedResults += `**Found:** ${expandedResults.length} results across ${fileContents.size} files\n\n`;

      formattedResults += `### Summary\n${summary}\n\n`;

      formattedResults += `### All Results\n\n`;

      // Include ALL results for the reply action to use
      expandedResults.forEach((result, index) => {
        formattedResults += `#### ${index + 1}. ${result.path}\n`;
        formattedResults += `Lines ${result.startLine}-${result.endLine} (Score: ${result.score.toFixed(3)})\n`;

        const content = (result as any).expandedContent || result.content;
        formattedResults += '```\n' + content + '\n```\n\n';
      });

      // Return structured data without sending full response to chat
      // The formatted response is stored in data for REPLY action to use via ACTION_STATE
      return {
        success: true,
        text: `Found ${expandedResults.length} relevant code sections across ${fileContents.size} files`,
        values: {
          resultsCount: expandedResults.length,
          filesAnalyzed: fileContents.size,
          searchTerms: searchTerms,
          searchType: 'intermediate',
          summary: summary,
        },
        data: {
          actionName: 'SEARCH_CODE_INTERMEDIATE',
          searchTerms,
          results: expandedResults,
          codebasePath,
          searchType: 'intermediate',
          // Store the full formatted search results for REPLY action to use
          codeSearchResults: {
            type: 'intermediate',
            query: userQuery,
            formattedResults: formattedResults,
            summary: summary,
            allResults: expandedResults,
          },
        },
      };
    } catch (error: any) {
      const errorMessage = `Intermediate code search failed: ${error.message}`;
      await callback?.({
        text: errorMessage,
        error: true,
      });

      return {
        success: false,
        error: errorMessage,
      };
    }
  },
};
