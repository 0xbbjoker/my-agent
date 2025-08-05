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
import path from 'path';

export const searchCodeBasicAction: Action = {
  name: 'SEARCH_CODE_BASIC',
  description:
    'Basic code search for simple queries. Searches indexed code using direct keyword matching. Best for finding specific function names, variable names, or exact code patterns. Returns up to 5 results with minimal context.',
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

      const initialResults = await service.searchCode(codebasePath, userQuery, 10, 0.3);

      // Format initial results for prompt context
      let initialResultsContext = '';
      if (initialResults.length > 0) {
        initialResultsContext = `\nInitial search found ${initialResults.length} results:\n`;
        // Pass ALL results to the LLM for better search term generation
        initialResults.forEach((result, idx) => {
          initialResultsContext += `\nResult ${idx + 1}: ${result.path} (lines ${result.startLine}-${result.endLine}, score: ${result.score.toFixed(3)})\n`;
          initialResultsContext += '```\n' + result.content + '\n```\n';
        });
      } else {
        initialResultsContext =
          '\nInitial search found no direct matches. Need to explore alternative search terms.\n';
      }

      // Generate better search terms using LLM with XML format
      const searchPrompt = `# Task: Generate search terms for code search

User Query: ${userQuery}
${knowledgeContext ? `\nKnowledge Context:\n${knowledgeContext}` : ''}
${codeContext ? `\nCodebase Structure:\n${codeContext}` : ''}
${initialResultsContext}

Based on the user query and initial search results above, generate 1-3 specific search terms for finding code related to this query. 

Consider:
- If initial results are relevant, search for related concepts, implementations, or usage patterns
- If initial results are not relevant or missing, try alternative naming conventions or related terms
- Function names, class names, variable names
- Exact keywords from the query
- Technical terms mentioned

Do NOT include any thinking, reasoning, or explanation.
Respond using XML format with comma-separated terms like this:
<search>
    <terms>searchTerm1,searchTerm2,searchTerm3</terms>
</search>

IMPORTANT: 
- Your response must ONLY contain the <search></search> XML block above
- Put all search terms in a single <terms> tag, separated by commas
- Do NOT use nested <term> tags
- Start immediately with <search> and end with </search>`;

      const searchTermsResponse = await runtime.useModel(ModelType.TEXT_SMALL, {
        prompt: searchPrompt,
        temperature: 0.3,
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

      searchTerms = searchTerms.slice(0, 3);

      if (searchTerms.length === 0) {
        throw new Error('Could not generate search terms from query');
      }

      // Perform searches for each term
      const allResults = [...initialResults]; // Include initial search results
      for (const term of searchTerms) {
        const results = await service.searchCode(codebasePath, term, 5, 0.5);
        allResults.push(...results);
      }

      // Deduplicate results by path and sort by score
      const uniqueResults = Array.from(new Map(allResults.map((r) => [r.path, r])).values())
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);

      if (uniqueResults.length === 0) {
        return {
          success: true,
          text: `No results found for search terms: ${searchTerms.join(', ')}`,
          data: {
            searchTerms,
            results: [],
            searchType: 'basic',
            codebasePath,
          },
        };
      }

      const fileContents = [];
      for (const result of uniqueResults) {
        try {
          // Use the new readFile method to get full file content with highlighting
          const fileData = await service.readFile(result.path, codebasePath, {
            start: result.startLine,
            end: result.endLine,
          });

          console.log('######### fileData', fileData);

          // For basic search, extract a focused context window
          const lines = fileData.lines;
          const contextBefore = 3;
          const contextAfter = 3;
          const startIdx = Math.max(0, result.startLine - 1 - contextBefore);
          const endIdx = Math.min(lines.length, result.endLine + contextAfter);

          const contextContent = lines.slice(startIdx, endIdx).join('\n');

          fileContents.push({
            path: result.path,
            score: result.score,
            matchedLines: { start: result.startLine, end: result.endLine },
            content: contextContent,
            contextLines: { start: startIdx + 1, end: endIdx },
          });
        } catch (error) {
          console.error(`Failed to read file ${result.path}:`, error);
          // Include original search result as fallback
          fileContents.push({
            path: result.path,
            score: result.score,
            matchedLines: { start: result.startLine, end: result.endLine },
            content: result.content,
            contextLines: { start: result.startLine, end: result.endLine },
          });
        }
      }

      // Format results with full context
      let response = `Found ${fileContents.length} result${fileContents.length > 1 ? 's' : ''}:\n\n`;

      fileContents.forEach((file, index) => {
        response += `${index + 1}. **${file.path}** (matched lines ${file.matchedLines.start}-${file.matchedLines.end}, score: ${file.score.toFixed(3)})\n`;
        response += `Context: lines ${file.contextLines.start}-${file.contextLines.end}\n`;
        response += '```\n' + file.content + '\n```\n\n';
      });

      // Return structured data without sending full response to chat
      // The formatted response is stored in data for REPLY action to use via ACTION_STATE
      return {
        success: true,
        text: `Found ${fileContents.length} code matches for: ${searchTerms.join(', ')}`,
        values: {
          resultsCount: fileContents.length,
          searchTerms: searchTerms,
          searchType: 'basic',
          formattedResults: response,
          summary: `Found ${fileContents.length} results in ${codebasePath}`,
          topResults: fileContents.slice(0, 3).map((r) => ({
            file: r.path,
            score: r.score,
            snippet: r.content.slice(0, 200) + '...',
          })),
        },
        data: {
          actionName: 'SEARCH_CODE_BASIC',
          searchTerms,
          results: fileContents,
          codebasePath,
          searchType: 'basic',
          // Store the full formatted search results for REPLY action to use
          codeSearchResults: {
            type: 'basic',
            query: userQuery,
            formattedResults: response,
            summary: `Found ${fileContents.length} results in ${codebasePath}`,
            topResults: fileContents.slice(0, 3).map((r) => ({
              file: r.path,
              score: r.score,
              snippet: r.content.slice(0, 200) + '...',
            })),
          },
        },
      };
    } catch (error: any) {
      const errorMessage = `Basic code search failed: ${error.message}`;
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
